# cc-GAdesktop

**自研的 Claude Code CLI 桌面前端**：Electron 外壳 + 多标签浏览面板 + 实时工具视图 + 后台会话 + 工具产物预览。

> 这是 Ang_Gao 的独立产品。服务端组件源自一个 MIT 许可的上游项目；第三方声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 界面预览

> 截图中的个人路径和会话标题已做隐私模糊处理。

### 开始页：把工作台放进一张壁纸

![开始页](docs/screenshots/01-start.png)

### 对话 + 右侧实时面板：AI 的工作过程是可见的

![对话与实时面板](docs/screenshots/02-chat-panel.png)

### 会话 + 背景主题：工作环境也可以有气质

![会话与主题](docs/screenshots/03-themes.png)

完整的三页说明、功能亮点、视觉细节和 12 处动效见 [docs/showcase.md](docs/showcase.md)。

## 功能

- **桌面外壳**：Electron 主窗口 + 右侧多标签浏览面板（WebContentsView），支持拖拽宽度、缩放、深浅色窗口条。
- **工具 → 视图自动路由**：Blender / 桌面自动化 / AI 打开的网页 / 面板操作会自动切到对应视图；其它操作显示在「AI 操作监视器」。
- **工具产物预览**：生成类工具返回图片 / PDF / Office / 视频路径时，右侧面板自动打开预览（缩放、拖动、适应、下载、复制路径、资源管理器定位）；面板收起时自动展开。
- **后台会话**：切换/新建会话不打断正在跑的任务，支持运行中插话；同时最多 3 个后台任务。
- **权限与问答**：权限卡 / 问答卡 FIFO 排队，支持「允许所有」宿主侧放行、超时与断线收尾。
- **MCP 管理**：面板内查看状态、工具数、启用/禁用、失败重连；模型选择器与 token 用量展示。
- **安全默认**：服务端只监听 `127.0.0.1`，校验 Host / Origin；预览接口有目录白名单 + realpath 校验。

## 仓库结构

```text
cc-GAdesktop/
├── server/      Claude Code Web UI 服务端（Node + WebSocket + Agent SDK）
├── desktop/     Electron 桌面外壳（面板、直播、通知、测试）
├── LICENSE
└── THIRD_PARTY_NOTICES.md
```

## 环境要求

- **Windows 10/11**（当前主要开发和验证平台）
- **Node.js 22+**（推荐 24）
- npm
- 可选：Python 3.11 + Pillow、ffmpeg（用于窗口/桌面实时画面）

## 快速开始

```powershell
git clone https://github.com/Gaoang623/cc-GAdesktop.git
cd cc-GAdesktop

cd server
npm install

cd ../desktop
npm install
```

启动方式二选一：

**A. 桌面直接拉起服务端（推荐）**

```powershell
cd desktop
.\start-dev.cmd
```

`start-dev.cmd` 会把 `CCGADESKTOP_DIR` 指向本仓库的 `server/` 并启动 Electron。桌面会优先附着已运行的 3000 服务，否则自动 spawn 服务端。

**B. 两个终端分别启动**

```powershell
# 终端 1
cd server
npm start        # http://127.0.0.1:3000

# 终端 2
cd desktop
npm start
```

如果仓库不在 `D:\ccgadesktop`，设置服务端目录：

```powershell
$env:CCGADESKTOP_DIR = "D:\你的路径\cc-GAdesktop\server"
npm start
```

## Claude Code / 模型配置

本项目不包含任何 API Key 或登录凭据。服务端使用本机的 Claude Code 配置：

- `~/.claude/settings.json`（模型、供应商、密钥；也可由 cc-switch 写入）
- `~/.claude/CLAUDE.md`（全局约定）
- `~/.mcp.json` / `~/.claude.json`（MCP 服务器）

请在运行前先配置好 Claude Code 本身。

## 常用环境变量

| 变量 | 说明 |
|---|---|
| `CCGADESKTOP_DIR` | 服务端源码目录；桌面未设置时优先找 monorepo 的 `server/` |
| `CCGADESKTOP_START_PORT` | 面板起始页本地服务端口，默认 `9411` |
| `CCGADESKTOP_CDP_PORT` | Electron CDP 端口，默认 `9333` |
| `CCGADESKTOP_CDP_PROXY_PORT` | CDP 过滤代理端口，默认 `9223` |
| `CCGADESKTOP_NOTIFY=0` | 关闭桌面通知（测试实例用） |
| `CCGADESKTOP_PREVIEW_DIRS` | 工具产物预览白名单，分号分隔 |
| `CCGADESKTOP_SHOTS_DIR` | 面板截图目录 |
| `CCGADESKTOP_ALLOW_LAN=1` | 允许局域网访问服务端（默认只允许本机，不建议） |
| `CCGADESKTOP_ENABLE_MCP=0` | 关闭服务端 MCP 注入 |

## 测试

```powershell
cd desktop
$env:CCGADESKTOP_SERVER = "D:\你的路径\cc-GAdesktop\server"
node tests\panel-tabs.test.js
node tests\web-url.test.mjs
node --test tests\artifact-preview.test.mjs
node --test tests\tool-events-client.test.js
```

浏览器类测试需要 `playwright-core` 和 Edge；部分测试需要设置 `CCGADESKTOP_DESKTOP`。详见 [desktop/tests/README.md](desktop/tests/README.md)。

## 安全说明

- 服务端默认只监听 `127.0.0.1`，并校验 Host / Origin；不要在没有额外防护的情况下开启局域网模式。
- 预览接口只允许白名单目录内的文件，并对 `realpath` 再校验，防止符号链接逃逸。
- 仓库不包含 `node_modules`、`.env`、`auth.json`、`.npmrc` 或本地运行产物；`docs/screenshots` 是脱敏后的演示截图。

## License

[MIT](LICENSE) © 2026 Ang_Gao

第三方组件与上游许可声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
