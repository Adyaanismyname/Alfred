# Alfred

A self-hosted, single-user, autonomous personal agent. Event-driven, durable, and deliberately
boring in its infrastructure: one VPS, Docker Compose, PostgreSQL, Redis, nginx.

> **Status:** durable execution, approvals, memory, the reliability layer, and a WhatsApp-first assistant layer
> (voice, documents, reminders, briefings) are built. Gmail and the NUST LMS (read-only Moodle) are built and tested
> against fakes (see [docs/GMAIL.md](docs/GMAIL.md), [docs/LMS.md](docs/LMS.md)); Calendar and the coding subsystem are **not**.
> There is no web dashboard and there will not be one: WhatsApp is the interface, SSH plus a private API is
> administration. Read [docs/IMPLEMENTATION_STATUS.md](docs/IMPLEMENTATION_STATUS.md) for exactly what works, what is
> verified, and what is not. **WhatsApp is unofficial and off by default: read [docs/WHATSAPP.md](docs/WHATSAPP.md) first.**

## What works today

- Our own agent loop (`packages/agent-core`): tool calling, parallel read-only tools, approval
  pause/resume, loop detection, spend/iteration/duration/context limits, cancellation.
- Groq provider (streaming, tool calls, retry/backoff, error classification) behind a
  provider-independent interface.
- Our own MCP server and client on the official MCP v2 SDK over private Streamable HTTP.
- Deterministic permission engine and HMAC-signed, single-use, action-bound approvals, enforced
  independently by both the agent and the MCP server.
- Durable background execution: tasks, attempts, dependencies, retries/backoff, cancellation, heartbeats,
  stale-task recovery, transactional outbox → BullMQ; crash-safe side effects with human reconciliation.
- Approvals (single-decision, expiring), conversation memory with compaction, structured memory with
  provenance, optional pgvector search.
- NestJS API: runs (202 + poll), tasks, approvals, reconcile, memories, conversations; health/readiness,
  owner-token auth, rate limiting, OpenAPI.
- PostgreSQL (pgvector) schema + migrations, Redis; Dokploy-ready Compose (optional nginx for plain VPS).
- Single-user by construction: no user table, no tenants, no registration, no billing.
- WhatsApp channel (opt-in, via WAHA/GOWS or Baileys): owner-only, natural language, voice notes, images, PDFs,
  reports out, quoted messages, merged bursts, plain-language approvals, proactive notifications, briefings,
  responsibilities with automatic follow-up, durable paced delivery. See [docs/WHATSAPP.md](docs/WHATSAPP.md).

## Requirements

- **Node.js 22.12+ or 24 LTS** (`.nvmrc` pins 24). Odd releases such as Node 23 are rejected by
  Prisma. `nvm install 24 && nvm use`.
- pnpm 12 (`npm i -g pnpm@12.23.0`), Docker with Compose v2.

## Local development

```bash
nvm use                                   # Node 24
pnpm install
./infrastructure/deployment/init-env.sh alfred.localtest    # writes .env with random secrets

# infra on loopback (Postgres :5433, Redis :6380, MCP :3100) via the dev overlay
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres redis mcp-server

pnpm db:generate
export DATABASE_URL="postgresql://alfred:<POSTGRES_PASSWORD>@127.0.0.1:5433/alfred"
pnpm db:migrate

pnpm build && pnpm lint && pnpm test      # typecheck, ESLint, unit tests

# DB/Redis-backed integration tests (isolated alfred_test database; skipped when not configured)
eval "$(./infrastructure/deployment/test-db.sh)" && pnpm test
```

### See the agent run end to end

```bash
# MCP_SERVER_URL=http://127.0.0.1:3100/mcp must be in .env (see .env.example, "local development")
pnpm demo
```

Without `GROQ_API_KEY` this uses a **scripted offline LLM** (printed in capitals so it cannot be
mistaken for a real model) but everything else is real: MCP over HTTP, the permission engine, the
approval prompt, signed grants and server-side verification. With Groq configured (see
`.env.example`) the same command talks to the live model.

## Reliability

The model reads tool results and writes the reply; its wording is not checked or rewritten. Code enforces what can be
done (permissions, approvals, schemas, no repeated side effects), verifies external actions and writes their
confirmations from the execution record. A 60-task evaluation suite and a live evaluation measure behaviour.
See [docs/RELIABILITY.md](docs/RELIABILITY.md); run it with `pnpm eval`.

## Deploy

**Dokploy** (recommended): connect the private repo with Dokploy's GitHub App, create a _Docker Compose_ service
from `docker-compose.yml`, paste the output of `./infrastructure/deployment/init-env.sh --stdout` into its
Environment tab, add your domain to the `api` service on port 3000. No registry login is needed. Full steps,
the list of logins involved, and what is unverified: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

**Plain VPS**: `docker-compose.standalone.yml` adds nginx + Let's Encrypt (and hosts other sites beside Alfred).

## Layout

```
apps/        api (private maintenance) · mcp-server · agent-worker (queue consumer, scheduler) · whatsapp-gateway
packages/    contracts · config · observability · permissions · llm-provider · agent-core · mcp-client
             database · memory · task-engine · whatsapp · scheduler · toolkit · integrations · evals
infrastructure/  docker/ (Dockerfile) · nginx/ · deployment/ (scripts)
tests/       integration/ (real Postgres, Redis, MCP server) · e2e/ (fake Groq for container tests)
docs/        ARCHITECTURE · SECURITY · DEPLOYMENT · WHATSAPP · RELIABILITY · IMPLEMENTATION_STATUS
```

Planned apps (`coding-worker`, `browser-worker`) are created in the milestone that implements them,
not as empty placeholders.
