"""枚举 archive-gallery 进程的所有顶层窗口：标题、可见性、矩形、最小化状态。"""
import ctypes
import ctypes.wintypes as wt
import subprocess

user32 = ctypes.WinDLL("user32", use_last_error=True)

EnumWindows = user32.EnumWindows
EnumWindowsProc = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
GetWindowTextW = user32.GetWindowTextW
GetWindowTextLengthW = user32.GetWindowTextLengthW
GetWindowThreadProcessId = user32.GetWindowThreadProcessId
IsWindowVisible = user32.IsWindowVisible
IsIconic = user32.IsIconic
GetWindowRect = user32.GetWindowRect
GetClassNameW = user32.GetClassNameW


class RECT(ctypes.Structure):
    _fields_ = [("left", wt.LONG), ("top", wt.LONG), ("right", wt.LONG), ("bottom", wt.LONG)]


pids = set()
out = subprocess.run(
    ["tasklist", "/FI", "IMAGENAME eq archive-gallery.exe", "/FO", "CSV", "/NH"],
    capture_output=True, text=True, encoding="gbk", errors="ignore",
).stdout
for line in out.splitlines():
    parts = [p.strip('"') for p in line.split('","')]
    if len(parts) >= 2 and parts[1].isdigit():
        pids.add(int(parts[1]))
print("pids:", pids)

rows = []


def cb(hwnd, lparam):
    pid = wt.DWORD()
    GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    if pid.value not in pids:
        return True
    length = GetWindowTextLengthW(hwnd)
    buf = ctypes.create_unicode_buffer(length + 1)
    GetWindowTextW(hwnd, buf, length + 1)
    cls = ctypes.create_unicode_buffer(256)
    GetClassNameW(hwnd, cls, 256)
    rect = RECT()
    GetWindowRect(hwnd, ctypes.byref(rect))
    rows.append({
        "hwnd": hwnd,
        "title": buf.value,
        "class": cls.value,
        "visible": bool(IsWindowVisible(hwnd)),
        "minimized": bool(IsIconic(hwnd)),
        "rect": (rect.left, rect.top, rect.right, rect.bottom),
        "w": rect.right - rect.left,
        "h": rect.bottom - rect.top,
    })
    return True


EnumWindows(EnumWindowsProc(cb), 0)

for r in rows:
    print(f"hwnd={r['hwnd']} class={r['class']!r} visible={r['visible']} min={r['minimized']} "
          f"rect={r['rect']} size={r['w']}x{r['h']} title={r['title']!r}")

if not rows:
    print("没有找到该进程的任何顶层窗口")
