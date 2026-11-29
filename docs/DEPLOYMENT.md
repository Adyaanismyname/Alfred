# Deployment

Target: one Linux VPS, ~4 vCPU / 8 GB RAM / SSD. Compose sets per-service memory limits
(Postgres 1 GB, Redis 512 MB, API 512 MB, MCP 384 MB, worker 768 MB) leaving headroom for the
coding and browser workers added later.

`docker-compose.yml` is deliberately **proxy-neutral**: it publishes no host ports and runs no reverse
proxy. Two ways to put a domain in front of it:

| You use                 | Proxy / TLS                                          | Section                 |
| ----------------------- | ---------------------------------------------------- | ----------------------- |
| **Dokploy** (your case) | Dokploy's Traefik, Let's Encrypt via Dokploy         | [A](#a-dokploy)         |
| A plain VPS             | nginx + certbot from `docker-compose.standalone.yml` | [B](#b-plain-vps-nginx) |

Everything after section B (backups, recovery, operating) applies to both.

---

## A. Dokploy

### Which logins are involved

| Login / credential                               | Needed?                   | What it is for                                                                                                                                                                 |
| ------------------------------------------------ | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Dokploy admin account**                        | Yes (you already have it) | Opens the Dokploy dashboard. Created at first start on `http://<server-ip>:3000`.                                                                                              |
| **Dokploy → GitHub access to this private repo** | **Yes**                   | Dokploy must clone the repo. Either the _GitHub App_ (recommended) or an _SSH deploy key_. This is the only extra login. See step 2.                                           |
| Docker registry login (GHCR, Docker Hub)         | **No**                    | Dokploy builds the images itself on your VPS from the Dockerfile. Nothing is pushed or pulled from a private registry. (Base images such as `node` and `pgvector` are public.) |
| GitHub Actions secrets / SSH key to your VPS     | **No**                    | CI only tests and builds in GitHub's cloud. It never touches your server, and `deploy.yml` is for plain-VPS users only.                                                        |
| Groq API key                                     | Yes, to run agent tasks   | Goes into Dokploy's Environment tab as `GROQ_API_KEY`. Until it is set the `agent-worker` refuses to start and says what is missing.                                           |
| Google / LMS credentials                         | Later (Milestone 4)       | Added through Alfred's own API once that milestone ships; not part of deployment.                                                                                              |

### Steps

**1. Generate the secrets** (nothing is written to disk; copy the output):

```bash
./infrastructure/deployment/init-env.sh --stdout
```

**2. Let Dokploy read the private repo.** In Dokploy: **Git → GitHub → Create Github App** (give it a name such as
`Dokploy-Alfred`), then **Install** it and choose _only the `alfred` repository_ when GitHub asks. That is the
whole login: you authorise the GitHub App once in your browser. (Alternative: **SSH Keys → Create SSH Key**, add
the public key to the repo under _Settings → Deploy keys_ as read-only, and use the SSH URL as the Git source.)

**3. Create the application.** Project → **Create Service → Compose** → type **Docker Compose** (not Stack: Stack
cannot build images). Source: _GitHub_, repository `alfred`, branch `main`, compose path `./docker-compose.yml`.

**4. Environment tab.** Paste the output of step 1, then fill in the `GROQ_*` values (key, the two model names,
four prices; see the comments in the file). `ALFRED_DOMAIN` is ignored on Dokploy. Dokploy writes these to a
`.env` next to the compose file, and Compose substitutes them.

**5. Domains tab → Add Domain.** Service **`api`**, port **`3000`**, your hostname, HTTPS on (Let's Encrypt).
Point the DNS A record at the VPS first. Use **Preview Compose** to confirm Dokploy added its Traefik labels
and network to `api`.

**6. Deploy.** Watch the logs: `migrate` runs and exits, then `mcp-server`, `api` and `agent-worker` become healthy.

**7. Check it:**

```bash
curl https://YOUR-HOST/health/live
curl -H "Authorization: Bearer <API_OWNER_TOKEN from step 1>" https://YOUR-HOST/v1/tools
```

### Auto-deploy and CI

The GitHub App deploys on every push to the branch you chose. Dokploy's docs do not describe waiting for GitHub
CI, so a broken commit on `main` would deploy. Safer: point Dokploy at a **`production` branch** and fast-forward
it only after CI is green (`git push origin main:production`), or turn auto-deploy off and press **Deploy**.

### Things that differ from a plain Docker host

- **Do not publish ports 80/443.** Traefik owns them. The base compose publishes nothing; keep it that way.
- **Persistent data lives in named volumes** (`pgdata`, `redisdata`), which survive redeploys. Do not replace them
  with `./relative` bind mounts: Dokploy re-clones the repo each deploy, which would wipe them.
- **Stored files** (LMS and Gmail downloads, your WhatsApp uploads, reports) are rows in Postgres, so they live in
  `pgdata` and are in every backup. No extra volume. Optional limits in the Environment tab: `ARTIFACT_MAX_MB` (25),
  `ARTIFACT_QUOTA_MB` (500), `ARTIFACT_RETENTION_DAYS` (30, downloads only). Budget `pgdata` and backups for the quota.
- **Only the service you attach a domain to joins Traefik's network.** The API is the only public service;
  Postgres, Redis and the MCP server stay on the internal `data` network with no internet, and only
  `agent-worker` can reach the internet (to call Groq).
- **Deleting the app** with "delete volumes" ticked destroys your database. Leave it unticked.
- **Backups:** Dokploy's volume backups (to S3) work with named volumes, so back up `pgdata` there, and/or run
  `./infrastructure/deployment/backup.sh` (a `pg_dump`) from the host. See [Backup](#backup-and-restore).

### Not verified (read this)

This setup is based on Dokploy's published docs. **It has not been run on a Dokploy server.** The points most
likely to need a tweak: the exact Dokploy field names above, whether Traefik reaches `api` over the network
Dokploy attaches (check **Preview Compose** if you get a 502), and whether Dokploy builds with the repository
root as context (the compose file assumes `./`). The images themselves build and the stack runs under plain
Docker Compose (verified), so a Dokploy-specific failure will be in routing or build context, not in Alfred.

---

## B. Plain VPS (nginx)

Skip this section if you use Dokploy.

```bash
./infrastructure/deployment/init-env.sh alfred.example.com       # writes .env (mode 600)
./infrastructure/deployment/issue-cert.sh alfred.example.com you@example.com
docker compose -f docker-compose.yml -f docker-compose.standalone.yml up -d --build
```

nginx is the only public entrypoint and hosts other sites beside Alfred: drop a `.conf` into
`infrastructure/nginx/sites/` (see the README there). `deploy.sh` and the manual `deploy.yml` workflow exist
for this path only (`deploy.sh --check` runs preflight; both are unverified on a real server). Unknown
hostnames and unknown TLS SNI are rejected by nginx.

---

## Running work, approvals and recovery

- Start a run: `curl -X POST https://HOST/v1/runs -H "Authorization: Bearer $API_OWNER_TOKEN" -H 'content-type: application/json' -d '{"message":"..."}'` → `202 {runId, taskId}`.
  Poll `GET /v1/runs/:id` (status, answer, pending approvals); `GET /v1/tasks/:id/events` for the timeline.
- Approve/reject: `POST /v1/approvals/:id/approve|reject`. Unanswered approvals expire after
  `APPROVAL_TTL_HOURS` and count as rejected.
- A task in `RECONCILIATION_REQUIRED` means a worker died during a side effect. Check the real system, then
  `POST /v1/tasks/:id/reconcile {"toolCallId":"...","resolution":"performed"|"not_performed"}`.
- Stopping `agent-worker` drains in-flight tasks (60 s grace). Anything cut off is picked up by the reaper
  after ~60 s without a heartbeat.

## Backup and restore

```bash
./infrastructure/deployment/backup.sh        # pg_dump -Fc into ./backups, keeps newest 14
./infrastructure/deployment/restore.sh backups/alfred-<timestamp>.dump
```

These run `docker compose exec postgres` from the repo checkout, so on Dokploy run them in the directory Dokploy
cloned to, or rely on Dokploy volume backups of `pgdata`. Copy backups and your environment variables off the
machine; a backup on the same disk is not a backup. Redis holds queues only: after a restore (or if Redis is
wiped) the reaper republishes `QUEUED` tasks from Postgres. **Neither backup nor restore has been exercised yet;
test a restore on a scratch machine before relying on it.**

## Updating

Dokploy: push to the deployed branch (or press Deploy). `migrate` runs first, then `api`, `mcp-server` and
`agent-worker` are recreated (a few seconds of downtime). Migrations are forward-only: rolling code back does not
undo them, so restore a backup if you ever need to.

## Growing out of one box

Workers (`agent-worker`, later `coding-worker`, `browser-worker`) only need network access to Redis, Postgres and
the MCP server. To move one to another machine: expose Redis/Postgres over a private network (WireGuard/Tailscale;
never the public internet), give the worker the same environment subset it receives in compose, and attach it to
nothing else. No code changes.
