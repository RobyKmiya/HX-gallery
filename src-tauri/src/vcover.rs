//! 1.4.0：影匣视频封面（中间帧）与本地缓存。
//!
//! 影匣那边已经有成熟做法（`D:\VideoVault\src-tauri\src\media.rs`）：
//! `ffmpeg -ss <中间时刻> -i <视频> -frames:v 1 -vf scale=480:-2` 抽一帧当封面。
//! 这里只搬「抽中间帧」这一件事，不搬接触表（那是影匣的预览形态，画匣不需要）。
//!
//! 三条纪律：
//! 1. **只读源视频**：绝不写影匣库、绝不改源文件，产物只落在画匣自己的缓存目录。
//! 2. **缓存优先**：同一视频同一 mtime 只抽一次；抽过就复用，外接盘休眠也不影响已缓存的封面。
//! 3. **失败不阻塞**：没有 ffmpeg、视频损坏、盘没醒——一律返回空字符串，
//!    前端退回「首字母占位」，绝不让封面失败拖垮整个网格。
//!
//! 缓存落在 `%LOCALAPPDATA%\com.archivegallery.desktop\vcache\<id>-<mtime>.jpg`，
//! 在 C 盘 SSD 上——这正是「本地懒加载加快启动」的落点：外接盘只负责源视频，
//! 封面读的是本地盘。

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::{AppHandle, Manager};

static TOOL_PATHS: std::sync::OnceLock<Mutex<(Option<PathBuf>, Option<PathBuf>)>> =
    std::sync::OnceLock::new();

fn tool_paths() -> &'static Mutex<(Option<PathBuf>, Option<PathBuf>)> {
    TOOL_PATHS.get_or_init(|| Mutex::new((None, None)))
}

/// 由设置页驱动：每次启动 / 保存设置时同步一次。
pub fn set_tool_paths(ffmpeg: Option<&str>, ffprobe: Option<&str>) {
    let pick = |s: Option<&str>| s.map(PathBuf::from).filter(|p| p.is_file());
    let Ok(mut paths) = tool_paths().lock() else {
        return;
    };
    paths.0 = pick(ffmpeg);
    paths.1 = pick(ffprobe);
}

fn configured_tool(exe: &str) -> Option<PathBuf> {
    let paths = tool_paths().lock().ok()?;
    let slot = if exe == "ffmpeg" { &paths.0 } else { &paths.1 };
    slot.clone()
}

fn which(exe: &str) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&paths) {
        for name in [exe.to_string(), format!("{exe}.exe")] {
            let p = dir.join(name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// 依次尝试：设置页指定 → 环境变量 → PATH → 本机已知目录。
/// 影匣装在这台机器上时，`D:\MESAVAGE\Tools\ffmpeg` 通常已经有现成的。
pub fn find_tool(exe: &str) -> Option<PathBuf> {
    if let Some(p) = configured_tool(exe) {
        return Some(p);
    }
    let env_key = if exe == "ffmpeg" {
        "ARCHIVE_GALLERY_FFMPEG"
    } else {
        "ARCHIVE_GALLERY_FFPROBE"
    };
    if let Some(p) = std::env::var_os(env_key) {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(p) = which(exe) {
        return Some(p);
    }
    for base in [
        r"D:\MESAVAGE\Tools\ffmpeg",
        r"C:\ffmpeg\bin",
        r"C:\Program Files\ffmpeg\bin",
    ] {
        for name in [exe.to_string(), format!("{exe}.exe")] {
            let p = PathBuf::from(base).join(name);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// 封面缓存目录（C 盘 SSD，与源视频所在的外接盘解耦）。
///
/// 1.4.14：加进程内缓存。以前每张卡都调一次 `app_cache_dir()` +
/// `create_dir_all()`——一页 48 条就是 48 次路径解析 + 48 次系统调用，
/// 在机械盘/杀软环境下每次都可能几十毫秒，累起来就是可观的卡顿。
/// 目录路径在进程生命周期内不会变，算一次存起来即可。
pub fn cache_dir(app: &AppHandle) -> Option<PathBuf> {
    static CACHED: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    CACHED
        .get_or_init(|| {
            let dir = app.path().app_cache_dir().ok()?.join("vcache");
            std::fs::create_dir_all(&dir).ok()?;
            Some(dir)
        })
        .clone()
}

/// 缓存文件名：`<video_id>-<mtime>.jpg`。
///
/// 带上 mtime 是为了「视频被替换/重新编码后封面自动失效」——不用额外维护
/// 失效表，文件名本身就是版本号。
fn cache_file(dir: &Path, video_id: i64, mtime: i64) -> PathBuf {
    dir.join(format!("{video_id}-{mtime}.jpg"))
}

/// 拉子进程但不弹黑框。
///
/// 本程序是 GUI 子系统进程，不带 `CREATE_NO_WINDOW` 时每次抽帧都会闪一个
/// 控制台窗口（release.rs / browser.rs 里踩过同一个坑）。
pub(crate) fn quiet_command(exe: &Path) -> std::process::Command {
    let mut command = std::process::Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

/// 只查缓存，**不抽帧**。
///
/// 1.4.4（管理员点名「卡顿依旧严重」）：以前 `video_library_page` 在查询循环里
/// 直接调 `ensure_cover`，一页 48 条就是 48 次 ffmpeg 子进程，全卡在 IPC 线程上，
/// 界面直接白屏。现在查询只查缓存（纯文件存在性判断，微秒级），
/// 没命中就返回空，前端先显示占位；抽帧交给 `spawn_cover_job` 后台慢慢补。
pub fn cached_cover(app: &AppHandle, video_id: i64, mtime: i64) -> Option<PathBuf> {
    let dir = cache_dir(app)?;
    let out = cache_file(&dir, video_id, mtime);
    if out.is_file() {
        Some(out)
    } else {
        None
    }
}

/// 后台抽帧：不阻塞调用方，抽完写缓存，下次查询就能命中。
///
/// 用 `std::thread::spawn` 而不是 async——ffmpeg 是阻塞子进程，
/// 放 tokio 线程池里会占住 worker。
///
/// 1.4.12（管理员点名「影匣详情点开视频依旧会卡顿，多点几下白屏闪退」）：
/// 以前**没有去重**——同一个视频每查一次就 spawn 一个 ffmpeg。
/// 详情面板反复点开、列表滚动重查，几秒内能起十几个 ffmpeg 子进程，
/// 全在抢外接盘的 IO，主线程跟着一起卡；进程数爆掉就是白屏闪退。
/// 现在用一张「正在抽帧」的表挡住重复任务，同一个视频同时只跑一个。
pub fn spawn_cover_job(app: AppHandle, video_id: i64, source: PathBuf, mtime: i64, duration: f64) {
    // 已经在抽这个视频了：直接返回，不再起第二个 ffmpeg。
    {
        let Ok(mut inflight) = INFLIGHT.lock() else {
            return;
        };
        if !inflight.insert(video_id) {
            return;
        }
    }
    // 并发名额满了：放弃这次（下次查询会再排），不排队堆积。
    if !acquire_slot() {
        if let Ok(mut inflight) = INFLIGHT.lock() {
            inflight.remove(&video_id);
        }
        return;
    }
    std::thread::spawn(move || {
        let _ = ensure_cover(&app, video_id, &source, mtime, duration);
        release_slot();
        // 无论成功失败都要摘掉，否则一次失败会让这个视频永远抽不了封面。
        if let Ok(mut inflight) = INFLIGHT.lock() {
            inflight.remove(&video_id);
        }
    });
}

/// 正在抽帧的视频 id 集合（去重用）。
static INFLIGHT: std::sync::LazyLock<Mutex<std::collections::HashSet<i64>>> =
    std::sync::LazyLock::new(|| Mutex::new(std::collections::HashSet::new()));

/// 同时最多跑几个 ffmpeg。
///
/// 1.4.12：外接机械盘上并发抽帧是灾难——磁头来回寻道，每个 ffmpeg 都变慢，
/// 而它们又在抢同一块盘的 IO，库查询跟着一起卡。4 个足够铺满一屏卡片，
/// 又不会把盘打死。超出的任务直接跳过（下次查询会再排），不排队堆积。
const MAX_CONCURRENT_COVERS: usize = 4;

static RUNNING: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// 抢一个抽帧名额；抢不到返回 false（调用方直接放弃，不排队）。
fn acquire_slot() -> bool {
    use std::sync::atomic::Ordering;
    let mut current = RUNNING.load(Ordering::Relaxed);
    loop {
        if current >= MAX_CONCURRENT_COVERS {
            return false;
        }
        match RUNNING.compare_exchange_weak(
            current,
            current + 1,
            Ordering::AcqRel,
            Ordering::Relaxed,
        ) {
            Ok(_) => return true,
            Err(actual) => current = actual,
        }
    }
}

fn release_slot() {
    RUNNING.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
}

/// 抽中间帧当封面。已有缓存直接返回路径，不碰源文件。
///
/// `duration_sec` 来自库里的元数据；为 0 时退回 45 秒（与影匣同口径）。
pub fn ensure_cover(
    app: &AppHandle,
    video_id: i64,
    source: &Path,
    mtime: i64,
    duration_sec: f64,
) -> Option<PathBuf> {
    let dir = cache_dir(app)?;
    let out = cache_file(&dir, video_id, mtime);
    if out.is_file() {
        return Some(out);
    }
    let ffmpeg = find_tool("ffmpeg")?;
    if !source.is_file() {
        return None;
    }
    let duration = if duration_sec > 0.0 { duration_sec } else { 45.0 };
    // 取中间：太靠头常常是黑场/台标，太靠尾可能是演职员表。
    let at = (duration * 0.5).max(0.5);
    let ss = format!("{at:.3}");
    let status = quiet_command(&ffmpeg)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-ss",
            &ss,
            "-i",
            &source.to_string_lossy(),
            "-frames:v",
            "1",
            // 480 宽足够卡片用，避免 4K 原帧一张几 MB。
            "-vf",
            "scale=480:-2:flags=bicubic",
            "-q:v",
            "3",
            &out.to_string_lossy(),
        ])
        .status()
        .ok()?;
    if status.success() && out.is_file() {
        Some(out)
    } else {
        // 抽帧失败（视频损坏/格式不支持）：清掉半成品，别留个 0 字节文件骗缓存。
        let _ = std::fs::remove_file(&out);
        None
    }
}

/// 清掉某个视频的所有缓存封面（视频被删/被替换时用）。
pub fn drop_covers(app: &AppHandle, video_id: i64) {
    let Some(dir) = cache_dir(app) else { return };
    let prefix = format!("{video_id}-");
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with(&prefix) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

/// 封面协议：`http://vcover.localhost/<文件名>`。
///
/// 只允许读缓存目录里的图片，防止被当成任意文件读取通道。
/// 缓存目录在 C 盘 SSD，所以外接盘休眠时已缓存的封面照样秒开。
pub fn serve_cover(
    app: &AppHandle,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    use tauri::http::StatusCode;
    let not_found = |code: StatusCode, message: &str| {
        tauri::http::Response::builder()
            .status(code)
            .header("Content-Type", "text/plain; charset=utf-8")
            .body(message.as_bytes().to_vec())
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
    };
    let Some(dir) = cache_dir(app) else {
        return not_found(StatusCode::NOT_FOUND, "封面缓存目录不可用");
    };
    let name = request.uri().path().trim_start_matches('/');
    // 只认「数字-数字.jpg」这一种形状，天然挡住路径穿越。
    let stem = name.strip_suffix(".jpg").unwrap_or("");
    let valid = !stem.is_empty()
        && stem
            .split_once('-')
            .map(|(a, b)| {
                !a.is_empty()
                    && !b.is_empty()
                    && a.chars().all(|c| c.is_ascii_digit())
                    && b.chars().all(|c| c.is_ascii_digit())
            })
            .unwrap_or(false);
    if !valid {
        return not_found(StatusCode::FORBIDDEN, "封面路径不允许");
    }
    let target = dir.join(format!("{stem}.jpg"));
    let bytes = match std::fs::read(&target) {
        Ok(bytes) => bytes,
        Err(_) => return not_found(StatusCode::NOT_FOUND, "封面不存在"),
    };
    tauri::http::Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", "image/jpeg")
        .header("Cache-Control", "max-age=31536000, immutable")
        .body(bytes)
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}


/// 1.4.28：按指定时刻抽一帧，覆盖该视频的封面缓存（管理员「播放时设置帧为卡面」）。
///
/// 先写 `.tmp.jpg` 再原子 rename：抽帧中途失败不会把已有封面弄坏。
pub fn capture_frame(
    app: &AppHandle,
    video_id: i64,
    source: &Path,
    mtime: i64,
    seconds: f64,
) -> Result<PathBuf, String> {
    let ffmpeg = find_tool("ffmpeg").ok_or_else(|| "没找到 ffmpeg（设置 → 工具路径里指定）".to_string())?;
    let dir = cache_dir(app).ok_or_else(|| "封面缓存目录不可用".to_string())?;
    let out = cache_file(&dir, video_id, mtime);
    let tmp = dir.join(format!("{video_id}-{mtime}.tmp.jpg"));
    let _ = std::fs::remove_file(&tmp);
    let mut command = quiet_command(&ffmpeg);
    command
        .arg("-y")
        .arg("-ss")
        .arg(format!("{seconds:.3}"))
        .arg("-i")
        .arg(source)
        .arg("-frames:v")
        .arg("1")
        .arg("-vf")
        .arg("scale=480:-2")
        .arg("-q:v")
        .arg("3")
        .arg(&tmp);
    let status = command
        .status()
        .map_err(|error| format!("调用 ffmpeg 失败：{error}"))?;
    if !status.success() || !tmp.is_file() {
        let _ = std::fs::remove_file(&tmp);
        return Err("ffmpeg 抽帧失败（视频可能损坏或盘未就绪）".to_string());
    }
    std::fs::rename(&tmp, &out).map_err(|error| format!("写封面失败：{error}"))?;
    Ok(out)
}

/// M8.3：按时间点抽一帧做进度条预览。
///
/// 与 `capture_frame` 的区别：输出文件名带 0.1 秒精度的槽位，不同时间点各存一张，
/// 已抽过的时间点直接命中缓存（同一进度条来回滑不会反复调 ffmpeg）。
pub fn capture_preview_frame(
    app: &AppHandle,
    video_id: i64,
    source: &Path,
    seconds: f64,
) -> Result<PathBuf, String> {
    let ffmpeg = find_tool("ffmpeg").ok_or_else(|| "没找到 ffmpeg（设置 → 工具路径里指定）".to_string())?;
    let dir = cache_dir(app).ok_or_else(|| "封面缓存目录不可用".to_string())?;
    let mtime = std::fs::metadata(source)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|delta| delta.as_secs() as i64)
        .unwrap_or(0);
    let slot = (seconds.max(0.0) * 10.0).round() as i64;
    let out = dir.join(format!("{video_id}-{mtime}-f{slot}.jpg"));
    if out.is_file() {
        return Ok(out);
    }
    let tmp = dir.join(format!("{video_id}-{mtime}-f{slot}.tmp.jpg"));
    let _ = std::fs::remove_file(&tmp);
    let mut command = quiet_command(&ffmpeg);
    command
        .arg("-y")
        .arg("-ss")
        .arg(format!("{:.3}", seconds.max(0.0)))
        .arg("-i")
        .arg(source)
        .arg("-frames:v")
        .arg("1")
        .arg("-vf")
        .arg("scale=320:-2")
        .arg("-q:v")
        .arg("4")
        .arg(&tmp);
    let status = command
        .status()
        .map_err(|error| format!("调用 ffmpeg 失败：{error}"))?;
    if !status.success() || !tmp.is_file() {
        let _ = std::fs::remove_file(&tmp);
        return Err("ffmpeg 抽帧失败（视频可能损坏或盘未就绪）".to_string());
    }
    std::fs::rename(&tmp, &out).map_err(|error| format!("写预览帧失败：{error}"))?;
    Ok(out)
}