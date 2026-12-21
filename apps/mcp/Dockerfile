# Engram MCP — multi-stage production image (pnpm)
FROM node:22-bookworm-slim AS base
RUN corepack enable && corepack prepare pnpm@10.33.4 --activate
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/core/package.json packages/core/
COPY apps/mcp/package.json apps/mcp/
RUN pnpm install --frozen-lockfile

FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=deps /app/apps/mcp/node_modules ./apps/mcp/node_modules
COPY . .
RUN pnpm --filter @engram/core build && pnpm --filter @engram/mcp build

FROM base AS runner
ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0
ENV SKILLS_DIR=/app/apps/mcp/skills

COPY --from=build /app/package.json /app/pnpm-workspace.yaml /app/pnpm-lock.yaml ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/core/package.json ./packages/core/
COPY --from=build /app/packages/core/dist ./packages/core/dist
COPY --from=build /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=build /app/apps/mcp/package.json ./apps/mcp/
COPY --from=build /app/apps/mcp/dist ./apps/mcp/dist
COPY --from=build /app/apps/mcp/node_modules ./apps/mcp/node_modules
COPY --from=build /app/apps/mcp/skills ./apps/mcp/skills
COPY --from=build /app/skills ./skills

USER node
EXPOSE 8787
CMD ["node", "apps/mcp/dist/node.js"]
