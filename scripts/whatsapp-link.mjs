#!/usr/bin/env node
/* global fetch */
// Shows the WhatsApp linking QR code in your terminal. Run it from your laptop (or over SSH on the VPS):
//   ALFRED_URL=https://your-alfred-domain ALFRED_TOKEN=<API_OWNER_TOKEN> pnpm whatsapp:link
// Then on the phone: WhatsApp > Settings > Linked devices > Link a device, and scan.
// The QR code is served only to the owner token and is never stored in logs.
const base = (process.env.ALFRED_URL ?? '').replace(/\/$/, '');
const token = process.env.ALFRED_TOKEN ?? '';
if (!base || !token) {
  console.error('Set ALFRED_URL and ALFRED_TOKEN (your API_OWNER_TOKEN).');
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
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { state, qr: payload } = await res.json();
    if (state === 'ready') {
      console.log('\nLinked: WhatsApp is connected.');
      process.exit(0);
    }
    if (state === 'qr' && payload && payload !== last) {
      last = payload;
      console.clear();
      console.log(
        'Scan with WhatsApp > Linked devices > Link a device (the code refreshes every ~20s):\n',
      );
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
