"""枚举所有显示器：工作区矩形、DPI 缩放。"""
import ctypes
import ctypes.wintypes as wt

user32 = ctypes.WinDLL("user32", use_last_error=True)
shcore = ctypes.WinDLL("shcore", use_last_error=True)


class RECT(ctypes.Structure):
    _fields_ = [("left", wt.LONG), ("top", wt.LONG), ("right", wt.LONG), ("bottom", wt.LONG)]


class MONITORINFOEXW(ctypes.Structure):
    _fields_ = [
        ("cbSize", wt.DWORD),
        ("rcMonitor", RECT),
        ("rcWork", RECT),
        ("dwFlags", wt.DWORD),
        ("szDevice", wt.WCHAR * 32),
    ]


MONITORENUMPROC = ctypes.WINFUNCTYPE(wt.BOOL, wt.HMONITOR, wt.HDC, ctypes.POINTER(RECT), wt.LPARAM)
monitors = []


def cb(hmon, hdc, lprect, lparam):
    info = MONITORINFOEXW()
    info.cbSize = ctypes.sizeof(MONITORINFOEXW)
    user32.GetMonitorInfoW(hmon, ctypes.byref(info))
    dpi_x, dpi_y = wt.UINT(), wt.UINT()
    try:
        shcore.GetDpiForMonitor(hmon, 0, ctypes.byref(dpi_x), ctypes.byref(dpi_y))
        scale = dpi_x.value / 96.0
    except Exception:
        scale = None
    r = info.rcMonitor
    w = info.rcWork
    monitors.append((info.szDevice, (r.left, r.top, r.right, r.bottom),
                     (w.left, w.top, w.right, w.bottom), scale,
                     bool(info.dwFlags & 1)))
    return True


user32.EnumDisplayMonitors(0, 0, MONITORENUMPROC(cb), 0)

try:
    awareness = shcore.GetProcessDpiAwareness
except AttributeError:
    awareness = None

for dev, rect, work, scale, primary in monitors:
    w = rect[2] - rect[0]
    h = rect[3] - rect[1]
    print(f"{dev} primary={primary} monitor={rect} {w}x{h} work={work} scale={scale}")

print("virtual desktop:", user32.GetSystemMetrics(76), "x", user32.GetSystemMetrics(77),
      "at", user32.GetSystemMetrics(78), user32.GetSystemMetrics(79))
