//! 1.4.12：统一应用日志（管理员点名「没有日志补充日志方便调试修改」）。
//!
//! 现状问题：日志散在三个地方，且都不覆盖真正会卡死的路径——
//! - `d2.log` 只记内置浏览器（面包屑 + 主线程看门狗），画匣/影匣的库操作一条不记；
//! - `crash.log` 只记 Rust panic，而 release 是 `panic=abort`，前端白屏闪退根本走不到；
//! - `release.log` / `close-timing.log` 只管发版与关窗。
//!
//! 于是「点开视频卡顿、多点几下白屏闪退」这类事故完全没有证据链。
//!
//! 这个模块补上缺的那一层：
//! 1. **一条时间线**：`app.log` 按 `[时间] [级别] [标签] 内容` 追加，所有模块共用；
//! 2. **慢命令自动记**：`timed()` 包住 IPC 命令，超过阈值就记一条 WARN（含耗时），
//!    不用事先猜哪里慢——卡了就有记录；
//! 3. **前端错误回传**：`log_frontend` 命令让 React 侧把 `window.onerror` /
//!    `unhandledrejection` / 白屏探针写进同一个文件，闪退前最后发生的事能查到；
//! 4. **自动轮转**：单文件超过 8MB 就滚成 `.1`，最多留两份，不会把 C 盘写满。
//!
//! 纪律：日志本身绝不能拖慢主流程——写盘走独立线程 + 有界队列，
//! 队列满了直接丢（丢的时候记一条 dropped 计数），绝不阻塞调用方。

use std::io::Write as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::sync::OnceLock;

use tauri::{AppHandle, Manager};

/// 单文件上限：超过就轮转。8MB 够记几万条，又不会把盘写满。
const MAX_BYTES: u64 = 8 * 1024 * 1024;
/// 队列容量：写盘跟不上时宁可丢日志，也不能卡住业务线程。
const QUEUE_CAP: usize = 4096;

static SENDER: OnceLock<SyncSender<String>> = OnceLock::new();
static DROPPED: AtomicU64 = AtomicU64::new(0);
static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();

/// 日志级别。只有 WARN/ERROR 会进「慢命令」与「异常」通道，INFO 是常规流水。
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Info,
    Warn,
    Error,
}

impl Level {
    fn tag(self) -> &'static str {
        match self {
            Level::Info => "INFO",
            Level::Warn => "WARN",
            Level::Error => "ERROR",
        }
    }
}

/// 初始化：定下日志路径并起写盘线程。进程内只生效一次。
///
/// 路径固定 `%APPDATA%\com.archivegallery.desktop\app.log`——和 `crash.log`
/// 放一起，出问题让人直接去这个目录拿文件就行。
pub fn init(app: &AppHandle) {
    let path = match app.path().app_config_dir() {
        Ok(dir) => dir.join("app.log"),
        Err(error) => {
            // 1.4.16：路径拿不到时至少留个 stderr 痕迹（排查用）。
            eprintln!("[applog] app_config_dir 失败：{error}");
            return;
        }
    };
    if let Some(parent) = path.parent() {
        if let Err(error) = std::fs::create_dir_all(parent) {
            eprintln!("[applog] 创建日志目录失败 {}：{error}", parent.display());
            return;
        }
    }
    if LOG_PATH.set(path.clone()).is_err() {
        return;
    }

    let (sender, receiver) = sync_channel::<String>(QUEUE_CAP);
    if SENDER.set(sender).is_err() {
        return;
    }

    // 1.4.16：启动时立刻落一条，确认写盘线程真的活着。
    // 以前如果线程没起来，日志会静默消失，完全看不出问题。
    if let Some(sender) = SENDER.get() {
        let _ = sender.try_send(format!(
            "[{}] [INFO] [applog] 日志已就绪：{}\n",
            stamp(),
            path.display()
        ));
    }

    std::thread::Builder::new()
        .name("hx-applog".to_string())
        .spawn(move || {
            // 攒批写：每 200ms 或攒够 64 条落一次盘，减少 IO 次数。
            let mut buffer = String::new();
            loop {
                match receiver.recv_timeout(std::time::Duration::from_millis(200)) {
                    Ok(line) => {
                        buffer.push_str(&line);
                        while let Ok(more) = receiver.try_recv() {
                            buffer.push_str(&more);
                            if buffer.len() > 64 * 1024 {
                                break;
                            }
                        }
                        flush(&path, &mut buffer);
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        flush(&path, &mut buffer);
                    }
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                        flush(&path, &mut buffer);
                        break;
                    }
                }
            }
        })
        .ok();
}

fn flush(path: &PathBuf, buffer: &mut String) {
    if buffer.is_empty() {
        return;
    }
    // 轮转：只在真的要写之前判一次，避免每条都 stat。
    if let Ok(meta) = std::fs::metadata(path) {
        if meta.len() > MAX_BYTES {
            let _ = std::fs::rename(path, path.with_extension("log.1"));
        }
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = file.write_all(buffer.as_bytes());
    }
    buffer.clear();
}

/// 时间戳：`MM-DD HH:MM:SS.mmm`。比 Unix 秒好读，排查时不用换算。
pub(crate) fn stamp() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs();
    let millis = now.subsec_millis();
    // 本地时区偏移由 chrono 之类引入太重，这里用 UTC+8 的固定偏移
    // （本机就是北京时间；跨时区使用也只是时间戳偏几小时，不影响排序）。
    let local = secs + 8 * 3600;
    let days = local / 86_400;
    let rem = local % 86_400;
    let (month, day) = civil_from_days(days as i64);
    format!(
        "{month:02}-{day:02} {:02}:{:02}:{:02}.{millis:03}",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// 由「1970-01-01 起的天数」反推月日（Howard Hinnant 的算法，无依赖）。
fn civil_from_days(days: i64) -> (u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let _ = yoe;
    (month, day)
}

/// 写一条日志。**永不阻塞**：队列满就丢，并累加丢弃计数。
pub fn log(level: Level, tag: &str, message: impl AsRef<str>) {
    let Some(sender) = SENDER.get() else {
        // 还没 init（极早期）：退化成 stderr，至少开发时看得到。
        eprintln!("[{}] [{tag}] {}", level.tag(), message.as_ref());
        return;
    };
    let line = format!(
        "[{}] [{}] [{tag}] {}\n",
        stamp(),
        level.tag(),
        message.as_ref()
    );
    if sender.try_send(line).is_err() {
        DROPPED.fetch_add(1, Ordering::Relaxed);
    }
}

/// 便捷宏式入口。
pub fn info(tag: &str, message: impl AsRef<str>) {
    log(Level::Info, tag, message);
}
pub fn warn(tag: &str, message: impl AsRef<str>) {
    log(Level::Warn, tag, message);
}
pub fn error(tag: &str, message: impl AsRef<str>) {
    log(Level::Error, tag, message);
}

/// 慢命令阈值：超过这个耗时就记一条 WARN。
///
/// 200ms 是「人眼开始觉得卡」的门槛。库查询、开库、抽帧这些正常会超，
/// 所以调用方可以自己传阈值；默认用这个。
pub const SLOW_MS: u128 = 200;

/// 包住一段可能慢的操作，超阈值自动记 WARN。
///
/// 用法：`let page = applog::timed("video_library_page", || ...);`
pub fn timed<T>(tag: &str, op: impl FnOnce() -> T) -> T {
    let started = std::time::Instant::now();
    let result = op();
    let elapsed = started.elapsed().as_millis();
    if elapsed >= SLOW_MS {
        warn(tag, format!("耗时 {elapsed}ms（超过 {SLOW_MS}ms 阈值）"));
    }
    result
}

/// 带结果的版本：失败时额外记一条 ERROR（含错误文本）。
pub fn timed_result<T, E: std::fmt::Display>(
    tag: &str,
    op: impl FnOnce() -> Result<T, E>,
) -> Result<T, E> {
    let started = std::time::Instant::now();
    let result = op();
    let elapsed = started.elapsed().as_millis();
    match &result {
        Ok(_) => {
            if elapsed >= SLOW_MS {
                warn(tag, format!("耗时 {elapsed}ms（超过 {SLOW_MS}ms 阈值）"));
            }
        }
        Err(failure) => {
            error(tag, format!("失败（{elapsed}ms）：{failure}"));
        }
    }
    result
}

/// 前端回传日志（`log_frontend` 命令）。
///
/// React 侧把 `window.onerror` / `unhandledrejection` / 白屏探针 / 关键交互
/// 都走这里，和 Rust 侧写进同一个 `app.log`——闪退前最后发生的事能连起来看。
#[tauri::command]
pub fn log_frontend(level: String, tag: String, message: String) {
    let level = match level.to_ascii_lowercase().as_str() {
        "warn" => Level::Warn,
        "error" => Level::Error,
        _ => Level::Info,
    };
    log(level, &format!("ui:{tag}"), message);
}

/// 读日志尾部（设置页「查看日志」用，省得让人去翻目录）。
#[tauri::command]
pub fn read_app_log(lines: Option<usize>) -> Result<String, String> {
    let path = LOG_PATH
        .get()
        .ok_or_else(|| "日志尚未初始化".to_string())?;
    let text = std::fs::read_to_string(path).map_err(|error| format!("读取日志失败：{error}"))?;
    let want = lines.unwrap_or(200).clamp(1, 5000);
    let all: Vec<&str> = text.lines().collect();
    let start = all.len().saturating_sub(want);
    Ok(all[start..].join("\n"))
}

/// 1.4.23：按关键词搜索日志（管理员点名「需要比较全面的日志方便你以后
/// 搜索资料和修理」）。
///
/// 搜索范围包含当前 `app.log` 与轮转出来的 `app.log.1`——事故往往跨过
/// 轮转边界，只搜当前文件会漏掉前半段。
///
/// 参数：
/// - `query`：关键词，大小写不敏感，多个词用空格分隔（全部命中才算）。
/// - `level`：可选，只留某个级别（INFO / WARN / ERROR）。
/// - `limit`：最多返回多少条，默认 200，上限 2000。
///
/// 返回按时间正序（老的在前），方便顺着时间线读。
#[tauri::command]
pub fn search_app_log(
    query: String,
    level: Option<String>,
    limit: Option<usize>,
) -> Result<String, String> {
    let path = LOG_PATH
        .get()
        .ok_or_else(|| "日志尚未初始化".to_string())?;
    let want = limit.unwrap_or(200).clamp(1, 2000);
    let needles: Vec<String> = query
        .split_whitespace()
        .map(|word| word.to_lowercase())
        .collect();
    let level_filter = level
        .as_deref()
        .map(|value| value.trim().to_uppercase())
        .filter(|value| !value.is_empty());

    // 当前文件 + 轮转文件，按时间顺序拼起来（.1 是更早的）。
    let mut sources: Vec<PathBuf> = Vec::new();
    let rotated = path.with_extension("log.1");
    if rotated.exists() {
        sources.push(rotated);
    }
    sources.push(path.clone());

    let mut hits: Vec<String> = Vec::new();
    for source in sources {
        let Ok(text) = std::fs::read_to_string(&source) else {
            continue;
        };
        for line in text.lines() {
            if let Some(want_level) = &level_filter {
                // 行格式 `[时间] [级别] [标签] 内容`，级别在第二个方括号里。
                if !line.contains(&format!("[{want_level}]")) {
                    continue;
                }
            }
            if !needles.is_empty() {
                let lower = line.to_lowercase();
                if !needles.iter().all(|needle| lower.contains(needle)) {
                    continue;
                }
            }
            hits.push(line.to_string());
        }
    }

    if hits.is_empty() {
        return Ok(String::new());
    }
    // 只留最后 want 条（最新的），但仍按时间正序返回。
    let start = hits.len().saturating_sub(want);
    Ok(hits[start..].join("\n"))
}

/// 日志文件路径（设置页显示「日志在哪」）。
#[tauri::command]
pub fn app_log_path() -> String {
    LOG_PATH
        .get()
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// 丢弃计数（队列满时丢了多少条）。诊断页用它判断「日志是不是不全」。
#[tauri::command]
pub fn app_log_dropped() -> u64 {
    DROPPED.load(Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::{civil_from_days, parse_range_helper};

    #[test]
    fn civil_dates_are_sane() {
        // 1970-01-01 是第 0 天。
        assert_eq!(civil_from_days(0), (1, 1));
        // 2026-12-01 距 1970-01-01 是 20788 天（Python 核对过）。
        assert_eq!(civil_from_days(20788), (12, 1));
        // 闰年边界：2024-02-29 是第 19782 天。
        assert_eq!(civil_from_days(19782), (2, 29));
    }

    #[test]
    fn helper_is_identity() {
        assert_eq!(parse_range_helper(7), 7);
    }
}

/// 测试用占位（保持 tests 模块能编译，不引入额外依赖）。
#[cfg(test)]
fn parse_range_helper(value: u64) -> u64 {
    value
}
