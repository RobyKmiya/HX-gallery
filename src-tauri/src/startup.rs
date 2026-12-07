//! 启动阶段的探针 + 卡死自愈（1.5.7）。
//!
//! ## 为什么需要这个模块
//!
//! 2026-12-06 装完 1.5.6 后，双击桌面图标「完全没反应」：没有窗口、没有日志、
//! 没有 AppCrash 记录。排查发现启动链上有一段**完全无记录的黑区**：
//!
//! 1. `applog::init` 写在 `setup` 闭包里，而 Tauri 的窗口创建发生在 `setup`
//!    **之前**（先按配置 build 两个 webview，再跑用户闭包）。主线程若卡在
//!    WebView2 初始化，`setup` 永远不会执行 —— 一行日志都不会有。
//! 2. 卡住的进程**仍然持有单实例互斥体**。用户再点图标 → `acquire()` 失败 →
//!    `wake_existing()` 找不到窗口 → 静默 `return`。GUI 子系统下 `eprintln!`
//!    没有地方可去，用户看到的就是「点了没反应」，且这个状态会一直持续，
//!    直到手动去任务管理器结束进程。
//!
//! 所以这里补三件事：
//!
//! - **阶段探针**：`begin / mutex / building / setup / ready` 五个阶段，
//!   每次切换就往 `app.log` 追加一行、并更新 `startup.json`（带 pid + 时间）。
//!   卡死之后能一眼看出停在哪一步。
//! - **看门狗**：启动 75 秒还没进入 `setup`（即卡在窗口/WebView2 创建），
//!   记一条 ERROR 后主动退出，把互斥体让出来 —— 下一次点击至少还能启动。
//! - **给后来者看的现场**：`startup.json` 里留着上一次启动的 pid 与阶段，
//!   新进程据此区分「对方正在启动」「对方卡死了」「对方在正常运行」，
//!   卡死就接管，不要再静默退出。
//!
//! 纪律：这里的写盘只发生在阶段切换（最多五次），不碰业务热路径。

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// 启动阶段。数值单调递增，判断「跑到哪了」直接比较大小。
pub const PHASE_BEGIN: u8 = 0;
pub const PHASE_MUTEX: u8 = 1;
pub const PHASE_BUILDING: u8 = 2;
pub const PHASE_SETUP: u8 = 3;
pub const PHASE_READY: u8 = 4;

/// 卡在 `setup` 之前的容忍时长。WebView2 冷启动在机械盘上偶尔要十几秒，
/// 75 秒已经远超正常范围，只有真卡死才会撞上。
const STUCK_AFTER_SECS: u64 = 30;

/// 判断「上一次启动是否还在进行中」的窗口：超过这个时长仍未 ready 就算卡死。
const STARTING_GRACE_MS: u64 = 90_000;

static PHASE: AtomicU8 = AtomicU8::new(PHASE_BEGIN);

/// M1.7：本次启动的阶段时间线（阶段名 + unix 毫秒），供诊断页画时间轴。
static TIMELINE: Mutex<Vec<(String, u64)>> = Mutex::new(Vec::new());

fn dir() -> Option<PathBuf> {
    std::env::var("APPDATA")
        .ok()
        .map(|root| Path::new(&root).join("com.archivegallery.desktop"))
}

fn stamp_path() -> Option<PathBuf> {
    dir().map(|d| d.join("startup.json"))
}

/// 当前毫秒时间戳（unix epoch）。只用于比较先后，不做展示。
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn phase() -> u8 {
    PHASE.load(Ordering::Relaxed)
}

pub fn phase_name(value: u8) -> &'static str {
    match value {
        PHASE_BEGIN => "begin",
        PHASE_MUTEX => "mutex",
        PHASE_BUILDING => "building",
        PHASE_SETUP => "setup",
        PHASE_READY => "ready",
        _ => "unknown",
    }
}

/// 直接往 `app.log` 追一行。
///
/// 不走 `applog` 的有界队列：这个模块要在 `applog::init` 之前就能落笔，
/// 那时候队列还不存在。用追加模式打开，和 `applog` 的写盘线程并发写同一文件
/// 是安全的（每次只写一个完整的短行，Windows 追加写是原子的）。
pub fn note(message: impl AsRef<str>) {
    let Some(dir) = dir() else { return };
    let _ = std::fs::create_dir_all(&dir);
    let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("app.log"))
    else {
        return;
    };
    let _ = writeln!(
        file,
        "[{}] [INFO] [startup] {}",
        crate::applog::stamp(),
        message.as_ref()
    );
}

/// 记录阶段切换：原子变量 + `app.log` 一行 + `startup.json`。
pub fn mark(phase: u8, detail: &str) {
    PHASE.store(phase, Ordering::Relaxed);
    note(format!(
        "阶段 → {}（pid={} {}）",
        phase_name(phase),
        std::process::id(),
        detail
    ));
    if let Some(path) = stamp_path() {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let at = now_ms();
        if let Ok(mut timeline) = TIMELINE.lock() {
            timeline.push((phase_name(phase).to_string(), at));
            // 只留最后一次启动的时间线（阶段最多五个，不设上限也不会涨）。
            let phases = timeline
                .iter()
                .map(|(name, ms)| format!("{{\"name\":\"{}\",\"at\":{}}}", name, ms))
                .collect::<Vec<_>>()
                .join(",");
            let body = format!(
                "{{\"pid\":{},\"at\":{},\"phase\":\"{}\",\"phases\":[{}]}}\n",
                std::process::id(),
                at,
                phase_name(phase),
                phases
            );
            let _ = std::fs::write(path, body);
        }
    }
}

/// 启动看门狗：`setup` 之前卡住就自己退出，别让互斥体陪着一起僵着。
pub fn spawn_watchdog() {
    std::thread::Builder::new()
        .name("hx-startup-watchdog".to_string())
        .spawn(|| {
            let started = std::time::Instant::now();
            loop {
                std::thread::sleep(Duration::from_secs(5));
                if phase() >= PHASE_SETUP {
                    // 已经进 setup：后面的慢是「外接盘开库」，属于正常业务，
                    // 由前台加载屏和 30 秒兜底定时器负责，不在这里杀。
                    return;
                }
                if started.elapsed().as_secs() >= STUCK_AFTER_SECS {
                    let detail = format!(
                        "启动卡死在「窗口创建 / WebView2 初始化」阶段 {} 秒（阶段={}），\
                         主动退出以释放单实例锁；下次点击图标会重新尝试启动。",
                        started.elapsed().as_secs(),
                        phase_name(phase())
                    );
                    note(&detail);
                    note_prev_stuck(phase_name(phase()), started.elapsed().as_millis() as u64);
                    crate::applog::error("startup", &detail);
                    // 1.5.19：以前这里静默 exit(79)，用户看到的是「双击图标毫无反应」。
                    // 卡死几乎都是 WebView2 的渲染进程起不来（安全软件拦截沙箱），
                    // 必须在屏幕上讲清楚，否则只能靠任务管理器猜。
                    alert(
                        "影画匣启动失败",
                        "WebView2 内核没能在 30 秒内初始化，窗口无法显示。\n\n\
                         最常见原因：安全软件（火绒、360 等）拦截了 WebView2 的渲染进程。\n\
                         处理办法：把安装目录下的 archive-gallery.exe 加入该软件的信任区，\
                         然后重开影画匣。\n\n\
                         详细时间线见 app.log（阶段停在 building 即为此故障）。",
                    );
                    std::process::exit(79);
                }
            }
        })
        .ok();
}

/// 上一次启动留下的现场。
#[derive(Debug, Clone)]
pub struct Previous {
    pub pid: u32,
    pub age_ms: u64,
    pub phase: String,
}

/// 上一次启动处在什么状态。
#[derive(Debug)]
pub enum PrevState {
    /// 没有现场文件（首次启动 / 文件被删）。
    None,
    /// 对方正在启动中，还没到 ready —— 给几秒耐心，别抢。
    Starting(Previous),
    /// 对方已经 ready，是正常运行的实例（唤不回窗口多半是老板键把它藏了）。
    Running(Previous),
    /// 对方停在启动中途且已经超时（或进程已经没了）—— 卡死，可以接管。
    Stuck(Previous),
}

pub fn read_previous() -> PrevState {
    let Some(path) = stamp_path() else {
        return PrevState::None;
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return PrevState::None;
    };
    let Some((pid, at, phase)) = parse_stamp(&text) else {
        return PrevState::None;
    };
    let age_ms = now_ms().saturating_sub(at);
    let previous = Previous { pid, age_ms, phase };

    match classify(pid_alive(pid), &previous.phase, age_ms) {
        PrevKind::Running => PrevState::Running(previous),
        PrevKind::Starting => PrevState::Starting(previous),
        PrevKind::Stuck => PrevState::Stuck(previous),
    }
}

/// 从 `startup.json` 里读出 (pid, 时间戳, 阶段)。字段缺失/格式不对一律当作没有现场。
fn parse_stamp(text: &str) -> Option<(u32, u64, String)> {
    let value = serde_json::from_str::<serde_json::Value>(text).ok()?;
    let pid = value["pid"].as_u64()? as u32;
    if pid == 0 {
        return None;
    }
    let at = value["at"].as_u64().unwrap_or(0);
    let phase = value["phase"].as_str().unwrap_or("unknown").to_string();
    Some((pid, at, phase))
}

/// 上一次启动的去向。
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum PrevKind {
    Starting,
    Running,
    Stuck,
}

/// 纯决策核心：只看「对方活着吗 / 停在哪个阶段 / 多久之前」，不碰文件也不碰进程。
///
/// 抽出来的原因很实际：这段逻辑决定「要不要杀掉另一个进程」，是最容易出错、
/// 后果最重的一环，必须能单独测。文件与进程只是喂给它三个输入。
pub fn classify(alive: bool, phase: &str, age_ms: u64) -> PrevKind {
    if !alive {
        // 进程没了：上次一定没走到 ready（正常关闭会保留 ready 标记）。
        return PrevKind::Stuck;
    }
    if phase == "ready" {
        return PrevKind::Running;
    }
    if phase == "setup" {
        // 窗口已建好、正在开库。慢是常态（外接盘唤醒），绝不能杀。
        return PrevKind::Starting;
    }
    // begin / mutex / building：窗口还没出来。超过宽限期就是 WebView2 卡死。
    if age_ms < STARTING_GRACE_MS {
        PrevKind::Starting
    } else {
        PrevKind::Stuck
    }
}

/// 目标进程是否还活着（句柄能开、退出码还是 STILL_ACTIVE）。
#[cfg(windows)]
pub fn pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    const STILL_ACTIVE: u32 = 259;
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        ok != 0 && code == STILL_ACTIVE
    }
}

#[cfg(not(windows))]
pub fn pid_alive(_pid: u32) -> bool {
    false
}

/// 强杀一个卡死的实例。只在本进程确认对方卡死（阶段未 ready + 超时）后调用。
#[cfg(windows)]
pub fn kill_pid(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};

    unsafe {
        let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if handle.is_null() {
            return false;
        }
        let ok = TerminateProcess(handle, 1);
        CloseHandle(handle);
        ok != 0
    }
}

#[cfg(not(windows))]
pub fn kill_pid(_pid: u32) -> bool {
    false
}

/// 极简提示框。GUI 子系统下 `eprintln!` 没地方去，异常路径必须让用户看见。
#[cfg(windows)]
pub fn alert(title: &str, text: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, MB_ICONINFORMATION, MB_OK, MB_SETFOREGROUND, MB_TOPMOST,
    };

    let wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
    let title = wide(title);
    let text = wide(text);
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONINFORMATION | MB_TOPMOST | MB_SETFOREGROUND,
        );
    }
}

#[cfg(not(windows))]
pub fn alert(_title: &str, _text: &str) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_stamp_reads_all_fields() {
        let text = r#"{"pid":4242,"at":1700000000000,"phase":"building"}"#;
        let (pid, at, phase) = parse_stamp(text).expect("应当解析成功");
        assert_eq!(pid, 4242);
        assert_eq!(at, 1_700_000_000_000);
        assert_eq!(phase, "building");
    }

    #[test]
    fn parse_stamp_rejects_garbage() {
        assert!(parse_stamp("not json").is_none());
        assert!(parse_stamp("{}").is_none());
        // pid=0 是「没有现场」的哨兵值，不能当成一个真实进程
        assert!(parse_stamp(r#"{"pid":0,"at":1,"phase":"ready"}"#).is_none());
    }

    #[test]
    fn parse_stamp_defaults_missing_phase() {
        let (_, at, phase) = parse_stamp(r#"{"pid":7,"at":9}"#).expect("缺 phase 也要能读");
        assert_eq!(at, 9);
        assert_eq!(phase, "unknown");
    }

    #[test]
    fn dead_process_is_always_stuck() {
        // 不管它写在哪个阶段、多久之前，进程没了就说明上次没走完
        assert_eq!(classify(false, "ready", 0), PrevKind::Stuck);
        assert_eq!(classify(false, "building", 0), PrevKind::Stuck);
        assert_eq!(classify(false, "setup", 1), PrevKind::Stuck);
    }

    #[test]
    fn ready_and_alive_is_running() {
        assert_eq!(classify(true, "ready", 999_999), PrevKind::Running);
    }

    #[test]
    fn setup_stage_is_never_killed() {
        // 开库慢（外接硬盘）是正常业务，超时也不许杀
        assert_eq!(classify(true, "setup", 10), PrevKind::Starting);
        assert_eq!(classify(true, "setup", 600_000), PrevKind::Starting);
    }

    #[test]
    fn pre_window_stage_within_grace_is_starting() {
        assert_eq!(classify(true, "begin", 0), PrevKind::Starting);
        assert_eq!(classify(true, "mutex", 5_000), PrevKind::Starting);
        assert_eq!(classify(true, "building", 89_000), PrevKind::Starting);
    }

    #[test]
    fn pre_window_stage_past_grace_is_stuck() {
        assert_eq!(classify(true, "building", 91_000), PrevKind::Stuck);
        assert_eq!(classify(true, "begin", 300_000), PrevKind::Stuck);
    }

    #[test]
    fn phase_names_are_stable() {
        // app.log / startup.json 里出现的字面量，改了就没法跟历史日志对照
        assert_eq!(phase_name(PHASE_BEGIN), "begin");
        assert_eq!(phase_name(PHASE_MUTEX), "mutex");
        assert_eq!(phase_name(PHASE_BUILDING), "building");
        assert_eq!(phase_name(PHASE_SETUP), "setup");
        assert_eq!(phase_name(PHASE_READY), "ready");
    }
}

/// M1.8：上一次启动卡死的现场（接管时写入），诊断页据此提示「上次卡在 X 阶段 Y 秒」。
pub fn note_prev_stuck(phase: &str, age_ms: u64) {
    let Some(dir) = dir() else { return };
    let _ = std::fs::create_dir_all(&dir);
    let body = format!(
        "{{\"phase\":\"{}\",\"ageMs\":{},\"at\":{}}}\n",
        phase,
        age_ms,
        now_ms()
    );
    let _ = std::fs::write(dir.join("prev_stuck.json"), body);
}

/// M1.7 / M1.8：给前端诊断页的时间线 JSON。
///
/// 形如：`{"phases":[{"name":"begin","at":1},...],"prevStuck":null}`。
/// 读不到就返回空数组，前端照样能渲染「没有数据」。
pub fn timeline_json() -> String {
    let phases = TIMELINE
        .lock()
        .map(|t| {
            t.iter()
                .map(|(name, ms)| format!("{{\"name\":\"{}\",\"at\":{}}}", name, ms))
                .collect::<Vec<_>>()
                .join(",")
        })
        .unwrap_or_default();
    let prev_stuck = dir()
        .and_then(|d| std::fs::read_to_string(d.join("prev_stuck.json")).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .map(|v| v.to_string())
        .unwrap_or_else(|| "null".to_string());
    format!("{{\"phases\":[{}],\"prevStuck\":{}}}", phases, prev_stuck)
}