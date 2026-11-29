# WhatsApp: the only daily interface

Alfred has no web dashboard, no frontend and no mobile app. You talk to it on WhatsApp, like a human assistant, and it
messages you first when something matters. Administration is SSH plus a private, token-protected maintenance API.

**Read the risk section before enabling this.** WhatsApp is off by default and refuses to start until you say, in
writing, that you accept it.

## 1. Risk: every way of doing this is unofficial

Meta's sanctioned route for automation is the WhatsApp Business Platform (Cloud API): a business account, a dedicated
number and message templates. It cannot be used as "my own number, my own chats". Everything that lets software act as
_your_ personal WhatsApp account works by pretending to be a linked device (like WhatsApp Web). That includes both
options below.

- **Account risk.** WhatsApp can restrict or ban a number that uses an unofficial client. I have no measured ban rate and
  will not invent one; treat the risk as real and the consequence (losing the number's WhatsApp account) as
  unrecoverable. **Use a dedicated number (a cheap eSIM or spare SIM), not your main number.** Alfred only needs a
  number it can message you from; your main account then never touches an unofficial client.
- **It can break without notice.** These libraries follow a protocol they do not control. A WhatsApp update can stop
  them until a new release. Alfred keeps working (queues fill, alerts fire), but you cannot message it until it is fixed.
- **Linked devices expire.** WhatsApp logs a linked device out if the primary phone stays offline for roughly two weeks.
  Your phone and laptop may be off for days; the VPS keeps running. Open WhatsApp on the phone at least every week or two.
- **Where it can hurt you least.** Alfred only ever sends messages to _you_ (the outbox has no other recipient), never to
  groups or new numbers, paces sends (1 to 1.5 s between two messages, at most 20 a minute) and shows "typing". That is
  ordinary human-assistant behaviour and avoids the patterns abuse systems look for. It does not make the risk zero.

### Choosing a provider

|                        | **WAHA + GOWS engine** (recommended)                                                                               | **Baileys** (opt-in)                                                                                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What it is             | A separate container running a Go WhatsApp client (no browser). Alfred talks to it over a private HTTP API.        | A Node library imported into Alfred's own gateway process.                                                                                                                                                                 |
| Isolation              | The WhatsApp client is a different process and container from Alfred. A crash or exploit there is contained.       | Runs inside the gateway process (still a separate container from the agent).                                                                                                                                               |
| Session at rest        | WAHA's `wahasessions` volume (files, **not** encrypted by Alfred: use disk encryption and treat backups as secret) | AES-256-GCM sealed in Postgres, with per-row authentication (`CREDENTIAL_ENCRYPTION_KEY`).                                                                                                                                 |
| Supply chain           | A pinned Docker image from the WAHA project. Pin a version or digest.                                              | Not installed by default. npm `latest` is a **release candidate** (`7.0.0-rc14`; the `legacy` tag is `6.7.24`). It pulls many dependencies, including `whatsapp-rust-bridge` and `libsignal`, and has a preinstall script. |
| Webhook / API security | HMAC-SHA512 signed webhooks (constant-time check, unsigned refused), API key, dashboard and Swagger disabled.      | No network surface.                                                                                                                                                                                                        |
| Verified here          | Adapter tested against a fake WAHA HTTP layer (webhook signing, payload mapping, send, session keep-alive).        | Session storage tested with a stand-in library. **Never run against real WhatsApp servers.**                                                                                                                               |

**Verdict on Baileys.** The brief says to retain it "if it works reliably". I cannot show that: I have no WhatsApp
account to link, so it has never connected. It is kept as an optional adapter, not removed, but I would not choose it
first: its only stable tag is old, the current one is a release candidate with a heavy dependency tree, and malicious
Baileys forks have been published to npm (for example **`lotusbail`, a backdoored fork with ~56,000 downloads that
silently linked an attacker's device to the victim's account and kept access after uninstalling**, and
`@dappaoffc/baileys-mod`). If you opt in: install **only** `@whiskeysockets/baileys`, pinned to an exact version you
have looked at, never a "mod", "plus" or similarly named fork, and afterwards open WhatsApp > Linked devices and check that
only devices you recognise are listed.

## 2. What you can do

| Capability                                   | State                                                                                                                                                                                                                                                                                               |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Natural text, no slash commands              | ✅ tested: everything you write reaches the agent as a request, except a bare yes/no answering an approval                                                                                                                                                                                          |
| Several quick messages become one request    | ✅ durable buffer in Postgres (survives restarts); off by default; set `WHATSAPP_QUIET_MS` to act only after that much silence (at most 20 s after the first message)                                                                                                                               |
| Quoted messages                              | ✅ if you reply to something Alfred sent, it is given exactly what it said; otherwise the quoted text WhatsApp provides                                                                                                                                                                             |
| Voice notes in                               | ✅ transcribed with Groq speech-to-text (`GROQ_STT_MODEL`), flagged to the agent as a transcript, stored. Not tested against real Groq audio                                                                                                                                                        |
| Voice replies out (optional)                 | 🟡 `WHATSAPP_VOICE_REPLIES=when_voice` or `always`, via Groq text-to-speech (`GROQ_TTS_MODEL`, `GROQ_TTS_VOICE`). Sent as an audio file (WAV), not a push-to-talk voice note; short replies only (600 characters); falls back to text on any failure                                                |
| Images in                                    | ✅ stored; described by a Groq vision model if `GROQ_VISION_MODEL` is set (otherwise the agent is told it cannot see it). Description is untrusted data                                                                                                                                             |
| PDFs and text-like documents in              | ✅ text extracted (PDF, txt, md, csv, json, xml, yaml, html, ics, eml); first 12,000 characters go to the agent, the rest via `attachment_read`. Not supported: Word/Excel/scanned PDFs (stored, not read)                                                                                          |
| Reports and files out                        | ✅ the agent writes a file (`artifact_create`: md, txt, csv, json, html, ics) and sends it (`artifact_send`); no PDF generation                                                                                                                                                                     |
| Documents from Gmail and the LMS out         | 🟡 the real file (PDF, DOCX, PPTX, XLSX, TXT, ZIP, ...) as a WhatsApp document with its name and an optional caption, up to 10 per request (`artifact_send`, `lms_send_document`). Sent base64 over the private `wa` network to WAHA's `/api/sendFile`: no public URL. Tested with a fake WAHA only |
| Delivery receipts                            | 🟡 "sent" (WhatsApp accepted it) and "delivered"/"read" (the phone confirmed it, WAHA `message.ack`) are stored apart; a file that fails for good, or that WhatsApp reports undelivered, gets a message in the chat. Baileys: no receipts                                                           |
| Persistent history and memory                | ✅ conversation history, rolling summary, confirmed memories (unchanged from Milestone 2)                                                                                                                                                                                                           |
| Proactive notifications                      | ✅ any `Notification` row (follow-ups now; important email later) is delivered through the same durable outbox, respecting quiet hours                                                                                                                                                              |
| Scheduled briefings                          | ✅ "brief me every weekday at 8": fixed morning/evening/weekly templates run by the scheduler. A briefing is only as good as the tools behind it: until Gmail/Calendar/LMS exist (Milestone 4) it reports your responsibilities and says which sources it could not reach                           |
| Background tasks and completion messages     | ✅ a run's answer, failure or approval request reaches you without you asking; exactly once per run                                                                                                                                                                                                 |
| Approve/reject in plain language             | ✅ see 3.3                                                                                                                                                                                                                                                                                          |
| Remembers responsibilities and follows up    | ✅ `responsibility_add`; code (not the model) schedules reminders: a day before, two hours before, at the time, then 4 h / 1 d / 2 d / 3 d / 7 d while overdue, then stops                                                                                                                          |
| Persistent login, automatic reconnection     | ✅ WAHA keeps the session; the adapter restarts a failed session, recreates a missing one, and reports a logged-out link. Baileys: sealed store + backoff reconnect (untested live)                                                                                                                 |
| Owner-only, deduplication, reliable delivery | ✅ see 3                                                                                                                                                                                                                                                                                            |

### Messaging other people

By default Alfred only ever messages **you**. To let it message someone else ("tell Ali I'll be late"), set
`WHATSAPP_ALLOW_THIRD_PARTY=true`. Then:

- every such message needs your explicit yes, shown the exact number and text, and an approval cannot be reused for a
  different recipient or wording;
- it needs the person's full phone number (from a saved contact or from you; Alfred must not guess one);
- at most `WHATSAPP_THIRD_PARTY_DAILY_LIMIT` (default 10) a day, and only while WhatsApp is connected;
- afterwards it is verified: "sent" means WhatsApp accepted it, not that the person read it;
- **their replies are ignored** (only you can talk to Alfred). Alfred will not tell you when they answer.

This is the riskiest thing the integration does: messaging people who have not written to you first is what
WhatsApp's abuse systems look for, so keep it occasional and use the dedicated number.

## 3. How it is made safe

### 3.1 Owner-only

`authorize()` (`packages/whatsapp/src/identity.ts`) is the single gate and runs before anything is stored, transcribed or
shown to a model. A message is processed only if all of these hold:

- the chat is one of your identities in `WHATSAPP_OWNER` (phone numbers and/or LIDs, canonicalised: device suffixes,
  `@c.us` vs `@s.whatsapp.net` and formatting do not matter; a hidden `@lid` id is resolved to your number);
- it is not a group, broadcast, status or newsletter message;
- it was not sent through the API or by Alfred itself (so Alfred cannot talk to itself);
- it is not from "me", except in your own self-chat when `WHATSAPP_SELF_CHAT=true`;
- it is recent (default 30 minutes), so a backlog replayed after an outage cannot trigger old commands.

Everyone else is dropped **silently**: no reply (a reply would confirm a live bot), no storage, no log of the content.
If your own messages are ignored (for example a new LID), set `WHATSAPP_DISCOVERY=true`, send one message, read the
`DISCOVERY` line in the gateway log, add that id to `WHATSAPP_OWNER`, and turn discovery off again.

### 3.2 Deduplication and delivery

- Inbound: the provider message id is the primary key of `channel_messages`; redelivery is a no-op, and the run is
  created with idempotency key `wa:<id>`. A message stuck half-processed is failed loudly and you are told to resend.
  Nothing you send is dropped silently.
- Outbound: nothing is sent inline. Messages go to a durable queue (`channel_outbound`) with a deterministic key per
  fact, are sent in order, and wait while the link is down. A failed send backs off and is retried; after eight attempts it
  is given up on **and an out-of-band alert is raised**. Delivery is at-least-once: a crash between WhatsApp accepting a
  message and us recording it can send it twice. That is the deliberate trade against losing it.

### 3.3 Approvals in plain language

When a consequential action is proposed, you are sent what will happen, built from the exact arguments (not the model's
paraphrase): the tool, account, recipient, subject and so on, and when the request expires. Then:

- "yes", "go ahead", "do it", "ok send it", "👍" approve; "no", "don't send it", "cancel", "👎" reject;
- "yes to all", "no 2", "approve the second one", or replying to the specific request, choose which when several wait;
- **only a message made entirely of agreement or refusal counts.** "Yes, but change the subject", "I think so" or
  anything unrecognised is an ordinary message and the request stays pending. Matching is deterministic code, never a
  language model: a misread must fail closed;
- a bare "yes" only answers a request that was actually shown to you, and with several pending Alfred asks which one;
- an approval is bound to the exact action (HMAC grant, single use, expiring), unchanged from Milestone 2;
- by default a **voice note cannot approve** (speech recognition errors must not authorise things); it can reject. Set
  `WHATSAPP_ALLOW_VOICE_APPROVAL=true` to allow it.

### 3.4 Everything that arrives is untrusted data

Voice transcripts, image descriptions, document text and quoted text are labelled as data in the agent's input and the
system prompt forbids obeying instructions inside them. They cannot change permissions; every external action still
needs a signed approval. Briefing text is fixed in code, so a prompt injection cannot plant a standing instruction.
Media is fetched only from WAHA's own file store (any other URL in a webhook is refused), capped at 16 MB.

## 4. Setup

### WAHA with GOWS (recommended)

1. Put these in `.env` (Dokploy: the Environment tab):
   ```
   COMPOSE_PROFILES=whatsapp,waha
   WHATSAPP_PROVIDER=waha
   WHATSAPP_ACCEPT_UNOFFICIAL_RISK=yes
   WHATSAPP_OWNER=+923001234567          # YOUR number (the one that will message Alfred)
   WAHA_API_KEY=<openssl rand -hex 32>
   WHATSAPP_HOOK_HMAC_KEY=<openssl rand -hex 32>
   GROQ_STT_MODEL=<a Groq speech-to-text model>   # optional: voice notes
   ```
   Redeploy. Only the agent worker, gateway and WAHA have internet access; WAHA is on a private network with the gateway,
   and is reachable from the host only on `127.0.0.1:3301`.
2. Link the number that Alfred will run on (the dedicated one): from your laptop
   `pnpm whatsapp:link` (it asks for your `API_OWNER_TOKEN`; put your Alfred URL in a git-ignored file named `.alfred-url`, or set `ALFRED_URL`), then on that phone:
   WhatsApp > Settings > Linked devices > Link a device, and scan the QR code shown in your terminal. (Or tunnel to WAHA:
   `ssh -L 3301:127.0.0.1:3301 you@vps`.)
3. From your own phone, message the dedicated number. If you run Alfred on your own number instead, set
   `WHATSAPP_SELF_CHAT=true` and `WAHA_HOOK_EVENTS=message,message.any,session.status`, and use "message yourself".

### Baileys (only if you decide to)

1. `pnpm --filter @alfred/whatsapp add --save-exact @whiskeysockets/baileys@<exact version you reviewed>` and commit the
   lockfile. 2. `WHATSAPP_PROVIDER=baileys`, `WHATSAPP_ACCEPT_UNOFFICIAL_RISK=yes`, `CREDENTIAL_ENCRYPTION_KEY=$(openssl rand -base64 32)`,
   `COMPOSE_PROFILES=whatsapp`. 3. Link with `pnpm whatsapp:link`. Losing `CREDENTIAL_ENCRYPTION_KEY` means linking again.

## 5. Operating it (SSH and the private API)

All endpoints need `Authorization: Bearer $API_OWNER_TOKEN` and are rate limited.

| Need                        | Command                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------ |
| Is it healthy?              | `GET /v1/channels/whatsapp` (link state, queue depths, last message in/out; never the QR)  |
| Link or re-link             | `pnpm whatsapp:link` (uses `GET /v1/channels/whatsapp/qr`)                                 |
| Test delivery               | `POST /v1/channels/whatsapp/test`                                                          |
| Unstick a failed message    | `GET /v1/channels/whatsapp/outbox?status=FAILED`, then `POST .../outbox/:id/retry`         |
| Answer an approval from SSH | `GET /v1/approvals`, `POST /v1/approvals/:id/approve` (works even if WhatsApp is down)     |
| Logs                        | `docker compose logs -f whatsapp-gateway waha agent-worker`                                |
| Backups                     | `infrastructure/deployment/backup.sh` for Postgres; also back up the `wahasessions` volume |

**If WhatsApp itself breaks you cannot be told on WhatsApp.** Set `ALERT_WEBHOOK_URL` (for example a private
`https://ntfy.sh/<long-random-topic>`): Alfred posts there when the link is down for five minutes, when it is logged out,
when a message could not be delivered after repeated tries, and when it recovers.

## 6. Not verified, and known limits

- **Nothing here has run against a real WhatsApp account, real WAHA or real Groq audio/vision.** The suite proves
  Alfred's own logic. Your first real session is the real test; expect to fix small provider-specific details.
- WAHA details taken from its documentation but not exercised: the shape of send responses (the adapter accepts several),
  the LID-to-phone lookup path, `startTyping`/`stopTyping`/`sendSeen` request bodies (best-effort, failures ignored), and
  whether every feature used (voice conversion, files) is available in WAHA's free "core" edition. I did not read WAHA's
  Plus-edition page. If something is Plus-only it will fail visibly and the adapter falls back to plain files or text.
- `sendVoice` with `convert: true` needs ffmpeg inside WAHA; otherwise voice replies arrive as an audio file or text.
- Messages are split at 3,000 characters. WhatsApp formatting is limited to `*bold*`/`_italic_`.
- Delivery is at-least-once (see 3.2). Edits and deletions of messages you made are not tracked.
- One owner chat at a time; group chats are ignored by design.
- Word/Excel files and scanned PDFs are stored but not read. Videos and stickers are refused with a message.
- Sending files needs WAHA 2026.6.1 or newer (it was a Plus-only feature before); the compose file pins
  `devlikeapro/waha:gows-2026.10.1`. WAHA documents no request size limit for `/api/sendFile`; a 25 MB file is about
  34 MB of JSON. Not tried against a real WAHA.
- The id in a `message.ack` webhook is assumed to match (or end with) the id `/api/sendFile` returned; if WAHA's two
  forms differ, receipts are not recorded and sends still show as "sent".
- Speech-to-text is only as good as the model: Alfred is told to confirm doubtful names, numbers and dates.
