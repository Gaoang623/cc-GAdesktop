# window-live.py — 单窗口实时捕获（PrintWindow 路径，可抓被其他窗口遮挡的目标窗口）
# 用法: python window-live.py <目标> [输出jpg] [间隔秒] [最大宽度]
#   目标 = 窗口标题子串（如 "Blender"），或 proc:<进程名>（如 proc:blender.exe —— 最稳，
#          只认该进程的"最大的可见窗口"，不会误抓标题里恰好带关键字的其它窗口）
#   python window-live.py --list          列出可抓取的可见窗口（JSON，供面板「直播」菜单）
# 例:   python window-live.py proc:blender.exe D:\ccgadesktop\.live-frames\b.jpg 1.0 1100
# 说明: PrintWindow(PW_RENDERFULLCONTENT) 让目标窗口自己渲染到内存 DC —— 不依赖它是否在最前面。
#       窗口「最小化」时无内容可渲染（任何截屏方式都一样），需保持窗口非最小化。
# 环境变量 WINLIVE_PARENT_WATCH=1：stdin 关闭（父进程退出/被强杀）即自退，杜绝孤儿抓帧进程。
#
# 2026-09-23 复审修正：只匹配可见窗口（原来会匹配到隐藏窗口）、proc: 进程名匹配、
#   帧文件原子替换（查看页不会读到半张图）、输出目录自动创建、日志去重（不再每秒刷屏）。
import sys, time, os
import ctypes
from ctypes import wintypes
from PIL import Image

user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32
kernel32 = ctypes.windll.kernel32

# ── 必须最先做：声明 DPI 感知 ──
# 不声明时，Windows 在高 DPI（如 150% 缩放）下给本进程"缩小后的虚拟坐标"：
# GetWindowRect 报 1721x1033，窗口实际却按 2580x1550 渲染 → PrintWindow 只抓到左上 2/3（右侧被裁掉）。
try:
    user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))   # PER_MONITOR_AWARE_V2（Win10 1703+）
except Exception:
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            user32.SetProcessDPIAware()
        except Exception:
            pass
try:
    dwmapi = ctypes.windll.dwmapi
except Exception:
    dwmapi = None

# ── 64 位安全的函数签名（缺 argtypes 会把 64 位 HWND 截断成 32 位）──
user32.GetWindowDC.restype = wintypes.HDC
user32.GetWindowDC.argtypes = [wintypes.HWND]
user32.PrintWindow.argtypes = [wintypes.HWND, wintypes.HDC, wintypes.UINT]
user32.PrintWindow.restype = wintypes.BOOL
user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
user32.IsWindow.argtypes = [wintypes.HWND]
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsWindowVisible.restype = wintypes.BOOL
user32.IsIconic.argtypes = [wintypes.HWND]
user32.IsIconic.restype = wintypes.BOOL
user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.c_void_p]
user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
user32.GetWindowTextLengthW.restype = ctypes.c_int
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
user32.GetWindowLongW.restype = ctypes.c_long
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowThreadProcessId.restype = wintypes.DWORD
EnumWindowsProc = ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
user32.EnumWindows.argtypes = [EnumWindowsProc, wintypes.LPARAM]
user32.EnumWindows.restype = wintypes.BOOL
gdi32.CreateCompatibleDC.restype = wintypes.HDC
gdi32.CreateCompatibleDC.argtypes = [wintypes.HDC]
gdi32.DeleteDC.argtypes = [wintypes.HDC]
gdi32.SelectObject.restype = ctypes.c_void_p
gdi32.SelectObject.argtypes = [wintypes.HDC, ctypes.c_void_p]
gdi32.DeleteObject.argtypes = [ctypes.c_void_p]
gdi32.CreateDIBSection.restype = ctypes.c_void_p
gdi32.CreateDIBSection.argtypes = [wintypes.HDC, ctypes.c_void_p, wintypes.UINT,
                                   ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD]
kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                                ctypes.POINTER(wintypes.DWORD)]
kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
if dwmapi is not None:
    dwmapi.DwmGetWindowAttribute.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
    dwmapi.DwmGetWindowAttribute.restype = ctypes.c_long

GWL_EXSTYLE = -20
WS_EX_TOOLWINDOW = 0x00000080
DWMWA_CLOAKED = 14
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
MIN_W, MIN_H = 200, 120   # 小于这个尺寸 = 最小化/无内容，拒绝出帧（否则会把图标大小的窗口拉伸成大花屏）

class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [('biSize', wintypes.DWORD), ('biWidth', wintypes.LONG), ('biHeight', wintypes.LONG),
                ('biPlanes', wintypes.WORD), ('biBitCount', wintypes.WORD),
                ('biCompression', wintypes.DWORD), ('biSizeImage', wintypes.DWORD),
                ('biXPelsPerMeter', wintypes.LONG), ('biYPelsPerMeter', wintypes.LONG),
                ('biClrUsed', wintypes.DWORD), ('biClrImportant', wintypes.DWORD)]

_pid_names = {}

def proc_name(hwnd):
    """窗口所属进程的 exe 名（小写，如 blender.exe）；取不到返回 ''。"""
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    if not pid.value:
        return ''
    if pid.value in _pid_names:
        return _pid_names[pid.value]
    name = ''
    h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
    if h:
        try:
            buf = ctypes.create_unicode_buffer(1024)
            n = wintypes.DWORD(1024)
            if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(n)):
                name = os.path.basename(buf.value).lower()
        finally:
            kernel32.CloseHandle(h)
    _pid_names[pid.value] = name
    return name

def is_cloaked(hwnd):
    if dwmapi is None:
        return False
    v = ctypes.c_int(0)
    try:
        if dwmapi.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, ctypes.byref(v), ctypes.sizeof(v)) == 0:
            return v.value != 0
    except Exception:
        pass
    return False

def window_size(hwnd):
    rect = wintypes.RECT()
    if not user32.GetWindowRect(hwnd, ctypes.byref(rect)):
        return 0, 0
    return rect.right - rect.left, rect.bottom - rect.top

def enum_visible():
    """所有"用户看得见"的顶层窗口：可见、未被 DWM 隐藏(cloaked)、非工具窗、有标题。"""
    hits = []
    @ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
    def cb(hwnd, _):
        try:
            if not user32.IsWindow(hwnd) or not user32.IsWindowVisible(hwnd):
                return True
            if user32.GetWindowLongW(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW:
                return True
            if is_cloaked(hwnd):
                return True
            n = user32.GetWindowTextLengthW(hwnd)
            if not n:
                return True
            buf = ctypes.create_unicode_buffer(n + 1)
            user32.GetWindowTextW(hwnd, buf, n + 1)
            if buf.value.strip():
                hits.append((hwnd, buf.value))
        except Exception:
            pass
        return True
    user32.EnumWindows(cb, 0)
    return hits

def find_windows(target):
    """target = 标题子串，或 proc:<exe>（取该进程面积最大的可见窗口优先）。"""
    wins = enum_visible()
    if target.lower().startswith('proc:'):
        exe = target[5:].strip().lower()
        mine = [(h, t) for (h, t) in wins if proc_name(h) == exe]
        mine.sort(key=lambda ht: window_size(ht[0])[0] * window_size(ht[0])[1], reverse=True)
        return mine
    sub = target.lower()
    return [(h, t) for (h, t) in wins if sub in t.lower()]

def save_atomic(img, path, quality):
    tmp = path + '.tmp'
    img.save(tmp, 'JPEG', quality=quality)
    for _ in range(3):
        try:
            os.replace(tmp, path)   # 原子替换：查看页不会读到写了一半的图
            return
        except OSError:
            time.sleep(0.05)        # 查看页恰好在读 → 稍等重试
    img.save(path, 'JPEG', quality=quality)

def capture(hwnd, path, max_width=1280, quality=72):
    if user32.IsIconic(hwnd):
        raise RuntimeError('window is minimized - restore it to see live view')
    w, h = window_size(hwnd)
    if w < MIN_W or h < MIN_H:
        raise RuntimeError('window too small (%dx%d) - minimized?' % (w, h))
    hdc = user32.GetWindowDC(hwnd)
    memdc = gdi32.CreateCompatibleDC(hdc)
    bi = BITMAPINFOHEADER()
    bi.biSize = ctypes.sizeof(BITMAPINFOHEADER)
    bi.biWidth, bi.biHeight = w, -h        # 负高度 = top-down
    bi.biPlanes, bi.biBitCount, bi.biCompression = 1, 32, 0
    ppv = ctypes.c_void_p()
    hbmp = gdi32.CreateDIBSection(memdc, ctypes.byref(bi), 0, ctypes.byref(ppv), None, 0)
    old = gdi32.SelectObject(memdc, hbmp)
    try:
        ok = user32.PrintWindow(hwnd, memdc, 2)   # 2 = PW_RENDERFULLCONTENT
        img = Image.frombuffer('RGBA', (w, h), ctypes.string_at(ppv, w * h * 4), 'raw', 'BGRA', 0, 1)
        if max_width and w > max_width:
            img = img.resize((max_width, max(1, int(h * max_width / w))), Image.LANCZOS)
        save_atomic(img.convert('RGB'), path, quality)
    finally:
        gdi32.SelectObject(memdc, old)
        gdi32.DeleteObject(hbmp)
        gdi32.DeleteDC(memdc)
        user32.ReleaseDC(hwnd, hdc)
    return ok, w, h

def start_parent_watch():
    """父进程（桌面应用）退出/被强杀 → stdin 管道关闭 → 读到 EOF → 立即退出。"""
    import threading
    def _watch():
        try:
            sys.stdin.buffer.read()
        except Exception:
            pass
        os._exit(0)
    threading.Thread(target=_watch, daemon=True).start()

def main():
    if len(sys.argv) < 2:
        print('usage: window-live.py <title-substr | proc:exe> [out.jpg] [interval] [max_width] | --list'); return 2
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    # --list：输出可抓取的窗口列表（JSON，供面板「直播」菜单点选）
    if sys.argv[1] == '--list':
        import json
        rows, seen = [], set()
        for hwnd, title in enum_visible():
            t = (title or '').strip()
            if t in seen or user32.IsIconic(hwnd):
                continue
            w, h = window_size(hwnd)
            if w < MIN_W or h < MIN_H:
                continue
            seen.add(t)
            rows.append({'title': t, 'w': w, 'h': h, 'proc': proc_name(hwnd)})
        print(json.dumps(rows[:40], ensure_ascii=False))
        return 0
    if os.environ.get('WINLIVE_PARENT_WATCH') == '1':
        start_parent_watch()
    target = sys.argv[1]
    out = sys.argv[2] if len(sys.argv) > 2 else r'D:\ccgadesktop\.live-frames\win_live.jpg'
    interval = float(sys.argv[3]) if len(sys.argv) > 3 else 1.0
    maxw = int(sys.argv[4]) if len(sys.argv) > 4 else 1280
    try:
        os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    except Exception:
        pass
    hwnd = None
    last_msg = None
    def say(msg):  # 只在状态变化时打印，避免每秒刷屏
        nonlocal last_msg
        if msg != last_msg:
            print('[win-live] ' + msg, flush=True)
            last_msg = msg
    say('watching "%s" -> %s (every %ss, max %spx)' % (target, out, interval, maxw))
    frames = 0
    while True:
        try:
            # 窗口没了/被隐藏 → 重新找；最小化不算"没了"（保留句柄，还原后自动继续出帧）
            if hwnd is not None and (not user32.IsWindow(hwnd) or not user32.IsWindowVisible(hwnd)):
                hwnd = None
            if hwnd is None:
                hits = find_windows(target)
                if not hits:
                    say('waiting: no visible window for "%s"' % target)
                    time.sleep(1.0); continue
                hwnd = hits[0][0]
                say('found: %r (hwnd=%s)' % (hits[0][1], hwnd))
            ok, w, h = capture(hwnd, out, maxw)
            frames += 1
            say('streaming %dx%d' % (w, h))
            if frames % 300 == 1:
                print('[win-live] frame #%d %dx%d size=%d' % (frames, w, h, os.path.getsize(out)), flush=True)
        except Exception as e:
            say('error: %s' % e)
            try:
                if hwnd is not None and not user32.IsWindow(hwnd):
                    hwnd = None
            except Exception:
                hwnd = None
        time.sleep(interval)
    return 0

if __name__ == '__main__':
    sys.exit(main())
