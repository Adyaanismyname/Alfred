#!/usr/bin/env node
/* global fetch */
// Shows the WhatsApp linking QR code in your terminal.
//   pnpm whatsapp:link
// It asks for your API_OWNER_TOKEN (typed hidden, never stored or logged). The Alfred URL comes from, in order:
//   $ALFRED_URL, then the first line of the git-ignored file ./.alfred-url
// On the phone: WhatsApp > Linked devices > Link a device, then scan the code. It refreshes about every 20 seconds.
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const fromFile = existsSync('.alfred-url')
  ? readFileSync('.alfred-url', 'utf8').split('\n')[0].trim()
  : '';
const base = (process.env.ALFRED_URL || fromFile).replace(/\/$/, '');
if (!/^https?:\/\//.test(base)) {
  console.error(
    'No Alfred URL. Put it in a file named .alfred-url (git-ignored) or set ALFRED_URL.',
  );
  process.exit(1);
}

/** Read a line without echoing it when attached to a terminal. */
function askHidden(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    if (!process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin });
      rl.once('line', (l) => {
        rl.close();
        resolve(l.trim());
      });
      return;
    }
    let token = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n' || c === '\u0004') {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(token.trim());
        }
        if (c === '\u0003') process.exit(130); // Ctrl-C
        if (c === '\u007f' || c === '\b') token = token.slice(0, -1);
        else token += c;
      }
    };
    process.stdin.on('data', onData);
  });
}

const token = process.env.ALFRED_TOKEN || (await askHidden(`Alfred API owner token for ${base}: `));
if (!token) {
  console.error('No token given.');
  process.exit(1);
}
const { default: qr } = await import('qrcode-terminal');

let last = '';
const started = Date.now();
for (;;) {
  try {
    const res = await fetch(`${base}/v1/channels/whatsapp/qr`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      console.error('Alfred rejected that token (HTTP 401).');
      process.exit(1);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { state, qr: payload } = await res.json();
    if (state === 'ready') {
      console.log('\nLinked: WhatsApp is connected.');
      process.exit(0);
    }
    if (state === 'qr' && payload && payload !== last) {
      last = payload;
      console.clear();
      console.log('Scan with WhatsApp > Linked devices > Link a device (refreshes every ~20s):\n');
      qr.generate(payload, { small: true });
    } else if (state !== 'qr' && state !== last) {
      last = state;
      console.log(`state: ${state} (waiting for a QR code...)`);
    }
  } catch (e) {
    console.error(`cannot reach Alfred: ${e.message}`);
  }
  if (Date.now() - started > 10 * 60_000) {
    console.error('Timed out after 10 minutes.');
    process.exit(2);
  }
  await new Promise((r) => setTimeout(r, 2000));
}
