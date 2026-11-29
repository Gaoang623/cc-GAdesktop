# cc-GAdesktop Desktop

cc-GAdesktop 的 Electron 桌面外壳：主窗口左侧是 Claude Code Web UI，右侧是多标签浏览面板；支持工具→视图自动路由、AI 操作监视器、后台会话和工具产物预览。

## 运行

先安装依赖：

```powershell
npm install
```

推荐直接运行：

```powershell
.\start-dev.cmd
```

或者手动设置服务端目录后启动：

```powershell
$env:CCGADESKTOP_DIR = "..\server"   # 或绝对路径
npm start
```

桌面会优先附着已运行的 3000 服务；没有则自动 spawn 服务端。

## 可选依赖

- Python 3.11 + Pillow：窗口实时画面（`scripts/window-live.py`）
- ffmpeg：整个桌面的 MJPEG 直播
- `CCGADESKTOP_PYTHON` / `CCGADESKTOP_LIVE_DIR` 可覆盖路径

## 结构

```text
src/main.js              主进程、工具→视图路由、IPC
src/config.js            端口、路径、标题
src/ccgadesktop/         服务端进程管理与 host
src/panel/               标签栏、起始页、监视器、直播、预览页
src/bridge/              往 Web UI 注入面板让位/拖拽条
src/notify/              Windows 通知与 AUMID
tests/                   面板、队列、权限、预览等回归测试
```

## 测试

见 [tests/README.md](tests/README.md)。

## License

MIT。第三方声明见仓库根目录 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
