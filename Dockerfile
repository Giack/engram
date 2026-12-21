# Engram — multi-stage production image (Node 22 Alpine, pruned pnpm deploy).
# Build MCP (default):  docker build -t engram-mcp .
# apps/web (Next standalone): prefer `pnpm --filter @engram/web build && next start`
#   or a Next-oriented Dockerfile; APP=web deploy layout differs from MCP's dist/node.js.
# Keep APP=mcp as the supported Docker target; web deploys as a second Vercel project.
ARG APP=mcp
ARG PNPM_VERSION=10.33.4

FROM node:22-alpine AS base
ARG PNPM_VERSION
RUN corepack enable && corepack prepare "pnpm@${PNPM_VERSION}" --activate
WORKDIR /app

FROM base AS deps
ARG APP
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY packages/core/package.json packages/core/
COPY apps/${APP}/package.json apps/${APP}/
RUN pnpm install --frozen-lockfile

FROM base AS build
ARG APP
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=deps /app/apps/${APP}/node_modules ./apps/${APP}/node_modules
COPY . .
RUN pnpm --filter @engram/core build \
  && pnpm --filter "@engram/${APP}" build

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

# Pruned production package for the selected app (pnpm v10 legacy deploy).
RUN pnpm --filter "@engram/${APP}" --prod deploy --legacy /out \
  && mkdir -p /out/db /out/migrate-dist \
  && cp -R /app/db/migrations /out/db/migrations \
  && cp -R /app/migrate-dist/. /out/migrate-dist/

FROM node:22-alpine AS runner
ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0
ENV SKILLS_DIR=/app/skills

RUN addgroup -S engram && adduser -S engram -G engram \
  && apk add --no-cache wget

WORKDIR /app
COPY --from=build --chown=engram:engram /out/ ./
COPY --chown=engram:engram docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh

USER engram
EXPOSE 8787
ENTRYPOINT ["/app/docker-entrypoint.sh"]
