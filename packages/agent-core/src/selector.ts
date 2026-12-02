// Choosing which tool definitions the model is offered, before it is asked. A selector only recommends: what a tool
// may do is decided by the permission engine, whatever was or was not offered.
import type { LlmToolDef } from '@alfred/llm-provider';
import { toolTokens } from './catalog.js';

export interface ToolCandidate {
  name: string;
  description: string;
}

/** What a selector may see: the conversation in brief. Never tool results, documents or system prompts. */
export interface SelectionContext {
  /** The message being answered. */
  message: string;
  /** Earlier turns, oldest first, already clipped. */
  recent: Array<{ role: 'user' | 'assistant'; text: string }>;
  /** Names of tools the conversation used lately. */
  recentTools: string[];
}

export interface ToolSelection {
  /** Relevance from 0 to 1 for every candidate. Not assumed to be calibrated. */
  scores: Record<string, number>;
  model: string;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  /** What the service said about billing, when it says anything. */
  costUsd?: number;
  billingSource?: string;
}

/** The selector must not be asked again until the owner has looked: it showed a sign of not being free. */
export class SelectorSwitchedOff extends Error {
  override readonly name = 'SelectorSwitchedOff';
}

/** A failure is thrown; the caller carries on without a selection. */
export interface ToolSelector {
  selectTools(
    context: SelectionContext,
    candidates: ToolCandidate[],
    signal?: AbortSignal,
  ): Promise<ToolSelection>;
}

export interface SelectionPolicy {
  /** Lowest score that counts as relevant. */
  threshold: number;
  /** What the chosen definitions may cost in total (about four characters to a token). */
  budgetTokens: number;
  maxTools: number;
}

/**
 * The most relevant definitions that fit: best first, skipping (not stopping at) one too big for what is left. Nothing
 * is added to reach a minimum, so "no tool" is an ordinary answer.
 */
export function pickTools(
  scores: Record<string, number>,
  defs: ReadonlyMap<string, LlmToolDef>,
  policy: SelectionPolicy,
): string[] {
  const out: string[] = [];
  let used = 0;
  const ranked = Object.entries(scores)
    .filter(([name, s]) => defs.has(name) && s >= policy.threshold)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [name] of ranked) {
    if (out.length >= policy.maxTools) break;
    const cost = toolTokens(defs.get(name)!);
    if (used + cost > policy.budgetTokens) continue;
    used += cost;
    out.push(name);
  }
  return out;
}

export const FIND_TOOLS = 'find_tools';
const FOUND_LIMIT = 5;

/** Takes the place of the catalog: the model describes what it needs instead of naming it. */
export function findToolsDef(areas: string[]): LlmToolDef {
  return {
    name: FIND_TOOLS,
    description: `Get more functions when the ones provided cannot do something: describe the capability in plain words, naming the service. The best matches are then provided to you. Areas: ${areas.join(', ')}.`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: { query: { type: 'string', minLength: 3, maxLength: 200 } },
    },
  };
}

/** The first part of each tool name, so a new integration shows up without being listed anywhere. */
export const toolAreas = (names: Iterable<string>) =>
  [...new Set([...names].map((n) => n.split('_')[0]!))].sort();

export const SELECTED_TOOLS_PROMPT = [
  'TOOLS',
  'Only call functions whose definitions are provided in the current request; some were picked for this message and more can be added.',
  "If you need something they cannot do, whether about the owner's data or acting for them, call find_tools before saying you cannot. Then call what it provides normally, without asking the owner. Where an action needs their approval, calling its tool is what asks them.",
  'Use tools when they are useful or necessary. Simple conversation, general knowledge and straightforward reasoning need no tool calls.',
].join('\n');

const STOP = new Set(
  'a an and any are as at be by can do for from get how i in is it me my of on or one so that the their them this to up use what which with you your'.split(
    ' ',
  ),
);
const words = (s: string) =>
  (s.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter((w) => w.length > 1 && !STOP.has(w))
    // plurals only: "emails" finds "email", without a stemmer
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));

/**
 * Local full-text ranking (BM25) over each definition's name, description and parameter names. It answers the
 * model's own query; it never reads the owner's message or routes anything by itself.
 */
export function searchTools(
  query: string,
  defs: Iterable<LlmToolDef>,
  limit = FOUND_LIMIT,
): string[] {
  const docs = [...defs].map((d) => {
    const params = Object.keys(
      (d.parameters as { properties?: Record<string, unknown> }).properties ?? {},
    );
    // the name says most about what a tool is for, so it counts three times
    const name = d.name.replace(/_/g, ' ');
    return {
      name: d.name,
      terms: words(`${name} ${name} ${name} ${d.description} ${params.join(' ')}`),
    };
  });
  const average = docs.reduce((n, d) => n + d.terms.length, 0) / (docs.length || 1);
  const q = [...new Set(words(query))];
  const idf = new Map(
    q.map((w) => {
      const n = docs.filter((d) => d.terms.includes(w)).length;
      return [w, Math.log(1 + (docs.length - n + 0.5) / (n + 0.5))];
    }),
  );
  return docs
    .map((d) => {
      let score = 0;
      for (const w of q) {
        const f = d.terms.filter((t) => t === w).length;
        if (f)
          score += (idf.get(w)! * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * d.terms.length) / average));
      }
      return { name: d.name, score };
    })
    .filter((d) => d.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((d) => d.name);
}

const SECRET =
  /\b(?:gh[pousr]_|github_pat_|sk-|xox[abp]-)[A-Za-z0-9_-]{8,}|\bBearer\s+\S{8,}|\b[A-Za-z0-9_-]{32,}\b/g;
const brief = (s: string, n: number) => {
  const t = s.replace(SECRET, '[secret]').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/**
 * The conversation as a selector sees it: the message being answered, a few clipped earlier turns so "send it" can be
 * understood, and which tools were just used. Long and secret-shaped text is cut: it leaves this system.
 */
export function selectionContext(
  history: Array<{ role: string; content?: string | null }>,
  recentTools: string[] = [],
): SelectionContext | undefined {
  const turns = history.flatMap((m) =>
    (m.role === 'user' || m.role === 'assistant') && m.content
      ? [{ role: m.role as 'user' | 'assistant', text: m.content }]
      : [],
  );
  // several messages sent in a row are one request
  let from = turns.length;
  while (from > 0 && turns[from - 1]!.role === 'user') from--;
  if (from === turns.length) return undefined;
  return {
    message: brief(
      turns
        .slice(from)
        .map((t) => t.text)
        .join('\n'),
      800,
    ),
    recent: turns
      .slice(Math.max(0, from - 4), from)
      .map((t) => ({ role: t.role, text: brief(t.text, 200) })),
    recentTools: recentTools.slice(0, 8),
  };
}
