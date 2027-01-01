# `@engram-team/cli`

Local-first CLI and stdio MCP server for [Engram](https://github.com/Giack/engram) — backed by embedded `@electric-sql/pglite` (same PostgreSQL schema, migrations, and FTS engine as Team/Cloud Postgres).

## Quickstart

```bash
# Audit existing Claude Code, Cursor, Codex & Grok memories (offline, read-only)
npx @engram-team/cli audit
npx @engram-team/cli audit --cwd-only --fail-on-secrets
npx @engram-team/cli audit --json

# Configure Claude Code, Cursor, and Codex + bootstrap ~/.engram/pgdata
npx @engram-team/cli init

# Start stdio MCP server directly
npx @engram-team/cli mcp

# Import existing coding-agent memories
npx @engram-team/cli import --source ~/.claude/projects

# Export everything to Markdown + YAML frontmatter (zero lock-in)
npx @engram-team/cli export --out ./memory-backup

# Compile compact CLAUDE.md / AGENTS.md / .cursor/rules/engram.mdc
npx @engram-team/cli compile-rules --target claude --project my-app

# Install / uninstall native hooks (Claude Code, Cursor, Git post-commit)
npx @engram-team/cli hooks install
npx @engram-team/cli hooks uninstall

# Flag code-grounded memories affected by git/PR changes
npx @engram-team/cli check-drift --base origin/main --fail-on-drift

# Promote local PGLite memories to a Team/Cloud Engram server
npx @engram-team/cli push --url https://engram.example.com/mcp --api-key sk_...
```

## License

[Apache-2.0](../../LICENSE)
