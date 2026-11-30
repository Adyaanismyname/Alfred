# Command-line programs (GitHub CLI)

Alfred can use command-line programs through four generic tools, starting with the GitHub CLI (`gh`). On WhatsApp
you can ask things like:

- "any open PRs on me/my-repo?"
- "why did the last CI run on me/my-repo fail?"
- "what's issue 12 about?"
- "what changed in the latest release?"

It reads repositories, code, issues, pull requests (diffs, checks), releases, Actions runs and logs, and the REST API.
State-changing commands (comment, close, merge, rerun) are off unless you enable them. Even then, Alfred asks you
first for every one, showing the exact command.

**Status:** built and tested against gh's real documentation (2.54.0 and 2.104.0, captured from the binary) and in
the real hardened container (gh 2.104.0, no token). **Not yet run with a real GitHub token or a real model.**

## How it works

The model starts with one line per tool (about 130 tokens in `AGENT_TOOL_MODE=catalog`). It discovers commands only
when it needs them:

| Tool                | What it does                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| `cli_list`          | Programs, installed version, command groups, whether writes are possible                                   |
| `cli_search`        | Ranked Postgres full-text search over stored command docs, 8 hits by default, `offset` to page             |
| `cli_help`          | One command's usage, flags, examples and `--json` fields. Read from `--help` once per version, then cached |
| `cli_execute`       | Runs a read-only command from an argument array. The model may call it directly when it knows the syntax   |
| `cli_read_output`   | Output over 3,000 characters is stored. The model gets its start and end plus an `outputId` to page it     |
| `cli_execute_write` | State-changing commands. Only with `CLI_ALLOW_WRITES=true`, and only after you approve the exact arguments |

There is no keyword routing. The model decides what to search for, which command to run with which arguments,
whether to read the help first, and when it is done. The harness enforces policy and limits.

**Command knowledge** (`cli_programs`, `cli_commands` in Postgres):

- **Contents.** Program, command, summary, usage, flags (text and parsed), examples, JSON fields, search notes,
  installed version, source (e.g. `gh help reference; gh run view --help`), and verification time.
- **Sources.** It comes only from the program's own help (`gh help reference` when the docs are built, `gh <cmd> --help`
  on first use). Command output and model-written syntax are never stored as documentation.
- **What gets stored.** Only commands the program spec allows.
- **Refresh.** mcp-server checks the installed version at startup and every 6 h. A different version rebuilds
  everything, including cached help.
- **Per run.** Help already shown in a run comes back as a pointer, not again in full.

## Security model

- **Isolation.** gh runs only in the `cli-runner` container, the only process that holds `GH_TOKEN`.
  - It runs non-root (uid 1000), with a read-only root filesystem, a 64 MB tmpfs, every capability dropped,
    `no-new-privileges`, 64 pids, 256 MB of memory and half a CPU.
  - It has no Docker socket and no database access. Its networks are private: `cli` (to mcp-server only) and
    `cli_egress`.
  - mcp-server never sees the token. The model never sees it, and nothing logs it. Output is scrubbed of the token
    and of `ghp_…` / `github_pat_…` patterns.
- **Execution.**
  - `spawn` with an argument array and the shell disabled. Shell syntax is plain text.
  - Every run gets a fresh, empty home and config dir, so there are no aliases, extensions or stored logins.
  - The environment is fixed: no pager, browser, editor or prompts. Stdin is closed.
  - On timeout (30 s by default, 60 s at most) or once stdout passes 4 MB, the whole process group is killed.
  - At most 2 commands run at once, with 8 queued.
- **Policy** lives in code, in `packages/cli/src/programs/gh.ts`, and is checked twice: in mcp-server with the
  command's documented flags, and again in the runner on the canonical long-flag form.
  - **Allowed commands.** Only an explicit list. `auth`, `alias`, `extension`, `config`, `secret`, `codespace`, key
    management, `browse`, clones and downloads are refused.
  - **Refused flags.** Flags that read local files (`--body-file`, `-F`, `--input`, …), open programs (`--web`,
    `--editor`), change host (`--hostname`) or bypass branch protection (`--admin`).
  - **`gh api`.** GET only: no `-f`/`-F`/`--input`, no `graphql`, only an `Accept` header, no full URLs.
  - **Targets.** `--repo` must be `OWNER/REPO` on github.com, and URLs must start with `https://github.com/`.
  - **Unknown flags** are refused.
- **Writes** must pass four gates:
  1. The spec marks the command as a write.
  2. `cli_execute_write` exists only with `CLI_ALLOW_WRITES=true`.
  3. Your WhatsApp approval is bound to the program and exact argument list (signed grant, single use).
  4. The runner refuses writes too unless its own `CLI_ALLOW_WRITES=true`.

  Start with a read-only token, so GitHub itself enforces the rest.

- **Untrusted data.** All output (issue text, code, logs) reaches the model as untrusted data. It is never treated as
  instructions, and it can never change permissions.

## Setup (Dokploy)

1. **Create a fine-grained token.**
   - On GitHub, go to Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new
     token.
   - Choose the repositories Alfred may see.
   - Set these repository permissions to **Read-only**: Contents, Issues, Pull requests, Actions, Commit statuses.
     Metadata is included automatically. Add more only if you need them.
   - Set an expiry.
   - A fine-grained token covers one owner (you, or one organization). It cannot reach a private repository on another
     person's account that you collaborate on. Only a classic token with the `repo` scope can, and that scope can also
     **write** to every repository you can access, so GitHub no longer enforces read-only.
2. **Environment** (Dokploy → your Alfred compose → Environment):

   ```
   COMPOSE_PROFILES=cli
   CLI_ENABLED=true
   CLI_RUNNER_TOKEN=<openssl rand -hex 32>
   GH_TOKEN=github_pat_...
   # recommended: the CLI tools then cost one catalog line each
   AGENT_TOOL_MODE=catalog
   ```

   `COMPOSE_PROFILES=cli` starts the optional `cli-runner` service. If your Dokploy version ignores profiles, delete
   the `profiles: [cli]` line from `docker-compose.yml`.

3. **Deploy.** `migrate` applies `20261130110000_cli_registry`. The image downloads gh 2.104.0 and checks its SHA-256
   checksum. To upgrade gh, change `GH_VERSION` and both sums in `infrastructure/docker/Dockerfile`. The docs rebuild
   themselves on the new version.
4. **Check.**
   - `mcp-server` logs `cli docs synced` with `version` and `commands` (about 65 for gh).
   - The `cli-runner` health check is green.
   - On WhatsApp, "what command-line tools can you use?" should mention gh.
   - Runner logs show one `cli run` line per command: program, command, read/write, exit code and duration. Arguments
     are never logged.
5. **Writes (optional, later).**
   - Give the token Read and write on Issues / Pull requests / Actions as needed.
   - Set `CLI_ALLOW_WRITES=true`, which applies to both mcp-server and cli-runner.
   - Redeploy. Every write then shows up on WhatsApp as "Want me to run this on GitHub? gh issue comment 12 --body
     "…" --repo o/r".

## Adding another program

Add a spec file next to `packages/cli/src/programs/gh.ts`. It defines:

- binary path and credential env
- fixed environment
- version and reference commands, plus their parsers
- the allowed commands (read or write)
- refused flags, and any extra checks
- secret patterns

Then:

1. Add a line to `PROGRAMS` in `packages/cli/src/index.ts`.
2. Install the binary in the `cli-runtime` image stage.
3. Pass its credential to `cli-runner` in compose.

The agent loop, tools, registry and approvals need no changes.

## Measured (`pnpm bench tests/bench/cli-discovery.bench.ts`)

These numbers use gh 2.104.0's real documentation plus realistic decoy commands from other CLIs sharing words like
"list", "logs", "run", "review", with a scripted model. Retrieval used 15 natural-language queries, such as "why did
the CI build fail" → `gh run view`.

| Stored commands | Search, DB p50 / p95 | Search via MCP p50 | Top-5 / top-1 (gh) | Top-5 (all programs) | Initial context from CLI tools |
| --------------- | -------------------- | ------------------ | ------------------ | -------------------- | ------------------------------ |
| 65              | 1.0 / 1.6 ms         | 6 ms               | 15/15 · 11/15      | 15/15                | 521 chars (catalog)            |
| 565             | 1.0 / 1.5 ms         | 4 ms               | 15/15 · 11/15      | 14/15                | 521 chars                      |
| 2,065           | 1.6 / 2.1 ms         | 4 ms               | 15/15 · 11/15      | 14/15                | 521 chars                      |
| 5,065           | 3.0 / 4.3 ms         | 5 ms               | 15/15 · 11/15      | 14/15                | 521 chars                      |

- **Context.** The model's first request is byte-identical at every registry size (4,198 chars). A test asserts this
  with 5,000 extra commands. With `AGENT_TOOL_MODE=all`, the full CLI tool definitions would cost 6,570 chars (about
  1.6k tokens) on every call.
- **A scripted 7-call investigation** (search → help → run list → run view --log-failed → find "error" → answer)
  took 7 model calls. The largest request was 18.7k chars: the 30 kB log stayed out of context. Harness latency was
  about 125 ms without the model.
- **Search method.** Full-text search is enough at this size, so there is no semantic search. The `cli_search`
  result is capped at about 1.2k chars.
- **Not measured yet:** real-model token use, real call counts, rate-limit retries and real end-to-end latency. Those
  need `GROQ_API_KEY`. The scenarios exist: `pnpm eval:live` includes `G01`/`G02` (dev) and `H-G03`/`H-G04`
  (held-out), using a stand-in runner for repo `o/r`.

## Troubleshooting

| Symptom                                                         | Meaning / fix                                                                             |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `cli_list` says `not checked yet` / "CLI runner did not answer" | `cli-runner` not running: `COMPOSE_PROFILES=cli`, `CLI_RUNNER_TOKEN` set on both services |
| gh exits 4, "please run: gh auth login"                         | `GH_TOKEN` missing in the cli-runner environment                                          |
| HTTP 403 / 404 from GitHub                                      | The fine-grained token lacks that repository or permission                                |
| "not a documented flag" / "not an allowed command"              | Refused by policy (see above). Alfred tells you; widen `gh.ts` only after review          |
| "writes_disabled"                                               | `CLI_ALLOW_WRITES` is false on the cli-runner                                             |
| "the CLI runner is busy"                                        | More than 2 running + 8 queued commands; retried by the model later                       |
