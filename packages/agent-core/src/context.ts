import type { LlmMessage } from '@alfred/llm-provider';

export function messageSize(m: LlmMessage): number {
  let n = (m.content ?? '').length;
  if (m.role === 'assistant')
    for (const c of m.toolCalls ?? []) n += c.name.length + c.arguments.length;
  return n;
}

export const totalSize = (ms: LlmMessage[]) => ms.reduce((a, m) => a + messageSize(m), 0);

export const ELIDED = JSON.stringify({
  elided: true,
  note: 'older tool result removed to fit the context budget',
});

/**
 * Budget the context by eliding the oldest tool results (in place). Returns false if the
 * budget cannot be met this way. Conversation summarization arrives with memory (M2); until
 * then we fail closed rather than silently dropping user/assistant turns.
 */
export function compactToBudget(messages: LlmMessage[], maxChars: number): boolean {
  let size = totalSize(messages);
  if (size <= maxChars) return true;
  // Never elide results that follow the final assistant message: the model hasn't seen them yet.
  const lastAssistant = messages.map((m) => m.role).lastIndexOf('assistant');
  for (let i = 0; i < lastAssistant && size > maxChars; i++) {
    const m = messages[i]!;
    if (m.role === 'tool' && m.content !== ELIDED) {
      size -= m.content.length - ELIDED.length;
      messages[i] = { ...m, content: ELIDED };
    }
  }
  return size <= maxChars;
}
