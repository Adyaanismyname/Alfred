# Security

Scope: single-user, self-hosted. There is no registration, no roles, no public admin surface.

## Implemented in Milestone 1 (and tested)

| Control                                                                                  | Where                                         | Test                                             |
| ---------------------------------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------ |
| Owner-only API (constant-time bearer compare)                                            | `apps/api/src/auth.guard.ts`                  | `api.test.ts`                                    |
| Rate limiting (app 120/min; nginx 20 r/s per IP)                                         | `app.module.ts`, `nginx.conf`                 | – (configuration)                                |
| MCP server: bearer auth, Host-header allowlist, private network only                     | `apps/mcp-server/src/server.ts`               | `mcp-agent.test.ts`                              |
| Policy manifest in code; unlisted tools invisible and unregistrable                      | `permissions/manifest.ts`, `define-tool.ts`   | `agent.test.ts`, `api.test.ts`                   |
| Deterministic permission engine before every tool call                                   | `permissions/engine.ts`, `agent-core/loop.ts` | `permissions.test.ts`, `agent.test.ts`           |
| Approvals bound to tool + account + exact args, expiring, HMAC-signed                    | `permissions/approvals.ts`                    | `permissions.test.ts`                            |
| Single-use approvals, enforced **by the MCP server independently**                       | `define-tool.ts`                              | `mcp-agent.test.ts` (forged/mismatched/replayed) |
| Tool results treated as untrusted data (wrapped, size-capped)                            | `agent-core/loop.ts`                          | `agent.test.ts` (injection scenario)             |
| Side effects never auto-retried; unknown outcome surfaced                                | `agent-core/loop.ts`                          | `agent.test.ts`                                  |
| Log redaction (tokens, cookies, bodies)                                                  | `observability`                               | see status file                                  |
| Readiness endpoint never leaks connection details                                        | `health.controller.ts`                        | `api.test.ts`                                    |
| No install scripts except an allowlist; telemetry script denied                          | `pnpm-workspace.yaml`                         | –                                                |
| Containers: non-root, read-only rootfs, caps dropped, no-new-privileges, resource limits | `docker-compose.yml`                          | verified by `docker compose` run                 |
| Postgres/Redis/MCP on an `internal` network with no internet and no host route           | `docker-compose.yml`                          | verified                                         |

## Prompt injection: what is and is not guaranteed

The model can be fooled; the system is designed so that being fooled is not enough.
A fooled model can _ask_ for `demo_send_note` (or later, `gmail_send_draft`), but:

1. the permission engine returns `needs_approval` (code, not model);
2. a grant is only valid for the exact arguments you approved;
3. the MCP server re-verifies signature, expiry, binding and single use.

What is **not** prevented by code: the model being persuaded to put private data from earlier
context into the arguments of a call that you then approve, or into a final answer. Review
approval payloads; they are shown in full.

## What leaves the machine

| Recipient                                                              | Data                                                                                                                                | When                   |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| Groq                                                                   | system prompt, conversation context (history/summaries), tool schemas, tool results the loop feeds back (size-capped), user message | every LLM call         |
| WhatsApp                                                               | your messages, voice notes, images, documents and Alfred's replies, through WAHA or Baileys (unofficial; see WHATSAPP.md)           | always                 |
| Groq (voice, images)                                                   | voice notes (audio) for transcription, images for description, text to speak; only when you send them / enable voice replies        | when used              |
| Cloudflare Workers AI (only with `CLOUDFLARE_ALLOW_PRIVATE_DATA=true`) | the same as the Groq LLM row                                                                                                        | calls Groq cannot take |
| Anthropic (coding-runner, docs/CODING.md)                              | your coding instructions, repository contents and command output Claude reads                                                       | coding tasks only      |
| Google (Gmail)                                                         | OAuth/auth requests; Gmail API calls the tools make                                                                                 | when used              |
| NUST LMS (Moodle)                                                      | your LMS username/password (once, to `/login/token.php`) or token; read-only web-service calls; nothing about you is uploaded       | sync + LMS tools       |

Nothing is sent to a second LLM provider unless you configure one. No provider is ever chosen as a
silent fallback. Tool results containing email bodies etc. are only included in LLM context when
the agent fetched them for the current task.

## Known limits / residual risks (honest list)

- Grant nonces are durable (Postgres `consumed_nonces`), shared by every process, and also mirrored by the
  approval's `CONSUMED` state; replay after a restart is refused (tested).
- Approval grants are HMAC with a secret shared by backend and MCP server. Anyone with that
  secret can mint grants. Keep `.env` mode 600; treat the VPS as the trust root.
- The agent does not validate tool arguments against JSON Schema itself; the MCP server does.
- The coding runner (docs/CODING.md) is an unprivileged, read-only container with no Docker socket and an
  allowlisted environment. Ordinary containers are **not** a VM-grade boundary, and its egress is **not** filtered.
  Claude can read its own Claude credential and the optional read-only GitHub token. The write token stays in
  mcp-server. The browser sandbox (M8) is not built.
- nginx rate limiting is per IP; behind a CDN you must configure real-IP handling.
- TLS issuance script (`issue-cert.sh`) is written but **not run against a real domain**.

- The memory credential filter is a regex heuristic; it will not catch everything. Review `/v1/memories`.
- Tool results (emails, memory text) are wrapped as untrusted and cannot change policy, but a persuaded
  model can still _request_ an action; it then needs your approval, which shows the exact arguments.
- `RECONCILIATION_REQUIRED` depends on you checking the real system (e.g. the Sent folder).
- The worker container has internet egress (to reach Groq) and holds the Groq key and approval secret; a
  compromise of it is the highest-value target. It does not hold OAuth tokens.
- Gmail OAuth tokens are sealed in Postgres; only `mcp-server` has `CREDENTIAL_ENCRYPTION_KEY`, and it now has egress
  (to Google). It cannot send an email without an approval grant bound to the draft's content hash.
- LMS: the password lives in the environment of `mcp-server` only; the Moodle token is sealed like the OAuth tokens.
  The Moodle client can call only an allowlist of read-only functions and download only files Moodle itself listed on
  the configured origin. NUST's server lacks RFC 5746 secure renegotiation, so the LMS client (only) allows that
  legacy TLS handshake; certificates are still verified. Academic data the agent fetches with an `lms_*` tool goes to
  Groq like any other tool result; the background sync, notifications, reminders and briefing never involve a model.

## Reporting / rotating

Rotate any secret by editing `.env` and `docker compose up -d`. Rotating
`APPROVAL_SIGNING_SECRET` invalidates all outstanding approvals (desired).
