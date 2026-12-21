# Deprecated build path.
# Use the repository-root Dockerfile instead:
#   docker build -f Dockerfile --build-arg APP=mcp -t engram-mcp .
#   docker compose up --build
#
# This stub intentionally fails so CI/scripts do not silently build an outdated image.
FROM node:22-alpine
RUN printf '%s\n' \
  "apps/mcp/Dockerfile is retired." \
  "Build from the monorepo root:" \
  "  docker build -f Dockerfile --build-arg APP=mcp -t engram-mcp ." \
  >&2 && exit 1
