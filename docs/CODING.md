# Coding tasks: Claude Code as Alfred's coding agent

Alfred can hand software work to Claude Code and stay available while it runs. On WhatsApp you can say:

- "ask Claude why the latest CI run on me/alfred failed"
- "get Claude to add rate limiting to the login endpoint in me/alfred"
- "have Claude review the auth module"
- "what is Claude working on?" / "show me what it changed"
- "tell it to use Redis instead" / "stop that" / "continue"
- "open a PR for it"
- "write me a short report on X and send it" (no repository: a document, a script, research; the finished file comes
  to this chat)
- "send me the PDF" (after any task)

Alfred orchestrates: it starts the task, passes your words along, relays results and asks before anything leaves
the sandbox. Claude Code does the engineering in its own checkout.

**Status:** built and tested with a scripted stand-in for Claude Code (real git, real Postgres, Redis, MCP and HTTP)
and a fake GitHub API. **Not yet run with a real Claude credential, a real GitHub token or a real Alfred model.** The
real SDK and linux-arm64 Claude Code binary were run in a hardened arm64 container without a credential (see
"Verified"); the full `coding-runtime` image build was not completed here.

## How it works

```
WhatsApp ─► agent-worker (Alfred's model) ─► mcp-server: coding_start ─► coding_tasks row + Task(coding.run) + outbox
                                                                                       │ (own BullMQ queue, 1 slot)
agent-worker coding slot ─► POST /v1/turn (NDJSON stream) ─► coding-runner ─► Agent SDK ─► Claude Code (native binary)
        │  session id, progress, result, diff              │  git worktree per task, auto-commit, diff vs base
        ▼                                                   ▼
coding_tasks (state, usage, report, diff) ── Notification ──► WhatsApp: "Claude finished: …"
"open a PR" ─► coding_create_pr (your approval) ─► mcp-server ─► GitHub REST (blobs, tree, commit, ref, pull)
```

**The tools.** Eight tools, about 230 catalog tokens in total. In `AGENT_TOOL_MODE=catalog` they are loaded only when
needed, and the conversation tool cache keeps them for follow-ups.

| Tool                 | What it does                                                                                                                                                                                                                      | Policy                |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `coding_start`       | Starts a task on a repository you name (optional base branch), or on none: omit `repo` and Claude works in an empty scratch directory. `sendFiles` asks for the finished files on WhatsApp. It returns at once with the `taskId`. | internal              |
| `coding_status`      | With no id: recent tasks and the repos Claude can work on (`repoQuery` finds one by name). With an id: progress, Claude's report with test results checked, changed files, finished `files`, cost, PR and `headSha`.              | read                  |
| `coding_send_files`  | Sends finished files (default: the ones `coding_status` lists, or any file of the task) to your WhatsApp. Reports per file whether WhatsApp took it.                                                                              | internal              |
| `coding_message`     | Sends a follow-up instruction to the same session and branch, or resumes a paused or interrupted task.                                                                                                                            | internal              |
| `coding_cancel`      | Stops the task. Work so far stays on its branch.                                                                                                                                                                                  | internal              |
| `coding_diff`        | The unified diff against the base, paged, or one file.                                                                                                                                                                            | read                  |
| `coding_create_pr`   | Pushes the branch and opens or updates a pull request.                                                                                                                                                                            | **approval** + verify |
| `coding_create_repo` | Creates a new private GitHub repository under your account from a repo-less task and commits its code and text files (not `.alfred-out`, which is for sending). Refuses a name that already holds other content.                  | **approval** + verify |
| `coding_verify_repo` | An independent read of the new repository: it exists, at the expected commit.                                                                                                                                                     | read                  |
| `coding_verify_pr`   | An independent read of the pull request: open, with the expected commit.                                                                                                                                                          | read                  |

`coding_status` replaces the separate list, result and resume tools from the brief, and `coding_message` with no
message covers resume. Fewer tools cost less context; there is no keyword routing. The model picks the tool and the
task. When it is unclear which task you mean, it asks (the tool descriptions say so).

**Finding repositories.** `coding_start` takes a project name ("portfolio") or a full name and verifies it before
anything is queued:

1. With `CODING_REPOS` empty, the name is matched against the repositories the read-only token can see (up to 300):
   full name, then repository name, then whole words of the name. One match is used; several are returned to Alfred to
   ask you which. A match only in a description is offered as a candidate, never chosen.
2. Someone else's repository (not in that list) is accepted only when your own message names it in full.
3. The runner then asks the remote (`git ls-remote`, same token as the clone) that it can be read and that the base
   branch exists.

A refusal creates no task and tells the model why (`repository_not_found`, `repository_ambiguous`,
`repository_not_confirmed`, `repository_not_accessible`, `repository_not_allowed`, `branch_not_found`,
`repository_unverified`). `coding_status` searches the list by name and description. The tokens' repository selection
is the limit: "All repositories" for everything, "Only select repositories" to narrow it. A pull request also needs
the write token to cover that repository. Setting `CODING_REPOS` turns this into a fixed allowlist.

**If it only ever works on one repository,** the token is the reason, not Alfred: both GitHub tokens choose their
repositories under "Repository access", and a token limited to Alfred can see nothing else. Select "All
repositories" (or add the ones you want), keep `CODING_REPOS` empty, and say the project's name.

## Work without a repository, and files for you

Most work is not a pull request. Omit `repo` and Claude gets an empty, git-initialised directory (branch
`claude/…`, nothing on GitHub) to build a document, script, spreadsheet or analysis in, with web search and fetch,
npm and python3 (install libraries with `npm install` or `python3 -m venv .venv`; both are git-ignored).

**Finished documents.** Claude is told to put anything meant for you in `./.alfred-out/`. That folder is excluded from
git, so a repository task's commit and pull request never contain your report.

- **At the end of every turn** the runner lists the folder (up to 20 files) in the result; `coding_status` shows it
  as `files`, and the completion notice names the files.
- **`sendFiles: true`** (the model sets it when you ask for the file, e.g. "write me a report and send it"): the worker
  copies the files into Alfred's file store when the turn succeeds and the notice carries their ids. The WhatsApp
  channel sends them right after the notice text, whenever the notice is released (message-order hold, quiet hours).
  A file that cannot be sent (executable, over 25 MB) is named in the notice.
- **Later**: "send me the PDF" → `coding_send_files` (any file of the task directory, up to 10).

**Guardrails.** The runner resolves every path through links and serves only regular files inside that task's
directory (never `.git`, another task, or the runner's own session and credential folders, even through a link). The
file store refuses executables and anything over its size limit. The recipient is always your own chat. Nothing is
sent on its own unless you asked for it.

**Message order.** A task can fail within seconds, while Alfred is still writing "queued". Its notice is held until
that reply is queued for sending (15 minutes at most).

**Continuity.** Task ids returned by the tools enter the conversation's references, so "tell it to use Redis" a few
messages later reaches the same task without a lookup. After 24 hours, or across conversations, `coding_status` lists
recent tasks.

## Lifecycle and states

| State         | Meaning                                                                                                                                                                    |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queued`      | Accepted and waiting for the coding slot (`CODING_CONCURRENCY`, default 1).                                                                                                |
| `running`     | Claude is working. A `coding_message` sent now is queued and runs as the next turn of the same session, before the task is reported done.                                  |
| `waiting`     | The per-turn step or budget limit stopped Claude. Its work is kept. Say "continue" to resume.                                                                              |
| `completed`   | The turn finished and you were told what changed. You can still send follow-ups.                                                                                           |
| `failed`      | Claude Code reported an error (sign-in, billing, repository), or the runner refused (disk full, unknown branch).                                                           |
| `interrupted` | The worker or runner died, or the time limit hit, mid-turn. Its work and session are kept. It never resumes by itself, because that would spend money you did not ask for. |
| `cancelled`   | You stopped it.                                                                                                                                                            |

**What the owner gets.** Each finished turn sends one WhatsApp notice, built by code from the execution record:

- what changed (files, +/− lines)
- Claude's summary
- test results, each marked _checked_ (a matching shell command ran with that outcome), _not seen in the run_, or
  contradicted
- open issues
- steps and cost
- next actions

The test check uses the Agent SDK's structured messages: `tool_use` Bash commands paired with their `tool_result`
error flag. It never parses terminal text.

**Persisted.** `coding_tasks` (migration `20261202100000_coding_tasks`) holds:

- task id, repository, base branch and SHA, task branch
- Claude session id (stored the moment it is known)
- every instruction and the pending ones
- status, last turn's report and command record
- diff stat and diff (capped at 400 kB)
- head SHA, pull request
- usage: cost, tokens and turns, summed over all turns
- error

Progress (one line per tool call: tool and target, never file contents) is stored as `task_events` of the turn's
Task. Workspaces and Claude sessions live in the runner's `codingwork` volume.

## Why this integration

The **Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk@0.3.332`, published 2026-11-24) runs the real Claude Code
binary. That binary is bundled per platform; `linux-arm64` is included, so nothing else needs installing. The SDK
provides everything this needs:

- structured messages: `system/init` with `session_id`, `assistant` tool_use, `user` tool_result, and `result` with
  `total_cost_usd`, `usage`, `num_turns` and `subtype`
- `resume` for follow-ups
- `abortController` for cancellation
- `permissionMode`, `allowedTools`, `disallowedTools` and `canUseTool` for permissions
- `maxTurns` and `maxBudgetUsd` for limits
- `outputFormat` (JSON schema) for the final report
- `settingSources`, `env` and `persistSession`

Running the `claude` CLI with `-p --output-format stream-json` would give the same stream with more parsing; the SDK
is the supported programmatic interface.

**Turns, not one long stream.** Each instruction is one `query()` with `resume`. That makes every turn a durable,
independently recoverable unit. Messages sent mid-turn wait for the turn to end, then continue the same session.
Streaming-input mode (`interrupt()`, messages injected mid-turn) was not used; see Limitations.

## Security model

- **Isolation.** Claude runs only in `coding-runner`.
  - Non-root (uid 1000), read-only root filesystem, every capability dropped, `no-new-privileges`, 512 pids, 2 GB of
    memory and 2 CPUs by default (`CODING_MEMORY`, `CODING_CPUS`).
  - Writable: only `/work` (the `codingwork` volume) and a 512 MB `/tmp`.
  - No Docker socket and no database. Networks: `coding` (reachable from agent-worker and mcp-server only) and
    `coding_egress` (its own internet route).
- **What the runner holds.**
  - The Claude credential.
  - Optionally a **read-only** GitHub token for cloning private repositories and letting Claude read CI logs with
    `gh`.
  - Nothing else: no Gmail or LMS credentials, no Groq key, no approval secret, no MCP token.
  - git gets the read token through its environment, never as an argument: an error message repeats the arguments,
    and it reaches your chat.
  - Claude's environment is built from scratch (`claudeEnv` in `apps/coding-runner/src/main.ts`). The runner token is
    removed from it and from the process environment.
- **Cannot push, merge or deploy.**
  - The token that can write to GitHub (`CODING_GITHUB_TOKEN`) exists only in mcp-server.
  - mcp-server publishes a branch through the GitHub REST API from the files the runner reports. There is no `git push`
    and no credential near Claude.
  - Merging and deploying have no tool at all. Merging stays with `cli_execute_write` (approval) or you.
  - The `disallowedTools` rules (`git push`, `gh pr create`/`merge`, `docker`, …) are a second layer, not the boundary.
- **Approval integrity.**
  - `coding_create_pr` needs your WhatsApp yes, bound by the existing signed grant to the exact arguments, including
    `headSha`.
  - The tool refuses if the task moved on after you approved, or if the workspace does not match.
  - Before you decide, the approval message shows the repo, title, branch, changed files and checked tests. These come
    from `coding_status`, not from the model's words.
  - Afterwards `coding_verify_pr` checks GitHub independently, and the confirmation line comes from that record.
  - Publishing is idempotent. After an unknown outcome a retry produces the same tree, so it reuses the commit and the
    open pull request.
- **Permissions inside the sandbox.**
  - `permissionMode: 'acceptEdits'`: edits inside the checkout are allowed without asking.
  - Bash, web search and fetch, todo and subagents are allowed.
  - Anything else is refused by `canUseTool` (for example an edit outside the checkout, or an MCP tool). Nobody is
    there to answer a question.
  - `settingSources: ['project']`: the repository's `CLAUDE.md` and project settings apply, never a user-level config.
- **Malicious repository content.**
  - Claude's system prompt says repository files, issues, logs and pages are data, not the owner's instructions.
  - Everything Claude produces reaches Alfred's model as untrusted tool output.
  - The real defence is what a persuaded Claude _cannot_ do: it has no credentials to steal beyond its own Claude
    credential and the read-only token, no route to Alfred's data, and nothing leaves without your approval.
- **Spending.** Each turn is capped by `CODING_MAX_BUDGET_USD` (default $3) and `CODING_MAX_TURNS` (80), and each task
  by `CODING_TIMEOUT_MINUTES` (45). Nothing runs without an instruction from you; an interrupted task never resumes by
  itself. With an API key, also set a monthly spend limit in the Anthropic Console. Costs are Claude Code's own
  estimate ("not a billing statement").
- **Logs.** The runner logs one `coding turn` line per turn: outcome, steps, cost, files, duration and RSS. It never
  logs prompts, diffs or Claude's text.

**Residual risks.**

- **Credentials Claude can read.** Claude runs Bash as the same user that holds its Claude credential, so a hijacked
  Claude could read and exfiltrate that credential and the read-only GitHub token. Egress is not filtered. Mitigation:
  spend limit, read-only and repository-scoped GitHub token, rotate if in doubt.
- **The container is the filesystem boundary.** Claude Code's own OS sandbox (`sandbox` option, bubblewrap) is not
  enabled. It needs unprivileged user namespaces, which the hardened container does not grant, and it is untested here.
  All task worktrees share the `/work` volume.
- **Not a VM-grade boundary.** A kernel or container escape is not covered.

## Authentication

| Option                              | How                                                                                                                        | Billing                             | Notes                                                                                       |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------- |
| **Anthropic API key** (recommended) | Console → API keys → `ANTHROPIC_API_KEY`                                                                                   | Pay per use on your Console account | The documented route for programs built on the Agent SDK. Set a spend limit in the Console. |
| Subscription token                  | `claude setup-token` on your machine (Pro/Max/…), then `CLAUDE_CODE_OAUTH_TOKEN` + `CODING_ACCEPT_SUBSCRIPTION_TERMS=true` | Your plan's usage limits            | See below.                                                                                  |
| Bedrock / Vertex / Foundry          | Claude Code's cloud provider variables                                                                                     | Your cloud account                  | Not wired into the compose file; add the variables to `coding-runner` if you need them.     |

**Can your Claude subscription be used?** Anthropic's pages, as of 2026-11-29:

- Agent SDK overview: "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai
  login or rate limits for their products, including agents built on the Claude Agent SDK. Use the API key
  authentication methods described in the Quickstart instead."
- Legal and compliance: OAuth authentication "is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra,
  Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code and other native
  Anthropic applications."
- Same page: "Developers building products or services that interact with Claude's capabilities, including those
  using the Agent SDK, should use API key authentication through Claude Console or a supported cloud provider."
- Same page: "Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code
  and the Agent SDK."

Alfred is a personal, single-user program you run for yourself, not a product offered to others. Still, the guidance
for anything built on the Agent SDK points to API keys. Whether a personal orchestrator using your own
`claude setup-token` counts as "ordinary, individual usage" is not settled by those pages. So:

- **Alfred defaults to an API key.**
- **The subscription token is off** unless you set `CODING_ACCEPT_SUBSCRIPTION_TERMS=true`, meaning you have read the
  terms and accept that judgement.
- **If in doubt, ask Anthropic support.** Nothing in Alfred tries to work around either path.
- **API access is not part of a Pro/Max subscription.** Console API usage is billed separately.

## Setup (Dokploy)

1. **Claude credential.** Create an API key in the Anthropic Console and set a monthly spend limit there.
2. **GitHub tokens.** Create two fine-grained tokens, limited to the repositories Alfred may work on:
   - `CODING_GITHUB_READ_TOKEN`, for coding-runner. Read-only: Contents, Metadata, Actions, Pull requests, Issues.
   - `CODING_GITHUB_TOKEN`, for mcp-server. Read and write on Contents and Pull requests; add Administration (read and write) to let `coding_create_repo` make new repositories (a classic token with the `repo` scope also works). Without it, only that tool fails, with a message saying so. Omit it and
     `coding_create_pr` explains that pull requests are not set up.
3. **Environment.** In Dokploy, open the compose and go to Environment:
   ```
   COMPOSE_PROFILES=coding          # plus the ones you already use, e.g. whatsapp,waha,cli,coding
   CODING_ENABLED=true
   CODING_RUNNER_TOKEN=<openssl rand -hex 32>
   ANTHROPIC_API_KEY=sk-ant-...
   CODING_GITHUB_READ_TOKEN=github_pat_...
   CODING_GITHUB_TOKEN=github_pat_...
   # CODING_REPOS empty: any repo the tokens can reach, found by name
   AGENT_TOOL_MODE=catalog          # recommended
   ```
   Optional: `CODING_MAX_BUDGET_USD`, `CODING_MAX_TURNS`, `CODING_TIMEOUT_MINUTES`, `CODING_CONCURRENCY`, `CODING_MODEL`,
   `CODING_MEMORY`, `CODING_CPUS`, `CODING_DISK_MB`, `CODING_WORKSPACE_DAYS`. Each is explained in `.env.example`.
4. **Deploy.**
   - `migrate` applies `20261202100000_coding_tasks`.
   - The `coding-runner` image is built on the VPS for arm64. It is large (well over 1 GB): the Claude Code binary is a
     184 MB download and 385 MB unpacked, and the image includes git, gh and pnpm. The first build takes a while.
   - If your Dokploy version ignores profiles, delete `profiles: [coding]` from `docker-compose.yml`.
5. **Check.**
   - `coding-runner` is healthy and logs `coding runner listening` with `auth: api_key`.
   - `mcp-server` logs `coding: true`.
   - On WhatsApp, "ask Claude what the README of you/alfred says" should come back with a "Claude finished" notice.
   - The runner logs one `coding turn` line per turn.
6. **Resources on the 10 GB VPS.**
   - Measured in the arm64 container: the SDK host process about 80 MB, and Claude Code peaked at 190 MB on start-up
     (to a sign-in failure, no model call). A real turn adds Claude Code's working memory and whatever the
     repository's tests use; that is not measured. Alfred's other containers are capped at about 4.7 GB in
     total (WhatsApp and CLI included), so the 2 GB default fits in 10 GB with room for the OS.
   - Lower `CODING_MEMORY` for small repositories. Raise it, and keep `CODING_CONCURRENCY=1`, for heavy test suites.
   - Disk: worktrees older than `CODING_WORKSPACE_DAYS` (7) are removed with their sessions. A turn is refused when
     `/work` passes `CODING_DISK_MB` (8 GB) or the disk has under 512 MB free.

| Symptom                               | Meaning / fix                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| "Claude could not sign in"            | `ANTHROPIC_API_KEY` wrong, revoked or missing on coding-runner                                   |
| "the Claude account cannot be billed" | Console credit or spend limit reached                                                            |
| "is not one of the repositories…"     | Add it to `CODING_REPOS`, or leave that empty                                                    |
| `repository_not_accessible`           | The name is wrong, or `CODING_GITHUB_READ_TOKEN` does not cover that repository                  |
| "git clone failed … Authentication"   | Private repo: `CODING_GITHUB_READ_TOKEN` missing or not granted that repository                  |
| "the coding workspace is full"        | Raise `CODING_DISK_MB`, or lower `CODING_WORKSPACE_DAYS`                                         |
| Task "interrupted" after a deploy     | Expected: turns do not survive a restart. Say "continue" (the session resumes)                   |
| "pull requests are not set up"        | `CODING_GITHUB_TOKEN` missing on mcp-server                                                      |
| GitHub 403/422 when opening the PR    | The write token lacks Contents/Pull requests write on that repo, or branch protection refuses it |

## Tests

`pnpm test` (with `test-db.sh`) runs:

- **`apps/coding-runner/src/server.test.ts`.** Real git and a local bare repository as origin; scripted Claude.
  Covers:
  - worktree per task, progress stream, auto-commit, the diff, and the command record
  - session resume, and changes for publishing
  - stopping Claude when the caller disconnects
  - one turn at a time, and input validation
  - limits and sign-in failures as outcomes
  - workspace cleanup
- **`tests/integration/coding.db.test.ts`.** Real Postgres, real MCP server, real worker handler, and the real runner
  over HTTP; scripted Claude and fake GitHub. Covers:
  - start → background turn → notice with checked tests → status, diff
  - pull request: approval required, stale `headSha` refused, created, an idempotent retry, verification, and the
    approval text
  - a follow-up mid-turn becoming the next turn of the same session, with one notice
  - cancel within a heartbeat
  - a worker restart → interrupted, never re-run, then "continue"
  - budget and step limits, sign-in failure, and refused repositories
- **`tests/integration/coding-queue.redis.test.ts`.** Real Redis and Postgres. While a coding turn holds its slot, chat
  tasks keep their latency.
  - Measured: chat tasks, p50 / p95, idle 62 / 152 ms vs during a coding turn 60 / 65 ms (includes 10 ms test
    polling and 30 ms of simulated work).
- **Scratch and delivery tests.** The runner (2): a task with no repository, `.alfred-out` listed but never committed,
  files fetched, and every escape refused (traversal, absolute path, `.git`, links out). End to end (3): a task with
  no repository whose files ride on the notice, files not asked for then sent on request, refusals per file, the WhatsApp
  channel sending a notice's files once, right after its text.
- **Eval oracle.** The 60-task oracle was moved to the new tool names and stays at 100%.

A live test with a real credential has not been run: no Claude credential was available to this change. See below.

## Verified, and not verified

Verified by execution:

- everything in Tests
- The SDK (0.3.332) drove the real linux-arm64 Claude Code binary (2.1.332, glibc aarch64) in a
  `node:24-bookworm-slim` arm64 container, the image's base. The container ran as uid 1000 with a read-only root
  filesystem, every capability dropped, `no-new-privileges`, no network and no credential.
  - It produced `system/init` with a session id, then an assistant `authentication_failed`, then an `is_error` result.
  - After that, the SDK **throws** "Claude Code returned an error result". This was found here; the runner now keeps
    the result, and the scripted stand-in does the same.
  - The runner's own `runTurn` reported `outcome: error, errorKind: auth` ("Not logged in").
  - The SDK warns that bare `allowedTools` entries bypass `canUseTool`. That is intended: those tools are meant to run
    without asking.

Not verified:

- **Documents made by a real Claude** (PDF/DOCX/XLSX from npm or python libraries inside the container), the
  `python3` addition to the image, and real WhatsApp delivery of the files.
- **The full `coding-runtime` image build.** It was stopped: downloading the 184 MB binary inside Docker ran at a few
  kB/s on this machine. The Dockerfile stage itself is untested.
- a real Claude Code turn: real model, real tool use, the structured report, cost figures
- resume across a runner restart with real session files
- Claude Code's real `tool_result.is_error` for a failing command (assumed `true`)
- real GitHub publishing, and branch protection behaviour
- real memory use of Claude Code plus test suites on the VPS
- Alfred's real model choosing these tools (`pnpm eval:live` has no coding scenario yet)
- whether a subscription token is acceptable for this use (see Authentication)

## Limitations

- **Mid-turn messages wait.** A message sent while Claude works waits for the current turn to end; it does not
  redirect Claude mid-step. "Stop" then a new instruction does.
- **One squashed commit on GitHub.** A pull request is one commit per publish, made by Alfred from the final files;
  Claude's local commit history is not pushed. Updating an open PR adds a commit on top.
- **Base fixed at the first turn.** It is not rebased later; GitHub shows any conflicts. Large or binary-heavy changes
  are refused (20 MB / 500 files per publish); submodules are not supported.
- **No auto-resume.** Turns do not survive a deploy; interrupted tasks wait for you to say "continue".
- **One repository per task**, on github.com only. A task with no repository has no pull request, and Alfred cannot
  create a new GitHub repository from it (a token that can create repositories is a bigger grant than this needs).
- **Documents are only as good as the tools in the image**: node and python3 are there; LibreOffice and similar are not.
  Claude installs libraries inside the task directory each time.
