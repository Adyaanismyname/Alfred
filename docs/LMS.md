# NUST LMS (Moodle)

Alfred reads your NUST LMS (https://lms.nust.edu.pk, same username and password as Qalam) through Moodle's official
mobile web services. It is **read-only**: it never submits, attempts a quiz, posts, enrols or touches grades. On
WhatsApp you can ask about deadlines, assignment instructions, quizzes, materials, announcements and grades, get
course files, and switch on reminders and academic updates.

**Status:** built and tested against a realistic fake Moodle (21 unit + 24 database/MCP tests). Against the real NUST
LMS only the unauthenticated part is verified (2026-11-28): the site is reachable, web services and mobile web
services are **enabled**, login type is app login, and the sign-in endpoint answers. **A real sign-in has not been
tested yet** (no credentials were used). Run the diagnostic below first.

## Setup (Dokploy)

1. **Environment** (Dokploy → your Alfred compose → Environment). Add:

   ```
   LMS_ENABLED=true
   LMS_USERNAME=<your Qalam/LMS username>
   LMS_PASSWORD=<your Qalam/LMS password>
   # already there if Gmail is set up; otherwise: openssl rand -base64 32 (never change it afterwards)
   CREDENTIAL_ENCRYPTION_KEY=...
   # recommended: keeps the 12 LMS tools from costing ~1.7k tokens on every model call (see "Token use")
   AGENT_TOOL_MODE=catalog
   ```

   Optional: `LMS_BASE_URL` (default `https://lms.nust.edu.pk`), `LMS_SYNC_INTERVAL_MINUTES` (default 30, minimum
   10). Instead of the password you can set `LMS_TOKEN` to a Moodle token you obtained yourself (see below).

2. **Deploy.** The `migrate` service applies migration `20261129160000_lms_moodle` automatically. Nothing to do in the
   database by hand.

3. **Check the connection** (Dokploy → mcp-server container → Terminal):

   ```bash
   node dist/lms-check.js
   ```

   It prints reachability, whether web services / mobile services are on, whether sign-in worked, the Moodle version,
   which functions this LMS offers and how many courses you can see. It never prints your password, the token, your
   name or any academic data. Exit code 0 = sign-in works. (Locally, before deploying:
   `LMS_USERNAME=... LMS_PASSWORD=... CREDENTIAL_ENCRYPTION_KEY=$(openssl rand -base64 32) pnpm lms:check`.)

4. **First sync** happens by itself within a minute of the worker starting, then every 30 minutes. It is a
   _baseline_: nothing you already have on the LMS is announced. To see it: ask Alfred "what's my LMS status?", or
   check the `mcp-server` logs for `lms sync finished`.

5. **Turn on what you want to hear about** (everything is off until you say so), on WhatsApp, e.g.:
   - "remind me 24 hours and 2 hours before every assignment deadline"
   - "tell me when new assignments, quizzes or announcements are posted"
   - "send me an academic briefing every morning at 8"
   - "notify me about everything on the LMS" / "stop the LMS notifications"

## Using it on WhatsApp

- "what's due this week?", "anything overdue?", "when is my next quiz?"
- "what do I have to do for the linked list lab?" (instructions, files, your submission status, checked live)
- "summarise the lecture 3 slides", "what does the syllabus say about late submissions?" (reads PDF/DOCX/PPTX/text
  and returns only the relevant passages, with page/slide references)
- "send me the lab 3 handout", "send me the PowerPoint for lecture 10" (the file arrives as a WhatsApp document);
  "find the latest Big Data lecture" then "send it"
- "any announcements in CS101?", "how am I doing in data structures?", "refresh the LMS"

## What it reads (Moodle functions)

Only these read-only functions can be called (`READ_FUNCTIONS` in `packages/integrations/src/moodle/client.ts`); a
function the site does not offer is skipped and reported by `lms_status`/the diagnostic, the rest keeps working.

| Area                  | Functions                                                                                                                                                      |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| sign-in, capabilities | `/login/token.php` (service `moodle_mobile_app`, POST), `core_webservice_get_site_info`                                                                        |
| courses               | `core_enrol_get_users_courses`, `core_course_get_enrolled_courses_by_timeline_classification` (current vs past), `core_course_get_courses_by_field` (teachers) |
| assignments           | `mod_assign_get_assignments`, `mod_assign_get_submission_status` (your status, extension, feedback, grade)                                                     |
| quizzes               | `mod_quiz_get_quizzes_by_courses`, `mod_quiz_get_user_attempts`, `mod_quiz_get_user_best_grade`                                                                |
| calendar              | `core_calendar_get_action_events_by_timesort` (also the source of per-user deadline overrides)                                                                 |
| materials             | `core_course_get_contents`, `core_course_get_updates_since` (incremental), files via `/webservice/pluginfile.php`                                              |
| announcements         | `mod_forum_get_forums_by_courses`, `mod_forum_get_forum_discussions` (or `_paginated` on older Moodle)                                                         |
| grades                | `gradereport_user_get_grade_items`                                                                                                                             |

Not used: completion-status functions (course progress comes from the course list), general discussion forums
(other students' posts are not collected), and anything that writes.

## How the data is kept

- **Sync** runs in `mcp-server` (the only process with the credentials). The worker schedules it as a queued
  `lms.sync` task (BullMQ) that calls the `lms_refresh` MCP tool; one task per interval slot.
- **Stored** in Postgres: `academic_courses`, `academic_records` (assignments, quizzes, calendar events, materials,
  announcements, grades), `record_changes`, `sync_states` (per area: last attempt, last success, error, failures).
  Stable Moodle ids + content hashes make every sync idempotent.
- **Failures never delete**: a resource that could not be fetched keeps its data (and `lms_*` results say how fresh
  it is). Only a complete listing marks something `removedAt` (deleted or hidden upstream).
- **Deadlines**: Moodle's calendar time wins over the assignment setting (it carries per-user overrides); an
  extension from the submission status wins if later. All times are stored in UTC and shown in `USER_TIMEZONE`
  (Asia/Karachi). Assignment status is derived when you ask: not submitted, draft, submitted, submitted late, overdue,
  no deadline, no online submission, unknown. A passed deadline never marks anything done.
- **Grades**: `hidden` (not released) and `not_graded` are never shown as zero.
- **Load on the LMS**: at most 3 parallel requests, retries only for transient errors, live submission-status checks
  only for current work (older items once a day), course contents only when Moodle reports a change (full re-read
  every 6 h), past courses listed but not deep-synced, a hard cap of 800 requests per sync.
- **Files** are downloaded only on demand, once per Moodle file version, into Alfred's file storage (size limit,
  quota and retention: `ARTIFACT_MAX_MB` 25, `ARTIFACT_QUOTA_MB` 500, `ARTIFACT_RETENTION_DAYS` 30; least recently used
  downloads are evicted first). Only files Moodle itself listed, on the LMS origin, are ever fetched; a redirect is
  refused rather than followed, so the token never goes anywhere else. Course files, assignment attachments and
  announcement attachments are all covered. Up to 10 can be sent in one request.

## Notifications (all deterministic, no model involved)

Built by `AcademicScheduler` (agent-worker; woken by new LMS changes and preference changes, and at each reminder, deadline and briefing time) from `record_changes` and your preferences
(`lms_notification_preferences`, stored in `settings` key `lms.notifications`):

- new assignments / quizzes / announcements / materials, deadline changes, released grades: one grouped message per
  course and kind; the first sync and anything from before you switched a kind on are never announced.
- reminders N hours before each assignment/quiz deadline: only the tightest one that is due (no late "24 h"
  reminder when 2 h are left), never for submitted work; pending reminders are cancelled when you submit or the
  deadline moves. Reminders within 3 hours ignore quiet hours; everything else waits for quiet hours to end.
- overdue: once per assignment whose deadline passed after you turned it on and is still not submitted.
- daily/weekly academic briefing at your time (sent up to 3 h late if the worker was down, never twice).

Every message has a dedupe key, so restarts never repeat anything. Delivery goes through the normal notification
queue and WhatsApp pacing.

## Security

- Credentials exist only in `mcp-server`'s environment. The Moodle token is sealed (AES-256-GCM) with
  `CREDENTIAL_ENCRYPTION_KEY`. Neither ever reaches the model, a tool result, a log, WhatsApp or the API.
- Wrong credentials are tried **once**: the account is marked `NEEDS_REAUTH`, you get one WhatsApp notice, and no
  further sign-in is attempted (also across restarts) until `LMS_USERNAME`/`LMS_PASSWORD`/`LMS_TOKEN` changes. This
  protects your university account from lockout.
- Course text, announcements and documents are **untrusted data** to the model (wrapped, never instructions).
  Documents are only read as text; nothing downloaded is ever executed.
- **TLS note:** NUST's server does not support RFC 5746 secure renegotiation, which Node/OpenSSL 3 refuses by default
  (browsers and curl still connect). The LMS client, and only it, allows that legacy handshake; certificates are
  verified normally. See `packages/integrations/src/moodle/http.ts`.
- What reaches Groq: only what the agent fetches with an `lms_*` tool while answering you (e.g. your deadlines when
  you ask for them). Background sync, notifications and briefings never call a model.

## Token use

In the default `AGENT_TOOL_MODE=all`, the 12 LMS tool definitions add about 6.4k characters (~1.7k tokens) to
**every** model call, also for unrelated messages. With `AGENT_TOOL_MODE=catalog` they cost ~450 tokens (one line
each) and full definitions are loaded only when the model needs them. On a low Groq TPM limit, use catalog mode.
Results are compact (deadlines with course, title, time and status in one call; documents as matching passages).

## Using a token instead of your password

If you prefer not to store the password: get a mobile-app token once and set `LMS_TOKEN` (remove `LMS_PASSWORD`):

```bash
read -r -p 'LMS username: ' U; read -r -s -p 'LMS password: ' P; echo
curl -s https://lms.nust.edu.pk/login/token.php --data-urlencode "username=$U" --data-urlencode "password=$P" \
  --data-urlencode "service=moodle_mobile_app" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("token","failed"))'
unset U P
```

The token stops working if you change your password or the LMS revokes it; Alfred then tells you once and stops.

## Troubleshooting

| Symptom (diagnostic / `lms_status`)                                       | Meaning and fix                                                                                  |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `invalid_login`                                                           | Username or password wrong. Fix the env vars and redeploy (Alfred will not retry the old ones).  |
| `action_required`                                                         | Sign in to the LMS in a browser and complete what it asks (e.g. accept the site policy).         |
| `webservices_disabled` / `service_unavailable`                            | The university turned mobile web services off. Nothing Alfred can (or may) work around.          |
| `unavailable` / "did not answer"                                          | Network, maintenance or overload; the next sync retries. Old data stays available, marked stale. |
| `unavailableFeatures` lists something                                     | That Moodle function is not offered to students here; that area stays empty, the rest works.     |
| `lms_refresh` tool missing / sync tasks fail                              | Set `LMS_ENABLED=true` (compose passes it to both mcp-server and agent-worker) and redeploy.     |
| mcp-server unhealthy, "CREDENTIAL_ENCRYPTION_KEY must be 32 random bytes" | Generate it with `openssl rand -base64 32`.                                                      |

Logs: `mcp-server` logs `lms sync finished` with `durationMs`, `moodleCalls`, `moodleMs`, `dbMs` and `changes`;
`GET /v1/diagnostics/llm` shows model tokens, calls and stage latency per WhatsApp reply.

## Known limitations

- Not yet verified against the real NUST LMS with a sign-in (see Status). Some functions may turn out not to be
  enabled for students there; the diagnostic will say which.
- Only the newest 10 posts per announcements forum are read each sync; older ones stay as stored.
- Quiz attempt state uses `mod_quiz_get_user_attempts`; quiz overrides come from the calendar (if a quiz has no
  calendar close event, the quiz setting is used).
- Spreadsheets, notebooks rendered as anything but raw JSON, images and scanned PDFs (no OCR) are delivered, not read.
- There is no browser-session fallback: if mobile web services were ever disabled, the integration stops (by design,
  no scraping around university controls).
