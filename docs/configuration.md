# Configuration, environment and tests

## Claude Code configuration

This repo ships no API keys or credentials. The server reads your local Claude Code setup:

- `~/.claude/settings.json` — model, provider, keys (also writable by cc-switch)
- `~/.claude/CLAUDE.md` — global instructions
- `~/.mcp.json` / `~/.claude.json` — MCP servers

Configure Claude Code itself before running the desktop app.

## Environment variables

| Variable | Description |
|---|---|
| `CCGADESKTOP_DIR` | Server source directory; falls back to the monorepo `server/` |
| `CCGADESKTOP_START_PORT` | Panel start page port, default `9411` |
| `CCGADESKTOP_CDP_PORT` | Electron CDP port, default `9333` |
| `CCGADESKTOP_CDP_PROXY_PORT` | CDP filtering proxy port, default `9223` |
| `CCGADESKTOP_NOTIFY=0` | Disable desktop notifications (test instances) |
| `CCGADESKTOP_PREVIEW_DIRS` | Allow-list for artifact previews, semicolon separated |
| `CCGADESKTOP_SHOTS_DIR` | Panel screenshot output directory |
| `CCGADESKTOP_ALLOW_LAN=1` | Allow LAN access to the server (not recommended) |
| `CCGADESKTOP_ENABLE_MCP=0` | Disable server-side MCP injection |

If the repo does not live at `D:\ccgadesktop`, set `CCGADESKTOP_DIR` to your `server/` path and run `npm start` in `desktop/`.

## Tests

```powershell
cd desktop
node tests\panel-tabs.test.js
node tests\web-url.test.mjs
node --test tests\artifact-preview.test.mjs
node --test tests\tool-events-client.test.js
```

Browser-based tests need `playwright-core` and Edge; some tests require `CCGADESKTOP_DESKTOP`. See [desktop/tests/README.md](../desktop/tests/README.md).

## Security notes

- Binds `127.0.0.1` only by default and validates Host / Origin. Do not enable LAN mode without extra protection.
- Preview endpoints serve only allow-listed directories and re-check the resolved `realpath` to block symlink escapes.
- No `node_modules`, `.env`, `auth.json`, `.npmrc` or local run artifacts are committed; screenshots are redacted demos.
