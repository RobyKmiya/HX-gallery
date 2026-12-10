//! 网络画集下载：给一个作品页链接（exhentai / e-hentai），直接抓取全书图片、
//! 取回标签，打包成 CBZ 并导入画匣。
//!
//! 管理员 2026-11-25 要求：从左侧新增一个入口，输入链接就能把整本图集下载打包
//! 进库；标签要跟着进来，不能只有图。
//!
//! 实现取巧点：
//! - 复用系统自带 curl 抓页面/图片（与织机下载器同一条链路），走的是本机网络
//!   与系统代理，不需要额外引入 TLS 栈；
//! - cookie 直接问主窗 webview 要，用户在内置浏览器里登录过的站点无需二次登录；
//! - 解析用字符串查找而不是正则（站点结构简单，正则反而更难维护）。
//!
//! 站点结构（2026-11 实测）：
//! - 作品页：标题 `<h1 id="gn">`，标签在 `<div id="taglist">` 的表格里，
//!   每行 `<td class="tc">namespace:</td><td class="tc"><a>tag</a>...</td>`；
//!   缩略图分页 `?p=N`，每个缩略图链到 `/s/<hash>/<id>-<n>`；
//! - 图片页：原图在 `<img id="img" src="...">`。

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Manager, Url};

use crate::applog;

/// 单本内部的图片并发上限：图站高峰期 8 路足够，再高只会触发限速。
// 1.6.19：8 路 → 6 路。每页要起两个 curl 进程，8 路时同时有 16 个进程在抢 IO，
// 浏览网页就会被拖住；6 路总量降下来、速度差别很小，但页面明显顺。
const CONCURRENCY: usize = 6;
/// 全局图片并发闸门：多本并行时也别把 WebView2 / 系统代理打爆。
/// 2026-11-26 卡死根因之一：8 路 worker × 多本同时请求，WebView2 探针互等。
// 1.6.19：多本并行时的总闸门跟着从 12 收到 8。
const GLOBAL_CONCURRENCY: usize = 8;
/// 单页缩略图数量（站点固定 20，用来算总页数）。
const THUMBS_PER_PAGE: usize = 20;

#[derive(Clone, Serialize, Default)]
pub struct NetDlStatus {
    pub running: bool,
    pub finished: bool,
    pub error: String,
    pub stage: String,
    pub done: usize,
    pub total: usize,
    /// A6：打包入库阶段的细粒度进度（图片写进 CBZ 的张数 / 总张数）。
    /// 下载阶段为 0；打包阶段逐张推进，前端据此显示扫光，不再「卡 100% 后突变」。
    pub pack_done: usize,
    pub pack_total: usize,
    pub title: String,
    pub tags: Vec<(String, String)>,
    pub path: String,
    /// 1.3.0：作品第一张缩略图 URL（下载卡片默认预览；可关）。
    pub cover: String,
    /// 1.3.2 M7-A：归一化来源（exhentai / nhentai / 18comic / wnacg），
    /// 统一意图模型的站点字段，前端据此显示来源与分类建议。
    pub site: String,
}

/// 一个下载任务：进度 + 各自的取消/暂停标志 + 在途 curl 子进程。
/// 每项独立，才能做到「启停单项」而互不影响。
struct DownloadTask {
    status: Mutex<NetDlStatus>,
    cancel: AtomicBool,
    pause: AtomicBool,
    /// 当前在途的 curl 子进程（图片下载），取消时 kill 掉立即生效。
    children: Mutex<Vec<std::process::Child>>,
}

impl DownloadTask {
    fn new() -> Self {
        Self {
            status: Mutex::new(NetDlStatus::default()),
            cancel: AtomicBool::new(false),
            pause: AtomicBool::new(false),
            children: Mutex::new(Vec::new()),
        }
    }

    fn cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
        // 立刻 kill 所有在途 curl：老实现只置标志，worker 卡在 300s 的 curl 里
        // 根本看不到，表现就是「取消没反应、画匣卡死」。
        if let Ok(mut children) = self.children.lock() {
            for child in children.iter_mut() {
                let _ = child.kill();
            }
        }
        if let Ok(mut status) = self.status.lock() {
            status.stage = "正在取消…".to_string();
        }
    }
}

/// 全部任务。key = task_id（前端生成，uuid）。
static TASKS: Mutex<Option<HashMap<String, Arc<DownloadTask>>>> = Mutex::new(None);

// 当前线程所属的任务。worker 线程开始时绑定，之后所有 set_status /
// cookie_for / fetch_file 都自动认领自己的任务，不用改函数签名。
thread_local! {
    static CURRENT_TASK: RefCell<Option<Arc<DownloadTask>>> = const { RefCell::new(None) };
}

/// 全局图片并发闸门（信号量用 AtomicUsize 手写，避免引入依赖）。
static GATE_USED: AtomicUsize = AtomicUsize::new(0);

struct GatePermit;
impl Drop for GatePermit {
    fn drop(&mut self) {
        GATE_USED.fetch_sub(1, Ordering::SeqCst);
    }
}

/// 拿一个全局并发名额；满了就等（每 50ms 重试，同时响应取消）。
fn acquire_gate(task: &DownloadTask) -> Result<GatePermit, String> {
    loop {
        if task.cancel.load(Ordering::SeqCst) {
            return Err("已取消".to_string());
        }
        let used = GATE_USED.load(Ordering::SeqCst);
        if used < GLOBAL_CONCURRENCY
            && GATE_USED
                .compare_exchange(used, used + 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
        {
            return Ok(GatePermit);
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

/// 暂停时阻塞等待，直到继续 / 取消。只在每张图片之间检查，不打断在途请求。
fn wait_if_paused(task: &DownloadTask) -> Result<(), String> {
    while task.pause.load(Ordering::SeqCst) {
        if task.cancel.load(Ordering::SeqCst) {
            return Err("已取消".to_string());
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    if task.cancel.load(Ordering::SeqCst) {
        return Err("已取消".to_string());
    }
    Ok(())
}

/// 每个网络请求前的统一检查：暂停则等待，取消则报错退出。
fn wait_check() -> Result<(), String> {
    if let Some(task) = current_task() {
        wait_if_paused(&task)?;
    }
    Ok(())
}

fn current_task() -> Option<Arc<DownloadTask>> {
    CURRENT_TASK.with(|cell| cell.borrow().clone())
}

fn set_status(f: impl FnOnce(&mut NetDlStatus)) {
    let Some(task) = current_task() else { return };
    if let Ok(mut guard) = task.status.lock() {
        f(&mut guard);
    }
}

/// 给 jm_api 等兄弟模块用的状态/取消口子（同任务线程内调用才有效）。
pub(crate) fn set_running_stage(stage: &str) {
    set_status(|s| s.stage = stage.to_string());
}

pub(crate) fn task_is_canceled_public() -> bool {
    task_is_canceled()
}

fn task_is_canceled() -> bool {
    current_task()
        .map(|t| t.cancel.load(Ordering::SeqCst))
        .unwrap_or(false)
}

/// 前端批量轮询：一次拿回所有任务快照（不再每本单独轮询）。
#[tauri::command]
pub fn net_dl_status_all() -> Vec<(String, NetDlStatus)> {
    let guard = match TASKS.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    let Some(map) = guard.as_ref() else { return Vec::new() };
    map.iter()
        .filter_map(|(id, task)| {
            task.status.lock().ok().map(|s| (id.clone(), s.clone()))
        })
        .collect()
}

/// 兼容旧调用：返回当前线程任务的状态（前端迁移期用）。
#[tauri::command]
pub fn net_dl_status() -> NetDlStatus {
    let guard = match TASKS.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    guard
        .as_ref()
        .and_then(|map| map.values().find(|t| t.status.lock().map(|s| s.running).unwrap_or(false)))
        .and_then(|t| t.status.lock().ok().map(|s| s.clone()))
        .unwrap_or_default()
}

#[tauri::command]
pub fn net_dl_cancel_task(task_id: String) {
    let guard = match TASKS.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    if let Some(task) = guard.as_ref().and_then(|map| map.get(&task_id)) {
        task.cancel();
    }
}

#[tauri::command]
pub fn net_dl_pause_task(task_id: String, paused: bool) {
    let guard = match TASKS.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    if let Some(task) = guard.as_ref().and_then(|map| map.get(&task_id)) {
        task.pause.store(paused, Ordering::SeqCst);
        if let Ok(mut status) = task.status.lock() {
            status.stage = if paused {
                "已暂停".to_string()
            } else {
                "继续下载…".to_string()
            };
        }
    }
}

#[tauri::command]
pub fn net_dl_remove_task(task_id: String) {
    let guard = match TASKS.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    if let Some(map) = guard.as_ref() {
        if let Some(task) = map.get(&task_id) {
            task.cancel(); // 移除前先杀掉在途请求
        }
    }
    if let Ok(mut guard) = TASKS.lock() {
        if let Some(map) = guard.as_mut() {
            map.remove(&task_id);
        }
    }
}

/// 兼容旧的单全局取消（前端旧按钮 / 紧急停止用）：取消所有任务。
#[tauri::command]
pub fn net_dl_cancel() {
    let guard = match TASKS.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };
    if let Some(map) = guard.as_ref() {
        for task in map.values() {
            task.cancel();
        }
    }
}

/// 本机代理：**系统代理优先**，环境变量兜底。
///
/// 2026-11-26 事故：环境变量里残留 `HTTPS_PROXY=127.0.0.1:50714`（旧代理端口），
/// 而系统代理早已换成 `127.0.0.1:30808`。老实现优先读环境变量，于是所有 curl
/// 全打到死端口 —— 表现为「nhentai 织机必然出错、网络问题很大、全部超时」。
/// 浏览器能开就说明系统代理是活的，所以以它为准。
pub(crate) fn proxy_arg() -> Option<String> {
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_CURRENT_USER;
        if let Ok(key) = winreg::RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
        {
            let enabled: u32 = key.get_value("ProxyEnable").unwrap_or(0);
            if enabled == 1 {
                if let Ok(server) = key.get_value::<String, _>("ProxyServer") {
                    if let Some(first) = server.split(';').next() {
                        let first = first.trim();
                        if !first.is_empty() {
                            let with_scheme = if first.starts_with("http") {
                                first.to_string()
                            } else {
                                format!("http://{first}")
                            };
                            return Some(with_scheme);
                        }
                    }
                }
            }
        }
    }
    for key in ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] {
        if let Ok(value) = std::env::var(key) {
            let trimmed = value.trim().to_string();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

/// curl 命令基底（浏览器真实 UA / 重定向上限 / 不弹黑框）。
/// pub(crate)：右键菜单「打开原图并另存」的宿主侧下载也复用这一套。
pub(crate) fn curl_base() -> std::process::Command {
    let mut command = std::process::Command::new("curl");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 不弹黑框：这轮修复的重点之一（网页标签并发请求曾闪满屏 curl 窗口）。
        command.creation_flags(0x0800_0000);
    }
    command
        .arg("-s")
        .arg("-L")
        // 最多跟 5 次重定向：未登录时 exhentai 会一路跳到登录页再打转，
        // 不设上限会以「退出码 47」失败且看不出真实原因。
        .arg("--max-redirs")
        .arg("5")
        .arg("--retry")
        .arg("2")
        .arg("--retry-delay")
        .arg("1")
        .arg("--retry-all-errors")
        // 1.4.26：Windows schannel 默认做证书吊销检查，图床（wcneiel*.hat.network）
        // 或代理链上取不到 CRL 时直接抛 35（SSL connect error），
        // 表现就是「下到 89% 突然失败」。GitHub API 早就要这个参数，这里统一加上。
        .arg("--ssl-no-revoke")
        .arg("--connect-timeout")
        .arg("30")
        .arg("--max-time")
        .arg("120")
        .arg("-A")
        // 用浏览器真实 UA：Cloudflare 的 cf_clearance 与 UA 绑定，用别的 UA
        // 等于拿别人的通行证，必被拦（管理员 2026-11-26「下载全部报错」）。
        .arg(crate::browser::webview_user_agent())
        .arg("-H")
        .arg("Accept-Language: zh-CN,zh;q=0.9,en;q=0.8")
        .arg("-H")
        .arg("Upgrade-Insecure-Requests: 1");
    command
}

/// Cookie 按 host 缓存。卡死根因：每张图都问 WebView2（alive_labels 持锁做 5s 探针），
/// 8 路 worker × 几百张图 = 上千次 WebView2 同步调用，主线程互等整窗卡死。
/// 现在一个 host 只问一次，结果缓存复用（登录态变了可清缓存）。
static COOKIE_CACHE: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

/// 清空 Cookie 缓存（用户重新登录后调用，避免沿用旧登录态）。
pub fn clear_cookie_cache() {
    if let Ok(mut guard) = COOKIE_CACHE.lock() {
        *guard = None;
    }
}

pub(crate) fn cookie_for(app: &AppHandle, url: &str) -> String {
    let Ok(parsed) = tauri::Url::parse(url) else {
        return String::new();
    };
    let target_host = parsed.host_str().unwrap_or("").to_lowercase();

    // ① 缓存命中直接返回：热路径上彻底不碰 WebView2（防卡死的关键）。
    if let Ok(guard) = COOKIE_CACHE.lock() {
        if let Some(map) = guard.as_ref() {
            if let Some(cached) = map.get(&target_host) {
                return cached.clone();
            }
        }
    }

    // ② 落盘快照：DPAPI 加密存在库里，同样不经 WebView2。
    //    这是「保存登录态」后最稳的来源，优先于问活着的浏览器窗口。
    let mut result = crate::stored_cookie_for_host(app, &target_host).unwrap_or_default();

    // ③ 快照没有才问 WebView2（一次性，之后进缓存）。
    if result.is_empty() {
        result = cookie_from_webview(app, &parsed, &target_host);
    }

    // 写缓存（空值也缓存：没登录就别每张图反复问 WebView2）。
    if let Ok(mut guard) = COOKIE_CACHE.lock() {
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(target_host, result.clone());
    }
    result
}

/// 从活着的浏览器 webview / 主窗取 cookie（慢路径，仅缓存未命中时调用一次）。
fn cookie_from_webview(app: &AppHandle, parsed: &tauri::Url, target_host: &str) -> String {
    let mut labels: Vec<String> = crate::browser::alive_labels();
    labels.sort_by_key(|label| {
        let matched = crate::browser::active_tab_url(label)
            .map(|current| current.to_lowercase().contains(&target_host))
            .unwrap_or(false);
        if matched {
            0
        } else {
            1
        }
    });

    for label in labels {
        let Ok(webview) = crate::browser::active_webview_of(&label) else {
            continue;
        };
        if let Ok(list) = webview.cookies_for_url(parsed.clone()) {
            if !list.is_empty() {
                return list
                    .iter()
                    .map(|cookie| format!("{}={}", cookie.name(), cookie.value()))
                    .collect::<Vec<_>>()
                    .join("; ");
            }
        }
    }

    // 兜底：主窗（同一 WebView2 profile 时也能查到）。原来这里只要 cookies_for_url
    // 成功就 return，哪怕拿到的是空列表——那样下面的落盘快照永远没机会生效。
    if let Some(window) = app.get_webview_window("main") {
        if let Ok(list) = window.cookies_for_url(parsed.clone()) {
            if !list.is_empty() {
                return list
                    .iter()
                    .map(|cookie| format!("{}={}", cookie.name(), cookie.value()))
                    .collect::<Vec<_>>()
                    .join("; ");
            }
        }
    }

    String::new()
}

/// 抓一段文本（页面 HTML）。
fn fetch_text(app: &AppHandle, url: &str) -> Result<String, String> {
    wait_check()?;
    let mut command = curl_base();
    command.arg("--max-time").arg("45");
    let cookie = cookie_for(app, url);
    if !cookie.is_empty() {
        command.arg("-H").arg(format!("Cookie: {cookie}"));
    }
    if let Some(proxy) = proxy_arg() {
        command.arg("--proxy").arg(proxy);
    }
    command.arg(url);
    let output = command
        .output()
        .map_err(|e| format!("调用 curl 失败：{e}"))?;
    if !output.status.success() {
        return Err(format!(
            "拉取页面失败（curl 退出码 {:?}，28=超时，未走代理或站点连不上）：{url}",
            output.status.code()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

/// 是不是 Cloudflare 挑战页（curl 拿到这种就是被拦了）。
fn is_challenge(html: &str) -> bool {
    // 1.4.31：正常页面也会带 Cloudflare 的 jsd 探测脚本
    // `/cdn-cgi/challenge-platform/scripts/jsd/main.js`——以前只要看到
    // `challenge-platform` 就判成验证页，于是 200 的正常页被误杀
    // （管理员 2026-12-04：作者页明明 200/122KB/60 卡，预览却「解析失败」）。
    // 真正的验证页特征：页面很小（<30KB）且带 `_cf_chl_opt`。
    if html.contains("Just a moment") {
        return true;
    }
    html.len() < 30_000 && html.contains("_cf_chl_opt")
}

/// 抓页面：先 curl（快），被 Cloudflare 拦住就交给**已经在这个站点的标签**做同源 fetch。
///
/// 不再用 `load_html`：那是直接导航，会把用户正在看的标签整页顶走
/// （管理员看到「nhentai 标签自己跳到别处」就是这个引起的）。
fn fetch_html_smart(app: &AppHandle, url: &str) -> Result<String, String> {
    if let Ok(text) = fetch_text(app, url) {
        if !is_challenge(&text) && text.len() > 500 {
            return Ok(text);
        }
    }
    match crate::browser::fetch_html_in_webview(url, std::time::Duration::from_secs(25)) {
        Ok(html) => {
            if is_challenge(&html) {
                Err("页面还在 Cloudflare 验证中：在该站点的标签里点一下人机验证，通过后再回来下载。"
                    .to_string())
            } else if html.len() <= 500 {
                Err("页面内容太少（可能是错误页）：先在该站点的标签里确认能正常打开。".to_string())
            } else {
                Ok(html)
            }
        }
        Err(error) => Err(format!(
            "{error}。\n做法：先在网页标签里打开这个站点的任一页面、过一次验证，再回来点开始下载。"
        )),
    }
}

/// 抓一个二进制文件到磁盘（带自动重试：图床抖一下就整本失败太亏了）。
/// 1.4.26 断链续下：按作品 URL 生成**跨进程稳定**的续传目录。
///
/// 原来临时目录用 `pid + 时间戳`，重试必然新目录、只能从头下——89% 断一次
/// 就白下 40 张。这里用 FNV-1a 把 URL 映射成固定 key，重试/重启都落同一个
/// 目录，已下好的图片直接复用。
fn resume_key(url: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in url.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x1000_0000_01b3);
    }
    hash
}

/// 续传目录：放 `%LOCALAPPDATA%` 的缓存目录，不放临时目录。
///
/// 1.5.9：原来用 `std::env::temp_dir()`，而 Windows 的 Temp 会被磁盘清理、
/// 重启、安全软件清空 —— 用户隔天点「重试」，断点目录已经没了，只能从头下。
/// 断网续传要真的"明天还能续"，就必须落在不会被顺手清掉的位置。
/// 旧版本的目录在 temp 里，存在时直接沿用，避免升级当次就把已下内容丢掉。
fn resume_dir(app: &AppHandle, key_src: &str) -> std::path::PathBuf {
    let name = format!("xk-netdl-{:016x}", resume_key(key_src));
    let legacy = std::env::temp_dir().join(&name);
    if let Ok(cache) = app.path().app_cache_dir() {
        let dir = cache.join("netdl-resume").join(&name);
        if dir.exists() {
            return dir;
        }
        if legacy.exists() {
            return legacy;
        }
        if let Some(parent) = dir.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        return dir;
    }
    legacy
}

/// 目录里这个序号已下好的图片（扩展名可能不同，按前缀找 + 校验文件头）。
fn existing_page(dir: &std::path::Path, index: usize) -> Option<std::path::PathBuf> {
    let prefix = format!("{index:04}.");
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = path.file_name().and_then(|v| v.to_str()).unwrap_or("");
        if name.starts_with(&prefix) && looks_like_image(&path) {
            return Some(path);
        }
    }
    None
}

/// 这个错误是不是"网络不可达"类（断网、DNS 挂、SSL 抖、超时）。
///
/// 1.5.9：这类错误不该消耗"重试次数" —— 断网时 5 次退避加起来只有十几秒，
/// 网络回来之前就把整本判死了。识别出来交给 `wait_for_network` 等网。
fn is_network_error(message: &str) -> bool {
    if message.contains("已取消") {
        return false;
    }
    if message.contains("Could not resolve")
        || message.contains("Connection refused")
        || message.contains("Operation timed out")
        || message.contains("empty reply")
        || message.contains("Recv failure")
    {
        return true;
    }
    // curl 退出码：6=域名解析失败 7=连不上 28=超时 52=服务端空回复 56=收数据失败。
    // 35（SSL 握手失败）**不算**断网 —— 2026-12-06 实机：hath 图床某个节点证书链
    // 有问题时 curl 报 35，而线路是通的，等网十分钟一分钱用没有，照样 35。
    if let Some(pos) = message.find("退出码 Some(") {
        let rest = &message[pos + "退出码 Some(".len()..];
        if let Some(end) = rest.find(')') {
            if let Ok(code) = rest[..end].trim().parse::<u32>() {
                return matches!(code, 6 | 7 | 28 | 52 | 56);
            }
        }
    }
    false
}

/// SSL 握手类错误（curl 35）。这类要换握手姿势，而不是等网。
fn is_ssl_error(message: &str) -> bool {
    if message.contains("已取消") {
        return false;
    }
    if message.contains("SSL connect") || message.contains("SSL:") {
        return true;
    }
    if let Some(pos) = message.find("退出码 Some(") {
        let rest = &message[pos + "退出码 Some(".len()..];
        if let Some(end) = rest.find(')') {
            return rest[..end].trim() == "35";
        }
    }
    false
}

/// 允许跳过证书校验的域名白名单：只有图床 CDN。
///
/// 2026-12-06 实机：`uegrnje.zguftvjzhnsg.hath.network:8888` 与
/// `gesqcui.aohjviujkwvq.hath.network:7777` 这两个节点的 TLS 握手连续 35，
/// 别的节点全好。这类节点证书链常年有问题（既有代码早就为此加过
/// `--ssl-no-revoke`），严格校验的结果就是**这本永远下不全**。
/// 折中：只对 hath 图床放开，站点主域（exhentai/e-hentai/18comic）继续严格校验。
fn insecure_allowed(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.contains(".hath.network") || lower.contains("hath.network:")
}

/// 探一次网络是否恢复。拿到任意 HTTP 状态码（哪怕是 403 / 509）就算通 ——
/// 我们要判断的是"线路有没有通"，不是"站点让不让下"。
fn network_ready(app: &AppHandle) -> bool {
    let mut command = curl_base();
    command
        .arg("--max-time")
        .arg("8")
        .arg("-o")
        .arg(if cfg!(windows) { "NUL" } else { "/dev/null" })
        .arg("-w")
        .arg("%{http_code}");
    if let Some(proxy) = proxy_arg() {
        command.arg("--proxy").arg(proxy);
    }
    // 带登录态探：未登录时 exhentai 会 302 到登录页，但仍然是"线路通"，
    // 这里带 cookie 只是让结果更接近真实下载时的可用性。
    let cookie = cookie_for(app, "https://exhentai.org/");
    if !cookie.is_empty() {
        command.arg("-H").arg(format!("Cookie: {cookie}"));
    }
    command.arg("https://exhentai.org/");
    match command.output() {
        Ok(output) => {
            let code = String::from_utf8_lossy(&output.stdout).trim().to_string();
            !code.is_empty() && code != "000"
        }
        Err(_) => false,
    }
}

/// 断网等待：每 5 秒探一次，最多等 `max_secs` 秒。
///
/// 期间状态栏写清"正在等网、已下内容保留、不用重新点开始"，让用户知道
/// 这不是卡死。取消/暂停照常立即生效。
fn wait_for_network(app: &AppHandle, max_secs: u64) -> bool {
    let started = std::time::Instant::now();
    loop {
        if task_is_canceled() {
            return false;
        }
        let waited = started.elapsed().as_secs();
        if waited >= max_secs {
            return false;
        }
        set_status(|s| {
            s.stage = format!("网络中断，等待恢复…（已等 {waited} 秒 · 已下内容保留）")
        });
        std::thread::sleep(std::time::Duration::from_secs(5));
        if network_ready(app) {
            applog::info("netdl", format!("网络已恢复（等了 {} 秒），继续下载", started.elapsed().as_secs()));
            return true;
        }
    }
}

fn fetch_file(app: &AppHandle, url: &str, referer: &str, dest: &Path) -> Result<(), String> {
    let mut last = String::new();
    let mut attempt = 0u32;
    let mut net_waits = 0u32;
    let mut ssl_rounds = 0u32;
    // 1.4.26 断链重连：3 次 → 5 次，退避 0.5/1/2/4s（上限 4s）。
    // 图床 SSL 抖动（curl 35）基本能在第 2~3 次自愈；避免一张图毁掉整本。
    //
    // 1.5.9：断网类错误不消耗次数 —— 先等网络（最多 10 分钟，最多等 3 轮），
    // 网回来就地续下。这样"拔网线 / 路由器重启 / 代理掉线"不会再让整本失败。
    while attempt < 5 {
        if attempt > 0 {
            wait_check()?;
            let backoff = 500u64.saturating_mul(1 << (attempt - 1).min(3));
            std::thread::sleep(std::time::Duration::from_millis(backoff.min(4000)));
            // 上次可能留下半截文件，先删掉再重下，避免把残缺图当成功。
            let _ = std::fs::remove_file(dest);
        }
        match fetch_file_once(app, url, referer, dest, attempt, false) {
            Ok(()) => return Ok(()),
            Err(error) if error == "已取消" => return Err(error),
            Err(error) => {
                // SSL 握手失败：先换握手姿势（HTTP/1.1 + TLS1.2），再退到跳过校验。
                // 这类错误等网没用 —— 线路是通的，是那个图床节点的证书链有问题。
                if is_ssl_error(&error) {
                    ssl_rounds += 1;
                    if ssl_rounds > 2 {
                        // 35 基本是确定性的（节点握手没人应）：磨到 5 轮只是让用户干等。
                        last = error;
                        break;
                    }
                    applog::warn("netdl", format!("SSL 握手失败，换姿势重试：{url}"));
                    if relaxed_retry(app, url, referer, dest).is_ok() {
                        return Ok(());
                    }
                    if insecure_allowed(url)
                        && fetch_file_once(app, url, referer, dest, attempt, true).is_ok()
                    {
                        applog::warn(
                            "netdl",
                            format!("图床节点证书校验不通过，已跳过校验下载（仅限 hath 图床）：{url}"),
                        );
                        return Ok(());
                    }
                    last = error;
                    attempt += 1;
                    continue;
                }
                if is_network_error(&error) && net_waits < 3 {
                    net_waits += 1;
                    applog::warn(
                        "netdl",
                        format!("网络中断（第 {net_waits} 次），暂停下载等待恢复：{error}"),
                    );
                    if wait_for_network(app, 600) {
                        continue; // 不增加 attempt：等网不算图本身的失败
                    }
                    last = format!("{}；网络等待超时", error);
                    break;
                }
                // SSL / 连接类错误换个握手姿势再试：部分代理对 HTTP/2 或 TLS1.3 不稳。
                if attempt >= 2 {
                    let _ = relaxed_retry(app, url, referer, dest);
                }
                last = error;
            }
        }
        attempt += 1;
    }
    Err(last)
}

/// 下一次第 `index` 页：解析图片页 → 抓原图落到续传目录。
///
/// 1.5.9：图片页解析失败时用**站内标签同源**再取一次。
/// exhentai 对高频请求会间歇返回 Cloudflare 挑战页/限流页，curl 拿到的是 HTML
/// 但里面没有原图链接；以前直接判「图片页里没找到原图」，重试 5 次拿到的还是
/// 同一张挑战页（2026-12-06 实机：103 页里第 6、20 页就是这么死的，101 张成功
/// 却整本报失败，且日志里一个字都没有）。兜底走 webview 同源请求，能带过验证。
fn download_page(
    app: &AppHandle,
    entry: &str,
    index: usize,
    temp: &Path,
) -> Result<PathBuf, String> {
    // 全局闸门：多本并行时总并发不超 GLOBAL_CONCURRENCY。
    let _gate = if let Some(task) = current_task() {
        Some(acquire_gate(&task)?)
    } else {
        None
    };
    wait_check()?;
    let page = fetch_text(app, entry)?;
    let image = match parse_image_url(&page) {
        Some(url) => url,
        None => {
            applog::warn(
                "netdl",
                format!("第 {} 页解析不到原图，改用浏览器同源兜底", index + 1),
            );
            let html = fetch_html_smart(app, entry)?;
            parse_image_url(&html).ok_or_else(|| {
                format!(
                    "第 {} 页里没找到原图（可能被限流或需要过验证）：{entry}",
                    index + 1
                )
            })?
        }
    };
    let dest = temp.join(format!("{index:04}.{}", extension_of(&image)));
    match fetch_file(app, &image, entry, &dest) {
        Ok(()) => Ok(dest),
        Err(error) if error != "已取消" && (is_ssl_error(&error) || is_network_error(&error)) => {
            // 1.5.10：图床节点连不上（SSL 35 / 超时）时，**重新解析图片页换节点**。
            // exhentai 的原图按 `nl` 参数分布在一批 hath 节点上，个别节点会整段
            // 连不通（2026-12-06 实机：`:8888` 与 `:7777` 两个节点 schannel 握手
            // 直接被断，跳过证书校验也一样）。重新取一次图片页通常能换到别的节点。
            applog::warn(
                "netdl",
                format!("第 {} 页原图下不动（{error}），重新解析换节点", index + 1),
            );
            let html = fetch_html_smart(app, entry)?;
            if let Some(alt) = parse_image_url(&html) {
                if alt != image {
                    applog::info(
                        "netdl",
                        format!("第 {} 页换新签名重下：{}", index + 1, alt.chars().take(110).collect::<String>()),
                    );
                    let alt_dest = temp.join(format!("{index:04}.{}", extension_of(&alt)));
                    fetch_file(app, &alt, entry, &alt_dest)?;
                    return Ok(alt_dest);
                }
                applog::warn(
                    "netdl",
                    format!("第 {} 页重新解析拿到同一节点，该 hath 节点本身不可达", index + 1),
                );
            }
            Err(error)
        }
        Err(error) => Err(error),
    }
}

/// 重试兜底：强制 HTTP/1.1 + TLS1.2 再抓一次（同一个 dest）。
fn relaxed_retry(app: &AppHandle, url: &str, referer: &str, dest: &Path) -> Result<(), String> {
    let _ = std::fs::remove_file(dest);
    wait_check()?;
    let mut command = curl_base();
    command
        .arg("--fail")
        .arg("--http1.1")
        .arg("--tlsv1.2")
        .arg("--max-time")
        .arg("90");
    let cookie = cookie_for(app, url);
    if !cookie.is_empty() {
        command.arg("-H").arg(format!("Cookie: {cookie}"));
    }
    if !referer.is_empty() {
        command.arg("-e").arg(referer);
    }
    if let Some(proxy) = proxy_arg() {
        command.arg("--proxy").arg(proxy);
    }
    command.arg("-o").arg(dest).arg(url);
    let status = command.status().map_err(|e| format!("调用 curl 失败：{e}"))?;
    if !status.success() || !looks_like_image(dest) {
        let _ = std::fs::remove_file(dest);
        return Err("relaxed retry failed".to_string());
    }
    Ok(())
}

fn fetch_file_once(
    app: &AppHandle,
    url: &str,
    referer: &str,
    dest: &Path,
    _attempt: u32,
    insecure: bool,
) -> Result<(), String> {
    wait_check()?;
    let mut command = curl_base();
    command
        .arg("--fail")
        .arg("--max-time")
        .arg("90")
        .arg("--retry")
        .arg("1");
    // 仅对 hath 图床放开证书校验（见 insecure_allowed 的来由）。
    if insecure {
        command.arg("-k");
    }
    let cookie = cookie_for(app, url);
    if !cookie.is_empty() {
        command.arg("-H").arg(format!("Cookie: {cookie}"));
    }
    if !referer.is_empty() {
        command.arg("-e").arg(referer);
    }
    if let Some(proxy) = proxy_arg() {
        command.arg("--proxy").arg(proxy);
    }
    command
        .arg("-w")
        .arg("%{http_code}|%{content_type}")
        .arg("-o")
        .arg(dest)
        .arg(url);
    // spawn 而非 output：把子进程登记到当前任务，取消时 kill 立即中断。
    // 轮询 try_wait 而不阻塞在 output()：这样取消能及时生效，也不会在
    // 主线程互等（老实现 Command::output 最长 300s 不可中断 = 卡死）。
    let mut child = command.spawn().map_err(|e| format!("调用 curl 失败：{e}"))?;
    let pid = child.id();
    if let Some(task) = current_task() {
        if let Ok(mut children) = task.children.lock() {
            children.push(child);
        }
    }
    // 轮到本任务的 child：它一直在表里，由 cancel() 负责 kill。
    loop {
        if task_is_canceled() {
            return Err("已取消".to_string());
        }
        let (done, found) = if let Some(task) = current_task() {
            if let Ok(mut children) = task.children.lock() {
                match children.iter_mut().find(|c| c.id() == pid) {
                    Some(c) => (c.try_wait().map_err(|e| format!("等待 curl 失败：{e}"))?, true),
                    None => (None, false), // 句柄不在表里（理论上只会被 cancel 清掉）
                }
            } else {
                (None, true)
            }
        } else {
            (None, true)
        };
        if done.is_some() || !found {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(80));
    }
    // 请求完成，取回 child 读 stdout（content_type）。
    let mut child = if let Some(task) = current_task() {
        if let Ok(mut children) = task.children.lock() {
            children
                .iter()
                .position(|c| c.id() == pid)
                .map(|i| children.remove(i))
        } else {
            None
        }
    } else {
        None
    }
    .ok_or_else(|| "curl 子进程句柄丢失".to_string())?;
    let output = child
        .wait_with_output()
        .map_err(|e| format!("读取 curl 结果失败：{e}"))?;
    // 被取消时 child 已被 kill，这里不报具体错，让上层循环看到 CANCEL 自行退出。
    if task_is_canceled() {
        return Err("已取消".to_string());
    }
    if !output.status.success() {
        return Err(format!(
            "下载失败（curl 退出码 {:?}）：{url}",
            output.status.code()
        ));
    }
    // 图床超时/被验证时会返回 200 的 HTML 错误页，会被当成图片存下来
    // （管理员 2026-11-26：nhentai 下出来的是「Error: timeout」占位图）。
    let raw = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let (code, content_type) = match raw.split_once('|') {
        Some((code, ct)) => (code.trim().to_string(), ct.trim().to_lowercase()),
        None => (String::new(), raw.to_lowercase()),
    };
    // 以**文件头魔数**为准：不少图床/代理返回的 Content-Type 是空的，
    // 只按头判断会把好图当错误页丢掉（管理员 2026-11-26：nhentai 全片 0/59）。
    if !content_type.starts_with("image/") && !looks_like_image(dest) {
        let preview = std::fs::read(dest)
            .ok()
            .map(|bytes| {
                String::from_utf8_lossy(&bytes[..bytes.len().min(120)])
                    .replace(['\r', '\n'], " ")
            })
            .unwrap_or_default();
        let _ = std::fs::remove_file(dest);
        return Err(format!(
            "下载到的不是图片（HTTP {code}，Content-Type「{content_type}」）：{url}\n内容开头：{preview}"
        ));
    }
    Ok(())
}

/// 按文件头判断是不是图片（JPEG / PNG / GIF / WebP / BMP / AVIF）。
fn looks_like_image(path: &Path) -> bool {
    use std::io::Read;
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut head = [0u8; 16];
    let Ok(read) = file.read(&mut head) else {
        return false;
    };
    if read < 4 {
        return false;
    }
    let head = &head[..read];
    head.starts_with(&[0xFF, 0xD8, 0xFF])
        || head.starts_with(b"\x89PNG")
        || head.starts_with(b"GIF8")
        || (head.starts_with(b"RIFF") && read >= 12 && &head[8..12] == b"WEBP")
        || head.starts_with(b"BM")
        || (read >= 12 && &head[4..12] == b"ftypavif")
}

fn between<'a>(haystack: &'a str, start: &str, end: &str) -> Option<&'a str> {
    let from = haystack.find(start)? + start.len();
    let rest = &haystack[from..];
    let to = rest.find(end)?;
    Some(&rest[..to])
}

fn html_unescape(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

/// 作品标题。
fn parse_title(html: &str) -> String {
    let english = between(html, "<h1 id=\"gn\">", "</h1>")
        .map(|t| html_unescape(t.trim()))
        .unwrap_or_default();
    if !english.is_empty() {
        return english;
    }
    between(html, "<h1 id=\"gj\">", "</h1>")
        .map(|t| html_unescape(t.trim()))
        .unwrap_or_default()
}

/// 标签：命名空间 → 若干标签值。
fn parse_tags(html: &str) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    // 主路（织机同款，管理员实测可用）：**整页**收集 /tag/ 链接。
    // exhentai/e-hentai 的标签一律是 <a href="https://e-hentai.org/tag/namespace:value">
    // 以前的实现把范围锁死在 id="taglist" 的 <table> 里，锚点一变就整块解析成空
    // （管理员：三个并行下载只有走 API 的 nhentai 有 tag）。
    let mut rest = html;
    while let Some(pos) = rest.find("/tag/") {
        let after = &rest[pos + "/tag/".len()..];
        let end = after.find('"').unwrap_or(after.len());
        let tail = &after[..end];
        let tail = tail.split(['?', '#']).next().unwrap_or(tail);
        if !tail.is_empty() && tail.len() < 80 && !tail.contains('<') && !tail.contains(' ') {
            let decoded = percent_decode_plus(tail);
            let (namespace, value) = match decoded.split_once(':') {
                Some((namespace, value)) => {
                    (namespace.trim().to_lowercase(), value.trim().to_string())
                }
                None => ("misc".to_string(), decoded.trim().to_string()),
            };
            if !value.is_empty() && value.len() < 60 && !value.contains('<') {
                let list = out.entry(namespace).or_default();
                if !list.contains(&value) {
                    list.push(value);
                }
            }
        }
        rest = &after[end..];
    }
    out
}

/// %XX 解码 + `+` 当空格（e-hentai 的 tag 链接用 + 拼词，织机就这么还原的）。
fn percent_decode_plus(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        match bytes[index] {
            b'%' if index + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("");
                if let Ok(byte) = u8::from_str_radix(hex, 16) {
                    out.push(byte);
                    index += 3;
                    continue;
                }
                out.push(bytes[index]);
                index += 1;
            }
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}
/// 从作品页 HTML 里读出总页数（exhentai 的 `Length: 49 pages`）。
///
/// 这个函数被改错过两次，都是同一个坑：**没先跳过标签属性**。
/// 所以现在有专门的测试钉住（见 tests.rs 的 parse_page_count_*）。
fn parse_page_count(html: &str) -> usize {
    // exhentai #gdd：<td class="gdt1">Length:</td><td class="gdt2">49 pages</td>
    //
    // 2026-11-29 大 bug（管理员实测 0/249 页、实际 49 张）：旧实现把块内
    // **所有数字拼接**，而 between 返回的内容带着下一个 td 的开头
    // `<td class="gdt2">49 pages`——class 名里的 2 和页数 49 拼成了 249。
    //
    // 2026-12-03 大 bug（管理员实测只下到 20 页，作品实际 49 页）：
    // 上一版改成「只取第一段连续数字」，结果取到的是 class 名里的 **2**，
    // 不是页数 49。于是 total=2 → 翻页数=1 → 只抓第一页 20 张。
    // 两次都错在同一个地方：**没有先跳过标签属性**。
    //
    // 正确做法：先剥掉 `<td ...>` 这个开标签（到第一个 `>` 为止），
    // 剩下的才是正文 `49 pages`，再取第一段连续数字。
    if let Some(block) = between(html, ">Length:</td>", "</td>") {
        // 剥开标签：block 形如 `<td class="gdt2">49 pages`。
        let body = match block.find('>') {
            Some(pos) => &block[pos + 1..],
            None => block,
        };
        let mut digits = String::new();
        for c in body.chars() {
            if c.is_ascii_digit() {
                digits.push(c);
            } else if !digits.is_empty() {
                break;
            }
        }
        if let Ok(n) = digits.parse::<usize>() {
            return n;
        }
    }
    0
}

/// 测试专用：暴露 parse_page_count 给 tests.rs（它是私有函数）。
#[cfg(test)]
pub(crate) fn parse_page_count_for_test(html: &str) -> usize {
    parse_page_count(html)
}

/// 测试专用：暴露翻页数计算。
#[cfg(test)]
pub(crate) fn pages_needed_for_test(total: usize) -> usize {
    pages_needed(total)
}

/// 缩略图分页：每页 20 张，算出要翻几次。total=0 时至少翻 1 次。
fn pages_needed(total: usize) -> usize {
    if total == 0 {
        1
    } else {
        (total + THUMBS_PER_PAGE - 1) / THUMBS_PER_PAGE
    }
}

/// 收集所有缩略图指向的图片页链接（按页翻）。
fn collect_page_links(app: &AppHandle, gallery_url: &str, total: usize) -> Result<Vec<String>, String> {
    let mut links: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let pages = pages_needed(total);
    /*
      1.4.23（管理员点名「画匣的日志功能有做好吗，需要比较全面的日志
      方便你以后搜索资料和修理」）：

      下载这条链以前**一条日志都没有**——「只下到 20 页」这种事故
      只能靠用户反馈才发现，日志里查不到任何线索。
      现在把关键节点都记下来：总页数、要翻几页、每页抓到多少、
      最终收集到多少、以及「抓到的数量与声明页数不符」这种异常。
    */
    applog::info(
        "netdl",
        format!(
            "开始收集缩略图：url={gallery_url} 声明页数={total} 需翻页={pages}"
        ),
    );
    let base = gallery_url.trim_end_matches('/');
    for page in 0..pages {
        if task_is_canceled() {
            applog::warn("netdl", format!("收集缩略图被取消（第 {}/{} 页）", page + 1, pages));
            break;
        }
        set_status(|s| s.stage = format!("收集第 {}/{} 页缩略图…", page + 1, pages));
        let url = if page == 0 {
            base.to_string()
        } else {
            format!("{base}/?p={page}")
        };
        let html = fetch_text(app, &url)?;
        let before = links.len();
        let mut cursor = 0usize;
        while let Some(pos) = html[cursor..].find("href=\"") {
            let start = cursor + pos + 6;
            let Some(end) = html[start..].find('"') else { break };
            let href = &html[start..start + end];
            cursor = start + end;
            if !href.contains("/s/") {
                continue;
            }
            let absolute = if href.starts_with("http") {
                href.to_string()
            } else {
                format!("https://exhentai.org{}", if href.starts_with('/') { "" } else { "/" }).to_string()
                    + href
            };
            if seen.insert(absolute.clone()) {
                links.push(absolute);
            }
        }
        applog::info(
            "netdl",
            format!(
                "第 {}/{} 页：新增 {} 条，累计 {} 条",
                page + 1,
                pages,
                links.len() - before,
                links.len()
            ),
        );
    }
    /*
      1.4.23：收尾对账。抓到的数量明显少于声明页数时记 WARN——
      这正是「只下到 20 页」那类事故的信号，以后翻日志一眼就能看到。
    */
    if total > 0 && links.len() < total {
        applog::warn(
            "netdl",
            format!(
                "缩略图数量不符：声明 {total} 页，实际只收集到 {} 条（差 {} 条）",
                links.len(),
                total.saturating_sub(links.len())
            ),
        );
    } else {
        applog::info(
            "netdl",
            format!("缩略图收集完成：声明 {total} 页，实际 {} 条", links.len()),
        );
    }
    Ok(links)
}

/// 图片页里的原图地址。
fn parse_image_url(html: &str) -> Option<String> {
    crate::gallery_dl::extract_image_url(html)
}

/// 从图片 URL 取不带扩展名的文件名（18comic 的 md5 要用，如 `00042`）。
fn image_file_stem(url: &str) -> String {
    let without_query = url.split(['?', '#']).next().unwrap_or(url);
    let name = without_query.rsplit('/').next().unwrap_or(without_query);
    name.rsplit_once('.')
        .map(|(stem, _)| stem)
        .unwrap_or(name)
        .to_string()
}

fn extension_of(url: &str) -> &'static str {
    let lower = url.to_ascii_lowercase();
    for ext in ["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"] {
        if lower.contains(&format!(".{ext}")) {
            return match ext {
                "jpeg" => "jpg",
                "jpg" => "jpg",
                "png" => "png",
                "webp" => "webp",
                "gif" => "gif",
                "bmp" => "bmp",
                _ => "avif",
            };
        }
    }
    "jpg"
}

fn sanitize(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if "\\/:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').to_string();
    if trimmed.is_empty() {
        "网络画集".to_string()
    } else {
        trimmed.chars().take(80).collect()
    }
}

/// 打包回调：(已写入张数, 总张数)。None 表示不报进度（测试/内部调用）。
fn package_cbz(
    files: &[PathBuf],
    target: &Path,
    progress: Option<&dyn Fn(usize, usize)>,
) -> Result<(), String> {
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};
    let file = std::fs::File::create(target).map_err(|e| format!("创建压缩包失败：{e}"))?;
    let mut zip = ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (index, path) in files.iter().enumerate() {
        let name = format!(
            "{:04}.{}",
            index + 1,
            path.extension().and_then(|e| e.to_str()).unwrap_or("jpg")
        );
        zip.start_file(name, options)
            .map_err(|e| format!("写压缩包失败：{e}"))?;
        let mut source = std::fs::File::open(path).map_err(|e| format!("读图片失败：{e}"))?;
        std::io::copy(&mut source, &mut zip).map_err(|e| format!("写压缩包失败：{e}"))?;
        if let Some(report) = progress {
            report(index + 1, files.len());
        }
    }
    zip.finish().map_err(|e| format!("收尾压缩包失败：{e}"))?;
    Ok(())
}

/// 1.4.30：补协议头。
///
/// 管理员贴的是 `hanime1.me/user/293055/uploaded`（没有 https://），
/// curl 会按 **http://** 去请求 → Cloudflare 直接 403 → 预览「解析失败」。
/// 统一在入口补成 https，所有站点都受益。
fn normalize_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lowered = trimmed.to_ascii_lowercase();
    if lowered.starts_with("http://") || lowered.starts_with("https://") {
        return trimmed.to_string();
    }
    format!("https://{}", trimmed.trim_start_matches('/'))
}

/// 预览：只抓作品页，拿标题/标签/页数给前端确认，不下载。
#[tauri::command]
pub async fn net_dl_preview(app: AppHandle, url: String) -> Result<NetDlStatus, String> {
    let url = normalize_url(&url);
    if url.contains("nhentai.net") {
        return preview_nhentai(&app, &url);
    }
    // 1.4.27：hanime1.me 视频（影匣下载目标）——标题/厂牌/标签/封面。
    if url.contains("hanime1") {
        return preview_hanime1(&app, &url);
    }
    // 1.3.4：18comic 走移动 API 的源数据（标题/作者/作品/角色/标签），
    // 通用 HTML 解析拿不到作者，也不再靠 /tag/ 链接硬抠。
    if url.contains("18comic") || url.contains("jmcomic") || url.contains("comic18") {
        if let Some(aid) = jm_aid_from_url(&url) {
            if let Ok(album) = crate::jm_api::fetch_album(&app, aid) {
                let total: usize = album.chapters.iter().map(|chapter| chapter.pages.len()).sum();
                return Ok(NetDlStatus {
                    running: false,
                    finished: false,
                    error: String::new(),
                    stage: format!("已解析：{} 章 / {total} 页", album.chapters.len()),
                    done: 0,
                    total,
                    pack_done: 0,
                    pack_total: 0,
                    title: album.title,
                    tags: album.tags,
                    path: String::new(),
                    cover: String::new(),
                    site: "18comic".to_string(),
                });
            }
        }
    }
    let html = fetch_text(&app, &url)?;
    let title = parse_title(&html);
    let tags = parse_tags(&html);
    let total = parse_page_count(&html);
    let flat: Vec<(String, String)> = tags
        .iter()
        .flat_map(|(namespace, values)| {
            values
                .iter()
                .map(move |value| (namespace.clone(), value.clone()))
                .collect::<Vec<_>>()
        })
        .collect();
    Ok(NetDlStatus {
        running: false,
        finished: false,
        error: String::new(),
        stage: if title.is_empty() {
            "已解析（没识别到标题，可能是登录态失效）".to_string()
        } else {
            format!("已解析：{total} 页")
        },
        done: 0,
        total,
        pack_done: 0,
        pack_total: 0,
        title,
        tags: flat,
        path: String::new(),
        cover: parse_cover(&html, &url),
        site: site_of_url(&url),
    })
}

/// 1.3.2 M7-A：URL → 归一化站点名。非适配站点返回空串。
fn site_of_url(url: &str) -> String {
    let host = url
        .split("://")
        .nth(1)
        .and_then(|rest| rest.split('/').next())
        .unwrap_or("")
        .trim_start_matches("www.")
        .to_lowercase();
    if host.contains("exhentai") || host.contains("e-hentai") {
        "exhentai".to_string()
    } else if host.contains("nhentai") {
        "nhentai".to_string()
    } else if host.contains("hanime1") {
        "hanime1".to_string()
    } else if host.contains("18comic") || host.contains("jmcomic") || host.contains("comic18") {
        "18comic".to_string()
    } else if host.contains("wnacg") {
        "wnacg".to_string()
    } else {
        String::new()
    }
}

/// 取 nhentai v2 作品 JSON。
///
/// 2026-11-26 根因：旧接口 `/api/gallery/{id}` 已下线，只回一句
/// "Use new API https://nhentai.net/api/v2/docs"（JSON 解析失败 → 回退 HTML）；
/// 而作品页改成 JS 渲染，HTML 里没有 data-src/i.nhentai.net，回退也失败 →
/// 管理员看到「nhentai 页面里没找到图片」。新版走 `/api/v2/galleries/{id}`，
/// 且 `pages[].path` 直接给出图片路径，不再依赖 HTML 抓取。
fn fetch_nhentai_v2(app: &AppHandle, id: &str) -> Result<serde_json::Value, String> {
    let raw = fetch_text(app, &format!("https://nhentai.net/api/v2/galleries/{id}"))?;
    let value: serde_json::Value = serde_json::from_str(&raw).map_err(|e| {
        format!("nhentai v2 接口返回不是 JSON（可能被验证页拦截）：{e}；原文：{}", window_after(&raw, 0, 120))
    })?;
    if value.get("error").is_some() {
        return Err(format!(
            "nhentai 作品 {id} 不存在或已删除：{}",
            value["error"].as_str().unwrap_or("")
        ));
    }
    Ok(value)
}

/// v2 的 pages[].path 形如 galleries/4354295/1.webp，拼图床域名取原图。
fn nhentai_v2_image_urls(value: &serde_json::Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(pages) = value["pages"].as_array() {
        for page in pages {
            let path = page["path"].as_str().unwrap_or("").trim_start_matches('/');
            if path.is_empty() {
                continue;
            }
            let ext = page["path"].as_str().and_then(|p| p.rsplit('.').next()).unwrap_or("jpg");
            let base = path.strip_suffix(ext).unwrap_or(path).trim_end_matches('.');
            // 缩略图路径（.../1t.webp）去掉 t 后缀拿原图，兼容站点偶尔回缩略图。
            let original = if base.ends_with('t')
                && base
                    .rsplit('/')
                    .next()
                    .map(|s| s[..s.len() - 1].chars().all(|c| c.is_ascii_digit()))
                    .unwrap_or(false)
            {
                let trimmed = &base[..base.len() - 1];
                format!("{trimmed}.{ext}")
            } else {
                path.to_string()
            };
            let url = if original.starts_with("http") {
                original
            } else {
                format!("https://i.nhentai.net/{original}")
            };
            if !out.contains(&url) {
                out.push(url);
            }
        }
    }
    out
}

fn preview_nhentai(app: &AppHandle, url: &str) -> Result<NetDlStatus, String> {
    let id = nhentai_gallery_id(url)
        .ok_or("链接里没找到作品 id（应形如 nhentai.net/g/615034/）".to_string())?;
    let value = fetch_nhentai_v2(app, &id)?;
    let title = value["title"]["pretty"]
        .as_str()
        .or_else(|| value["title"]["english"].as_str())
        .unwrap_or("")
        .to_string();
    let total = value["num_pages"].as_u64().unwrap_or(0) as usize;
    let mut tags: Vec<(String, String)> = Vec::new();
    if let Some(list) = value["tags"].as_array() {
        for tag in list {
            let kind = tag["type"].as_str().unwrap_or("tag").to_string();
            let name = tag["name"].as_str().unwrap_or("").to_string();
            if !name.is_empty() {
                tags.push((kind, name));
            }
        }
    }
    Ok(NetDlStatus {
        running: false,
        finished: false,
        error: String::new(),
        stage: if title.is_empty() {
            "已解析（没识别到标题，可能是登录态失效）".to_string()
        } else {
            format!("已解析：{total} 页")
        },
        done: 0,
        total,
        pack_done: 0,
        pack_total: 0,
        title,
        tags,
        path: String::new(),
        cover: nhentai_cover(&value),
        site: "nhentai".to_string(),
    })
}

/// nhentai v2 的 images.pages[0].path（如 `4354295/1t.webp`）直接拼图床缩略图。
fn nhentai_cover(value: &serde_json::Value) -> String {
    let media = value["media_id"]
        .as_str()
        .or_else(|| value["images"]["media_id"].as_str())
        .unwrap_or("")
        .trim();
    if media.is_empty() {
        return String::new();
    }
    let page = value["images"]["pages"]
        .as_array()
        .and_then(|list| list.first())
        .or_else(|| value["pages"].as_array().and_then(|list| list.first()))
        .and_then(|first| first["path"].as_str())
        .unwrap_or("")
        .trim_start_matches('/')
        .to_string();
    if page.is_empty() {
        return String::new();
    }
    // v2 有的返回完整 `galleries/4354295/1.webp`，有的只给 `1.webp` + media_id。
    if page.starts_with("galleries/") {
        format!("https://i.nhentai.net/{page}")
    } else {
        format!("https://i.nhentai.net/galleries/{media}/{page}")
    }
}

/// 从作品页 HTML 里取第一张缩略图（og:image → 站点封面容器 → 任意 img）。
/// 只用作下载卡片的小预览，拿不到就退化成文字，不影响下载主流程。
fn parse_cover(html: &str, page_url: &str) -> String {
    let mut candidates: Vec<String> = Vec::new();
    if let Some(pos) = html.find("property=\"og:image\"") {
        let tail = &html[pos..];
        if let Some(content) = between(tail, "content=\"", "\"") {
            candidates.push(html_unescape(content));
        }
    }
    for marker in ["id=\"gdt\"", "class=\"cover", "class=\"thumb", "id=\"cover\""] {
        if let Some(pos) = html.find(marker) {
            // 现场（2026-12-07 19:23:06）：`&html[pos..(pos + 20000)]` 切在中文
            // 字节中间 → panic → panic=abort → 整个应用闪退。主人报的
            // 「下载会直接闪退」就是这一行。
            let tail = window_after(html, pos, 20000);
            collect_img_src(tail, &mut candidates);
        }
    }
    if candidates.is_empty() {
        collect_img_src(html, &mut candidates);
    }
    for src in candidates {
        let src = src.trim();
        if src.is_empty() || src.starts_with("data:") {
            continue;
        }
        return absolute_url(src, page_url);
    }
    String::new()
}

/// 把下标退到最近的**字符边界**（不越过 `index`）。
///
/// 为什么必须有这个：本 crate 的 profile 是 `panic = "abort"`，任何一次 panic
/// 都会让整个进程直接死掉 —— 用户看到的就是「闪退」，连窗口都来不及报错。
/// 而 `&text[..n]` / `&text[n..m]` 在中文、日文、emoji 页面上极容易切在多字节
/// 字符中间，触发 `byte index is not a char boundary`。
fn boundary_at_or_before(text: &str, index: usize) -> usize {
    let mut at = index.min(text.len());
    while at > 0 && !text.is_char_boundary(at) {
        at -= 1;
    }
    at
}

/// 从 `start` 起取最多 `max_bytes` 字节，两端都落在字符边界上。
fn window_after(text: &str, start: usize, max_bytes: usize) -> &str {
    if start >= text.len() {
        return "";
    }
    let start = boundary_at_or_before(text, start);
    let mut end = boundary_at_or_before(text, (start + max_bytes).min(text.len()));
    // 首字节若正好是某个多字节字符的中间（start 被退过界），宁可往前退一格。
    while end > start && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[start..end]
}

fn collect_img_src(html: &str, out: &mut Vec<String>) {
    let mut rest = html;
    while let Some(pos) = rest.find("<img") {
        let tag = &rest[pos..];
        let end = boundary_at_or_before(
            tag,
            tag.find('>').unwrap_or(tag.len()).min(1200),
        );
        let tag = &tag[..end];
        for attr in ["data-src", "data-original", "src"] {
            let needle = format!("{attr}=");
            if let Some(at) = tag.find(&needle) {
                let after = &tag[at + needle.len()..];
                let quote = after.chars().next().unwrap_or(' ');
                if quote == '"' || quote == '\'' {
                    let value = &after[1..];
                    let end_quote = value.find(quote).unwrap_or(value.len());
                    out.push(html_unescape(&value[..end_quote]));
                    break;
                }
            }
        }
        rest = &rest[(pos + 4).min(rest.len())..];
    }
}

fn absolute_url(src: &str, page_url: &str) -> String {
    if src.starts_with("http://") || src.starts_with("https://") {
        return src.to_string();
    }
    let Ok(base) = Url::parse(page_url) else {
        return String::new();
    };
    if src.starts_with("//") {
        return format!("https:{src}");
    }
    base.join(src).map(|u| u.to_string()).unwrap_or_default()
}

/// 只清任务列表：取消/移除所有已结束任务，绝不碰已入库的 zip 与原图。
#[tauri::command]
pub fn net_dl_clear_finished() -> usize {
    let guard = match TASKS.lock() {
        Ok(guard) => guard,
        Err(error) => error.into_inner(),
    };
    let Some(map) = guard.as_ref() else {
        return 0;
    };
    let ids: Vec<String> = map
        .iter()
        .filter(|(_, task)| {
            task.status
                .lock()
                .map(|status| !status.running && (status.finished || !status.error.is_empty()))
                .unwrap_or(false)
        })
        .map(|(id, _)| id.clone())
        .collect();
    let count = ids.len();
    drop(guard);
    if let Ok(mut guard) = TASKS.lock() {
        if let Some(map) = guard.as_mut() {
            for id in ids {
                map.remove(&id);
            }
        }
    }
    count
}

/// 开始下载整本并入库（多任务版：每项有自己的 task_id，可独立启停）。
/// 前端传 task_id（uuid）；同一 id 重复调用会先取消旧任务。
/// M6+ 一键下载（引擎悬浮按钮）与本任务启动共用的核心：注册任务 + 起线程。
pub fn start_task_core(
    app: &AppHandle,
    task_id: &str,
    url: &str,
    intent: Option<crate::dl_intent::DownloadIntent>,
) -> Result<(), String> {
    let task = Arc::new(DownloadTask::new());
    {
        let mut guard = match TASKS.lock() {
            Ok(g) => g,
            Err(e) => e.into_inner(),
        };
        let map = guard.get_or_insert_with(HashMap::new);
        // 同 id 已存在：先取消旧的（防重复下载）。
        if let Some(old) = map.get(task_id) {
            old.cancel();
        }
        if let Ok(mut status) = task.status.lock() {
            *status = NetDlStatus {
                running: true,
                stage: "解析作品页…".to_string(),
                ..Default::default()
            };
        }
        map.insert(task_id.to_string(), task.clone());
    }

    let handle = app.clone();
    let task_for_thread = task.clone();
    // 1.4.30：同样补协议头（用户贴的常常没有 https://）。
    let url_owned = normalize_url(url);
    let task_id_owned = task_id.to_string();
    std::thread::spawn(move || {
        // 绑定当前线程的任务身份：之后所有 set_status / cookie_for / fetch_file
        // 都自动认领这一项，不用改几百处调用签名。
        CURRENT_TASK.with(|cell| *cell.borrow_mut() = Some(task_for_thread.clone()));
        // 1.3.5 M7-A2：登记并认领下载意图（追加标签 / 目标收藏夹），
        // 入库时由 d2 取用，不用把意图一路改几百处函数签名。
        if let Some(intent) = intent {
            crate::dl_intent::register(&task_id_owned, intent);
        }
        crate::dl_intent::claim(&task_id_owned);
        // 真实下载用时：从任务线程启动算到打包入库完成（管理员 2026-11-27：
        // 以前显示的「用时 0.1s」其实是后面的入库耗时，不是下载用时）。
        let started = std::time::Instant::now();
        let result = run_download(&handle, &url_owned);
        match result {
            Ok(path) => set_status(|s| {
                s.running = false;
                s.finished = true;
                let canceled = path.is_empty();
                s.path = if canceled { "已取消".to_string() } else { path };
                s.stage = if canceled {
                    "已取消".to_string()
                } else {
                    format!(
                        "完成：共 {} 张，用时 {:.0}s",
                        s.done,
                        started.elapsed().as_secs_f64()
                    )
                };
            }),
            Err(error) => set_status(|s| {
                s.running = false;
                let canceled = error == "已取消";
                s.error = if canceled { String::new() } else { error.clone() };
                s.stage = if canceled {
                    "已取消".to_string()
                } else {
                    format!("失败：{error}")
                };
            }),
        }
        crate::dl_intent::clear();
    });
    Ok(())
}

/// 开始下载整本并入库（旧单任务兼容入口：用固定 id）。
#[tauri::command]
pub async fn net_dl_start(app: AppHandle, url: String) -> Result<(), String> {
    net_dl_start_task(app, "__legacy__".to_string(), url, None).await
}

/// 开始下载整本并入库（多任务版：每项有自己的 task_id，可独立启停）。
/// 前端传 task_id（uuid）；同一 id 重复调用会先取消旧任务。
/// `intent`：1.3.5 M7-A2 下载前确认层带过来的追加标签 / 目标收藏夹。
#[tauri::command]
pub async fn net_dl_start_task(
    app: AppHandle,
    task_id: String,
    url: String,
    intent: Option<crate::dl_intent::DownloadIntent>,
) -> Result<(), String> {
    start_task_core(&app, &task_id, &url, intent)
}

/// M6+ 一键下载（引擎悬浮按钮）：完全走本机链接下载管线
/// （解析作品页 → 并发下原图 → zip 打包 → 备注带标签 → 入库），
/// 只是任务 id 由引擎侧生成（quick-<ts>），进度在「链接下载」标签里可见。
pub fn quick_download_start(app: &AppHandle, url: &str) -> Result<String, String> {
    let task_id = format!(
        "quick-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    start_task_core(app, &task_id, url, None)?;
    Ok(task_id)
}

fn run_download(app: &AppHandle, url: &str) -> Result<String, String> {
    // nhentai 走 API（structure 和 exhentai 完全不同），单独一条路。
    if url.contains("nhentai.net") {
        return run_nhentai_download(app, url);
    }
    if url.contains("18comic") {
        return run_18comic_download(app, url);
    }
    if url.contains("hanime1") {
        return run_hanime_download(app, url);
    }
    let html = fetch_text(app, url)?;
    let title = {
        let parsed = parse_title(&html);
        if parsed.is_empty() {
            "网络画集".to_string()
        } else {
            parsed
        }
    };
    let tags = parse_tags(&html);
    let total = parse_page_count(&html);
    /*
      1.4.23：解析结果落日志。`声明页数=0` 说明 Length 行没解析出来
      （登录态失效 / 页面结构变了），这时只能翻 1 页——正是「只下到 20 页」
      的典型症状，日志里必须能直接看到。
    */
    applog::info(
        "netdl",
        format!(
            "作品页解析：url={url} 标题={title} 声明页数={total} 标签组数={}",
            tags.len()
        ),
    );
    if total == 0 {
        applog::warn(
            "netdl",
            format!("没解析出总页数（Length 行缺失或结构变化），将只抓第一页：{url}"),
        );
    }
    let flat: Vec<(String, String)> = tags
        .iter()
        .flat_map(|(ns, values)| {
            values
                .iter()
                .map(|v| (ns.clone(), v.clone()))
                .collect::<Vec<_>>()
        })
        .collect();
    set_status(|s| {
        s.title = title.clone();
        s.tags = flat;
        s.total = total;
        s.stage = "收集缩略图…".to_string();
    });

    let links = collect_page_links(app, url, total)?;
    if links.is_empty() {
        applog::error("netdl", format!("没找到任何图片页：{url}"));
        return Err("没找到任何图片页，可能是登录态失效或链接不是作品页".to_string());
    }
    let count = links.len();
    set_status(|s| {
        s.total = count;
        s.stage = format!("并发 {CONCURRENCY} 路下载 {count} 张…");
    });

    // 1.4.26：续传目录。key 必须含标题与首图——18comic 接口路径所有本子
    // 共用同一个 referer 域名，只用 url 会让不同本子的 0001 混在一起。
    let resume_src = format!(
        "{}|{}|{}|{}",
        url,
        title,
        links.len(),
        links.first().cloned().unwrap_or_default()
    );
    let temp = resume_dir(app, &resume_src);
    std::fs::create_dir_all(&temp).map_err(|e| format!("建续传目录失败：{e}"))?;
    let resumed: usize = (0..count).filter(|index| existing_page(&temp, *index).is_some()).count();
    if resumed > 0 {
        applog::info("netdl", format!("断链续下：已有 {resumed}/{count} 张，跳过重下"));
        set_status(|s| s.stage = format!("续下：已有 {resumed}/{count} 张，继续剩余…"));
    }

    let cursor = AtomicUsize::new(0);
    let done = AtomicUsize::new(resumed);
    let seeded: Vec<Option<PathBuf>> = (0..count).map(|index| existing_page(&temp, index)).collect();
    let files: Mutex<Vec<Option<PathBuf>>> = Mutex::new(seeded);
    let first_error: Mutex<Option<String>> = Mutex::new(None);
    // 1.5.9：失败页清单。首轮记下来，扫尾轮专门补；也是"哪几页没下来"的唯一证据。
    let failed_pages: Mutex<Vec<(usize, String)>> = Mutex::new(Vec::new());

    let worker_task = current_task();
    // 共享变量取引用：move 闭包只搬引用 + task Arc，不搬所有权，
    // 否则 scope 外后续代码（打包/入库）就拿不到 files/temp 了。
    let (cursor, done) = (&cursor, &done);
    let (files, first_error, failed_pages) = (&files, &first_error, &failed_pages);
    let (links, temp, app) = (&links, &temp, &app);
    std::thread::scope(|scope| {
        for _ in 0..CONCURRENCY.min(count) {
            let worker_task = worker_task.clone();
            scope.spawn(move || {
                // 子线程继承任务身份，set_status / fetch_file 才能认领这一项。
                CURRENT_TASK.with(|cell| *cell.borrow_mut() = worker_task);
                // 1.6.19：下载线程低于正常优先级，CPU 优先给网页渲染。
                crate::priority::lower_current_thread();
                loop {
                if task_is_canceled() {
                    return;
                }
                // 1.6.19：每页之间小幅让出，避开十几路同时开满的尖峰。
                std::thread::sleep(std::time::Duration::from_millis(25));
                let index = cursor.fetch_add(1, Ordering::SeqCst);
                if index >= count {
                    return;
                }
                let entry = links[index].clone();
                // 续传：这个序号已在初始化时计入 done/seeded，这里只需跳过，
                // 不能再 fetch_add（否则进度会超过总张数）。
                if files.lock().map(|guard| guard[index].is_some()).unwrap_or(false) {
                    continue;
                }
                match download_page(app, &entry, index, temp) {
                    Ok(path) => {
                        if let Ok(mut guard) = files.lock() {
                            guard[index] = Some(path);
                        }
                        let n = done.fetch_add(1, Ordering::SeqCst) + 1;
                        set_status(|s| {
                            s.done = n;
                            s.stage = format!("下载中 {n}/{count}");
                        });
                    }
                    Err(error) => {
                        // 取消 / 暂停退出不算真失败，别记进 first_error。
                        if error != "已取消" {
                            // 1.5.9：失败必须留痕 —— 以前只塞进 first_error，
                            // 日志里没有任何记录，排查只能靠猜。
                            applog::warn(
                                "netdl",
                                format!("第 {}/{count} 页首轮失败：{error}", index + 1),
                            );
                            if let Ok(mut guard) = failed_pages.lock() {
                                guard.push((index, error.clone()));
                            }
                            if let Ok(mut guard) = first_error.lock() {
                                if guard.is_none() {
                                    *guard = Some(error);
                                }
                            }
                        }
                    }
                }
                }
            });
        }
    });

    // 1.5.9：扫尾轮。首轮 8 路并发跑完仍有失败页时，串行补一遍 ——
    // 失败多半是限流页/验证页或某一瞬间的网络抖，隔几秒重新解析图片页通常就过了。
    // 串行是为了不再压站点（并发正是触发限流的原因）。
    if !task_is_canceled() {
        let pending: Vec<usize> = failed_pages
            .lock()
            .map(|guard| guard.iter().map(|(index, _)| *index).collect())
            .unwrap_or_default();
        let need: Vec<usize> = pending
            .into_iter()
            .filter(|index| {
                files
                    .lock()
                    .map(|guard| guard.get(*index).map(|v| v.is_none()).unwrap_or(false))
                    .unwrap_or(false)
            })
            .collect();
        if !need.is_empty() {
            applog::warn("netdl", format!("首轮有 {} 页失败，开始扫尾补下", need.len()));
            set_status(|s| s.stage = format!("补下 {} 页失败页…", need.len()));
            for index in need {
                if task_is_canceled() {
                    break;
                }
                let entry = links[index].clone();
                match download_page(app, &entry, index, temp) {
                    Ok(path) => {
                        if let Ok(mut guard) = files.lock() {
                            guard[index] = Some(path);
                        }
                        let n = done.fetch_add(1, Ordering::SeqCst) + 1;
                        applog::info("netdl", format!("第 {} 页扫尾补下成功", index + 1));
                        set_status(|s| {
                            s.done = n;
                            s.stage = format!("补下完成 {n}/{count}");
                        });
                    }
                    Err(error) if error == "已取消" => break,
                    Err(error) => {
                        applog::warn(
                            "netdl",
                            format!("第 {}/{count} 页扫尾仍失败：{error}", index + 1),
                        );
                        if let Ok(mut guard) = first_error.lock() {
                            if guard.is_none() {
                                *guard = Some(error);
                            }
                        }
                    }
                }
            }
        }
    }

    if task_is_canceled() {
        // 保留目录：取消/断链后重试能接着下，不用从头再来。
        set_status(|s| s.stage = "已取消（已下内容保留，可重试续下）".to_string());
        return Ok(String::new());
    }
    if let Ok(guard) = first_error.lock() {
        if let Some(error) = guard.as_ref() {
            // 1.5.9：把"哪几页没下来"明明白白写进错误文案与日志。
            // 以前只说"失败"，用户不知道是 1 页还是 100 页，也不知道重试有没有用。
            let missing: Vec<usize> = files
                .lock()
                .map(|state| {
                    state
                        .iter()
                        .enumerate()
                        .filter(|(_, value)| value.is_none())
                        .map(|(index, _)| index + 1)
                        .collect()
                })
                .unwrap_or_default();
            let done_n = done.load(std::sync::atomic::Ordering::SeqCst);
            let list = missing
                .iter()
                .take(8)
                .map(|n| n.to_string())
                .collect::<Vec<_>>()
                .join("、");
            let more = if missing.len() > 8 {
                format!(" 等 {} 页", missing.len())
            } else {
                String::new()
            };
            // 1.5.11：少量缺页不再把整本判死。
            // 2026-12-06 实机：103 页里 101 张好好的，只有 2 页所在的两个 hath
            // 节点整段不可达（SSL 35，跳过校验也一样）。为 2 页丢掉 101 页不划算。
            // 容忍上限 5%（至少 2 页），超了就还是报错——大面积失败必须让用户知道。
            let tolerance = (count / 20).max(2);
            if missing.len() <= tolerance {
                applog::warn(
                    "netdl",
                    format!(
                        "缺 {n} 页（{list}{more}）在容忍范围（≤{tolerance}），按已下的 {done_n} 页打包；首个错误：{error}",
                        n = missing.len()
                    ),
                );
                set_status(|s| {
                    s.stage = format!("缺 {n} 页（第 {list}{more}），按 {done_n} 页打包…", n = missing.len())
                });
            } else {
                applog::error(
                    "netdl",
                    format!(
                        "下载中断：成功 {done_n}/{count}，失败页 {list}{more}；首个错误：{error}"
                    ),
                );
                return Err(format!(
                    "{error}\n已下好 {done_n}/{count} 张，失败页 {list}{more}。\n点「重试」会从断点续下，已下好的不会重下",
                ));
            }
        }
    }

    let ordered: Vec<PathBuf> = files
        .lock()
        .map_err(|_| "收集结果失败：状态锁已损坏".to_string())?
        .iter()
        .flatten()
        .cloned()
        .collect();
    if ordered.is_empty() {
        let _ = std::fs::remove_dir_all(&temp);
        return Err("一张都没下载成功".to_string());
    }

    set_status(|s| {
        s.stage = "打包 CBZ…".to_string();
        s.pack_done = 0;
        s.pack_total = ordered.len();
    });
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("缓存目录不可用：{e}"))?
        .join("netdl");
    std::fs::create_dir_all(&dir).map_err(|e| format!("建缓存目录失败：{e}"))?;
    let target = dir.join(format!("{}.cbz", sanitize(&title)));
    package_cbz(&ordered, &target, Some(&|done, total| {
        set_status(|s| {
            s.pack_done = done;
            s.pack_total = total;
            s.stage = format!("打包 CBZ… {done}/{total}");
        });
    }))?;
    let _ = std::fs::remove_dir_all(&temp);

    set_status(|s| s.stage = "导入画匣…".to_string());
    crate::d2::import_downloaded_meta(app, target.clone(), &title, &tags, Some(url))?;
    Ok(target.to_string_lossy().to_string())
}

/// nhentai 有公开 JSON 接口，比解析 HTML 稳：一次拿到标题、标签和每页扩展名，
/// 图片直接从 i.nhentai.net 拉（地址由 media_id + 页号拼出来）。
fn run_nhentai_download(app: &AppHandle, url: &str) -> Result<String, String> {
    let id = nhentai_gallery_id(url)
        .ok_or("链接里没找到作品 id（应形如 nhentai.net/g/615034/）".to_string())?;
    set_status(|s| s.stage = format!("读取 nhentai 作品 {id}…"));
    // 旧接口 /api/gallery/{id} 已下线（返回 "Use new API ..."），改走 v2；
    // v2 的 pages[].path 直接给出图片路径，作品页 HTML 兜底已无意义。
    let value = fetch_nhentai_v2(app, &id)?;
    let urls = nhentai_v2_image_urls(&value);
    if urls.is_empty() {
        return Err("nhentai 接口没返回图片页（作品可能已删除或需要登录）".to_string());
    }
    let title = value["title"]["pretty"]
        .as_str()
        .or_else(|| value["title"]["english"].as_str())
        .filter(|text| !text.trim().is_empty())
        .unwrap_or("UNTITLE")
        .to_string();
    // 入库要 HashMap<namespace, Vec<tag>>；进度条用展平后的 Vec。
    let mut tag_map: HashMap<String, Vec<String>> = HashMap::new();
    if let Some(list) = value["tags"].as_array() {
        for tag in list {
            let kind = tag["type"].as_str().unwrap_or("tag");
            let name = tag["name"].as_str().unwrap_or("");
            if !name.is_empty() {
                tag_map
                    .entry(kind.to_string())
                    .or_default()
                    .push(name.to_string());
            }
        }
    }
    let flat: Vec<(String, String)> = tag_map
        .iter()
        .flat_map(|(kind, names)| {
            names
                .iter()
                .map(move |name| (kind.clone(), name.clone()))
                .collect::<Vec<_>>()
        })
        .collect();
    set_status(|s| {
        s.title = title.clone();
        s.tags = flat;
        s.total = urls.len();
        s.stage = "准备下载…".to_string();
    });

    download_and_package(app, urls, &title, &tag_map, url, None, None, None)
}

fn nhentai_gallery_id(url: &str) -> Option<String> {
    let marker = "/g/";
    let start = url.find(marker)? + marker.len();
    let rest = &url[start..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        None
    } else {
        Some(digits)
    }
}

/// 接口不可用时的回退：直接解析 nhentai 作品页 HTML。
fn run_nhentai_from_html(app: &AppHandle, page_url: &str) -> Result<String, String> {
    set_status(|s| s.stage = "接口被拦，改解析作品页…".to_string());
    let html = fetch_html_smart(app, page_url)?;
    let title = nhentai_title_from_html(&html).unwrap_or_else(|| "UNTITLE".to_string());
    let tag_map = nhentai_tags_from_html(&html);
    let urls = nhentai_image_urls(&html);
    if urls.is_empty() {
        return Err("nhentai 页面里没找到图片（可能是验证页或页面结构变了）".to_string());
    }
    let flat: Vec<(String, String)> = tag_map
        .iter()
        .flat_map(|(kind, names)| {
            names
                .iter()
                .map(move |name| (kind.clone(), name.clone()))
                .collect::<Vec<_>>()
        })
        .collect();
    set_status(|s| {
        s.title = title.clone();
        s.tags = flat;
        s.total = urls.len();
    });
    download_and_package(app, urls, &title, &tag_map, page_url, None, None, None)
}

fn nhentai_title_from_html(html: &str) -> Option<String> {
    let pos = html.find("class=\"pretty\"")?;
    let after = &html[pos..];
    let gt = after.find('>')?;
    let rest = &after[gt + 1..];
    let end = rest.find("</span>")?;
    let text = html_unescape(rest[..end].trim());
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn nhentai_tags_from_html(html: &str) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    let mut rest = html;
    while let Some(pos) = rest.find("<a class=\"tag\"") {
        let after = &rest[pos..];
        let kind = after
            .find("data-type=\"")
            .and_then(|p| {
                let body = &after[p + 11..];
                body.find('"').map(|end| body[..end].to_string())
            })
            .unwrap_or_else(|| "tag".to_string());
        let name = after.find("<span class=\"name\">").and_then(|p| {
            let body = &after[p + "<span class=\"name\">".len()..];
            body.find("</span>")
                .map(|end| html_unescape(body[..end].trim()))
        });
        if let Some(name) = name {
            if !name.is_empty() {
                out.entry(kind).or_default().push(name);
            }
        }
        rest = &after[1..];
    }
    out
}

/// 从作品页拿每页图片地址：data-src 是缩略图（`1t.jpg`），去掉 `t` 就是原图。
fn nhentai_image_urls(html: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = html;
    while let Some(pos) = rest.find("data-src=\"") {
        let after = &rest[pos + "data-src=\"".len()..];
        let Some(end) = after.find('"') else {
            break;
        };
        let mut src = after[..end].to_string();
        if src.starts_with("//") {
            src = format!("https:{src}");
        }
        if src.contains("i.nhentai.net") {
            if let Some(dot) = src.rfind('.') {
                let (base, ext) = src.split_at(dot);
                if base.ends_with('t') && base.len() > 1 {
                    src = format!("{}.{}", &base[..base.len() - 1], &ext[1..]);
                }
            }
            if !out.contains(&src) {
                out.push(src);
            }
        }
        rest = &after[end..];
    }
    out
}

/// 18comic：`/photo/{id}` 是单章（图片就在这页），`/album/{id}` 是整本（章节列表）。
// ===== 1.4.27：hanime1.me 适配（影匣视频下载目标） =====

/// 抓 hanime1 页面：必须带站内 Referer，否则 Cloudflare 直接 403。
fn hanime_fetch(app: &AppHandle, url: &str) -> Result<String, String> {
    wait_check()?;
    let mut command = curl_base();
    command
        .arg("-e")
        .arg("https://hanime1.me/")
        .arg("--max-time")
        .arg("45");
    let cookie = cookie_for(app, url);
    if !cookie.is_empty() {
        command.arg("-H").arg(format!("Cookie: {cookie}"));
    }
    if let Some(proxy) = proxy_arg() {
        command.arg("--proxy").arg(proxy);
    }
    command.arg(url);
    let output = command
        .output()
        .map_err(|e| format!("调用 curl 失败：{e}"))?;
    if !output.status.success() {
        return Err(format!(
            "抓取 hanime1 页面失败（curl 退出码 {:?}）：{url}",
            output.status.code()
        ));
    }
    let html = String::from_utf8_lossy(&output.stdout).to_string();
    if is_challenge(&html) || html.len() < 4000 {
        return Err(
            "hanime1 被 Cloudflare 拦住了：先在内置浏览器打开一次该站（过验证），再回来下载"
                .to_string(),
        );
    }
    Ok(html)
}

fn hanime_meta(html: &str, property: &str) -> Option<String> {
    let key = format!("property=\"{property}\"");
    let index = html.find(&key)?;
    let rest = &html[index..];
    let content = rest.find("content=\"")?;
    let start = index + content + "content=\"".len();
    let end = html[start..].find('"')?;
    Some(unescape_basic(&html[start..start + end]))
}

fn unescape_basic(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
        .trim()
        .to_string()
}

fn hanime_title(html: &str) -> Option<String> {
    let raw = hanime_meta(html, "og:title")?;
    // 站方标题后缀有两种：" - H動漫/裏番/線上看 - Hanime1.me" 和 " - Hanime1.me"。
    let mut title = raw.as_str();
    for suffix in [" - H動漫", " - Hanime1"] {
        if let Some(head) = title.split(suffix).next() {
            title = head;
            break;
        }
    }
    let title = title.trim().to_string();
    if title.is_empty() {
        None
    } else {
        Some(title)
    }
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' if index + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or("");
                if let Ok(byte) = u8::from_str_radix(hex, 16) {
                    out.push(byte);
                    index += 3;
                    continue;
                }
                out.push(bytes[index]);
                index += 1;
            }
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

/// 标签：`<a href="/search?tags%5B%5D=4K">4K <span>(1)</span></a>`
/// 厂牌：`Brand / ブランド: さんじくソフト`（归到「社团」分类）。
fn hanime_tags(html: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let marker = "search?tags%5B%5D=";
    let mut from = 0usize;
    while let Some(offset) = html[from..].find(marker) {
        let start = from + offset + marker.len();
        let end = html[start..]
            .find(|c: char| c == '"' || c == '&' || c == '<')
            .map(|value| start + value)
            .unwrap_or(html.len());
        let name = unescape_basic(&percent_decode(&html[start..end]));
        if !name.is_empty() && !out.iter().any(|(_, existing)| existing == &name) {
            out.push(("tag".to_string(), name));
        }
        from = end.max(start + 1);
    }
    if let Some(pos) = html.find("Brand / ブランド:") {
        let start = pos + "Brand / ブランド:".len();
        let end = html[start..]
            .find(|c: char| c == '<' || c == '\n')
            .map(|value| start + value)
            .unwrap_or(html.len());
        let brand = unescape_basic(&html[start..end]);
        if !brand.is_empty() && brand.chars().count() < 60 {
            out.push(("社团".to_string(), brand));
        }
    }
    out
}

/// 1.4.29：作者上传页（`/user/<id>/uploaded`）识别。
fn is_hanime_author_url(url: &str) -> bool {
    url.contains("hanime1") && url.contains("/user/")
}

/// 作者页全部作品（按页面顺序，去重）。
///
/// 页面结构：`<div title="标题" class="video-item-container">` 紧跟
/// `<a href="https://hanime1.me/watch?v=123">`；分页是 `?page=N`。
/// 一直翻到「没有下一页」或「本页没有新条目」，最多 40 页防死循环。
fn hanime_author_items(app: &AppHandle, url: &str) -> Result<Vec<(String, String)>, String> {
    let mut items: Vec<(String, String)> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let base = url.split('?').next().unwrap_or(url).trim_end_matches('/').to_string();
    // 不用正则 crate（项目里没这个依赖）：手工扫 `video-item-container`，
    // 往前 300 字符找 `title="..."`，往后 600 字符找 `watch?v=<id>`。
    let mut scan = |html: &str| -> Vec<(String, String)> {
        let mut found: Vec<(String, String)> = Vec::new();
        let mut from = 0usize;
        while let Some(offset) = html[from..].find("video-item-container") {
            let at = from + offset;
            let back = &html[at.saturating_sub(300)..at];
            let title = back
                .rfind("title=\"")
                .and_then(|index| {
                    let rest = &back[index + 7..];
                    rest.find('"').map(|end| rest[..end].to_string())
                })
                .unwrap_or_default();
            let ahead = &html[at..(at + 600).min(html.len())];
            if let Some(marker) = ahead.find("watch?v=") {
                let digits: String = ahead[marker + 8..]
                    .chars()
                    .take_while(|ch| ch.is_ascii_digit())
                    .collect();
                if !digits.is_empty() {
                    found.push((digits, title));
                }
            }
            from = at + "video-item-container".len();
        }
        found
    };
    for page in 1..=40usize {
        if task_is_canceled() {
            return Err("已取消".to_string());
        }
        let page_url = if page == 1 {
            base.clone()
        } else {
            format!("{base}?page={page}")
        };
        set_status(|s| s.stage = format!("读取作者主页第 {page} 页…"));
        let html = hanime_fetch(app, &page_url)?;
        let mut added = 0usize;
        for (id, title) in scan(&html) {
            if !seen.insert(id.clone()) {
                continue;
            }
            // 标题形如 `Movie | 風呂場で2` / `Movie｜觸手7`，前缀写法不统一，
            // 先剥 "Movie" 再把分隔符和空格一起 trim 掉。
            let mut title = title.trim().to_string();
            if title.starts_with("Movie") {
                title = title["Movie".len()..]
                    .trim_start_matches(&[' ', '|', '｜', ':', '：'][..])
                    .to_string();
            }
            items.push((format!("https://hanime1.me/watch?v={id}"), title));
            added += 1;
        }
        if added == 0 {
            break;
        }
        // 页面里没有下一页链接就停。
        let next_marker = format!("page={}", page + 1);
        if !html.contains(next_marker.as_str()) {
            break;
        }
    }
    Ok(items)
}

/// 视频直链：`https://vdownload.hembed.com/409593-1080p.mp4?secure=...`（token 会过期，
/// 每次下载都重新解析，不缓存）。
fn hanime_mp4s(html: &str) -> Vec<(u32, String)> {
    let mut out: Vec<(u32, String)> = Vec::new();
    let needle = "p.mp4";
    let mut from = 0usize;
    while let Some(offset) = html[from..].find(needle) {
        let pos = from + offset;
        let mut digits = pos;
        while digits > 0 && html.as_bytes()[digits - 1].is_ascii_digit() {
            digits -= 1;
        }
        if digits == pos {
            from = pos + needle.len();
            continue;
        }
        let quality: u32 = html[digits..pos].parse().unwrap_or(0);
        let mut start = digits;
        while start > 0
            && !matches!(
                html.as_bytes()[start - 1],
                b'"' | b'\'' | b' ' | b'\n' | b'\t' | b'(' | b'='
            )
        {
            start -= 1;
        }
        let mut end = pos + needle.len();
        while end < html.len()
            && !matches!(
                html.as_bytes()[end],
                b'"' | b'\'' | b' ' | b'\n' | b'<' | b')'
            )
        {
            end += 1;
        }
        let url = html[start..end].to_string();
        if url.starts_with("http") && quality >= 240 && !out.iter().any(|(value, _)| *value == quality)
        {
            out.push((quality, url));
        }
        from = end.max(pos + needle.len());
    }
    out
}

fn preview_hanime1(app: &AppHandle, url: &str) -> Result<NetDlStatus, String> {
    // 1.4.29：作者上传页——先列全部作品，告诉用户有多少部。
    if is_hanime_author_url(url) {
        let items = hanime_author_items(app, url)?;
        if items.is_empty() {
            return Err("作者页没解析到作品（可能没公开投稿或被 Cloudflare 拦了）".to_string());
        }
        return Ok(NetDlStatus {
            running: false,
            finished: false,
            error: String::new(),
            stage: format!(
                "作者主页：{} 部作品，将按顺序下载（默认最高画质，可断点续传）",
                items.len()
            ),
            done: 0,
            total: items.len(),
            pack_done: 0,
            pack_total: 0,
            title: format!("作者主页（{} 部）", items.len()),
            tags: Vec::new(),
            path: String::new(),
            cover: String::new(),
            site: "hanime1".to_string(),
        });
    }
    let html = hanime_fetch(app, url)?;
    let title = hanime_title(&html).unwrap_or_else(|| "hanime1 视频".to_string());
    let tags = hanime_tags(&html);
    let qualities = hanime_mp4s(&html);
    let best = qualities.iter().map(|(value, _)| *value).max().unwrap_or(0);
    Ok(NetDlStatus {
        running: false,
        finished: false,
        error: String::new(),
        stage: if best > 0 {
            format!("已解析：{} 个标签，最高 {best}p", tags.len())
        } else {
            format!("已解析：{} 个标签（未找到直链，可能需登录）", tags.len())
        },
        done: 0,
        total: 1,
        pack_done: 0,
        pack_total: 0,
        title,
        tags,
        path: String::new(),
        cover: hanime_meta(&html, "og:image").unwrap_or_default(),
        site: "hanime1".to_string(),
    })
}

/// 1.4.29：下载**单部** hanime1 视频（最高画质 + 断点续传 + 已完成跳过）。
///
/// `progress`：作者页整页下载时传 (已完成数, 总数)，界面上就是「第 i/N 部」。
/// 单部下载传 None。
fn hanime_download_one(
    app: &AppHandle,
    url: &str,
    progress: Option<(usize, usize)>,
) -> Result<(String, u32, u64), String> {
    let html = hanime_fetch(app, url)?;
    let title = hanime_title(&html).unwrap_or_else(|| "hanime1 视频".to_string());
    let tags = hanime_tags(&html);
    let mut qualities = hanime_mp4s(&html);
    if qualities.is_empty() {
        return Err(
            "没解析到视频直链：可能未登录（会员限定）或页面结构变了。先在内置浏览器打开该视频页确认能播"
                .to_string(),
        );
    }
    // 管理员 2026-12-04：默认最高画质（不再卡 1080p 上限）。
    qualities.sort_by_key(|(quality, _)| *quality);
    let (quality, media_url) = qualities
        .last()
        .cloned()
        .ok_or_else(|| "没有可用的视频清晰度".to_string())?;

    // 1.4.34：不再下到「下载/画匣视频」——直接落影匣库的 .vault/incoming（同一块盘），
    // 下完再归夹，半截文件不会被影匣扫描当成品（管理员要求：视频归入 Supervideo）。
    let dir = crate::videolib::incoming_dir()?;
    let dest = dir.join(format!("{}-{quality}p.mp4", sanitize(&title)));

    // 已完成跳过：文件在且大于 1MB 就当下好了（重试整页时直接续下一部）。
    if let Ok(meta) = std::fs::metadata(&dest) {
        if meta.len() > 1024 * 1024 {
            if let Some((base, total)) = progress {
                set_status(|s| {
                    s.done = base + 1;
                    s.total = total;
                    s.stage = format!("第 {}/{} 部已存在，跳过：{}", base + 1, total, title);
                });
            }
            return Ok((dest.to_string_lossy().to_string(), quality, meta.len()));
        }
    }

    if let Some((base, total)) = progress {
        set_status(|s| {
            s.total = total;
            s.done = base;
            s.stage = format!("第 {}/{} 部：{}（{}p）", base + 1, total, title, quality);
        });
    } else {
        set_status(|s| {
            s.title = title.clone();
            s.tags = tags.clone();
            s.total = 1;
            s.stage = format!("下载视频 {quality}p…");
        });
    }
    applog::info(
        "netdl",
        format!("hanime1 下载：标题={title} 清晰度={quality}p 标签数={}", tags.len()),
    );

    // 3 轮整段重试：每轮都用 `-C -` 接着上次的字节下；33 = 服务器不支持 Range，
    // 这时删掉残文件从头来。断网/代理抖动时这层能把整部视频救回来。
    let mut last_error = String::new();
    let mut size = 0u64;
    for attempt in 0..3u32 {
        if task_is_canceled() {
            return Err("已取消".to_string());
        }
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_secs(2 + u64::from(attempt) * 2));
        }
        let mut command = curl_base();
        command
            .arg("-e")
            .arg(url)
            .arg("--max-time")
            .arg("7200")
            .arg("--retry")
            .arg("5")
            .arg("--retry-all-errors")
            .arg("--retry-delay")
            .arg("2")
            .arg("-C")
            .arg("-");
        let cookie = cookie_for(app, url);
        if !cookie.is_empty() {
            command.arg("-H").arg(format!("Cookie: {cookie}"));
        }
        if let Some(proxy) = proxy_arg() {
            command.arg("--proxy").arg(proxy);
        }
        command.arg("-o").arg(&dest).arg(&media_url);
        let status = command
            .status()
            .map_err(|e| format!("调用 curl 失败：{e}"))?;
        size = std::fs::metadata(&dest).map(|meta| meta.len()).unwrap_or(0);
        if status.success() && size > 1024 * 1024 {
            last_error.clear();
            break;
        }
        if status.code() == Some(33) {
            let _ = std::fs::remove_file(&dest);
            last_error = "服务器不支持断点续传，已改整下".to_string();
            continue;
        }
        last_error = format!(
            "视频下载失败（curl {:?}，已收 {:.1} MB）",
            status.code(),
            size as f64 / 1024.0 / 1024.0
        );
    }
    if !last_error.is_empty() {
        return Err(format!("{last_error}；已下载部分保留，重试会续传"));
    }

    // 元数据 sidecar：影匣导入时可读（画匣不写影匣库，只递一张小纸条）。
    let sidecar = dest.with_file_name(format!(
        "{}.hxmeta.json",
        dest.file_stem().and_then(|v| v.to_str()).unwrap_or("video")
    ));
    let meta = serde_json::json!({
        "title": title,
        "source": url,
        "site": "hanime1",
        "tags": tags,
        "quality": quality,
    });
    let _ = std::fs::write(&sidecar, serde_json::to_string_pretty(&meta).unwrap_or_default());

    // 1.4.32：登记进影匣库，否则影匣模式/最近添加看不到（管理员 2026-12-05）。
    {
        let tag_names: Vec<String> = tags.iter().map(|(_, value)| value.clone()).collect();
        match crate::videolib::import_downloaded_video(&dest, &title, url, &tag_names, quality) {
            Ok(true) => applog::info("netdl", format!("已登记进影匣库：{}", dest.to_string_lossy())),
            Ok(false) => applog::info("netdl", format!("影匣库已存在，跳过登记：{}", dest.to_string_lossy())),
            Err(error) => applog::warn("netdl", format!("登记影匣库失败：{error}")),
        }
    }

    if let Some((base, total)) = progress {
        set_status(|s| {
            s.done = base + 1;
            s.total = total;
            s.stage = format!(
                "第 {}/{} 部完成：{}（{}p，{:.0} MB）",
                base + 1,
                total,
                title,
                quality,
                size as f64 / 1024.0 / 1024.0
            );
        });
    } else {
        set_status(|s| {
            s.done = 1;
            s.path = dest.to_string_lossy().to_string();
            s.stage = format!(
                "已下载 {}p（{:.0} MB）：{}（到影匣导入）",
                quality,
                size as f64 / 1024.0 / 1024.0,
                dest.to_string_lossy()
            );
        });
    }
    Ok((dest.to_string_lossy().to_string(), quality, size))
}

/// 单部入口（兼容原调用点）。
fn run_hanime_download(app: &AppHandle, url: &str) -> Result<String, String> {
    if is_hanime_author_url(url) {
        return run_hanime_author(app, url);
    }
    let (dest, _quality, _size) = hanime_download_one(app, url, None)?;
    Ok(dest)
}

/// 1.4.29：作者主页整页下载——按页面顺序逐部下，默认最高画质。
///
/// 断链策略：
/// - 每部 `-C -` 续传 + 3 轮重试；
/// - 已完成（文件存在且 >1MB）直接跳过，所以**整页重试 = 从断点继续**；
/// - 单部失败不中断整页，最后汇总「成功 N / 失败 M」，失败项再跑一次即可续。
fn run_hanime_author(app: &AppHandle, url: &str) -> Result<String, String> {
    set_status(|s| s.stage = "解析作者主页作品列表…".to_string());
    let items = hanime_author_items(app, url)?;
    if items.is_empty() {
        return Err(
            "作者页没解析到作品：可能页面结构变了、作者没有公开投稿，或被 Cloudflare 拦了"
                .to_string(),
        );
    }
    let total = items.len();
    applog::info("netdl", format!("hanime1 作者页：{total} 部作品 {url}"));
    set_status(|s| {
        s.total = total;
        s.done = 0;
        s.title = format!("作者主页 {total} 部作品");
        s.stage = format!("共 {total} 部，按顺序下载（最高画质）…");
    });

    let mut ok = 0usize;
    let mut failures: Vec<String> = Vec::new();
    for (index, (video_url, title)) in items.iter().enumerate() {
        if task_is_canceled() {
            return Err("已取消".to_string());
        }
        match hanime_download_one(app, video_url, Some((index, total))) {
            Ok(_) => ok += 1,
            Err(error) if error == "已取消" => return Err(error),
            Err(error) => failures.push(format!(
                "{}：{}",
                title,
                error.lines().next().unwrap_or("")
            )),
        }
    }

    let dir = app
        .path()
        .download_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("画匣视频");
    set_status(|s| {
        s.done = ok;
        s.total = total;
        s.path = dir.to_string_lossy().to_string();
        s.stage = if failures.is_empty() {
            format!("作者页完成：{ok}/{total} 部全部下好（最高画质）")
        } else {
            format!(
                "作者页完成：成功 {ok}/{total}，失败 {}（点重试会跳过已下好的继续）",
                failures.len()
            )
        };
    });
    if ok == 0 {
        return Err(format!("全部失败：{}", failures.join("；")));
    }
    Ok(dir.to_string_lossy().to_string())
}

fn run_18comic_download(app: &AppHandle, url: &str) -> Result<String, String> {
    // 先走站点移动 API 的源数据路线（jm_api.rs，jmcomic 同款协议）：
    // 标题/标签/章节/图片清单都是结构化的，不靠硬抠网页、也不吃 Cloudflare。
    // 打不通再退回网页解析（fetch_html_smart + jm_image_urls）。
    if let Some(aid) = jm_aid_from_url(url) {
        match crate::jm_api::run_album_via_api(app, aid) {
            Ok(path) => return Ok(path),
            Err(error) if error == "已取消" => return Err(error),
            Err(error) => {
                let brief = error.lines().next().unwrap_or("").to_string();
                set_status(|s| s.stage = format!("站点接口没通（{brief}），改走网页解析…"));
            }
        }
    }
    let html = fetch_html_smart(app, url)?;
    let title = jm_title(&html).unwrap_or_else(|| "UNTITLE".to_string());
    let urls = jm_image_urls(&html);
    if urls.is_empty() {
        if url.contains("/album/") {
            return Err(
                "这是整本（album）页面：目前请先贴单章 /photo/ 链接下载，整本合并下一批做"
                    .to_string(),
            );
        }
        return Err(
            "18comic 页面里没找到图片：可能没登录（会员才能看图），或页面被验证页替换"
                .to_string(),
        );
    }
    let tags = jm_tags(&html);
    let flat: Vec<(String, String)> = tags
        .iter()
        .flat_map(|(kind, names)| {
            names
                .iter()
                .map(move |name| (kind.clone(), name.clone()))
                .collect::<Vec<_>>()
        })
        .collect();
    // 18comic 对图片做了竖条混淆，浏览器端用 JS/CSS 拼回正常画面；curl 拿到的
    // 是混淆原图，必须按站点算法还原，否则下出来的漫画一条条错位（管理员截图）。
    let aid = jm_aid_from_url(url).unwrap_or(0);
    let scramble_id = jm_scramble_id(&html).unwrap_or(220980); // 站点兜底值
    set_status(|s| {
        s.title = title.clone();
        s.tags = flat;
        s.total = urls.len();
        if aid > 0 {
            s.stage = format!("下载 {} 张（含图片还原）…", urls.len());
        }
    });
    let jm = if aid > 0 {
        Some(JmDecode { scramble_id, aid })
    } else {
        None
    };
    download_and_package(app, urls, &title, &tags, url, jm.as_ref(), None, None)
}

/// 从 /photo/{id} 或 /album/{id} 取章节/作品 id。
fn jm_aid_from_url(url: &str) -> Option<u64> {
    for marker in ["/photo/", "/album/"] {
        if let Some(pos) = url.find(marker) {
            let rest = &url[pos + marker.len()..];
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if !digits.is_empty() {
                return digits.parse().ok();
            }
        }
    }
    None
}

/// 页面里的 `var scramble_id = 123456;`，取不到返回 None（调用方用站点默认值）。
///
/// 官方正则就是 `var scramble_id = (\d+);`。这里放宽到 key 附近 60 字节内找
/// 分隔符，但仍然**只认紧邻的数字**——老实现用 `find('=')` 会跑到几百字符外的
/// 无关代码里抓个数（段数一错，还原出来就是花的）。
fn jm_scramble_id(html: &str) -> Option<u64> {
    let mut from = 0usize;
    while let Some(offset) = html[from..].find("scramble") {
        let pos = from + offset;
        let end = (pos + 60).min(html.len());
        let window = &html[pos..end];
        let mut separator: Option<usize> = None;
        for (index, ch) in window.char_indices() {
            if ch == '=' || ch == ':' {
                separator = Some(index);
                break;
            }
            // 遇到这些说明这个 "scramble" 只是普通文本（路径/注释），不是赋值。
            if ch == ';' || ch == '<' || ch == '>' {
                break;
            }
        }
        if let Some(index) = separator {
            let tail = window[index + 1..].trim_start_matches([' ', '\t', '"', '\'']);
            let digits: String = tail.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(value) = digits.parse::<u64>() {
                // scramble_id 是六位数级别，太小的多半是页码之类。
                if value > 1000 {
                    return Some(value);
                }
            }
        }
        from = pos + 8;
    }
    None
}

fn jm_title(html: &str) -> Option<String> {
    if let Some(pos) = html.find("<h1") {
        let after = &html[pos..];
        if let Some(gt) = after.find('>') {
            let rest = &after[gt + 1..];
            if let Some(end) = rest.find("</h1>") {
                let text = html_unescape(rest[..end].trim());
                if !text.is_empty() {
                    return Some(text);
                }
            }
        }
    }
    if let Some(pos) = html.find("<title>") {
        let rest = &html[pos + "<title>".len()..];
        if let Some(end) = rest.find("</title>") {
            let raw = html_unescape(rest[..end].trim());
            let title = raw.split(" - ").next().unwrap_or(&raw).trim().to_string();
            if !title.is_empty() {
                return Some(title);
            }
        }
    }
    None
}

/// 18comic 的图片地址：**按 `<img>` 在页面里的出现顺序**取，每个 img 只认一个属性
/// （data-original > data-src > src）。
///
/// 之前按属性分组提取（先所有 data-original 再所有 src），顺序被打乱，
/// 下出来的图页序是错的（管理员 2026-11-26：图片下载错位）。
fn jm_image_urls(html: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = html;
    while let Some(pos) = rest.find("<img") {
        let after = &rest[pos..];
        let Some(end) = after.find('>') else {
            break;
        };
        let tag = &after[..end];
        let mut candidate: Option<String> = None;
        for attr in ["data-original=", "data-src=", "src="] {
            let Some(p) = tag.find(attr) else {
                continue;
            };
            let value = &tag[p + attr.len()..];
            let value = value.trim_start_matches('"').trim_start_matches('\'');
            let Some(quote) = value.find(|c| c == '"' || c == '\'') else {
                break;
            };
            let mut src = value[..quote].to_string();
            if src.starts_with("//") {
                src = format!("https:{src}");
            }
            if src.contains("/media/photos/") {
                candidate = Some(src);
                break;
            }
        }
        if let Some(src) = candidate {
            if !out.contains(&src) {
                out.push(src);
            }
        }
        rest = &after[end..];
    }
    out
}

/// 18comic 的标签（`<a href="/tags/xxx">名字</a>`，也可能在 `class` 含 tag 的容器里）。
/// 18comic 的标签。
///
/// 2026-11-26 管理员反馈「下载的漫画 tag 看不到」。根因：老实现只找
/// `href="/tags/xxx"`（相册页格式），而单章 /photo/ 页的标签是
/// `<span itemprop="genre" data-type="tags">` 里的 `<a>`，或 `<meta name="keywords">`。
/// 参考 JMComic-Crawler-Python 的 pattern_html_album_tags / pattern_html_photo_tags，
/// 三路都试，取到即止，避免某一路结构变了就彻底没 tag。
fn jm_push_tag(out: &mut HashMap<String, Vec<String>>, raw: &str) {
    let name = html_unescape(raw.trim());
    if !name.is_empty() && name.len() < 40 && !name.contains('<') {
        let list = out.entry("tag".to_string()).or_default();
        if !list.contains(&name) {
            list.push(name);
        }
    }
}

fn jm_tags(html: &str) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();

    // ① 新版 / 整本页：<span ... data-type="tags"> 里的一堆 <a>文字</a>。
    let mut rest = html;
    while let Some(pos) = rest.find("data-type=\"tags\"") {
        let after = &rest[pos..];
        // 找到这个 span 的结束，只在其内部取 <a>。
        let Some(span_end) = after.find("</span>") else { break };
        let block = &after[..span_end];
        let mut inner_rest = block;
        while let Some(a) = inner_rest.find("<a") {
            let a_after = &inner_rest[a..];
            let Some(gt) = a_after.find('>') else { break };
            let text_start = gt + 1;
            let Some(close) = a_after[text_start..].find("</a>") else { break };
            jm_push_tag(&mut out, &a_after[text_start..text_start + close]);
            inner_rest = &a_after[text_start + close + 4..];
        }
        rest = &after[span_end + 7..];
    }
    if !out.is_empty() {
        return out;
    }

    // ② 单章页：<meta name="keywords" content="a,b,c">（JMComic photo tags）。
    let mut rest = html;
    while let Some(pos) = rest.find("name=\"keywords\"") {
        let after = &rest[pos..];
        if let Some(cpos) = after.find("content=\"") {
            let value = &after[cpos + "content=\"".len()..];
            if let Some(end) = value.find('"') {
                for part in value[..end].split([',', '，']) {
                    jm_push_tag(&mut out, part);
                }
            }
        }
        rest = &after[pos + 1..];
    }
    if !out.is_empty() {
        return out;
    }

    // ③ 旧相册页兜底：href="/tags/xxx" 的文字。
    let mut rest = html;
    while let Some(pos) = rest.find("href=\"/tags/") {
        let after = &rest[pos..];
        let Some(gt) = after.find('>') else { break };
        let inner = &after[gt + 1..];
        let Some(end) = inner.find("</a>") else {
            rest = &after[1..];
            continue;
        };
        jm_push_tag(&mut out, &inner[..end]);
        rest = &after[end..];
    }
    out
}

/// 18comic 图片解码参数（站点把图片切成竖条打乱，见 jm_decode.rs）。
pub(crate) struct JmDecode {
    pub(crate) scramble_id: u64,
    pub(crate) aid: u64,
}

/// 下载一组图片并打包入库（nhentai API / HTML / 18comic 共用）。
/// `jm` 非空时，每张图下载完按 18comic 算法还原混淆。
/// `progress` 为 Some((base, grand)) 时表示「整本里的第 N 章」：
/// done 上报为 base+本章数、total 上报为 grand（整本总张数），
/// 进度条才能跨章单调前进——否则每章重置，前端看到的是「不跟进度、瞬间完成」。
/// `source_url` 写进备注「源：」（详情页可点回原页）。None 时退回 referer：
/// 多数流程 referer 就是作品页；18comic API 路径的 referer 是接口域名
/// （cdnhjk.net 之类），不能当源链接展示（管理员 2026-11-27 截图），
/// 必须显式传专辑页 URL。
pub(crate) fn download_and_package(
    app: &AppHandle,
    urls: Vec<String>,
    title: &str,
    tag_map: &HashMap<String, Vec<String>>,
    referer: &str,
    jm: Option<&JmDecode>,
    progress: Option<(usize, usize)>,
    source_url: Option<&str>,
) -> Result<String, String> {
    let count = urls.len();
    if count == 0 {
        return Err("没有可下载的图片".to_string());
    }
    // 1.4.23：下载开始落日志（标题 + 张数 + 来源），方便事后对账。
    applog::info(
        "netdl",
        format!(
            "开始下载打包：标题={title} 张数={count} 来源={}",
            source_url.unwrap_or(referer)
        ),
    );
    // 多章整本下载：进度条按整本累计（base = 前面各章张数之和）。
    // pack_total 清零：itemPercent 靠它区分下载/打包分支，上章残留会让进度条错走 90+ 段。
    let (done_base, grand_total) = progress.unwrap_or((0, count));
    set_status(|s| {
        s.done = done_base;
        s.total = grand_total;
        s.pack_done = 0;
        s.pack_total = 0;
    });
    // 1.4.26：同样按「来源+标题+张数+首图」稳定目录，重试可续下。
    let resume_src = format!(
        "{}|{}|{}|{}",
        referer,
        title,
        urls.len(),
        urls.first().cloned().unwrap_or_default()
    );
    let temp = resume_dir(app, &resume_src);
    std::fs::create_dir_all(&temp).map_err(|e| format!("建续传目录失败：{e}"))?;
    let resumed: usize = (0..count).filter(|index| existing_page(&temp, *index).is_some()).count();
    if resumed > 0 {
        applog::info("netdl", format!("断链续下：已有 {resumed}/{count} 张，跳过重下"));
        set_status(|s| s.stage = format!("续下：已有 {resumed}/{count} 张，继续剩余…"));
    }

    let cursor = AtomicUsize::new(0);
    let done = AtomicUsize::new(resumed);
    let seeded: Vec<Option<PathBuf>> = (0..count).map(|index| existing_page(&temp, index)).collect();
    let files: Mutex<Vec<Option<PathBuf>>> = Mutex::new(seeded);
    let first_error: Mutex<Option<String>> = Mutex::new(None);

    let worker_task = current_task();
    let (cursor, done) = (&cursor, &done);
    let (files, first_error) = (&files, &first_error);
    let (urls, temp, app, referer) = (&urls, &temp, &app, &referer);
    std::thread::scope(|scope| {
        for _ in 0..CONCURRENCY.min(count) {
            let worker_task = worker_task.clone();
            scope.spawn(move || {
                CURRENT_TASK.with(|cell| *cell.borrow_mut() = worker_task);
                loop {
                if task_is_canceled() {
                    return;
                }
                let index = cursor.fetch_add(1, Ordering::SeqCst);
                if index >= count {
                    return;
                }
                // 全局闸门 + 暂停等待：多本并行也不打爆 WebView2 / 代理。
                let gate = if let Some(task) = current_task() {
                    match acquire_gate(&task) {
                        Ok(g) => Some(g),
                        Err(_) => return,
                    }
                } else {
                    None
                };
                if let Err(_) = wait_check() {
                    return;
                }
                // 续传：初始化已计入 done/seeded，这里只跳过，避免重复计数。
                if files.lock().map(|guard| guard[index].is_some()).unwrap_or(false) {
                    continue;
                }
                let image = &urls[index];
                let dest = temp.join(format!("{index:04}.{}", extension_of(image)));
                let fetch_result = fetch_file(app, image, referer, &dest);
                drop(gate); // 图片抓完立刻释放名额
                match fetch_result {
                    Ok(()) => {
                        // 18comic：按站点算法把混淆的竖条还原成正常图。
                        if let Some(jm) = jm {
                            let filename = image_file_stem(image);
                            let num = crate::jm_decode::segmentation_num(
                                jm.scramble_id,
                                jm.aid,
                                &filename,
                            );
                            if num > 0 {
                                // 官方行为：无条件信任公式段数（2026-11-27 教训：
                                // 「画面自校验」会在真实漫画上把正确的段数否决掉）。
                                if let Err(error) =
                                    crate::jm_decode::decode_image_file(&dest, num)
                                {
                                    set_status(|s| {
                                        s.stage = format!("第 {} 张还原失败：{error}", index + 1)
                                    });
                                }
                            }
                        }
                        if let Ok(mut guard) = files.lock() {
                            guard[index] = Some(dest);
                        }
                        let n = done.fetch_add(1, Ordering::SeqCst) + 1;
                        set_status(|s| {
                            s.done = done_base + n;
                            s.stage = format!("下载中 {n}/{count}");
                        });
                    }
                    Err(error) => {
                        // 取消 / 暂停退出不算真失败，别记进 first_error。
                        if error != "已取消" {
                            if let Ok(mut guard) = first_error.lock() {
                                if guard.is_none() {
                                    *guard = Some(error);
                                }
                            }
                        }
                    }
                }
                }
            });
        }
    });

    if task_is_canceled() {
        // 保留已下内容：重试从断点续下。
        set_status(|s| s.stage = "已取消（已下内容保留，可重试续下）".to_string());
        return Ok(String::new());
    }
    if let Ok(guard) = first_error.lock() {
        if let Some(error) = guard.as_ref() {
            return Err(format!(
                "{error}\n已保留 {} 张，点「重试」会从断点续下",
                done.load(Ordering::SeqCst)
            ));
        }
    }

    let ordered: Vec<PathBuf> = files
        .lock()
        .map_err(|_| "收集结果失败：状态锁已损坏".to_string())?
        .iter()
        .flatten()
        .cloned()
        .collect();
    if ordered.is_empty() {
        let _ = std::fs::remove_dir_all(&temp);
        return Err("一张都没下载成功".to_string());
    }

    set_status(|s| {
        s.stage = "打包 CBZ…".to_string();
        s.pack_done = done_base;
        s.pack_total = grand_total;
    });
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("缓存目录不可用：{e}"))?
        .join("netdl");
    std::fs::create_dir_all(&dir).map_err(|e| format!("建缓存目录失败：{e}"))?;
    let target = dir.join(format!("{}.cbz", sanitize(title)));
    package_cbz(&ordered, &target, Some(&|done, total| {
        set_status(|s| {
            s.pack_done = done_base + done;
            s.pack_total = grand_total;
            s.stage = format!("打包 CBZ… {done}/{total}");
        });
    }))?;
    let _ = std::fs::remove_dir_all(&temp);
    set_status(|s| s.stage = "导入画匣…".to_string());
    crate::d2::import_downloaded_meta(
        app,
        target.clone(),
        title,
        tag_map,
        Some(source_url.unwrap_or(referer)),
    )?;
    Ok(target.to_string_lossy().to_string())
}

#[cfg(test)]

mod tests {

    use super::*;



    #[test]

    fn jm_tags_reads_photo_meta_keywords() {

        let html = r#"<html><head><meta name="keywords" content="标签A,标签B,标签C"></head></html>"#;

        let tags = jm_tags(html);

        let got = tags.get("tag").unwrap();

        assert_eq!(got, &vec!["标签A".to_string(), "标签B".to_string(), "标签C".to_string()]);

    }



    #[test]

    fn jm_tags_reads_album_data_type_span() {

        let html = r#"<span itemprop="genre" data-type="tags"><a href="/tag/x">作者X</a><a href="/tag/y">标签Y</a></span>"#;

        let tags = jm_tags(html);

        let got = tags.get("tag").unwrap();

        assert!(got.contains(&"作者X".to_string()));

        assert!(got.contains(&"标签Y".to_string()));

    }



    #[test]

    fn jm_tags_falls_back_to_tags_href() {

        let html = r#"<a href="/tags/abc">旧标签</a>"#;

        let tags = jm_tags(html);

        assert!(tags.get("tag").unwrap().contains(&"旧标签".to_string()));

    }

}

#[cfg(test)]
mod parse_tags_tests {
    use super::*;

    /// exhentai 的 taglist：值单元格不带 class，锚 href 带 namespace:value。
    #[test]
    fn parse_tags_reads_exhentai_tag_links() {
        let html = r#"<div id="taglist"><table>
        <tr><td class="tc">artist:</td><td><div class="gt"><a href="https://exhentai.org/tag/artist:hono+huka">Hono Huka</a></div></td></tr>
        <tr><td class="tc">language:</td><td><div class="gt"><a href="https://exhentai.org/tag/language:chinese">chinese</a></div><div class="gt"><a href="https://exhentai.org/tag/language:translated">translated</a></div></td></tr>
        <tr><td class="tc">parody:</td><td><div class="gt"><a href="https://exhentai.org/tag/parody:original">original</a></div></td></tr>
        </table></div>"#;
        let tags = parse_tags(html);
        assert_eq!(tags.get("artist").unwrap(), &vec!["hono huka".to_string()]);
        assert_eq!(
            tags.get("language").unwrap(),
            &vec!["chinese".to_string(), "translated".to_string()]
        );
        assert_eq!(tags.get("parody").unwrap(), &vec!["original".to_string()]);
    }

    /// 没有命名空间的 tag 链接归到 misc，不丢。
    #[test]
    fn parse_tags_buckets_unnamespaced_links() {
        let html = r#"<div id="taglist"><table><tr><td><a href="/tag/full%20color">full color</a></td></tr></table></div>"#;
        let tags = parse_tags(html);
        assert_eq!(tags.get("misc").unwrap(), &vec!["full color".to_string()]);
    }

    /// 1.3.0：下载卡片默认预览从作品页第一张缩略图来，不是一串 URL。
    #[test]
    fn parse_cover_prefers_og_image_and_resolves_relative() {
        let html = r#"<html><head><meta property="og:image" content="/cover/1.jpg"></head>
        <body><div id="gdt"><a><img src="/thumb/2.jpg"></a></div></body></html>"#;
        assert_eq!(
            parse_cover(html, "https://exhentai.org/g/123/abc/"),
            "https://exhentai.org/cover/1.jpg"
        );
        let html = r#"<div class="cover"><img data-src="https://img.example/a.jpg"></div>"#;
        assert_eq!(
            parse_cover(html, "https://18comic.vip/album/1"),
            "https://img.example/a.jpg"
        );
    }

    /// nhentai v2 两种 pages.path 形态都能拼出缩略图。
    #[test]
    fn nhentai_cover_handles_both_path_shapes() {
        let full = serde_json::json!({
            "media_id": "4354295",
            "images": { "pages": [{ "path": "galleries/4354295/1t.webp" }] }
        });
        assert_eq!(
            nhentai_cover(&full),
            "https://i.nhentai.net/galleries/4354295/1t.webp"
        );
        let short = serde_json::json!({
            "media_id": "4354295",
            "pages": [{ "path": "1.webp" }]
        });
        assert_eq!(
            nhentai_cover(&short),
            "https://i.nhentai.net/galleries/4354295/1.webp"
        );
    }
}
