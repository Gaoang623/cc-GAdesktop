# cc-GAdesktop Server

cc-GAdesktop 的服务端组件：Node.js HTTP + WebSocket 服务，封装 Claude Agent SDK，向桌面外壳提供对话、MCP、工具事件和网页前端。

## 运行

```powershell
npm install
npm start          # http://127.0.0.1:3000
```

端口被占用时会自动向后寻找可用端口。

## 结构

```text
bin/ccgadesktop.js     CLI 入口
server/index.js        HTTP + WebSocket + /tool-events
server/ws-handler.js   会话 / 权限 / 工具事件
server/claude-service.js  Agent SDK 封装、MCP 注入
server/artifact-path.js 工具产物路径提取
frontend/              纯 HTML/CSS/JS 前端
```

## 配置

- 模型/供应商/密钥读取本机 Claude Code 配置（`~/.claude/settings.json` 等），不随仓库提供。
- `CCGADESKTOP_ALLOW_LAN=1`：允许局域网访问（默认只监听 `127.0.0.1`）。
- `CCGADESKTOP_ENABLE_MCP=0`：关闭 MCP 注入。

## 安全

默认只监听本机，并校验 Host / Origin；不要在没有额外防护的情况下开启局域网模式。

## License

MIT。第三方声明见仓库根目录 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
