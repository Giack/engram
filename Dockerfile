# Engram — multi-stage, multi-target production image (Node 22 Alpine).
# Build MCP (default):  docker build -t engram-mcp .
#                   or: docker build --target mcp -t engram-mcp .
# Build Web dashboard:  docker build --target web -t engram-web .
#                   or: docker build --build-arg APP=web -t engram-web .
ARG APP=mcp
ARG PNPM_VERSION=10.33.4

FROM node:22-alpine AS base
ARG PNPM_VERSION
RUN corepack enable && corepack prepare "pnpm@${PNPM_VERSION}" --activate
WORKDIR /app

# --- MCP server (Hono + standalone migrate CLI) ---
FROM base AS deps-mcp
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY packages/core/package.json packages/core/
COPY apps/mcp/package.json apps/mcp/
RUN pnpm install --frozen-lockfile

FROM base AS build-mcp
COPY --from=deps-mcp /app/node_modules ./node_modules
COPY --from=deps-mcp /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=deps-mcp /app/apps/mcp/node_modules ./apps/mcp/node_modules
COPY . .
RUN pnpm --filter @engram/core build \
  && pnpm --filter @engram/mcp build

# Compile standalone migrate CLI (ESM; no tsx in the runtime image).
RUN mkdir -p /app/migrate-dist \
  && pnpm exec tsc \
    scripts/lib/migrate.ts \
    scripts/migrate.ts \
    --rootDir scripts \
    --outDir /app/migrate-dist \
    --module ES2022 \
    --moduleResolution Bundler \
    --target ES2022 \
    --esModuleInterop \
    --skipLibCheck \
    --declaration false \
  && printf '%s\n' '{"type":"module"}' > /app/migrate-dist/package.json

# Pruned production package for apps/mcp (pnpm v10 legacy deploy).
RUN pnpm --filter @engram/mcp --prod deploy --legacy /out \
  && mkdir -p /out/db /out/migrate-dist \
  && cp -R /app/db/migrations /out/db/migrations \
  && cp -R /app/migrate-dist/. /out/migrate-dist/

FROM node:22-alpine AS mcp
ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0
ENV SKILLS_DIR=/app/skills

RUN addgroup -S engram && adduser -S engram -G engram \
  && apk add --no-cache wget

WORKDIR /app
COPY --from=build-mcp --chown=engram:engram /out/ ./
COPY --chown=engram:engram docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh

USER engram
EXPOSE 8787
ENTRYPOINT ["/app/docker-entrypoint.sh"]

# --- Web dashboard & OAuth 2.1 AS (Next.js standalone) ---
FROM base AS deps-web
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY packages/core/package.json packages/core/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile

FROM base AS build-web
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps-web /app/node_modules ./node_modules
COPY --from=deps-web /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=deps-web /app/apps/web/node_modules ./apps/web/node_modules
COPY . .
RUN pnpm --filter @engram/core build \
  && pnpm --filter @engram/web build \
  && mkdir -p /app/apps/web/public

FROM node:22-alpine AS web
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

RUN addgroup -S engram && adduser -S engram -G engram \
  && apk add --no-cache wget

WORKDIR /app
COPY --from=build-web --chown=engram:engram /app/apps/web/.next/standalone ./
COPY --from=build-web --chown=engram:engram /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=build-web --chown=engram:engram /app/apps/web/public ./apps/web/public

USER engram
EXPOSE 3000
CMD ["node", "apps/web/server.js"]

FROM ${APP} AS final
