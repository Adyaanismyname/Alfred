# syntax=docker/dockerfile:1
# One multi-stage Dockerfile for every Node app in the monorepo.
#   docker build -f infrastructure/docker/Dockerfile --build-arg APP=api --target runtime .
ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm CI=true
ENV PATH=$PNPM_HOME:$PATH
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && apt-get clean \
 && npm install -g pnpm@12.23.0
WORKDIR /repo

# ---- build: install, generate Prisma client, compile everything ----
FROM base AS build
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
RUN pnpm --filter @alfred/database generate && pnpm build
ARG APP
RUN pnpm --filter @alfred/${APP} deploy --prod /out

# ---- migrate: one-shot job with the Prisma CLI (never part of a runtime image) ----
FROM build AS migrate
WORKDIR /repo/packages/database
USER node
CMD ["pnpm", "migrate:deploy"]

# ---- gh: the GitHub CLI release, pinned and checksum-verified (bump the version and both sums together) ----
FROM base AS gh
ARG TARGETARCH
ARG GH_VERSION=2.104.0
RUN apt-get update && apt-get install -y --no-install-recommends curl \
 && case "$TARGETARCH" in \
      amd64) SUM=98cb101ad87dbbd3f6b2f2bfcbd43197ccd07643140121d8a9cfaa91eadbc24e ;; \
      arm64) SUM=cb34cefc6f4e77b90731374a2b737516bb8f3033c6ca46aa949e5344f68069e3 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/gh.tgz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz" \
 && echo "$SUM  /tmp/gh.tgz" | sha256sum -c - \
 && tar -xzf /tmp/gh.tgz -C /tmp \
 && install -m 0755 "/tmp/gh_${GH_VERSION}_linux_${TARGETARCH}/bin/gh" /usr/local/bin/gh

# ---- runtime: production deps + compiled output only, unprivileged ----
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out /app
USER node
CMD ["node", "dist/main.js"]

# ---- cli-runtime: the cli-runner app plus gh (root-owned, not writable by the unprivileged user) ----
FROM runtime AS cli-runtime
COPY --from=gh /usr/local/bin/gh /usr/local/bin/gh
# gh is a Go binary: it verifies TLS against the system CA store, which the slim Node image lacks (Node bundles its own).
COPY --from=gh /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt

# ---- coding-runtime: the coding-runner app plus what Claude Code needs to work on a repository (docs/CODING.md).
# Claude Code itself is the native binary in the Agent SDK's per-platform package (linux-arm64 / linux-x64), which
# pnpm installs for the architecture being built. git, gh (a read-only token at most) and pnpm for running tests,
# python3 (with venv) for scripts and for building documents from libraries Claude installs in the task directory.
FROM runtime AS coding-runtime
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates python3 python3-venv \
 && apt-get clean && rm -rf /var/lib/apt/lists/* \
 && npm install -g pnpm@12.23.0 \
 && mkdir -p /work && chown node:node /work
COPY --from=gh /usr/local/bin/gh /usr/local/bin/gh
USER node
ENV HOME=/work/home CODING_WORKDIR=/work
