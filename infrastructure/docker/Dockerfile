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

# ---- runtime: production deps + compiled output only, unprivileged ----
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out /app
USER node
CMD ["node", "dist/main.js"]
