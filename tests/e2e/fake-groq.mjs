// A FAKE Groq-compatible HTTP server for end-to-end tests. It is NOT a model and NOT Groq.
// It lets the real worker container exercise the real groq-sdk over HTTP without an API key.
//   node tests/e2e/fake-groq.mjs            (port FAKE_GROQ_PORT, default 4010)
// Point the worker at it with GROQ_BASE_URL=http://host.docker.internal:4010
//
// Behaviour (deterministic):
//   last message is a tool result  -> plain text answer quoting that result
//   user text mentions "note"      -> tool call demo_send_note
//   user text mentions "remember"  -> tool call memory_propose
//   user text mentions "time"      -> tool call system_get_time
//   user text mentions "slow"      -> wait FAKE_GROQ_SLOW_MS (default 20s) before the first reply
//   otherwise                      -> "Hello from the fake Groq server."
import { createServer } from 'node:http';

const port = Number(process.env.FAKE_GROQ_PORT ?? 4010);
let n = 0;

const completion = (message, finish) => ({
  id: `fake-${++n}`,
  object: 'chat.completion',
  created: Math.floor(Date.now() / 1000),
  model: 'fake-fast',
  choices: [{ index: 0, finish_reason: finish, message }],
  usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
});
const toolCall = (name, args) => ({
  role: 'assistant',
  content: null,
  tool_calls: [
    { id: `call_${n + 1}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ],
});

createServer((req, res) => {
  const send = (code, obj) =>
    res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
  if (req.method === 'GET' && req.url === '/openai/v1/models') {
    return send(200, {
      object: 'list',
      data: ['fake-fast', 'fake-reasoning'].map((id) => ({ id, object: 'model', active: true })),
    });
  }
  if (req.method === 'POST' && req.url === '/openai/v1/chat/completions') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { messages = [], tools = [] } = JSON.parse(body);
      const last = messages.at(-1);
      const user = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      console.log(
        `[fake-groq] ${messages.length} msgs, tools offered: ${tools.map((t) => t.function.name).join(',') || '-'}`,
      );
      // "slow" requests hold the response for FAKE_GROQ_SLOW_MS so a test can kill the worker mid-run.
      const delay =
        /slow/i.test(user) && last?.role !== 'tool'
          ? Number(process.env.FAKE_GROQ_SLOW_MS ?? 20000)
          : 0;
      return setTimeout(() => respond(), delay);
      function respond() {
        if (last?.role === 'tool')
          return send(
            200,
            completion(
              {
                role: 'assistant',
                content: `Done. Tool said: ${String(last.content).slice(0, 80)}`,
              },
              'stop',
            ),
          );
        if (/note/i.test(user))
          return send(
            200,
            completion(
              toolCall('demo_send_note', { recipient: 'prof@uni.edu', text: 'I will be late' }),
              'tool_calls',
            ),
          );
        if (/remember/i.test(user))
          return send(
            200,
            completion(
              toolCall('memory_propose', { kind: 'PREFERENCE', content: 'Likes concise answers' }),
              'tool_calls',
            ),
          );
        if (/time/i.test(user))
          return send(200, completion(toolCall('system_get_time', {}), 'tool_calls'));
        return send(
          200,
          completion({ role: 'assistant', content: 'Hello from the fake Groq server.' }, 'stop'),
        );
      }
    });
    return;
  }
  send(404, { error: { message: `fake-groq: no route ${req.method} ${req.url}` } });
}).listen(port, '0.0.0.0', () => console.log(`[fake-groq] listening on :${port} (THIS IS A FAKE)`));
