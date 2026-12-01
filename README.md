# cc-GAdesktop

**A desktop frontend for the Claude Code CLI** — Electron shell + multi-tab panel + live tool views + background sessions + artifact previews.

Independent product by Ang Gao; the server component derives from an MIT-licensed upstream project (THIRD_PARTY_NOTICES.md). 中文说明: [README.zh.md](README.zh.md)

## Screenshots

| Start | Chat + live panel | Themes |
|---|---|---|
| ![](docs/screenshots/01-start.png) | ![](docs/screenshots/02-chat-panel.png) | ![](docs/screenshots/03-themes.png) |

More screenshots and visual details: docs/showcase.md

## Features

- **Desktop shell** — Electron window + resizable right-side tabbed panel (WebContentsView), light/dark chrome.
- **Tool to view routing** — Blender, desktop automation and AI-opened pages switch the panel automatically; other tool calls stream into an activity monitor.
- **Artifact previews** — image / PDF / Office / video paths open in the panel: zoom, pan, fit, download, reveal.
- **Background sessions** — new sessions do not kill running tasks; up to 3 in parallel; interject mid-run.
- **Permissions** — FIFO permission and question cards, host-side "allow all", timeouts, disconnect handling.
- **MCP panel** — status, tool count, enable/disable, reconnect; model picker and token usage.
- **Secure by default** — binds 127.0.0.1, validates Host/Origin, allow-listed preview paths with realpath checks.

## Requirements

Windows 10/11, Node.js 22+ (24 recommended), npm; optional Python 3.11 + Pillow and ffmpeg.

## Quick start

```
git clone https://github.com/Gaoang623/cc-GAdesktop.git
cd cc-GAdesktop/server && npm install
cd ../desktop && npm install && .\start-dev.cmd
```

No API keys ship here: the server reads ~/.claude/settings.json, CLAUDE.md and .mcp.json, so set up Claude Code first.

## Docs

- [Configuration, environment variables, tests, security](docs/configuration.md)
- [Screenshots and visual details](docs/showcase.md)

## License

MIT © 2026 Ang Gao
