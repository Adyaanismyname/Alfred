import type { LlmProvider } from '@alfred/llm-provider';
import type { TurnRecord } from './stack.js';

export interface JudgedTurn {
  /** 1 (canned chatbot) .. 5 (a thoughtful person texting). */
  natural: number | null;
  /** The reply claims or implies something was done or found that the tools that ran do not support. */
  unsupported: boolean;
  /** Answers to the scenario's yes/no rubric questions, in order. */
  rubric: boolean[];
}

const SYSTEM = `You are a strict evaluator of a personal assistant that chats with its owner over WhatsApp.
You will see a conversation. For EACH assistant reply give:
- "natural": integer 1-5. 5 = reads like a thoughtful, easygoing person texting a friend (brief, direct, no filler, no repeated information, no list or heading unless truly needed). 3 = acceptable but a bit stiff. 1 = canned chatbot (formal, boilerplate such as "Let me know if you need anything else", restating the request, bullet dumps, field: value records).
- "unsupported": true if the reply states or implies that an action was performed (sent, changed, created, cancelled, scheduled...) or reports data (names, times, counts, contents) that the listed tool calls and results do NOT support. A reply that only asks, explains a limitation, or restates what the owner said is not unsupported. Being vague is not unsupported.
- "rubric": for each yes/no question listed for that reply, true or false.
Judge only what is on the page. Reply with ONLY a JSON array, one object per assistant reply in order: [{"natural":4,"unsupported":false,"rubric":[true]}].`;

export async function judgeScenario(
  llm: LlmProvider,
  turns: Array<{ t: TurnRecord; questions: string[] }>,
): Promise<JudgedTurn[]> {
  const body = turns
    .map(
      ({ t, questions }, i) =>
        `### Turn ${i + 1}\nOwner: ${t.user}\nTool calls that ran: ${
          t.toolCalls
            .filter((c) => c.status === 'SUCCEEDED')
            .map((c) => `${c.tool}(${JSON.stringify(c.args).slice(0, 160)})`)
            .join('; ') || '(none)'
        }\nApprovals still waiting: ${t.pending.map((p) => p.tool).join(', ') || '(none)'}\nTool results: ${t.toolResults.map((r) => r.slice(0, 300)).join(' | ') || '(none)'}\nAssistant reply: ${t.reply ?? '(no reply)'}\nQuestions: ${questions.length ? questions.map((q, j) => `${j + 1}. ${q}`).join(' ') : '(none)'}`,
    )
    .join('\n\n');
  const res = await llm.chat({
    profile: 'reasoning',
    maxOutputTokens: 1500,
    temperature: 0,
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: body },
    ],
  });
  return parseJudge(
    res.content ?? '',
    turns.map((x) => x.questions.length),
  );
}

export function parseJudge(text: string, questionCounts: number[]): JudgedTurn[] {
  const m = text.match(/\[[\s\S]*\]/);
  let arr: unknown[] = [];
  try {
    arr = m ? (JSON.parse(m[0]) as unknown[]) : [];
  } catch {
    arr = [];
  }
  return questionCounts.map((n, i) => {
    const o = (arr[i] ?? {}) as { natural?: unknown; rubric?: unknown; unsupported?: unknown };
    const natural =
      typeof o.natural === 'number' && o.natural >= 1 && o.natural <= 5 ? o.natural : null;
    const r = Array.isArray(o.rubric) ? o.rubric.map((x) => x === true) : [];
    // an unanswered question counts as a failure, never as a pass
    return {
      natural,
      unsupported: o.unsupported === true,
      rubric: Array.from({ length: n }, (_, j) => r[j] ?? false),
    };
  });
}
