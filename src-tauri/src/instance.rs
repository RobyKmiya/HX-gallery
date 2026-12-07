//! 单实例守卫。
//!
//! 背景：应用原来允许多开。每开一次就多一个进程、多一份 WebView2 用户数据目录占用，
//! 关闭时只要有一个实例没退干净，`archive-gallery.exe` 就被锁住，
//! 重新打包会失败、装完新版打开看到的还是旧界面。
//!
//! 做法：启动时先抢一个命名互斥体。
//! - 抢到 → 本进程是唯一实例，把守卫交给 Tauri 托管，活到进程结束；
//! - 抢不到 → 已有实例在跑，把它的窗口恢复并置前，然后本进程立刻退出。
//!
//! 不引 `tauri-plugin-single-instance`：该插件目前只有 3.0.0-alpha 预发布版，
//! 而这里需要的语义只有「独占 + 唤醒已有窗口」，用 Win32 原语更稳、也没有新依赖风险。

#[cfg(windows)]
mod platform {
    use std::ffi::c_void;

    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, EnumWindows, GetWindowTextLengthW, GetWindowTextW, IsIconic,
        IsWindowVisible, PostMessageW, SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW,
    };

    /// 互斥体名字。`Local\` 前缀表示只在当前登录会话内互斥，
    /// 多用户同机时互不干扰，也比 `Global\` 少一类权限问题。
    const MUTEX_NAME: &str = "Local\\com.archivegallery.desktop.single-instance";

    /// 唤醒已有窗口用的自定义消息（WM_APP + 1 起是安全的自定义区间）。
    const WM_SHOW_INSTANCE: u32 = 0x8000 + 1;

    /// 兜底匹配用的标题前缀。
    ///
    /// 主窗是 `影画匣 · 本地画廊`（以「影」开头），拆出去的独立窗是
    /// `画匣 · 独立标签` / `画匣 · 内建浏览器` / `画匣 · 下载`（以「画」开头）。
    /// 两个前缀都要认，否则主窗在精确匹配失效时连兜底都捞不回来。
    const WINDOW_TITLE_PREFIXES: [&str; 2] = ["影画匣", "画匣"];

    /// 主窗的完整标题（`tauri.conf.json` → `app.windows[label="main"].title`）。
    ///
    /// 光按前缀「画匣」匹配会误伤拆出的独立窗（`画匣 · 独立标签`）：
    /// 两个窗都以「画匣」开头，EnumWindows 先撞上哪个就把哪个提到前面，
    /// 用户点桌面图标想回主窗主页，结果弹的是拆出去的标签窗
    /// （2026-11-28 实机反馈）。所以优先精确匹配主窗标题。
    ///
    /// ## 1.5.6：改成构建期从配置注入
    ///
    /// 这里原本手写 `"画匣 · 本地画廊"`，而配置里早就是
    /// `"影画匣 · 本地画廊"` —— 两处漂移导致精确匹配失效，
    /// 且 `"影画匣 · 本地画廊".starts_with("画匣")` 也是 false，
    /// 连兜底都匹配不上主窗，`wake_existing()` 恒返回 false，
    /// 表现是「应用已在运行，再点桌面图标没反应」。
    ///
    /// 现在由 `build.rs` 从 `tauri.conf.json` 读出后经环境变量注入，
    /// 配置是唯一真源 —— 以后改标题只改 `tauri.conf.json` 一处。
    const MAIN_WINDOW_TITLE: &str = env!("HX_MAIN_WINDOW_TITLE");

    /// 持有就代表本进程是唯一实例；Drop 时释放。
    pub struct InstanceGuard {
        handle: HANDLE,
    }

    // 互斥体句柄可以被任意线程接管，声明成 Send/Sync 是安全的。
    unsafe impl Send for InstanceGuard {}
    unsafe impl Sync for InstanceGuard {}

    impl Drop for InstanceGuard {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe { CloseHandle(self.handle) };
            }
        }
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// 尝试成为唯一实例。`Some` = 抢到了，可以继续启动；`None` = 已有实例。
    pub fn acquire() -> Option<InstanceGuard> {
        let name = wide(MUTEX_NAME);
        // null 的 SECURITY_ATTRIBUTES 即默认安全描述符。
        let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };

        if handle.is_null() {
            // 建不出互斥体（极少见：句柄耗尽）。宁可让用户能用，
            // 也不要因为守卫失败而开不了应用。
            eprintln!("单实例互斥体创建失败，按未加守卫处理");
            return None;
        }

        // CreateMutexW 在「名字已存在」时同样返回有效句柄，
        // 必须看 GetLastError 才能区分「我创建的」和「别人已创建」。
        let already = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
        if already {
            unsafe { CloseHandle(handle) };
            return None;
        }

        Some(InstanceGuard { handle })
    }

    struct Search {
        /// 精确命中主窗（最高优先级，命中即停）。
        exact: *mut c_void,
        visible: *mut c_void,
        any: *mut c_void,
    }

    unsafe extern "system" fn enum_proc(hwnd: *mut c_void, lparam: isize) -> i32 {
        let search = unsafe { &mut *(lparam as *mut Search) };
        let length = unsafe { GetWindowTextLengthW(hwnd) };
        if length <= 0 {
            return 1;
        }
        let mut buffer = vec![0u16; (length + 1) as usize];
        let copied = unsafe { GetWindowTextW(hwnd, buffer.as_mut_ptr(), length + 1) };
        if copied <= 0 {
            return 1;
        }
        let title = String::from_utf16_lossy(&buffer[..copied as usize]);
        // 主窗优先：不管可见与否都认它（老板键藏起来时也要能唤回）。
        if title == MAIN_WINDOW_TITLE {
            search.exact = hwnd;
            return 0;
        }
        if WINDOW_TITLE_PREFIXES.iter().any(|p| title.starts_with(p)) {
            if unsafe { IsWindowVisible(hwnd) } != 0 {
                if search.visible.is_null() {
                    search.visible = hwnd; // 记下可见的，但继续找主窗
                }
                return 1;
            }
            if search.any.is_null() {
                search.any = hwnd; // 先记下不可见的，继续找可见的
            }
        }
        1
    }

    /// 让已在运行的那个实例把窗口显示出来并置前。
    ///
    /// 不按窗口类名查找：Tauri 2 的窗口类名是内部分配的，不是产品名。
    /// 这里用 `EnumWindows` 按标题前缀匹配。
    pub fn wake_existing() -> bool {
        let mut search = Search {
            exact: std::ptr::null_mut(),
            visible: std::ptr::null_mut(),
            any: std::ptr::null_mut(),
        };
        unsafe {
            EnumWindows(Some(enum_proc), &mut search as *mut Search as isize);
        }

        // 主窗 > 可见的「画匣*」窗 > 任意「画匣*」窗。
        let target = if !search.exact.is_null() {
            search.exact
        } else if !search.visible.is_null() {
            search.visible
        } else if !search.any.is_null() {
            search.any
        } else {
            return false;
        };

        unsafe {
            // 最小化的先还原，隐藏的（老板键）直接 show——两种都覆盖。
            if IsIconic(target) != 0 {
                ShowWindow(target, SW_RESTORE);
            } else {
                ShowWindow(target, SW_SHOW);
            }
            // SetForegroundWindow 受前台权限限制常静默失败，补 BringWindowToTop
            // 把窗口提到 Z 序顶部，至少不会被别的窗盖住（2026-11-28 反馈：
            // 点桌面图标窗口没到前面，看着像「没反应」）。
            SetForegroundWindow(target);
            BringWindowToTop(target);
            // 也用消息通知对方自己 set_focus：对方进程处理消息时置前更容易成功。
            PostMessageW(target, WM_SHOW_INSTANCE, 0, 0);
        }
        true
    }
}

#[cfg(not(windows))]
mod platform {
    pub struct InstanceGuard;

    pub fn acquire() -> Option<InstanceGuard> {
        Some(InstanceGuard)
    }

    pub fn wake_existing() -> bool {
        false
    }
}

pub use platform::{acquire, wake_existing, InstanceGuard};

use crate::startup::PrevState;

/// 抢单实例；抢不到就判断对方到底是「正在启动」「已卡死」还是「正常运行」。
///
/// ## 为什么要分这三种
///
/// 1.5.6 之前这里只有一条路：`acquire()` 失败 → `wake_existing()` 失败 → 静默
/// `return`。GUI 子系统下 `eprintln!` 没有落点，于是「上一个实例卡在 WebView2
/// 初始化、窗口还没建出来」这种情况，用户看到的就是**双击图标毫无反应**，
/// 而且会一直没反应（互斥体被那个僵着的进程捏着），只能去任务管理器结束它。
///
/// 现在：
/// - 对方刚起来不到 90 秒且没到 ready → 正在启动，先多次尝试唤回，仍然不行就
///   明确告诉用户「正在启动中」并退出（不抢、不误杀）；
/// - 对方超过 90 秒还没 ready（或进程已经没了）→ 判定卡死，结束它，接管启动；
/// - 对方已经 ready 却找不到窗口 → 大概率被老板键藏了/窗口没挂标题，提示用户
///   用 Ctrl+Shift+H 或再点一次，绝不杀。
pub fn acquire_or_takeover() -> Option<InstanceGuard> {
    if let Some(guard) = acquire() {
        return Some(guard);
    }

    // 已有实例。先给几秒钟的耐心：对方可能刚好在建窗，标题还没挂上。
    for attempt in 0..10 {
        if wake_existing() {
            crate::startup::note(format!(
                "已有实例在运行，第 {} 次尝试唤回窗口成功，本次启动退出",
                attempt + 1
            ));
            return None;
        }
        std::thread::sleep(std::time::Duration::from_millis(300));
    }

    match crate::startup::read_previous() {
        PrevState::Starting(prev) => {
            crate::startup::note(format!(
                "已有实例正在启动（pid={}，阶段={}，{:.1} 秒前），本次启动退出",
                prev.pid,
                prev.phase,
                prev.age_ms as f64 / 1000.0
            ));
            // 启动超过 8 秒还唤不回窗口，用户会以为点坏了，给一句人话。
            if prev.age_ms > 8_000 {
                crate::startup::alert(
                    "影画匣正在启动",
                    "上一次启动还在进行，窗口马上就会出来。\n请稍等几秒，不要重复点击。",
                );
            }
            None
        }
        PrevState::Running(prev) => {
            crate::startup::note(format!(
                "已有实例在正常运行（pid={}），但没能把窗口提到前面",
                prev.pid
            ));
            crate::startup::alert(
                "影画匣已经在运行",
                "窗口没能显示出来。\n可以试按 Ctrl+Shift+H 唤回，或在任务栏找一下影画匣。",
            );
            None
        }
        PrevState::Stuck(prev) => {
            crate::startup::note(format!(
                "上一次启动卡死（pid={}，阶段={}，{:.0} 秒前），结束它并接管启动",
                prev.pid,
                prev.phase,
                prev.age_ms as f64 / 1000.0
            ));
            // M1.8：把「上次卡在哪一阶段、卡了多久」落盘，诊断页下次启动能看见。
            crate::startup::note_prev_stuck(&prev.phase, prev.age_ms);
            if crate::startup::pid_alive(prev.pid) {
                let _ = crate::startup::kill_pid(prev.pid);
            }
            // 进程退出到句柄释放之间有几十毫秒的空窗，重试几次把它等回来。
            for _ in 0..30 {
                if let Some(guard) = acquire() {
                    crate::startup::note("已接管上次卡死的实例，继续启动");
                    return Some(guard);
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            crate::startup::alert(
                "影画匣启动失败",
                "上一次启动卡住了，自动清理没有成功。\n请打开任务管理器结束 archive-gallery.exe 后再启动。",
            );
            None
        }
        PrevState::None => {
            crate::startup::note("互斥体被占用，但读不到上一次的启动现场（startup.json 缺失）");
            crate::startup::alert(
                "影画匣已经在运行",
                "没能找到它的窗口。\n可以试按 Ctrl+Shift+H 唤回，或在任务管理器结束 archive-gallery.exe 后重新启动。",
            );
            None
        }
    }
}
