# Tests

默认服务端目录：`D:/ccgadesktop/server`。如果仓库不在这个路径，先设置：

```powershell
$env:CCGADESKTOP_SERVER = "D:\你的路径\cc-GAdesktop\server"
$env:CCGADESKTOP_DESKTOP = "D:\你的路径\cc-GAdesktop\desktop"
```

## 不需要模型 / 浏览器

```powershell
node tests\panel-tabs.test.js
node tests\web-url.test.mjs
node --test tests\artifact-preview.test.mjs
node --test tests\tool-events-client.test.js
node tests\queue-flow.test.mjs
node tests\permission-flow.test.mjs
node tests\turn-lifecycle.test.mjs
node tests\interrupt-safety.test.mjs
node tests\background-sessions.test.mjs
node --import "data:text/javascript,import { register } from 'node:module'; register('file:///D:/ccgadesktop/desktop/tests/fixtures/fake-loader.mjs', import.meta.url);" tests\turn-notify.test.js
```

## 需要 Playwright / Edge

先设置 `PLAYWRIGHT_CORE_PATH`（已有 `playwright-core` 的目录）：

- `frontend-compat.test.mjs`
- `frontend-visual.test.mjs`
- `rail-ui.test.mjs`
- `monitor-ui.test.mjs`
- `background-e2e.test.mjs`
- `titlebar-e2e.mjs`

## 需要真实模型（默认不跑）

- `orphan-flush.test.mjs`

## 访问控制测试

`access-security.test.mjs` 需要本机局域网 IP（默认 `192.168.1.100`）和测试端口：

```powershell
node tests\access-security.test.mjs 3010 <本机局域网IP> 0
node tests\access-security.test.mjs 3011 <本机局域网IP> 1
```
