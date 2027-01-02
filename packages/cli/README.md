# `@engram-team/cli`

<p>
  <a href="https://www.npmjs.com/package/@engram-team/cli"><img alt="npm: @engram-team/cli" src="https://img.shields.io/npm/v/@engram-team/cli?label=%40engram-team%2Fcli&color=cb3837" /></a>
  <a href="https://github.com/Giack/engram/blob/main/LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" /></a>
  <a href="https://github.com/Giack/engram"><img alt="GitHub: Giack/engram" src="https://img.shields.io/badge/github-Giack%2Fengram-181717" /></a>
</p>

Local-first CLI and stdio MCP server for [Engram](https://github.com/Giack/engram) — backed by embedded `@electric-sql/pglite` (exact same PostgreSQL schema, migrations, and FTS engine as Team/Cloud Postgres), with native OAuth 2.1 authentication and cross-tool LLM setup.

> **Faster hooks (no `npx` overhead):** Install globally (`npm i -g @engram-team/cli`) or download a standalone single-file **Node SEA** binary (`darwin-arm64`, `linux-x64`, `win32-x64`) from [GitHub Releases](https://github.com/Giack/engram/releases). When `engram` is on `PATH`, `hooks install` and `init` invoke it directly.

## Quickstart

```bash
# Audit existing Claude Code, Cursor, Codex & Grok memories (offline, read-only)
npx @engram-team/cli audit
npx @engram-team/cli audit --cwd-only --fail-on-secrets
npx @engram-team/cli audit --json

# Configure Claude Code, Cursor, Codex, Gemini CLI, VS Code & Windsurf + bootstrap ~/.engram/pgdata
npx @engram-team/cli init

# Authenticate with a Team / Cloud Engram server via OAuth 2.1 browser flow (no manual API key)
npx @engram-team/cli login --url https://engram.example.com/mcp
npx @engram-team/cli whoami --url https://engram.example.com/mcp
npx @engram-team/cli logout --url https://engram.example.com/mcp

# Install / uninstall cross-tool LLM & Git hooks (claude, cursor, codex, gemini, copilot, windsurf, git)
npx @engram-team/cli hooks install
npx @engram-team/cli hooks install --url https://engram.example.com/mcp
npx @engram-team/cli hooks uninstall

# Import existing coding-agent memories
npx @engram-team/cli import --source ~/.claude/projects

# Export everything to Markdown + YAML frontmatter (zero lock-in)
npx @engram-team/cli export --out ./memory-backup

# Compile compact CLAUDE.md / AGENTS.md / .cursor/rules/engram.mdc
npx @engram-team/cli compile-rules --target claude --project my-app

# Flag code-grounded memories affected by git/PR changes
npx @engram-team/cli check-drift --base origin/main --fail-on-drift

# Promote local PGLite memories to a Team/Cloud Engram server (uses stored OAuth login)
npx @engram-team/cli push --url https://engram.example.com/mcp

# Start stdio MCP server directly
npx @engram-team/cli mcp
```

> **Headless CI / automation:** pass `--api-key sk_...` or set `ENGRAM_API_KEY` to override stored OAuth credentials (`~/.engram/credentials.json`, mode `0600`). `engram init` never copies `ENGRAM_API_KEY` or stored OAuth tokens into repository config files unless `--api-key` is explicitly provided.

## Commands

| Command | Description |
| --- | --- |
| `audit` | Offline, read-only audit for wasted bootstrap tokens, leaked secrets, and duplicates |
| `init` | Configure MCP clients (`claude`, `cursor`, `codex`, `gemini`, `vscode`, `windsurf`) and bootstrap local PGLite |
| `login` | Authenticate via OAuth 2.1 browser flow (RFC 9728/8414 + DCR + PKCE `S256` + auto-refresh) |
| `whoami` | Show active auth status for a remote Engram MCP endpoint |
| `logout` | Remove stored OAuth credentials (`--all` clears every endpoint) |
| `hooks` | Install or uninstall cross-tool hooks (`claude`, `cursor`, `codex`, `gemini`, `copilot`, `windsurf`, `git`) |
| `hook` | Run a native hook handler (`session-start`, `pre-compact`, `post-commit`) |
| `import` | Import memories from Claude Code, Codex, Grok Build, Cursor, or Markdown |
| `export` | Export memories to Markdown + YAML frontmatter |
| `compile-rules` | Generate compact `CLAUDE.md`, `AGENTS.md`, or `.cursor/rules/engram.mdc` |
| `check-drift` | Flag code-grounded (`code_refs`) memories affected by git/PR changes |
| `push` | Push local PGLite memories to a remote Team / Cloud Engram server |
| `mcp` | Start a stdio MCP server backed by local PGLite |

Full documentation, benchmarks, self-hosting guides, and security architecture: [github.com/Giack/engram](https://github.com/Giack/engram#readme).

## License

[Apache-2.0](../../LICENSE)
