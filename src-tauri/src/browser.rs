//! 匣浏览器 v2 —— 匣系应用共用的内嵌浏览器引擎（多 webview 架构）。
//!
//! v1（2026-11-21 凌晨）是「单 webview + 页内 Shadow DOM 工具栏」，实测三宗罪：
//! 工具栏悬浮遮住页面内容、地址栏被每秒一次的状态同步打断（Shadow DOM 里
//! `document.activeElement` 拿到的是宿主元素，聚焦判定永远失败）、没有多标签。
//! v2 启用 tauri `unstable` 的 multiwebview API 重写：
//!
//! - 一个原生窗口 host **两条层**：顶部 `TOOLBAR_HEIGHT` 高的**工具栏 webview**
//!   （本仓 `public/browser-toolbar.html`，宿主自己的页面，样式自由、真空间占位
//!   不遮内容、可编辑地址栏）+ 其下 **N 个内容 webview**（每个标签一个，
//!   hide/show 保活切换）；
//! - 工具栏与引擎走「队列契约」（本仓安全模式：任何页面都拿不到 IPC）：
//!   工具栏写 `window.__xkReq`（动作），引擎 200ms 轮询执行并把最新状态写回
//!   `window.__xkState`；
//! - 弹窗（target=_blank / window.open）不再「Deny 后本窗打开」，而是**开新标签**；
//! - 油猴内核不变（见 userscripts.rs），每个内容 webview 都烘焙加载器，
//!   GM 跨域 XHR 轮询器遍历本浏览器全部标签。
//!
//! 嵌入指南与能力边界见 `docs/匣浏览器经验.md`。

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine as _;

use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Url, Webview, WebviewBuilder, WebviewUrl, Window};

use crate::userscripts::{self, ScriptMeta};

/// 工具栏条的逻辑高度（像素）。内容 webview 从这条线以下开始铺。
const TOOLBAR_HEIGHT: f64 = 38.0;
/// M6：收藏夹栏（书签栏）行高。可见时工具栏 webview 总高 = TOOLBAR_HEIGHT + 本值。
const BOOKMARK_BAR_HEIGHT: f64 = 28.0;

/// 书签栏是否可见（给定状态）：**手动开关优先，其次常驻设置**。
/// 1.2.23 曾把「空白新页」也判进来，但新页是宿主 React 组件、根本没有引擎
/// webview；React 侧的书签栏（TabBookmarkBar）负责新页场景。
/// ☆ 按钮的语义（管理员 2026-11-29）：点击 = 呼出/收起收藏夹栏（手动覆盖），
/// 「收藏当前页」挪到书签栏右键里。
fn bar_visible_of(state: &BrowserState) -> bool {
    state.bar_manual.unwrap_or(state.settings.bookmark_bar_always)
}

/// 收藏夹栏可见（查表版；state 未注册时按不可见）。
fn bookmark_bar_visible(label: &str) -> bool {
    with_state(label, |state| bar_visible_of(state)).unwrap_or(false)
}

/// 工具栏 webview 总高：导航行 +（可见时）收藏夹行。
fn toolbar_height(label: &str) -> f64 {
    if bookmark_bar_visible(label) {
        TOOLBAR_HEIGHT + BOOKMARK_BAR_HEIGHT
    } else {
        TOOLBAR_HEIGHT
    }
}

/// 特殊「主页」标记：工具栏 ⌂ 看到它不导航，改为发事件让主窗把该标签切回画匣新页。
/// 画匣新页是主窗里的 React 组件，webview 没法直接显示（管理员 2026-11-25：⌂ 不该回 e-hentai）。
pub const HUAXIA_NEWTAB: &str = "huaxia:newtab";
/// 建窗口最多等这么久；超时说明 WebView2 初始化卡住，直接报错收场。
const WINDOW_TIMEOUT: Duration = Duration::from_secs(30);
/// 工具栏请求队列 / 状态推送的轮询间隔。
const TOOLBAR_POLL_INTERVAL: Duration = Duration::from_millis(260);

/// 浏览器用户设置（工具栏 ⚙ 面板改，落盘 `browser/settings.json`）。
///
/// 字段用 camelCase 直接跟工具栏页对接（那边是原生 JS，不写转换层）。
/// `#[serde(default)]` + 每个字段的默认值保证旧文件/缺字段都能读。
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BrowserSettings {
    /// 主页（⌂ 按钮、「新建标签 = 主页」用它）。
    pub home: String,
    /// 新建标签行为：`home`（主页）或 `blank`（空白页）。
    pub new_tab: String,
    /// 地址栏输入不是网址时的搜索模板，`{q}` 是占位符。
    pub search_url: String,
    /// 缩放步进（每次点 ± 变化多少）。
    pub zoom_step: f64,
    /// 内容页快捷键（Ctrl+T/W/R/L、Alt+←/→、F5）。
    pub shortcuts: bool,
    /// 标签芯片显示页面标题（false 时只显示域名，窄窗口更整齐）。
    pub show_titles: bool,
    /// 标签栏最大宽度占比（0.2–0.7）。
    pub tabs_width: f64,
    /// 「打开原图并另存」时弹系统保存对话框选目的地（可直接选散图收藏夹文件夹）。
    /// 默认开：静默存到某个目录会让人「不知道图去哪了」（管理员 2026-11-27）。
    pub save_ask_dir: bool,
    /// 另存的默认文件夹；空 = 图片\画匣下载。
    pub save_dir: String,
    /// 显示元素选择圆点（网页右下角 ⊘）。**只管圆点显隐**：Alt+E / Ctrl+Shift+E
    /// 快捷键走 __hxPickerApi，永远可用（管理员 2026-11-28：圆点开关不该挡快捷键）。
    pub picker: bool,
    /// 广告拦截总开关（内置名单 + 自定义 adblock.txt）。settings.json 是唯一真源，
    /// D2 面板/主设置里的同名开关都写这里（1.1.96 整合）。
    pub adblock: bool,
    /// M6：收藏夹栏（书签栏）常驻展示；false = 仅新页标签时展示。
    /// settings.json 是唯一真源，旧文件没有该字段时按 false（仅新页）。
    #[serde(default)]
    pub bookmark_bar_always: bool,
    /// M6+：已适配站点页面的「一键下载」悬浮按钮（右下角织机圆点上方）。
    /// 默认开。
    #[serde(default = "default_true")]
    pub quick_download_btn: bool,
    /// 1.3.0：下载任务卡片第一张缩略图预览（可关，关掉只显示标题/URL）。
    #[serde(default = "default_true")]
    pub download_preview: bool,
    /// 1.3.0：维护隐藏登录态标签（后台保活站点会话，降低频繁掉线重登）。
    #[serde(default = "default_true")]
    pub login_keepalive: bool,
    /// 1.3.0：允许保活的站点域名（逗号分隔；默认只开 18comic 试点）。
    #[serde(default = "default_keepalive_hosts")]
    pub login_keepalive_hosts: Vec<String>,
    /// 1.3.0：主题强调色（hex）。React 主窗与引擎独立 webview 共用同一份真源。
    #[serde(default = "default_accent")]
    pub theme_accent: String,
}

fn default_keepalive_hosts() -> Vec<String> {
    vec!["18comic.vip".to_string()]
}

fn default_accent() -> String {
    "#e8a35c".to_string()
}

fn default_true() -> bool {
    true
}

impl Default for BrowserSettings {
    fn default() -> Self {
        Self {
            home: "https://e-hentai.org/".to_string(),
            new_tab: "home".to_string(),
            search_url: "https://www.bing.com/search?q={q}".to_string(),
            zoom_step: 0.1,
            shortcuts: true,
            show_titles: true,
            tabs_width: 0.44,
            save_ask_dir: true,
            save_dir: String::new(),
            picker: true,
            adblock: true,
            bookmark_bar_always: false,
            quick_download_btn: true,
            download_preview: true,
            login_keepalive: true,
            login_keepalive_hosts: default_keepalive_hosts(),
            theme_accent: default_accent(),
        }
    }
}

impl BrowserSettings {
    /// 收敛非法值：缩放在 25%–400%，步进不低于 5%，避免面板写坏后按钮失灵。
    pub(crate) fn sanitized(mut self) -> Self {
        if self.home.trim().is_empty() {
            self.home = BrowserSettings::default().home;
        }
        if self.new_tab != "blank" {
            self.new_tab = "home".to_string();
        }
        if self.search_url.trim().is_empty() || !self.search_url.contains("{q}") {
            self.search_url = BrowserSettings::default().search_url;
        }
        self.zoom_step = self.zoom_step.clamp(0.05, 0.5);
        self.tabs_width = self.tabs_width.clamp(0.2, 0.7);
        self
    }

    /// 地址栏里「不是网址」的输入 → 搜索 URL。
    fn search_url_for(&self, query: &str) -> String {
        self.search_url.replace("{q}", &urlencode(query))
    }
}

/// 最小 URL 编码（只处理 query 里常见的保留字符，够搜索用）。
fn urlencode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 3);
    for byte in raw.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// `%LOCALAPPDATA%\com.archivegallery.desktop\browser\`（与 adblock.txt 同目录）。
fn browser_dir() -> Option<PathBuf> {
    let base = std::env::var("LOCALAPPDATA").ok()?;
    let dir = PathBuf::from(base)
        .join("com.archivegallery.desktop")
        .join("browser");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// 读设置，`fallback_home` 只在「settings.json 还不存在」时作为主页。
///
/// 这样第一次打开会沿用宿主（D2 面板「浏览器设置」）填的主页，等用户在
/// 工具栏 ⚙ 里保存过一次，就以文件为准——两处设置不再各说各话。
pub fn load_settings_with_fallback(fallback_home: Option<&str>) -> BrowserSettings {
    let Some(path) = browser_dir().map(|dir| dir.join("settings.json")) else {
        return BrowserSettings::default();
    };
    let exists = path.exists();
    let mut settings = if exists {
        std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<BrowserSettings>(&raw).ok())
            .unwrap_or_default()
    } else {
        BrowserSettings::default()
    };
    if !exists {
        if let Some(home) = fallback_home.map(str::trim).filter(|home| !home.is_empty()) {
            settings.home = home.to_string();
        }
    }
    settings.sanitized()
}

/// 写设置（工具栏 ⚙ 面板的「保存」走这里）。
pub fn save_settings(settings: &BrowserSettings) -> Result<(), String> {
    let path = browser_dir()
        .map(|dir| dir.join("settings.json"))
        .ok_or_else(|| "取不到本地数据目录".to_string())?;
    let raw = serde_json::to_string_pretty(settings)
        .map_err(|error| format!("序列化浏览器设置失败：{error}"))?;
    std::fs::write(path, raw).map_err(|error| format!("写浏览器设置失败：{error}"))
}
/// GM 跨域 XHR 队列的轮询间隔。
const GM_XHR_POLL_INTERVAL: Duration = Duration::from_millis(350);
/// 存活探针的单次等待。窗口活着但页面忙时可能要等一会，别太紧。
const ALIVE_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// 每个浏览器实例（一个原生窗 = 工具栏 + 若干内容标签）的状态。
struct BrowserState {
    window: Window,
    toolbar: Webview,
    /// 标签按创建顺序；展示顺序即此顺序。
    tabs: Vec<TabRecord>,
    /// 当前激活的标签 id。
    active: String,
    /// 引擎配置（extra_init / userscript_store / home / log 供新标签复用）。
    opts: BrowserOptions,
    /// 用户设置（工具栏 ⚙ 面板可改，落盘 settings.json）。
    settings: BrowserSettings,
    /// ⚙ 设置浮层的 webview（打开时存在；工具栏只有 38px 高，装不下表单，
    /// 所以另开一条铺满窗口的 webview 画遮罩式面板）。
    settings_view: Option<Webview>,
    /// 上一次推给工具栏的状态 JSON（去重，避免 200ms 空转写穿）。
    last_pushed: String,
    /// 内置模式（P0 探针）：宿主不是独立窗口而是 main 窗，
    /// 摆位跟随 React 占位矩形（embed_rect）而非整窗。
    embedded: bool,
    /// 内置占位矩形（逻辑像素 x, y, w, h）；None = 前端还没同步过，先不摆位。
    embed_rect: Option<(f64, f64, f64, f64)>,
    /// 原生加速键拦截器压进来的动作队列（action, arg）。
    /// COM 回调线程不能直接执行动作（会带 30s 等待的建标签流程），
    /// 压队、由工具栏轮询器统一消费（与页面 JS 队列同一条通路）。
    accel_queue: std::collections::VecDeque<(String, String)>,
    /// M6：书签栏上次可见性——可见性翻转时触发一次 reposition（工具栏多一行，
    /// 内容区 top/高要平移）。判定源 = bar_visible_of(state)。
    last_bar_visible: bool,
    /// M6：书签栏手动开关（☆ 点击切换）。None = 跟随设置里的常驻开关；
    /// Some(true/false) = 用户手动呼出/收起，优先于设置（管理员 2026-11-29：
    /// ☆ 语义改为「呼出收藏夹栏」，不再只是收藏当前页）。
    bar_manual: Option<bool>,
    /// 1.3.0：整个内嵌引擎当前是否被宿主隐藏。隐藏时轮询器直接跳过所有 WebView2
    /// IPC（原来的 200ms × 2~3 eval 在后台标签里白烧 CPU）。
    visible: bool,
    /// 1.3.0：上次摆位的 (x,y,w,h,bar_total)。矩形没变就不碰 webview —— 800ms
    /// 兜底 sync 每轮 4×N 次 set_position/set_size 是切走标签后 CPU 居高不下的主因。
    last_rect: Option<(f64, f64, f64, f64, f64)>,
    /// 1.3.2：书签命中缓存——push_state 原来每 260ms 读一次收藏 JSON 文件，
    /// 多引擎多标签时是纯浪费；URL 没变就直接用上次结果。
    bookmark_checked_url: String,
    bookmark_hit: bool,
}

struct TabRecord {
    id: String,
    webview: Webview,
    url: String,
    title: String,
    /// 该标签的页面缩放（1.0 = 100%）。
    zoom: f64,
    /// 正在加载（工具栏用来转刷新按钮/地址栏左侧指示）。
    loading: bool,
    /// favicon（内容页脚本上报 link[rel~=icon]，M6②收藏时随条目落盘）。
    icon: Option<String>,
    /// 1.3.0：隐藏登录态保活标签。不进工具栏列表、不参与激活切换、永远 hide。
    keep_alive: bool,
    /// 1.3.0：已发过后台休眠指令（避免每次切标签重复 eval）。
    suspended: bool,
}

/// 1.3.0：隐藏登录态保活标签只允许一个实例持有，避免多窗重复开同一站点。
static KEEPALIVE_OWNER: Mutex<Option<String>> = Mutex::new(None);

/// 所有存活浏览器实例的状态表。
///
/// 2026-11-24 修（**致命**）：这里原来是 `Mutex<Option<HashMap>>` + `Mutex::new(None)`，
/// 而全仓没有任何一处把它写成 `Some(..)`——`register_browser` 的 insert 落在
/// `None` 上被静默丢掉。后果是整台引擎没有状态机，且完全不报错：
/// - 工具栏轮询器第一轮 `browser_exists == false` 直接 return → 顶端按钮全哑、
///   标签条空白（没有状态推送）；
/// - GM 跨域轮询器同样退场 → 织机所有经 GM_xmlhttpRequest 的图片请求没人接，
///   全部等到自己超时 → 满屏 `Error: timeout`、「时延爆表」；
/// - 页面 webview 本身照常显示，所以从外面看像「按钮坏了」而不是「引擎死了」。
///
/// 改用 `LazyLock` 后不可能再忘记初始化。
static BROWSERS: std::sync::LazyLock<Mutex<HashMap<String, BrowserState>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

// ── 诊断：面包屑 + 主线程心跳看门狗 ─────────────────────────
//
// 2026-11-24 早上真机「打开网页后直接卡死、白屏」：日志只到「正在打开浏览窗口…」
// 就没了，进程 Responding=False 挂了几小时。GUI 卡死这种事故光看日志无法定位，
// 所以这里放两件廉价工具（不参与业务逻辑）：
//
// - `crumb()`：任何线程都能塞一句「我现在在哪」，环形保留最后 24 条；
// - 看门狗：每秒让主线程设一次心跳，连续两次没设上就判定主线程卡死，
//   把最后 24 条面包屑写进 d2.log —— 卡在哪一行、卡前最后发生的事一目了然。

static CRUMBS: std::sync::LazyLock<Mutex<std::collections::VecDeque<String>>> =
    std::sync::LazyLock::new(|| Mutex::new(std::collections::VecDeque::new()));
static WATCHDOG_ON: AtomicBool = AtomicBool::new(false);
static MAIN_BEAT: AtomicU64 = AtomicU64::new(0);

/// 记一句面包屑（环形 24 条）。开销是一次短锁，只在关键步骤调用。
pub fn crumb(text: impl Into<String>) {
    let Ok(mut queue) = CRUMBS.lock() else {
        return;
    };
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as u64 % 1_000_000)
        .unwrap_or(0);
    queue.push_back(format!(
        "{}.{:03} {}",
        millis / 1000,
        millis % 1000,
        text.into()
    ));
    while queue.len() > 24 {
        queue.pop_front();
    }
}

fn crumbs() -> String {
    CRUMBS
        .lock()
        .map(|queue| queue.iter().cloned().collect::<Vec<_>>().join(" ← "))
        .unwrap_or_default()
}

/// 直接写 d2 日志：不依赖浏览器状态表，主线程卡死时也能落盘。
fn diag(app: &AppHandle, message: &str) {
    let Ok(cache) = app.path().app_cache_dir() else {
        return;
    };
    let dir = cache.join("d2");
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("d2.log"))
    {
        use std::io::Write as _;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_secs())
            .unwrap_or(0);
        let _ = writeln!(file, "[{stamp}] {message}");
    }
}

/// 主线程心跳看门狗（进程内只起一次）。
///
/// 1.4.24（管理员点名「画匣使用白屏明显增多，检查原因」）：
///
/// 以前主线程一卡，这里每 1.6 秒写一条**一模一样的** WARN（含完整面包屑），
/// 实测 12 分钟卡死写出 3.7MB 日志——把真正有用的信息全淹了，
/// 事后想搜「卡之前发生了什么」反而搜不到。
///
/// 现在按「卡死轮次」节流：
/// - 第 1 次卡死立刻记（带完整面包屑，这是最有价值的一条）；
/// - 之后每 30 秒才记一条，且只记「已卡多久」，不再重复面包屑；
/// - 主线程恢复时记一条「已恢复」，把卡死区间闭合。
pub fn start_watchdog(app: &AppHandle) {
    if WATCHDOG_ON.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let base = std::time::Instant::now();
        /// 卡死期间两条日志的最小间隔（毫秒）。
        const STALL_LOG_INTERVAL_MS: u128 = 30_000;
        let mut stalled_since: Option<u128> = None;
        let mut last_stall_log: u128 = 0;
        loop {
            let before = MAIN_BEAT.load(Ordering::Relaxed);
            let _ = app.run_on_main_thread(move || {
                MAIN_BEAT.store(base.elapsed().as_millis() as u64, Ordering::Relaxed);
            });
            std::thread::sleep(Duration::from_millis(1_600));
            let after = MAIN_BEAT.load(Ordering::Relaxed);
            let now = base.elapsed().as_millis();
            if after == before {
                match stalled_since {
                    None => {
                        // 第一次发现卡死：完整记一条（面包屑最有价值）。
                        stalled_since = Some(now);
                        last_stall_log = now;
                        diag(
                            &app,
                            &format!("⚠ 主线程已 {now}ms 没响应；最后面包屑：{}", crumbs()),
                        );
                    }
                    Some(since) => {
                        // 还在卡：每 30 秒才记一条，只报「已卡多久」。
                        if now.saturating_sub(last_stall_log) >= STALL_LOG_INTERVAL_MS {
                            last_stall_log = now;
                            diag(
                                &app,
                                &format!(
                                    "⚠ 主线程仍未响应：已卡 {}s（自 {}s 起）",
                                    now / 1000,
                                    since / 1000
                                ),
                            );
                        }
                    }
                }
            } else if let Some(since) = stalled_since.take() {
                // 恢复了：闭合卡死区间，方便算总时长。
                diag(
                    &app,
                    &format!("✓ 主线程已恢复：本次卡死约 {}s", now.saturating_sub(since) / 1000),
                );
            }
        }
    });
}

/// 浏览器配置。宿主按需填，全部字段都有合理默认。
#[derive(Clone)]
pub struct BrowserOptions {
    /// 窗口标题。
    pub title: String,
    /// 主页（工具栏「⌂」按钮的目标）。
    pub home: Url,
    /// 宿主自有的页面脚本（如画匣的站点解析器；注入到每个内容标签）。
    pub extra_init_scripts: Vec<String>,
    /// 油猴脚本仓库目录；None = 禁用油猴内核。
    pub userscript_store: Option<PathBuf>,
    /// 窗口初始尺寸。
    pub size: (f64, f64),
    /// 内置模式的初始占位矩形（逻辑像素 x,y,w,h）。从第一帧就按它摆工具栏，
    /// 避免开新标签时工具栏停在 (0,0)+900px 与 React 顶栏错位并列（2026-11-26）。
    /// None = 前端没给，仍用 size 兜底（老调用方不变）。
    pub initial_rect: Option<(f64, f64, f64, f64)>,
    /// 广告拦截开关（管理员 11-23；标签页创建时读一次）。
    pub adblock: bool,
    /// 网页元素选择器悬浮圆点开关（管理员 2026-11-26）。
    pub picker: bool,
    /// 宿主日志回调（弹窗/下载/导航/油猴事件都走它）。
    pub log: Option<std::sync::Arc<dyn Fn(&str) + Send + Sync>>,
}

impl Default for BrowserOptions {
    fn default() -> Self {
        Self {
            title: "匣浏览器".to_string(),
            home: Url::parse("https://www.bing.com/").unwrap_or_else(|_| {
                Url::parse("about:blank").expect("about:blank 是合法 URL")
            }),
            extra_init_scripts: Vec::new(),
            userscript_store: None,
            size: (1180.0, 860.0),
            initial_rect: None,
            adblock: true,
            picker: true,
            log: None,
        }
    }
}

/// 浏览窗口是否真的活着（页面还能执行脚本并把结果送回来）。
///
/// 「卡退」的尸体有两种形态：被关掉的（句柄已死，任何调用都报错）和渲染
/// 进程冻住的（外壳还在，navigate 等调用全部「成功」但页面永远不动）。
/// 后一种光看返回值看不出来，必须发脚本探针并等回调真的回来。
pub fn window_is_alive(window: &Webview) -> bool {
    matches!(
        eval_json(window, "1", ALIVE_PROBE_TIMEOUT),
        Ok(value) if value.trim() == "1"
    )
}

/// 浏览器是否存活（存在 + 激活标签响应探针）。
pub fn is_alive(label: &str) -> bool {
    match active_webview(label) {
        Ok(webview) => window_is_alive(&webview),
        Err(_) => false,
    }
}

/// 找出任意一个还活着的浏览窗口。
///
/// 用途：d2 侧只记了一个 label（而且只有面板那条路径会写），从别的入口
/// 打开浏览器时那个记录是空的或过期的旧值，于是所有按 label 路由的命令
/// 全部报「浏览器不存在」。这里扫一遍真实存活的窗口做兜底。
pub fn first_alive_label() -> Option<String> {
    let mut guard = BROWSERS.lock().ok()?;
    let map = &mut *guard;
    let labels: Vec<String> = map.keys().cloned().collect();
    for label in labels {
        let Some(state) = map.get(&label) else { continue };
        let Some(tab) = state.tabs.iter().find(|tab| tab.id == state.active) else {
            continue;
        };
        if window_is_alive(&tab.webview) {
            return Some(label);
        }
    }
    None
}

/// 列出所有「还活着」的浏览器 label。
///
/// 用途：抓取流要选一台**登录过目标站点**的浏览器，不能只认 `BROWSER_LABEL`
/// （那条记录只有独立窗口路径写，工作台标签登录的会被漏掉）。
pub fn alive_labels() -> Vec<String> {
    let Ok(mut guard) = BROWSERS.lock() else {
        return Vec::new();
    };
    let map = &mut *guard;
    map.iter()
        .filter(|(_, state)| {
            state
                .tabs
                .iter()
                .find(|tab| tab.id == state.active)
                .map(|tab| window_is_alive(&tab.webview))
                .unwrap_or(false)
        })
        .map(|(label, _)| label.clone())
        .collect()
}

/// 取某浏览器激活标签的 URL（按站点挑浏览器用）。
pub fn active_tab_url(label: &str) -> Option<String> {
    with_state(label, |state| {
        state
            .tabs
            .iter()
            .find(|tab| tab.id == state.active)
            .map(|tab| tab.url.clone())
    })
    .flatten()
}

/// 取浏览器的激活标签（抓取流直接拿它来 eval/导航）。
// ── 广告拦截（管理员 11-23：喜欢 AdGuard，WebView2 装不了扩展，
// 就在 WebView2 的网络请求层做域名拦截——机制同 AdGuard 的网络过滤）──
static ADBLOCK_ENABLED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(true);

pub fn set_adblock_enabled(enabled: bool) {
    ADBLOCK_ENABLED.store(enabled, std::sync::atomic::Ordering::Relaxed);
}

pub fn adblock_enabled() -> bool {
    ADBLOCK_ENABLED.load(std::sync::atomic::Ordering::Relaxed)
}

/// 圆点显隐实时推给运行中的浏览器全部内容标签（__hxSetPicker 由画匣盾注册）。
pub fn apply_picker_to_tabs(picker: bool) {
    let labels: Vec<String> = match BROWSERS.lock() {
        Ok(map) => map.keys().cloned().collect(),
        Err(_) => return,
    };
    for label in labels {
        if let Some(views) = tab_webviews(&label) {
            for view in views {
                let _ = view.eval(&format!(
                    "window.__hxSetPicker && window.__hxSetPicker({picker});"
                ));
            }
        }
    }
}

/// 1.3.1：React/主设置改了 settings.json 后，把新值同步进**正在运行**的引擎
/// 状态（原来只有重开窗口才生效）。收藏夹栏常驻开关即时生效靠它。
pub fn apply_running_settings(settings: &BrowserSettings) {
    let labels: Vec<String> = {
        BROWSERS
            .lock()
            .map(|map| map.keys().cloned().collect())
            .unwrap_or_default()
    };
    for label in labels {
        with_state(&label, |state| {
            state.settings = settings.clone();
            state.last_pushed.clear();
        });
        push_state(&label);
    }
}

/// 1.3.1：某引擎激活标签的当前 URL（书签栏右键「收藏此页」用）。
/// 复用上面的 active_tab_url；这里补一层 keep_alive 过滤语义不变。
pub fn push_bookmarks_all() {
    let labels: Vec<String> = {
        BROWSERS
            .lock()
            .map(|map| map.keys().cloned().collect())
            .unwrap_or_default()
    };
    for label in labels {
        push_bookmarks(&label);
    }
}

/// 1.3.1：在新的独立窗口打开网址（书签右键「在新窗口中打开」）。
/// 与 d2_open 不同：绝不复用现有引擎，永远开新原生窗。
pub fn open_standalone_window(app: &AppHandle, url: &str) -> Result<(), String> {
    let parsed = Url::parse(url).map_err(|e| format!("网址格式不正确: {e}"))?;
    let label = format!("d2-browser-{}", uuid::Uuid::new_v4().simple());
    let app_for_window = app.clone();
    let target = parsed.to_string();
    let home = load_settings_with_fallback(None).home;
    std::thread::spawn(move || {
        match crate::d2::open_browser_window(&app_for_window, parsed, label, true, &home) {
            Ok(opened) => crumb(format!("独立窗口已创建：{target}（{opened}）")),
            Err(error) => crumb(format!("独立窗口创建失败：{target} {error}")),
        }
    });
    Ok(())
}

/// 1.3.0：把主题强调色即时推给所有已开的引擎 webview（工具栏/内容/设置浮层）。
/// 主窗 React 侧读 settings.json 自己设 CSS 变量，二者共用同一份真源。
pub fn apply_theme_accent(color: &str) {
    // 只接受 hex，避免设置文件被写坏后拼出可执行 JS。
    let safe = color.trim();
    if !safe.starts_with('#')
        || !safe[1..].chars().all(|c| c.is_ascii_hexdigit())
        || (safe.len() != 7 && safe.len() != 4)
    {
        return;
    }
    let script = format!(
        "document.documentElement.style.setProperty('--accent', {});",
        serde_json::to_string(safe).unwrap_or_else(|_| "\"#e8a35c\"".to_string())
    );
    let labels: Vec<String> = {
        BROWSERS
            .lock()
            .map(|map| map.keys().cloned().collect())
            .unwrap_or_default()
    };
    for label in labels {
        let parts = with_state(&label, |state| {
            let mut views = vec![state.toolbar.clone()];
            views.extend(state.tabs.iter().map(|tab| tab.webview.clone()));
            if let Some(view) = &state.settings_view {
                views.push(view.clone());
            }
            views
        })
        .unwrap_or_default();
        for view in parts {
            let _ = view.eval(&script);
        }
    }
}

/// 关掉 WebView2 自带的「浏览器加速键」（ICoreWebView2Settings9::
/// AreBrowserAcceleratorKeysEnabled，wry/tauri 均未暴露，走 COM 直接设）。
///
/// 为什么必须关：WebView2 默认**先于页面**吃掉 Ctrl+T / Ctrl+W / Ctrl+Tab /
/// Ctrl+Shift+Tab / Ctrl+, 这类组合键——Ctrl+T、Ctrl+Tab 表现为「按了没反应」，
/// Ctrl+W 被当成「关闭标签」在引擎里直接处理，内容区当场黑掉（管理员
/// 2026-11-28 反馈的快捷键问题根源）。关掉后这些键原样到达页面 keydown，
/// 由 CONTENT_SHORTCUTS_SCRIPT 接管（和 Alt+E 同一条已验证通路）。
/// 副作用：Ctrl+F/Ctrl+P/F11 这类 WebView2 内置功能键一并失效——本来就没有
/// 或不需要；剪切/复制/粘贴等编辑键不受影响。
///
/// **只对引擎自建的 webview 调用**（内容标签/工具栏/设置浮层）；主窗壳的
/// webview 不动，全局行为不受影响。必须等 webview 创建完成后调用
///（with_webview 的闭包在主线程异步执行，时序天然满足）。
#[cfg(windows)]
fn disable_browser_accelerator_keys(webview: &Webview, label: &str) {
    let view = webview.clone();
    let label = label.to_string();
    // WebView2 的 CoreWebView2 是异步初始化的：add_child 返回时 controller 可能
    // 还没就绪，`CoreWebView2()` 返回 Err 时静默退出等于白关（1.1.96 实测——
    // 只设一次没生效，Ctrl+T/Tab 仍被吞）。这里起个后台线程，每 200ms 重试，
    // with_webview 内部会把闭包派发到主线程执行，最多等 ~2.5s。
    std::thread::spawn(move || {
        for _attempt in 0..12 {
            let (tx, rx) = std::sync::mpsc::channel::<bool>();
            let view_for_attempt = view.clone();
            let _ = view_for_attempt.with_webview(move |platform| {
                use windows_core::Interface;
                // 用 Settings3 而不是 Settings9：wry 自己就是用 Settings3 设这个开关
                //（见 wry webview2/mod.rs `SetAreBrowserAcceleratorKeysEnabled`），
                // 接口更老、兼容面更广，避免 cast 到 Settings9 失败。
                use webview2_com::Microsoft::Web::WebView2::Win32::{
                    ICoreWebView2Controller, ICoreWebView2Settings3,
                };
                let ok = (|| -> windows_core::Result<()> {
                    let controller: ICoreWebView2Controller = platform.controller();
                    let core = (unsafe { controller.CoreWebView2() })?;
                    let settings = (unsafe { core.Settings() })?;
                    let settings3 = settings.cast::<ICoreWebView2Settings3>()?;
                    unsafe { settings3.SetAreBrowserAcceleratorKeysEnabled(false) }
                })()
                .is_ok();
                let _ = tx.send(ok);
            });
            if rx
                .recv_timeout(std::time::Duration::from_millis(1200))
                .unwrap_or(false)
            {
                log_for(&label, "AreBrowserAcceleratorKeysEnabled=false 已设置");
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        log_for(&label, "AreBrowserAcceleratorKeysEnabled 设置最终失败（重试耗尽）");
    });
}

/// 原生加速键拦截：在 Controller 层注册 AcceleratorKeyPressed，把画匣快捷键
/// 在 WebView2 处理之前截下（SetHandled(true)），压进 accel_queue 由工具栏
/// 轮询器统一消费。
///
/// 为什么必须做这一层：`AreBrowserAcceleratorKeysEnabled=false` 只让 WebView2
/// 「不处理」这些组合键，但它们同样**不会以 DOM keydown 的形式到达页面**——
/// 页面脚本的 Ctrl+T 分支天然收不到键（管理员三轮反馈「快捷键没反应」的
/// 最终根因）。Controller 级事件是唯一既截得住、又能派发动作的口子。
/// 每个引擎自建 webview（工具栏/内容标签/设置浮层）都要挂。
#[cfg(windows)]
fn attach_accelerator_interceptor(webview: &Webview, label: &str) {
    let label = label.to_string();
    let view = webview.clone();
    // 与 disable 一样带重试：with_webview 派发偶尔赶不上 webview 注册完成。
    std::thread::spawn(move || {
        for attempt in 0..12 {
            let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
            let view_for_attempt = view.clone();
            let label_for_handler = label.clone();
            let _ = view_for_attempt.with_webview(move |platform| {
                use webview2_com::AcceleratorKeyPressedEventHandler;
                use webview2_com::Microsoft::Web::WebView2::Win32::{
                    ICoreWebView2Controller, COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
                };
                let register = || -> Result<(), String> {
                    let controller: ICoreWebView2Controller = platform.controller();
                    let label_for_handler = label_for_handler.clone();
                    let handler = AcceleratorKeyPressedEventHandler::create(Box::new(
                        move |_sender, args| {
                            let Some(args) = args else {
                                return Ok(());
                            };
                            let mut kind = COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
                            let _ = unsafe { args.KeyEventKind(&mut kind) };
                            if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN {
                                return Ok(());
                            }
                            let mut vk: u32 = 0;
                            let _ = unsafe { args.VirtualKey(&mut vk) };
                            if let Some((action, arg)) = map_accelerator(vk) {
                                // 截住，不让 WebView2 再做任何默认处理。
                                let _ = unsafe { args.SetHandled(true) };
                                log_for(
                                    &label_for_handler,
                                    &format!("加速键拦截 vk={vk:#x} -> {action}"),
                                );
                                if let Ok(mut map) = BROWSERS.lock() {
                                    if let Some(state) = map.get_mut(&label_for_handler) {
                                        state
                                            .accel_queue
                                            .push_back((action.to_string(), arg.to_string()));
                                    }
                                }
                            }
                            Ok(())
                        },
                    ));
                    let mut token: i64 = 0;
                    unsafe { controller.add_AcceleratorKeyPressed(&handler, &mut token) }
                        .map_err(|e| format!("add_AcceleratorKeyPressed: {e}"))
                };
                let _ = tx.send(register());
            });
            match rx.recv_timeout(Duration::from_millis(1200)) {
                Ok(Ok(())) => {
                    log_for(&label, "原生加速键拦截器已挂载");
                    if let Ok(mut map) = ACCEL_MOUNTED.lock() {
                        map.insert(label.clone(), true);
                    }
                    return;
                }
                Ok(Err(error)) => {
                    log_for(&label, &format!("加速键拦截挂载失败（重试 {attempt}）：{error}"))
                }
                Err(_) => log_for(&label, &format!("加速键拦截挂载超时（重试 {attempt}）")),
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        log_for(&label, "加速键拦截挂载最终失败（12 次重试耗尽，快捷键将不可用）");
        if let Ok(mut map) = ACCEL_MOUNTED.lock() {
            map.insert(label, false);
        }
    });
}

/// 读物理修饰键状态（COM 回调在 UI 线程，GetAsyncKeyState 安全）。
#[cfg(windows)]
fn modifier_down(vk: u32) -> bool {
    unsafe {
        (windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(vk as i32)
            as u16
            & 0x8000)
            != 0
    }
}

/// 虚拟键 → 画匣动作。返回 None 表示不拦截（键原样放行给页面）。
#[cfg(windows)]
fn map_accelerator(vk: u32) -> Option<(&'static str, &'static str)> {
    let ctrl = modifier_down(0x11); // VK_CONTROL
    let alt = modifier_down(0x12); // VK_MENU
    let shift = modifier_down(0x10); // VK_SHIFT
    let action: &'static str = match (ctrl, alt, shift, vk) {
        // Ctrl 系（管理员 2026-11-28：Ctrl+Shift 组合全砍，Ctrl+Tab 单键循环）
        (true, false, false, 0x54) => "new",              // T
        (true, false, false, 0x57) => "close",            // W
        (true, false, false, 0x52) => "reload",           // R
        (true, false, false, 0x4C) => "focusAddr",        // L
        (true, false, false, 0xBB) => "zoomIn",           // OEM_PLUS（=/+）
        (true, false, false, 0xBD) => "zoomOut",          // OEM_MINUS
        (true, false, false, 0x30) => "zoomReset",        // 0
        (true, false, false, 0xBC) => "openSettings",     // OEM_COMMA（,）
        (true, false, false, 0x09) => "nextTab",          // Tab（循环切换）
        // Alt 系
        (false, true, false, 0x25) => "back",             // ←
        (false, true, false, 0x27) => "forward",          // →
        (false, true, false, 0x48) => "home",             // H
        (false, true, false, 0x43) => "copyAddr",         // C
        (false, true, false, 0x45) => "pickElement",      // E
        // 单键
        (false, false, false, 0x74) => "reload",          // F5
        (false, false, false, 0x7B) => "devtools",        // F12
        _ => return None,
    };
    Some((action, ""))
}

/// 两件套：关掉 WebView2 自带加速键处理 + 挂原生拦截器。
/// 所有引擎自建 webview 统一走这里。
#[cfg(windows)]
fn harden_webview_keys(webview: &Webview, label: &str) {
    disable_browser_accelerator_keys(webview, label);
    attach_accelerator_interceptor(webview, label);
}

/// 非 Windows 占位（引擎只在 Windows 跑，但保持 cfg 对称）。
#[cfg(not(windows))]
fn harden_webview_keys(_webview: &Webview, _label: &str) {}


/// 内置拦截名单：主流广告/弹窗/统计网络 + 漫画站常用广告源。
/// 想扩展：往 `%LOCALAPPDATA%\com.archivegallery.desktop\browser\adblock.txt`
/// 里一行一个域名追加（会在内置名单基础上生效）。
const ADBLOCK_DOMAINS: &[&str] = &[
    // 通用广告网络
    "doubleclick.net",
    "googlesyndication.com",
    "adservice.google.com",
    "adnxs.com",
    "rubiconproject.com",
    "pubmatic.com",
    "openx.net",
    "criteo.com",
    "criteo.net",
    "taboola.com",
    "outbrain.com",
    "mgid.com",
    "revcontent.com",
    "adskeeper.co.uk",
    "adskeeper.com",
    " serving-sys.com",
    "smartadserver.com",
    // 成人站高频弹窗/跳转网络
    "exoclick.com",
    "exosrv.com",
    "exdynsrv.com",
    "exoclick.net",
    "popads.net",
    "popcash.net",
    "popmyads.com",
    "popunder.net",
    "propellerads.com",
    "propeller-tracking.com",
    "propellerclick.com",
    "hilltopads.net",
    "hilltopads.com",
    "adsco.re",
    "adsterratech.com",
    "revenuehits.com",
    "juicyads.com",
    "trafficjunky.net",
    "trafficjunky.com",
    "erosyndication.com",
    "clickadu.com",
    "onclickmega.com",
    "onclickperformance.com",
    "txtrk.net",
    "adcash.com",
    "adcashrevenue.com",
    // 2026-11-26 补充：常见联盟/重定向/推送网络
    "googleadservices.com",
    "adroll.com",
    "sizmek.com",
    "adform.net",
    "adsrvr.org",
    "zemanta.com",
    "clickagy.com",
    "trafficstars.com",
    "tsyndicate.com",
    "adspyglass.com",
    // 2026-11-26 管理员实测：nhentai 标签被整页劫持到 ourdreamland.ai 的广告页
    // （url 里还带着没替换的 {gender}/{sourceType} 模板变量，典型的推广联盟脚本）。
    // 资源级拦截拦不住「顶层导航」，必须同时上 on_navigation。
    "ourdreamland.ai",
    "ourdreamland.com",
    "ourdreamland.net",
    "dreamlandai.com",
    // 2026-11-27 管理员实测：nhentai 点正文弹 live.onlidex.com（带
    // ?q=nhentai.net&i=…&ci=…&t=…&h=… 点击跟踪参数），新标签整页卡死。
    "onlidex.com",
];

/// 整页级的广告/联盟跳转判断：出现在 URL 里就说明这是一次推广跳转。
///
/// 和资源级拦截分开写：顶层导航不该因为「域名不认识」就被拦（会误伤正常站），
/// 所以这里的规则更保守——只有明确的广告站点，或带推广参数的着陆页才算。
pub fn is_ad_navigation(url: &str) -> bool {
    let Ok(parsed) = tauri::Url::parse(url) else {
        return false;
    };
    // 自家页面（tauri://localhost、asset 协议）一律放行。
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    // 只按**域名**判断：顶层导航若也吃 utm_/gclid 这类参数规则，
    // 用户从别处复制来的正常链接会被静默拦掉，那是误伤。
    parsed
        .host_str()
        .map(adblock_host_blocked)
        .unwrap_or(false)
}

/// 站点登录态自动同步的入口：页面加载完成时抓一份快照，缺 Cookie 时回填一次。
/// 具体实现在 `site_login` 模块（这里只做转发，避免 browser 依赖业务库）。
fn notify_page_loaded(webview: &tauri::Webview, url: &str) {
    crate::site_login::on_page_loaded(webview, url);
}

/// 用户自定义名单文件路径（一行一个域名，# 开头为注释）。
pub fn custom_adblock_path() -> Option<std::path::PathBuf> {
    std::env::var("LOCALAPPDATA").ok().map(|base| {
        std::path::PathBuf::from(base)
            .join("com.archivegallery.desktop")
            .join("browser")
            .join("adblock.txt")
    })
}

fn load_custom_adblock() -> Vec<String> {
    let Some(path) = custom_adblock_path() else {
        return Vec::new();
    };
    std::fs::read_to_string(path)
        .map(|content| {
            content
                .lines()
                .map(|line| line.trim().to_lowercase())
                .filter(|line| !line.is_empty() && !line.starts_with('#'))
                .collect()
        })
        .unwrap_or_default()
}

/// 自定义名单缓存：设置页改完调 `reload_custom_adblock` 立即生效，不用重启。
///
/// 用 Arc 而不是 Vec：这个函数在**每个网络请求**里都要调用一次，
/// 以前每次 clone 整张名单，一个页面几百个请求就是一串没必要的分配。
static CUSTOM_ADBLOCK: std::sync::Mutex<Option<std::sync::Arc<Vec<String>>>> =
    std::sync::Mutex::new(None);

pub fn reload_custom_adblock() {
    if let Ok(mut guard) = CUSTOM_ADBLOCK.lock() {
        *guard = None;
    }
}

/// 各浏览器实例的加速键拦截器挂载结果（诊断面板读这里，1.2.4）。
static ACCEL_MOUNTED: std::sync::LazyLock<Mutex<HashMap<String, bool>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// 诊断面饭用：实例 → 拦截器是否挂载成功。
pub fn accel_mount_status() -> Vec<(String, bool)> {
    match ACCEL_MOUNTED.lock() {
        Ok(map) => {
            let mut list: Vec<(String, bool)> =
                map.iter().map(|(k, v)| (k.clone(), *v)).collect();
            list.sort();
            list
        }
        Err(_) => Vec::new(),
    }
}

/// 广告拦截内置名单规模（诊断面板用）。
pub fn builtin_adblock_domains() -> usize {
    ADBLOCK_DOMAINS.len()
}

/// 自定义拦截名单规模（诊断面板用）。
pub fn custom_adblock_domain_count() -> usize {
    custom_adblock_domains().len()
}

fn custom_adblock_domains() -> std::sync::Arc<Vec<String>> {
    if let Ok(guard) = CUSTOM_ADBLOCK.lock() {
        if let Some(list) = guard.as_ref() {
            return list.clone();
        }
    }
    let list = std::sync::Arc::new(load_custom_adblock());
    if let Ok(mut guard) = CUSTOM_ADBLOCK.lock() {
        *guard = Some(list.clone());
    }
    list
}

/// URL 级拦截：**只按域名黑名单**（管理员 2026-11-28 定案）。
///
/// 以前还有一层「联盟/追踪参数」规则（utm_/gclid/allianceid…），实测误伤面
/// 太宽——正常站点的着陆页/统计跳转都带这类参数，整个页面被 404、
/// 新签被静默吞掉（管理员：防广告新标签的功能限制过于宽泛，严肃处理）。
/// 现在广告拦截只认两样：内置名单 + `adblock.txt` 自定义域名。
fn adblock_url_blocked(uri: &tauri::http::Uri) -> bool {
    uri.host().map(adblock_host_blocked).unwrap_or(false)
}

/// 域名是否命中（含子域），**零分配**。
///
/// 老写法是 `host.ends_with(&format!(".{domain}"))`——每个请求、名单里每个域名
/// 都 new 一个 String。一个页面几百个请求 × 60 多个域名 = 上万次分配，
/// 是「浏览器反应慢」能实打实感觉到的那种开销。
fn host_matches(host: &str, domain: &str) -> bool {
    if host == domain {
        return true;
    }
    let (host_bytes, domain_bytes) = (host.as_bytes(), domain.as_bytes());
    if host_bytes.len() <= domain_bytes.len() {
        return false;
    }
    let start = host_bytes.len() - domain_bytes.len();
    host_bytes[start - 1] == b'.' && &host_bytes[start..] == domain_bytes
}

fn adblock_host_blocked(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_lowercase();
    if host.is_empty() {
        return false;
    }
    let custom = custom_adblock_domains();
    ADBLOCK_DOMAINS
        .iter()
        .copied()
        .chain(custom.iter().map(|s| s.as_str()))
        .any(|domain| host_matches(&host, domain))
}

/// 给标签页挂上拦截回调：命中名单直接 404。
fn attach_adblock(
    builder: tauri::WebviewBuilder<tauri::Wry>,
) -> tauri::WebviewBuilder<tauri::Wry> {
    builder.on_web_resource_request(|request, response| {
        if !adblock_enabled() {
            return;
        }
        if adblock_url_blocked(request.uri()) {
            *response.status_mut() = tauri::http::StatusCode::NOT_FOUND;
        }
    })
}

/// 拖拽排序：把 tabId 移到第 index 位（类似 Edge 的标签拖动，11-23）。
/// 只改 tabs 顺序（芯片行展示 + 前后切换语义）；webview 在窗口里的堆叠
/// 顺序与切换无关，不用动。
pub fn reorder_tab(label: &str, tab_id: &str, index: usize) -> Result<(), String> {
    with_state(label, |state| {
        let from = state
            .tabs
            .iter()
            .position(|tab| tab.id == tab_id)
            .ok_or_else(|| "找不到要移动的标签".to_string())?;
        let to = index.min(state.tabs.len().saturating_sub(1));
        let tab = state.tabs.remove(from);
        state.tabs.insert(to, tab);
        Ok(())
    })
    .ok_or_else(|| "浏览器不存在".to_string())?
}

pub fn active_webview(label: &str) -> Result<Webview, String> {
    with_state(label, |state| {
        state
            .tabs
            .iter()
            .find(|tab| tab.id == state.active)
            .map(|tab| tab.webview.clone())
            .ok_or_else(|| "浏览器没有激活标签".to_string())
    })
    .ok_or_else(|| "浏览器不存在".to_string())?
}

fn with_state<R>(label: &str, f: impl FnOnce(&mut BrowserState) -> R) -> Option<R> {
    let mut guard = BROWSERS.lock().ok()?;
    let state = guard.get_mut(label)?;
    Some(f(state))
}

fn eval_json(window: &Webview, expression: &str, wait: Duration) -> Result<String, String> {
    let (tx, rx) = mpsc::channel::<String>();
    window
        .eval_with_callback(expression, move |value| {
            let _ = tx.send(value);
        })
        .map_err(|error| format!("读取页面结果失败：{error}"))?;

    let raw = rx.recv_timeout(wait).unwrap_or_default();
    if raw.trim().is_empty() {
        return Ok(String::new());
    }
    Ok(serde_json::from_str::<String>(&raw).unwrap_or(raw))
}

/// 读指定浏览器「激活标签」的完整 HTML（给网络画集抓 Cloudflare 站用）。
pub fn read_active_html(label: &str, wait: Duration) -> Result<String, String> {
    let webview = active_webview(label)?;
    eval_json(&webview, "document.documentElement.outerHTML", wait)
}

/// 让指定浏览器的激活标签导航到 url，等加载完成后返回 HTML。
///
/// 用于 Cloudflare 挑战站（nhentai / 18comic）：curl 拿到的只有「Just a moment」，
/// 浏览器能执行挑战脚本，所以走这条路。会占用当前标签（下载是主动操作，可接受）。
pub fn load_html(label: &str, url: &str, wait: Duration) -> Result<String, String> {
    let parsed = Url::parse(url).map_err(|e| format!("网址格式不对: {e}"))?;
    let webview = active_webview(label)?;
    webview
        .navigate(parsed)
        .map_err(|e| format!("导航失败: {e}"))?;
    let deadline = std::time::Instant::now() + wait;
    loop {
        if std::time::Instant::now() > deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
        let state = eval_json(&webview, "document.readyState", Duration::from_millis(900))
            .unwrap_or_default();
        if state.trim() == "complete" {
            // 给懒加载/挑战脚本留出渲染时间。
            std::thread::sleep(Duration::from_millis(900));
            break;
        }
    }
    read_active_html(label, Duration::from_millis(4000))
}

/// 浏览器真实 UA（缓存）。
///
/// 下载走 curl，Cloudflare 的 `cf_clearance` 是**绑 UA** 的：浏览器里拿到的
/// 通行证，用另一个 UA 去请求立刻又变成挑战页。以前 curl 写死 Chrome/126，
/// 而 WebView2 实际报的是 Edge UA —— 这就是「浏览器能看、下载全被拦」的原因之一。
static WEBVIEW_UA: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// 读缓存的浏览器 UA（**不**做 WebView2 调用）。
///
/// 刻意不在这里现问：这个函数在下发的 worker 线程里被反复调用，
/// 每次都要 IPC 就回到「几百张图 × 几千次 WebView2 调用」的老路上。
/// UA 在浏览器创建时问一次（`refresh_user_agent`），之后只读缓存。
pub fn webview_user_agent() -> String {
    if let Ok(guard) = WEBVIEW_UA.lock() {
        if let Some(ua) = guard.as_ref() {
            if ua.len() > 20 {
                return ua.clone();
            }
        }
    }
    // 浏览器没开时的兜底：按 WebView2 的典型 UA 写，比纯 Chrome 更像本机环境。
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0".to_string()
}

/// 问一次 WebView2 的真实 UA 并缓存（只在建标签的线程里调用）。
pub fn refresh_user_agent(webview: &Webview) {
    let Ok(raw) = eval_json(webview, "navigator.userAgent", Duration::from_millis(800)) else {
        return;
    };
    let ua = raw.trim().trim_matches('"').to_string();
    if ua.len() > 20 {
        if let Ok(mut guard) = WEBVIEW_UA.lock() {
            *guard = Some(ua);
        }
    }
}

/// 后台问 UA：新建标签的主流程不能等这次 IPC（否则「右键新标签打开」会顿一下）。
fn spawn_user_agent_refresh(webview: Webview) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        refresh_user_agent(&webview);
    });
}

/// 找一扇「当前就停在这个域名上」的标签（用来做同源 fetch）。
fn webview_for_host(host: &str) -> Option<Webview> {
    let mut found: Option<Webview> = None;
    if let Ok(guard) = BROWSERS.lock() {
        'outer: for state in guard.values() {
            for tab in &state.tabs {
                let Ok(parsed) = Url::parse(&tab.url) else {
                    continue;
                };
                let matched = parsed
                    .host_str()
                    .map(|value| value.eq_ignore_ascii_case(host))
                    .unwrap_or(false);
                if matched {
                    found = Some(tab.webview.clone());
                    break 'outer;
                }
            }
        }
    }
    found
}

/// 在**已经登录的标签内部**用同源 fetch 抓页面 HTML。
///
/// 为什么不用 `load_html`：那个是直接 `navigate`，会把用户正在看的标签整页换掉
/// （用户在 nhentai 标签上，一下 18comic 就被顶走了，看着就像「自己乱跳」）。
/// 同源 fetch 用的是浏览器自己的网络栈 —— cookie、UA、TLS 指纹、cf_clearance
/// 全都对得上，Cloudflare 也认。
pub fn fetch_html_in_webview(url: &str, wait: Duration) -> Result<String, String> {
    let parsed = Url::parse(url).map_err(|e| format!("网址格式不对：{e}"))?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if host.is_empty() {
        return Err("网址里没有域名".to_string());
    }
    let webview = webview_for_host(&host)
        .ok_or_else(|| format!("没有打开着 {host} 的标签（先在这个站点的标签里过一次验证）"))?;
    let url_js = serde_json::to_string(url).unwrap_or_else(|_| format!("\"{url}\""));
    let script = format!(
        r#"(function(){{
  window.__hxFetch = {{ done: false, len: -1, err: '', text: '' }};
  try {{
    fetch({url_js}, {{ credentials: 'include', headers: {{ 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }} }})
      .then(function(r){{ if(!r.ok) throw new Error('HTTP ' + r.status); return r.text(); }})
      .then(function(t){{ window.__hxFetch = {{ done: true, len: t.length, err: '', text: t }}; }})
      .catch(function(e){{ window.__hxFetch = {{ done: true, len: 0, err: String(e), text: '' }}; }});
  }} catch (e) {{
    window.__hxFetch = {{ done: true, len: 0, err: String(e), text: '' }};
  }}
  return 'started';
}})()"#
    );
    webview
        .eval(script)
        .map_err(|e| format!("在标签里发起抓取失败：{e}"))?;

    let deadline = std::time::Instant::now() + wait;
    loop {
        if std::time::Instant::now() > deadline {
            return Err("浏览器抓取超时（页面可能一直在验证）".to_string());
        }
        std::thread::sleep(Duration::from_millis(300));
        let len = eval_json(
            &webview,
            "window.__hxFetch ? window.__hxFetch.len : -1",
            Duration::from_millis(700),
        )
        .unwrap_or_default();
        let Ok(len) = len.trim().parse::<i64>() else {
            continue;
        };
        if len < 0 {
            continue;
        }
        if len == 0 {
            let err = eval_json(
                &webview,
                "window.__hxFetch.err || ''",
                Duration::from_millis(700),
            )
            .unwrap_or_default();
            return Err(format!("标签内抓取失败：{err}"));
        }
        let text = eval_json(&webview, "window.__hxFetch.text", Duration::from_millis(8000))?;
        // 抓完就把大字符串放掉，别一直占着页面内存。
        let _ = webview.eval("if (window.__hxFetch) { window.__hxFetch.text = ''; }");
        if text.trim().is_empty() {
            return Err("标签内抓取返回空内容".to_string());
        }
        return Ok(text);
    }
}

/// 打开一个新的浏览器窗口（工具栏 + 首个标签）。
///
/// 返回窗口 label（调用方存好，后续所有命令都按 label 路由）。
/// 已存在同名浏览器时报错——宿主应先用 [`browser_exists`] 判断。
pub fn open(
    app: &AppHandle,
    url: Url,
    label: String,
    opts: BrowserOptions,
) -> Result<String, String> {
    open_hosted(app, url, label, opts, None)
}

/// 内置模式：宿主为已存在的窗口（P0 = main 窗）。webview 挂进宿主，
/// 尺寸/显隐由前端占位矩形驱动（d2_embed_sync / d2_embed_show）。
pub fn open_embedded(
    app: &AppHandle,
    url: Url,
    label: String,
    opts: BrowserOptions,
    host: Window,
) -> Result<String, String> {
    open_hosted(app, url, label, opts, Some(host))
}

fn open_hosted(
    app: &AppHandle,
    url: Url,
    label: String,
    opts: BrowserOptions,
    host: Option<Window>,
) -> Result<String, String> {
    if browser_exists(&label) {
        return Err("该浏览器窗口已在运行".to_string());
    }

    let (tx, rx) = mpsc::channel::<Result<(), String>>();
    let app_for_window = app.clone();
    let host_for_thread = host;
    let userscript_store = opts.userscript_store.clone();
    // 广告拦截开关：settings.json 是真源（主设置/⚙面板/D2 面板都写它），
    // 本次打开的 opts.adblock 只是「要不要允许拦截」的宿主意见，两边都同意才开。
    let settings_loaded = load_settings_with_fallback(Some(opts.home.as_str()));
    set_adblock_enabled(settings_loaded.adblock && opts.adblock);
    let label_for_thread = label.clone();
    let first_tab_id = format!("{label}-tab-0");
    // 建窗整体放到独立线程（add_child 在同步命令/事件回调里调用会死锁，
    // tauri 文档明说；线程 + channel 是官方推荐姿势）。
    std::thread::spawn(move || {
        let label = label_for_thread;
        let run = || -> Result<(), String> {
            let embedded = host_for_thread.is_some();
            let window = match host_for_thread.clone() {
                Some(host) => {
                    crumb("内置模式：宿主已存在");
                    host
                }
                None => {
                    crumb(format!("建窗开始 {label}"));
                    tauri::WindowBuilder::new(&app_for_window, &label)
                        .title(opts.title.clone())
                        .inner_size(opts.size.0, opts.size.1)
                        .build()
                        .map_err(|error| format!("打开浏览窗口失败：{error}"))?
                }
            };
            crumb("窗口已建好，准备读尺寸");

            let scale = window.scale_factor().unwrap_or(1.0);
            let inner = window.inner_size().unwrap_or_default();
            // 内置模式优先用前端传来的真实占位矩形，从第一帧就摆到位；
            // 没传才退回约定尺寸（老调用方行为不变）。
            let (width, height) = if embedded {
                opts.initial_rect
                    .map(|(_, _, w, h)| (w, h))
                    .unwrap_or((opts.size.0, opts.size.1))
            } else {
                (inner.width as f64 / scale, inner.height as f64 / scale)
            };
            let (origin_x, origin_y) = if embedded {
                opts.initial_rect
                    .map(|(x, y, _, _)| (x, y))
                    .unwrap_or((0.0, 0.0))
            } else {
                (0.0, 0.0)
            };

            // 工具栏：本仓公共页（真实占位，不遮内容；与引擎走队列契约）。
            crumb("建工具栏 webview");
            let toolbar = window
                .add_child(
                    WebviewBuilder::new(
                        format!("{label}-toolbar"),
                        // 内嵌模式：外壳工作台标签条接管多标签，内层标签条收掉。
                    WebviewUrl::App(if embedded {
                        "browser-toolbar.html?embedded=1".into()
                    } else {
                        "browser-toolbar.html".into()
                    }),
                )
                .initialization_script(format!(
                    "window.__xkTheme = {};",
                    serde_json::to_string(&settings_loaded.theme_accent)
                        .unwrap_or_else(|_| "\"#e8a35c\"".to_string())
                )),
                    LogicalPosition::new(origin_x, origin_y),
                    LogicalSize::new(width, TOOLBAR_HEIGHT),
                )
                .map_err(|error| format!("创建工具栏失败：{error}"))?;
            crumb("工具栏就绪");
            // 加速键双保险：关 WebView2 内置处理 + 挂原生拦截器。
            #[cfg(windows)]
            harden_webview_keys(&toolbar, &label);

            let tab_url = url.to_string();
            let mut tab_builder = WebviewBuilder::new(
                first_tab_id.clone(),
                WebviewUrl::External(url),
            )
            .auto_resize()
            .background_color(tauri::window::Color(0x14, 0x15, 0x1a, 0xff));
            tab_builder = attach_tab_hooks(tab_builder, &app_for_window, &label, &first_tab_id);
            if let Some(store) = userscript_store.as_ref() {
                tab_builder = attach_userscripts(tab_builder, store, &label);
            }
            for script in &opts.extra_init_scripts {
                tab_builder = tab_builder.initialization_script(script.clone());
            }
            // 元素选择器悬浮圆点开关：脚本读这个全局标志决定要不要画圆点。
            // settings.json 是真源（⚙面板/主设置都能改）；圆点开关**只管圆点显隐**，
            // Alt+E 快捷键不依赖它（__hxPickerApi 恒注册）。
            tab_builder = tab_builder.initialization_script(format!(
                "window.__hxPicker = {};",
                if settings_loaded.picker { "true" } else { "false" }
            ));

            crumb(format!("建内容 webview {tab_url}"));
            let webview = window
                .add_child(
                    tab_builder,
                    LogicalPosition::new(origin_x, origin_y + TOOLBAR_HEIGHT),
                    LogicalSize::new(width, height - TOOLBAR_HEIGHT),
                )
                .map_err(|error| format!("创建内容标签失败：{error}"))?;
            crumb("内容 webview 就绪");
            // 同上：内容页的 Ctrl+T/W/Tab/,, 必须走原生拦截器才有人接。
            #[cfg(windows)]
            harden_webview_keys(&webview, &label);
            // 问一次真实 UA 存起来：curl 下载要用同一套身份过 Cloudflare。
            // 放后台线程：建标签的主流程不能被这一次 IPC 拖住（右键开新标签会「卡一下」）。
            spawn_user_agent_refresh(webview.clone());

            let state = BrowserState {
                window: window.clone(),
                toolbar,
                tabs: vec![TabRecord {
                    id: first_tab_id.clone(),
                    webview,
                    url: tab_url,
                    title: String::new(),
                    zoom: 1.0,
                    loading: false,
                    icon: None,
                    keep_alive: false,
                    suspended: false,
                }],
                active: first_tab_id,
                // 设置以落盘文件为准：面板改过的主页/步进/快捷键，重开窗口即生效。
                // 没有文件时沿用宿主传进来的主页（D2 面板设置的那一个）。
                settings: settings_loaded,
                settings_view: None,
                embedded,
                // 有初始矩形就直接记为已同步：register_browser 里的 reposition
                // 会立刻按它摆位，不必等前端 800ms 兜底，顶栏不会先错位一瞬。
                embed_rect: if embedded { opts.initial_rect } else { None },
                opts,
                last_pushed: String::new(),
                accel_queue: std::collections::VecDeque::new(),
                last_bar_visible: false,
                bar_manual: None,
                visible: true,
                last_rect: None,
                bookmark_checked_url: String::new(),
                bookmark_hit: false,
            };
            crumb("注册浏览器状态");
            register_browser(&label, state, &app_for_window);
            crumb("注册完成，引擎已启动");
            // 快捷键开关按设置初始化（窗口刚建，标签脚本已经跑了默认值）。
            if let Ok(view) = active_webview(&label) {
                sync_shortcuts_flag(&label, &view);
            }
            Ok(())
        };
        let _ = tx.send(run());
    });
    match rx.recv_timeout(WINDOW_TIMEOUT) {
        Ok(result) => result?,
        Err(_) => return Err("打开浏览窗口超时（30 秒），WebView2 没有响应".to_string()),
    }

    Ok(label)
}

/// 浏览器窗口是否存活（存在 + 激活标签探针通过）。
pub fn browser_exists(label: &str) -> bool {
    BROWSERS
        .lock()
        .map(|guard| guard.contains_key(label))
        .unwrap_or(false)
}

/// 当前浏览器的激活内容 webview（抓取流直接拿它 eval/轮询）。
pub fn active_webview_of(label: &str) -> Result<Webview, String> {
    active_webview(label)
}

/// 激活标签导航到指定地址。
pub fn navigate_active(label: &str, url: &str) -> Result<(), String> {
    let parsed = Url::parse(url).map_err(|e| format!("网址格式不正确: {e}"))?;
    // 死锁修复（2026-11-24）：navigate/eval/reload/set_zoom/set_position/hide/close 这类
    // 调用会同步派发到主线程并阻塞等结果；主线程的页面回调此时可能正等着拿
    // BROWSERS 锁 → 两边互等，整窗白屏卡死。铁律：持锁期间绝不碰 webview，
    // 锁内只把句柄/数据拿出来，动作全部放到锁外执行。
    let webview = with_state(label, |state| {
        state
            .tabs
            .iter()
            .find(|tab| tab.id == state.active)
            .map(|tab| tab.webview.clone())
    })
    .ok_or_else(|| "浏览器不存在".to_string())?
    .ok_or_else(|| "浏览器没有激活标签".to_string())?;
    webview
        .navigate(parsed)
        .map_err(|e| format!("导航失败: {e}"))
}

/// 后退/前进/刷新。
///
/// 刷新（2026-11-23 修）：原来走 `eval("location.reload()")`，页面正在导航/加载时
/// eval 会被丢弃，且失败只写日志、前端没有任何提示，表现就是「点了没反应」。
/// 改用 Webview 原生 `reload()`， Tauri 2 的 Webview 本身就支持；
/// 若是空白页（无 URL）则退回导航到主页，保证一定有可见反馈。
pub fn history_action(label: &str, action: &str) -> Result<(), String> {
    enum Plan {
        Eval(&'static str),
        Navigate(Url),
        Reload,
    }
    // 死锁修复（2026-11-24）：navigate/eval/reload/set_zoom/set_position/hide/close 这类
    // 调用会同步派发到主线程并阻塞等结果；主线程的页面回调此时可能正等着拿
    // BROWSERS 锁 → 两边互等，整窗白屏卡死。铁律：持锁期间绝不碰 webview，
    // 锁内只把句柄/数据拿出来，动作全部放到锁外执行。
    let (webview, plan) = with_state(label, |state| {
        let tab = state
            .tabs
            .iter()
            .find(|tab| tab.id == state.active)
            .ok_or("浏览器没有激活标签")?;
        let plan = match action {
            "back" => Plan::Eval(
                "(function(){ if (history.length > 1) { history.back(); return 'ok'; } return 'edge-back'; })()",
            ),
            "forward" => Plan::Eval(
                "(function(){ if (history.length > 1) { history.forward(); return 'ok'; } return 'edge-fwd'; })()",
            ),
            "reload" => {
                if tab.url.trim().is_empty() || tab.url == "about:blank" {
                    // home 是 Url 类型：to_string() 后再判断，别当 String trim。
                    let home_str = state.opts.home.to_string();
                    let target = if home_str.trim().is_empty() || home_str == "about:blank" {
                        "https://e-hentai.org/"
                    } else {
                        home_str.as_str()
                    };
                    Plan::Navigate(Url::parse(target).map_err(|e| format!("主页地址无效: {e}"))?)
                } else {
                    // 原生 reload：不受页面导航状态/CSP 影响，失败能拿到 Err。
                    Plan::Reload
                }
            }
            _ => return Err("未知的历史动作".to_string()),
        };
        Ok((tab.webview.clone(), plan))
    })
    .ok_or_else(|| "浏览器不存在".to_string())??;
    match plan {
        Plan::Eval(script) => {
            // 用 eval_json 而不是 eval：要拿到「有没有历史」的结论。
            // 以前直接 history.back()，在第一条记录上点后退什么都不会发生，
            // 用户只看到「按钮没反应」，完全不知道是没有上一页（管理员反馈）。
            let outcome = eval_json(&webview, script, Duration::from_millis(900)).unwrap_or_default();
            if outcome.contains("edge") {
                if let Some(toolbar) = toolbar_of(label) {
                    let message = if outcome.contains("fwd") { "前进" } else { "后退" };
                    let _ = toolbar.eval(&format!(
                        "window.__xkToast && window.__xkToast({});",
                        serde_json::to_string(&format!("没有可{message}的页面了"))
                            .unwrap_or_else(|_| "\"没有更多历史了\"".to_string())
                    ));
                }
            }
            Ok(())
        }
        Plan::Navigate(url) => webview
            .navigate(url)
            .map_err(|e| format!("执行失败: {e}")),
        Plan::Reload => webview.reload().map_err(|e| format!("执行失败: {e}")),
    }
}

/// 新建标签（弹窗接管与工具栏「+」共用）。返回标签 id。
pub fn new_tab(app: &AppHandle, label: &str, url: &str, activate: bool) -> Result<String, String> {
    new_tab_with(app, label, url, activate, false, false)
}

/// `internal=true` 供隐藏登录态保活标签使用：跳过「内嵌模式转宿主开前台标签」
/// 的分支，直接在当前引擎里开后台 webview。
/// `keep_alive=true` 在注册 TabRecord 的**同一刻**打上标记——保活标签自己的
/// 页面加载回调也会触发 ensure_login_keepalive，事后补标记有竞态窗口，
/// 会多建一个重复的隐藏标签（1.3.0 实测回归，1.3.1 修）。
fn new_tab_with(
    app: &AppHandle,
    label: &str,
    url: &str,
    activate: bool,
    internal: bool,
    keep_alive: bool,
) -> Result<String, String> {
    let parsed = Url::parse(url).map_err(|e| format!("网址格式不正确: {e}"))?;

    // 内嵌模式（工作台里的网页标签）：引擎内部再加 webview 只会叠在**同一个
    // 占位矩形**上——外壳标签条根本看不见它，表现就是「在新标签打开」变成
    // 源标签直接跳转、后退失效（管理员 2026-11-27）。改成通知主窗前端开一个
    // 真正的网页标签（huaxia://open-url-tab → WorkspaceTabs.openUrlTab），
    // 每个网页标签有自己独立的引擎与历史栈，后退/前进天然可用。
    let embedded = with_state(label, |state| state.embedded).unwrap_or(false);
    if embedded && !internal {
        use tauri::Emitter;
        // about:blank / 画匣新页 → 通知外壳开它自己的「新页」标签。
        // 以前发 about:blank 被外壳的 http(s) 白名单丢弃 = Ctrl+T 呼不出新签
        //（管理员 2026-11-28）；b 站 window.open 空白页再跳转的同款也死在这。
        let payload = if parsed.scheme() == "about" || url.starts_with("huaxia:") {
            "huaxia:newtab"
        } else {
            url
        };
        let _ = app.emit("huaxia://open-url-tab", payload);
        return Ok(String::new());
    }

    let tab_id = format!("{label}-tab-{}", uuid::Uuid::new_v4().simple());
    let (tx, rx) = mpsc::channel::<Result<(), String>>();
    let app_for_tab = app.clone();
    let label_for_tab = label.to_string();
    let tab_id_for_thread = tab_id.clone();
    let url_for_thread = parsed.clone();
    let activate_for_thread = activate;
    let keep_alive_for_thread = keep_alive;

    // add_child 不能在同步命令/事件回调里跑（tauri 明说会死锁），线程 + channel。
    std::thread::spawn(move || {
        let run = || -> Result<(), String> {
            let (window, extra_init, store, embed_rect) = with_state(&label_for_tab, |state| {
                (
                    state.window.clone(),
                    state.opts.extra_init_scripts.clone(),
                    state.opts.userscript_store.clone(),
                    state.embed_rect,
                )
            })
            .ok_or("浏览器不存在")?;

            let scale = window.scale_factor().unwrap_or(1.0);
            let inner = window.inner_size().unwrap_or_default();
            // 内置模式用占位矩形摆新标签；没有才退回整窗尺寸。
            let (origin_x, origin_y, width, height) = match embed_rect {
                Some((x, y, w, h)) => (x, y, w, h),
                None => (
                    0.0,
                    0.0,
                    inner.width as f64 / scale,
                    inner.height as f64 / scale,
                ),
            };

            let mut tab_builder = WebviewBuilder::new(
                tab_id_for_thread.clone(),
                WebviewUrl::External(url_for_thread.clone()),
            )
            .auto_resize()
            // 深色底：页面没画完的第一帧不再白闪（管理员 2026-11-27「开新网址白屏」）。
            .background_color(tauri::window::Color(0x14, 0x15, 0x1a, 0xff));
            tab_builder = attach_tab_hooks(tab_builder, &app_for_tab, &label_for_tab, &tab_id_for_thread);
            if let Some(store) = store.as_ref() {
                tab_builder = attach_userscripts(tab_builder, store, &label_for_tab);
            }
            for script in &extra_init {
                tab_builder = tab_builder.initialization_script(script.clone());
            }
            crumb(format!("新标签建 webview {url_for_thread}"));
            let webview = window
                .add_child(
                    tab_builder,
                    LogicalPosition::new(origin_x, origin_y + TOOLBAR_HEIGHT),
                    LogicalSize::new(width, height - TOOLBAR_HEIGHT),
                )
                .map_err(|error| format!("创建标签失败：{error}"))?;
            crumb("新标签 webview 就绪");
            // 1.3.2：保活标签永远隐藏、用户永不在上面按键，跳过加速键双保险与
            // UA 刷新（每次建标签会起 2 个重试线程 + 多次主线程派发）。
            if !keep_alive_for_thread {
                #[cfg(windows)]
                harden_webview_keys(&webview, &label_for_tab);
                spawn_user_agent_refresh(webview.clone());
            }

            let tab_url = url_for_thread.to_string();
    // 死锁修复（2026-11-24）：navigate/eval/reload/set_zoom/set_position/hide/close 这类
    // 调用会同步派发到主线程并阻塞等结果；主线程的页面回调此时可能正等着拿
    // BROWSERS 锁 → 两边互等，整窗白屏卡死。铁律：持锁期间绝不碰 webview，
    // 锁内只把句柄/数据拿出来，动作全部放到锁外执行。
            let (to_hide, hide_self): (Vec<_>, Option<_>) = with_state(&label_for_tab, |state| {
                let record = TabRecord {
                    id: tab_id_for_thread.clone(),
                    webview,
                    url: tab_url,
                    title: String::new(),
                    zoom: 1.0,
                    loading: false,
                    icon: None,
                    keep_alive: keep_alive_for_thread,
                    suspended: false,
                };
                if activate_for_thread {
                    let olds: Vec<_> = state.tabs.iter().map(|tab| tab.webview.clone()).collect();
                    state.tabs.push(record);
                    state.active = tab_id_for_thread.clone();
                    (olds, None)
                } else {
                    // 后台标签：先藏起来，激活的还是原来的
                    let own = record.webview.clone();
                    state.tabs.push(record);
                    (Vec::new(), Some(own))
                }
            })
            .ok_or("浏览器不存在")?;
            for old in to_hide {
                let _ = old.hide();
            }
            if let Some(own) = hide_self {
                let _ = own.hide();
            }
            // 新标签同样按当前设置初始化快捷键开关。
            if let Some(tab) = with_state(&label_for_tab, |state| {
                state
                    .tabs
                    .iter()
                    .find(|tab| tab.id == tab_id_for_thread)
                    .map(|tab| tab.webview.clone())
            })
            .flatten()
            {
                sync_shortcuts_flag(&label_for_tab, &tab);
            }
            push_state(&label_for_tab);
            Ok(())
        };
        let _ = tx.send(run());
    });
    match rx.recv_timeout(WINDOW_TIMEOUT) {
        Ok(result) => result?,
        Err(_) => return Err("创建标签超时（30 秒）".to_string()),
    }
    if activate {
        let _ = focus_tab_webview(&tab_id);
    }
    Ok(tab_id)
}

/// 1.3.0 隐藏登录态保活：访问的站点在白名单里时，若还没有保活标签，就开一个
/// 永远隐藏的该站首页标签。会话 cookie 留在 WebView2 内存里，新标签/下载请求
/// 能直接复用；网络频繁掉线时不必反复登录。默认只开 18comic，可在 ⚙ 设置改。
/// 只在页面加载完成回调里调用（幂等），不阻塞用户操作。
pub fn ensure_login_keepalive(app: &AppHandle, label: &str, url: &str) {
    // 1.3.2：延后 3 秒再建——新标签首次加载时最吃 CPU，保活标签不该在这时候
    // 再抢一次 WebView2 创建；用户很快就切走的页面也不会白建一个隐藏标签。
    std::thread::sleep(Duration::from_secs(3));
    let settings = load_settings_with_fallback(None);
    if !settings.login_keepalive {
        return;
    }
    let Ok(parsed) = Url::parse(url) else {
        return;
    };
    let Some(host) = parsed.host_str() else {
        return;
    };
    let host = host.trim_start_matches("www.").to_lowercase();
    let matched = settings.login_keepalive_hosts.iter().any(|item| {
        let item = item.trim().trim_start_matches("www.").to_lowercase();
        !item.is_empty() && (host == item || host.ends_with(&format!(".{item}")))
    });
    if !matched {
        return;
    }

    let mut owner = match KEEPALIVE_OWNER.lock() {
        Ok(guard) => guard,
        Err(error) => error.into_inner(),
    };
    if let Some(owner_label) = owner.clone() {
        let alive = with_state(&owner_label, |state| {
            state.tabs.iter().any(|tab| tab.keep_alive)
        })
        .unwrap_or(false);
        if alive {
            return;
        }
        *owner = None;
    }
    if with_state(label, |state| state.tabs.iter().any(|tab| tab.keep_alive)).unwrap_or(false) {
        return;
    }
    *owner = Some(label.to_string());
    drop(owner);

    let keep_url = format!("https://{host}/");
    match new_tab_with(app, label, &keep_url, false, true, true) {
        Ok(tab_id) => {
            // keep_alive 标记已在 new_tab_with 注册 TabRecord 时打上（无竞态窗口）。
            log_for(label, &format!("隐藏登录态标签已建立：{host}"));
            // 1.3.2：加载完先挂起，别让保活页在后台常驻跑 JS/动画。
            let label_for_suspend = label.to_string();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(12));
                let view = with_state(&label_for_suspend, |state| {
                    state
                        .tabs
                        .iter_mut()
                        .find(|tab| tab.id == tab_id && tab.keep_alive && !tab.suspended)
                        .map(|tab| {
                            tab.suspended = true;
                            tab.webview.clone()
                        })
                })
                .flatten();
                if let Some(view) = view {
                    set_tab_suspended(&view, true);
                    log_for(&label_for_suspend, "隐藏登录态标签已挂起");
                }
            });
        }
        Err(error) => {
            if let Ok(mut guard) = KEEPALIVE_OWNER.lock() {
                if guard.as_deref() == Some(label) {
                    *guard = None;
                }
            }
            log_for(label, &format!("隐藏登录态标签建立失败：{error}"));
        }
    }
}

/// 关掉全部隐藏登录态标签（⚙ 设置关闭/改站点名单时调用）。
/// 只关 webview，不动 Cookie 快照文件——下次开启直接复用站点登录态。
pub fn remove_login_keepalive() -> usize {
    let targets: Vec<(String, Webview)> = {
        let guard = match BROWSERS.lock() {
            Ok(guard) => guard,
            Err(error) => error.into_inner(),
        };
        guard
            .iter()
            .flat_map(|(label, state)| {
                state
                    .tabs
                    .iter()
                    .filter(|tab| tab.keep_alive)
                    .map(move |tab| (label.clone(), tab.webview.clone()))
            })
            .collect()
    };
    for (_, webview) in &targets {
        let _ = webview.close();
    }
    if !targets.is_empty() {
        {
            let mut guard = match BROWSERS.lock() {
                Ok(guard) => guard,
                Err(error) => error.into_inner(),
            };
            for state in guard.values_mut() {
                state.tabs.retain(|tab| !tab.keep_alive);
            }
        }
        // 锁序统一：ensure 先 KEEPALIVE_OWNER 再 BROWSERS；这里绝不能持着
        // BROWSERS 再去拿 KEEPALIVE_OWNER（1.3.0 的 AB-BA 死锁隐患，1.3.1 修）。
        if let Ok(mut owner) = KEEPALIVE_OWNER.lock() {
            *owner = None;
        }
    }
    targets.len()
}

/// 切换标签：全部隐藏后显示目标（隐藏的标签保持进程与状态存活）。
/// 打开 ⚙ 设置浮层（一条铺满窗口的 webview，页面自己画遮罩 + 居中卡片）。
///
/// 为什么不塞进工具栏 webview：工具栏只有 38px 高，任何弹层都会被裁掉。
/// 为什么不用新开原生窗口：设置是「当前这个浏览器」的上下文，浮层更贴，
/// 也不会多一个任务栏图标。webview 在内容标签之后创建，天然在最上层。
pub fn open_settings_window(app: &AppHandle, label: &str) -> Result<(), String> {
    // 已开着就聚焦（连点 ⚙ 不该开两个）。
    if let Some(view) = with_state(label, |state| state.settings_view.clone()).flatten() {
        let _ = view.show();
        let _ = view.set_focus();
        return Ok(());
    }
    let (tx, rx) = mpsc::channel::<Result<(), String>>();
    let app_for_view = app.clone();
    let label_for_view = label.to_string();
    std::thread::spawn(move || {
        let run = || -> Result<(), String> {
            let (window, settings) = with_state(&label_for_view, |state| {
                (state.window.clone(), state.settings.clone())
            })
            .ok_or("浏览器不存在")?;
            let view_label = format!("{label_for_view}-settings");
            // 同 label 的残留（上次异常关闭）先清掉，否则 add_child 报重复。
            if let Some(old) = with_state(&label_for_view, |state| state.settings_view.clone()).flatten() {
                let _ = old.close();
                with_state(&label_for_view, |state| state.settings_view = None);
            }
            let scale = window.scale_factor().unwrap_or(1.0);
            let inner = window.inner_size().unwrap_or_default();
            let width = inner.width as f64 / scale;
            let height = inner.height as f64 / scale;
            // 悬浮窗：webview 缩到卡片大小、居中，不再铺满整窗（管理员 2026-11-28：
            // 遮罩去掉后铺满窗的透明 webview 会露出 webview 自带的白色底）。
            // 卡片尺寸与 browser-settings.html 里的内容匹配，留边不贴死窗口边缘。
            let card_w = (width - 24.0).clamp(360.0, 540.0);
            let card_h = (height - 24.0).clamp(420.0, 640.0);
            let origin_x = ((width - card_w) / 2.0).max(0.0);
            let origin_y = ((height - card_h) / 2.0).max(0.0);
            // 当前设置走 initialization_script 注入：add_child 返回后立刻 eval
            // 会打在 about:blank 上，页面一导航上下文就重置、值全丢。
            let payload = serde_json::to_string(&settings).unwrap_or_else(|_| "{}".to_string());
            let builder = WebviewBuilder::new(
                view_label,
                WebviewUrl::App("browser-settings.html".into()),
            )
            .background_color(tauri::window::Color(0x17, 0x1a, 0x21, 0xff))
            .initialization_script(&format!("window.__xkSettings = {payload};"))
            .initialization_script(format!(
                "window.__xkTheme = {};",
                serde_json::to_string(&settings.theme_accent)
                    .unwrap_or_else(|_| "\"#e8a35c\"".to_string())
            ));
            let view = window
                .add_child(
                    builder,
                    LogicalPosition::new(origin_x, origin_y),
                    LogicalSize::new(card_w, card_h),
                )
                .map_err(|error| format!("打开设置面板失败：{error}"))?;
            let _ = view.set_focus();
            with_state(&label_for_view, |state| state.settings_view = Some(view.clone()));
            // 设置浮层同样是引擎 webview：Ctrl+,（开关浮层）走原生拦截器。
            #[cfg(windows)]
            harden_webview_keys(&view, &label_for_view);
            start_settings_poller(&label_for_view, &app_for_view);
            Ok(())
        };
        let _ = tx.send(run());
    });
    match rx.recv_timeout(WINDOW_TIMEOUT) {
        Ok(result) => result,
        Err(_) => Err("打开设置面板超时".to_string()),
    }
}

/// 关掉设置浮层（页面点「取消」/点遮罩/保存完成后都走这里）。
pub fn close_settings_window(label: &str) -> Result<(), String> {
    let view = with_state(label, |state| state.settings_view.take()).flatten();
    if let Some(view) = view {
        let _ = view.close();
    }
    Ok(())
}

/// 设置浮层的请求轮询：保存 / 取消都从这里进来。
///
/// 单独一条线程而不是塞进工具栏轮询：设置页可以一直开着，工具栏轮询
/// 每 200ms 多 eval 一次会白烧；关掉浮层后这条线程自然退出。
fn start_settings_poller(label: &str, app: &AppHandle) {
    let label = label.to_string();
    let app = app.clone();
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_millis(150));
            let Some(view) = with_state(&label, |state| state.settings_view.clone()).flatten()
            else {
                return;
            };
            let raw = match eval_json(
                &view,
                "JSON.stringify((function(){var q = window.__xkReqQ || []; window.__xkReqQ = []; return q;})())",
                Duration::from_secs(1),
            ) {
                Ok(raw) if !raw.trim().is_empty() && raw != "[]" => raw,
                // 读不到多半是页面已关/正在关，退出线程；关闭动作会把状态清掉。
                _ => {
                    if with_state(&label, |state| state.settings_view.is_none()).unwrap_or(true) {
                        return;
                    }
                    continue;
                }
            };
            let reqs: Vec<serde_json::Value> = serde_json::from_str(&raw).unwrap_or_default();
            for req in reqs {
                let action = req
                    .get("action")
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
                    .to_string();
                let arg = req
                    .get("url")
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
                    .to_string();
                match action.as_str() {
                    "closeSettings" => {
                        let _ = close_settings_window(&label);
                        return;
                    }
                    _ => {
                        // config 复用工具栏那套：写运行态 + 落盘 + 同步快捷键开关。
                        if let Err(error) =
                            handle_toolbar_action(&app, &label, &view, &req, &action, &arg)
                        {
                            let _ = view.eval(&format!(
                                "window.__xkSetError && window.__xkSetError({});",
                                serde_json::to_string(&error)
                                    .unwrap_or_else(|_| "\"保存失败\"".to_string())
                            ));
                        } else if action == "config" {
                            let _ = view.eval("window.__xkSetSaved && window.__xkSetSaved();");
                        }
                    }
                }
            }
        }
    });
}

/// 1.3.0 后台休眠：给页面一次「进入/离开后台」的信号。页面侧 CONTENT_IDLE_SCRIPT
/// 会暂停视频/动画并让站点自己的 visibilitychange 处理逻辑停下来；切回来再恢复。
/// 1.3.2：再叠一层 WebView2 官方 `TrySuspend/Resume`——真正把渲染进程挂起、
/// 释放 CPU/内存。开十几个标签时的卡顿主要靠这一层压下去。
fn set_tab_suspended(webview: &Webview, suspend: bool) {
    let script = if suspend {
        "window.__hxSuspend && window.__hxSuspend();"
    } else {
        "window.__hxResume && window.__hxResume();"
    };
    let _ = webview.eval(script);
    set_core_suspended(webview, suspend);
}

/// WebView2 核心挂起（只在 Windows）。失败静默：老 runtime 不支持时退回
/// 1.3.0 的页面级休眠，不影响功能。
#[cfg(windows)]
fn set_core_suspended(webview: &Webview, suspend: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller, ICoreWebView2_3,
    };
    use webview2_com::TrySuspendCompletedHandler;
    use windows_core::Interface;
    let view = webview.clone();
    // with_webview 内部派发主线程；不要在这里等待回调，避免加载期互相顶住。
    let _ = view.with_webview(move |platform| {
        let controller: ICoreWebView2Controller = platform.controller();
        let result = (|| -> windows_core::Result<()> {
            let core = unsafe { controller.CoreWebView2() }?;
            let core3 = core.cast::<ICoreWebView2_3>()?;
            if suspend {
                let handler = TrySuspendCompletedHandler::create(Box::new(|_hr, _ok| Ok(())));
                let _ = unsafe { core3.TrySuspend(&handler) };
            } else {
                let _ = unsafe { core3.Resume() };
            }
            Ok(())
        })();
        let _ = result;
    });
}

#[cfg(not(windows))]
fn set_core_suspended(_webview: &Webview, _suspend: bool) {}

pub fn switch_tab(label: &str, tab_id: &str) -> Result<(), String> {
    // 死锁修复（2026-11-24）：navigate/eval/reload/set_zoom/set_position/hide/close 这类
    // 调用会同步派发到主线程并阻塞等结果；主线程的页面回调此时可能正等着拿
    // BROWSERS 锁 → 两边互等，整窗白屏卡死。铁律：持锁期间绝不碰 webview，
    // 锁内只把句柄/数据拿出来，动作全部放到锁外执行。
    #[allow(clippy::type_complexity)]
    let ops: Vec<(Webview, bool, bool, bool, bool)> = with_state(label, |state| {
        state.active = tab_id.to_string();
        state
            .tabs
            .iter_mut()
            .map(|tab| {
                let target = tab.id == tab_id;
                let suspend = !target && !tab.keep_alive && !tab.suspended;
                let resume = target && tab.suspended;
                if suspend {
                    tab.suspended = true;
                }
                if resume {
                    tab.suspended = false;
                }
                (
                    tab.webview.clone(),
                    target,
                    suspend,
                    resume,
                    tab.keep_alive,
                )
            })
            .collect()
    })
    .ok_or_else(|| "浏览器不存在".to_string())?;
    for (webview, target, suspend, resume, keep_alive) in ops {
        if keep_alive {
            let _ = webview.hide();
            continue;
        }
        // 先 Resume 再 show：反过来会先闪一帧挂起态的空白。
        if resume {
            set_tab_suspended(&webview, false);
        }
        if target {
            let _ = webview.show();
            let _ = webview.set_focus();
        } else {
            let _ = webview.hide();
        }
        if suspend {
            set_tab_suspended(&webview, true);
        }
    }
    push_state(label);
    Ok(())
}

/// 关闭标签；最后一个标签关闭时整个浏览器窗口一起关。
pub fn close_tab(label: &str, tab_id: &str) -> Result<(), String> {
    enum Plan {
        Missing,
        Tabs {
            close: Webview,
            show: Option<Webview>,
        },
        Window { close: Webview },
    }
    // 死锁修复（2026-11-24）：navigate/eval/reload/set_zoom/set_position/hide/close 这类
    // 调用会同步派发到主线程并阻塞等结果；主线程的页面回调此时可能正等着拿
    // BROWSERS 锁 → 两边互等，整窗白屏卡死。铁律：持锁期间绝不碰 webview，
    // 锁内只把句柄/数据拿出来，动作全部放到锁外执行。
    let plan = with_state(label, |state| {
        let Some(index) = state.tabs.iter().position(|tab| tab.id == tab_id) else {
            return Plan::Missing;
        };
        let tab = state.tabs.remove(index);
        if state.tabs.is_empty() {
            return Plan::Window { close: tab.webview };
        }
        if state.active == tab_id {
            state.active = state
                .tabs
                .last()
                .map(|tab| tab.id.clone())
                .unwrap_or_default();
        }
        let show = state
            .tabs
            .iter()
            .find(|tab| tab.id == state.active)
            .map(|tab| tab.webview.clone());
        Plan::Tabs {
            close: tab.webview,
            show,
        }
    })
    .ok_or_else(|| "浏览器不存在".to_string())?;

    match plan {
        Plan::Missing => {}
        Plan::Window { close } => {
            let _ = close.close();
            close_browser(label)?;
        }
        Plan::Tabs { close, show } => {
            let _ = close.close();
            if let Some(webview) = show {
                let _ = webview.show();
            }
            push_state(label);
        }
    }
    Ok(())
}

/// 关闭整个浏览器窗口（状态在销毁事件里清理）。
pub fn close_browser(label: &str) -> Result<(), String> {
    // 内置模式：宿主是 main 窗，绝不能关窗——只拆 webview + 摘状态。
    if is_embedded(label) {
        return embed_close(label);
    }
    // 死锁修复（2026-11-24）：navigate/eval/reload/set_zoom/set_position/hide/close 这类
    // 调用会同步派发到主线程并阻塞等结果；主线程的页面回调此时可能正等着拿
    // BROWSERS 锁 → 两边互等，整窗白屏卡死。铁律：持锁期间绝不碰 webview，
    // 锁内只把句柄/数据拿出来，动作全部放到锁外执行。
    let window = with_state(label, |state| state.window.clone())
        .ok_or_else(|| "浏览器不存在".to_string())?;
    window
        .close()
        .map_err(|e| format!("关闭浏览器失败: {e}"))
}

/// 激活标签缩放（factor = 1.0 为 100%）。
pub fn set_zoom(label: &str, factor: f64) -> Result<(), String> {
    let factor = factor.clamp(0.25, 4.0);
    // 以前只调了 webview.set_zoom，忘了把值写回 TabRecord —— 重置 100% 后
    // 记录里还是旧缩放，再点一次 + 会从旧值上加（表现：缩放键越点越乱）。
    // 死锁修复（2026-11-24）：navigate/eval/reload/set_zoom/set_position/hide/close 这类
    // 调用会同步派发到主线程并阻塞等结果；主线程的页面回调此时可能正等着拿
    // BROWSERS 锁 → 两边互等，整窗白屏卡死。铁律：持锁期间绝不碰 webview，
    // 锁内只把句柄/数据拿出来，动作全部放到锁外执行。
    let (webview, record_err) = with_state(label, |state| {
        match state.tabs.iter_mut().find(|tab| tab.id == state.active) {
            Some(tab) => {
                tab.zoom = factor;
                (Some(tab.webview.clone()), None)
            }
            None => (None, Some("浏览器没有激活标签")),
        }
    })
    .ok_or_else(|| "浏览器不存在".to_string())?;
    let result = match webview {
        Some(webview) => webview
            .set_zoom(factor)
            .map_err(|e| format!("缩放失败: {e}")),
        None => Err(record_err.unwrap_or_default().to_string()),
    };
    if result.is_ok() {
        push_state(label);
    }
    result
}

fn focus_tab_webview(tab_id: &str) -> Result<(), String> {
    // 死锁修复（2026-11-24）：navigate/eval/reload/set_zoom/set_position/hide/close 这类
    // 调用会同步派发到主线程并阻塞等结果；主线程的页面回调此时可能正等着拿
    // BROWSERS 锁 → 两边互等，整窗白屏卡死。铁律：持锁期间绝不碰 webview，
    // 锁内只把句柄/数据拿出来，动作全部放到锁外执行。
    let guard = BROWSERS.lock().map_err(|_| "浏览器状态异常".to_string())?;
    let map = &*guard;
    let target = map.values().find_map(|state| {
        state
            .tabs
            .iter()
            .find(|tab| tab.id == tab_id)
            .map(|tab| tab.webview.clone())
    });
    drop(guard);
    match target {
        Some(webview) => webview
            .set_focus()
            .map_err(|e| format!("聚焦失败: {e}")),
        None => Ok(()),
    }
}

/// 给内容标签挂钩子：弹窗→开新标签、下载→自动入库（带标签）、导航→记 URL。
fn attach_tab_hooks(
    builder: tauri::WebviewBuilder<tauri::Wry>,
    app: &AppHandle,
    label: &str,
    tab_id: &str,
) -> tauri::WebviewBuilder<tauri::Wry> {
    let builder = attach_adblock(builder);
    // 1.3.0：元素屏蔽从 document-start 生效——以前在 on_page_load(Finished) 才
    // 注入 CSS，广告已经画出来又被藏掉，观感上等于没屏蔽。这里把现有的全部
    // 规则烘焙进 initialization_script；导航后的新规则仍由 on_page_load 补。
    let early_css = crate::blocked_elements::all_css(app);
    let builder = if early_css.is_empty() {
        builder
    } else {
        let css_json = serde_json::to_string(&early_css).unwrap_or_else(|_| "\"\"".to_string());
        builder.initialization_script(format!(
            "(function(){{var css={css_json};function inject(){{var root=document.documentElement||document.head;\
             if(!root){{setTimeout(inject,0);return;}}\
             var s=document.createElement('style');s.id='__xkBlockedEarly';s.textContent=css;root.appendChild(s);}}inject();}})();"
        ))
    };
    let label_for_new = label.to_string();
    let label_for_dl = label.to_string();
    let label_for_nav = label.to_string();
    let tab_id_for_nav = tab_id.to_string();
    let app_for_dl = AppHandle::clone(app);
    builder
        // Chromium 对「同一站点连续第二次自动下载」会弹权限框（"下载多个文件"），
        // 而且是个独立小窗，用户基本看不见 → 表现成「点了打包，库裡什么都没有」
        // （2026-11-24 实测复现：第一包进库、第二包被拦）。下载是我们自己在
        // on_download 里接管并入库的，允许即可；其它权限保持浏览器默认。
        .on_permission_request(|_webview, kind| {
            crumb(format!("权限请求 {kind:?}"));
            match kind {
                tauri::webview::PermissionKind::AutomaticDownloads => {
                    tauri::webview::PermissionResponse::Allow
                }
                _ => tauri::webview::PermissionResponse::Default,
            }
        })
        // 弹窗接管 v4（管理员 2026-11-28 拍板：**向 Edge 看齐**）：
        // - 一切新标签请求（target=_blank / window.open）→ **前台开新签**，不阻拦、
        //   不再区分跨源/同源、不再转后台——源标签原地不动，广告标签用户随手关；
        // - 只有**域名黑名单**（is_ad_navigation）才 Deny——广告拦截收口到
        //   网络层名单，不再对链接做任何脚本化的宽泛限制；
        // - 以前 v3 的「跨源转后台」把 bilibili 这类正常新签藏进后台，管理员
        //   以为「点了没反应」，整条特殊路径删除。
        .on_new_window(move |new_url, _features| {
            let target = new_url.to_string();
            if is_ad_navigation(&target) {
                crumb(format!("拦下广告弹窗 {target}"));
                toast_toolbar(&label_for_new, "已拦截广告弹窗", "bad");
                return NewWindowResponse::Deny;
            }
            crumb(format!("弹窗开新签 {target}"));
            queue_pending_tab(&label_for_new, &target, true);
            NewWindowResponse::Deny
        })
        // 顶层导航拦截：资源级拦截管不到主文档，广告页会整页接管当前标签。
        .on_navigation(|url| {
            let target = url.to_string();
            if is_ad_navigation(&target) {
                crumb(format!("拦下广告跳转 {target}"));
                return false;
            }
            true
        })
        // 页面加载完成：自动快照该站登录态；库里有快照但浏览器没有时回填一次。
        .on_page_load({
            let app_for_keepalive = app.clone();
            let label_for_keepalive = label.to_string();
            move |webview, payload| {
                if payload.event() == tauri::webview::PageLoadEvent::Finished {
                    notify_page_loaded(&webview, payload.url().as_str());
                    // 1.3.0：站点白名单命中时补一个隐藏保活标签（幂等）。
                    // 回调在主线程，建 webview 必须另起线程，否则死锁。
                    let app_for_thread = app_for_keepalive.clone();
                    let label_for_thread = label_for_keepalive.clone();
                    let url_for_thread = payload.url().to_string();
                    std::thread::spawn(move || {
                        ensure_login_keepalive(&app_for_thread, &label_for_thread, &url_for_thread);
                    });
                }
            }
        })
        .on_download({
            let label_for_download = label_for_dl.clone();
            let app_for_download = app_for_dl.clone();
            move |webview, event| {
                match event {
                    DownloadEvent::Requested { url, destination } => {
                        // 两条去向：
                        // - 压缩包（以及认不出扩展名的，可能是 blob 打包）→ 画匣缓存，
                        //   下完自动入库 + 挂标签（管理员 2026-11-24 要求）；
                        // - 图片/视频/文档（右键「打开原图并另存」走这条）→
                        //   用户的 `图片\画匣下载`。以前一律丢缓存再当图集导入，
                        //   结果是「入库失败：只支持 zip / cbz」的假报警（2026-11-24 修）。
                        //
                        // 文件名要留住 WebView2 给的 suggested name（来自页面的
                        // `<a download="标题.zip">`）：以前一律用 URL 末段推导，
                        // 织机打包走 blob: 下载，末段是随机 uuid、没有扩展名，
                        // 入库那一步直接被「不是 zip」拒掉。
                        let suggested = archive_name_from(destination);
                        let pictures = default_download_dir();
                        let to_pictures = suggested.is_none() && is_media_download(destination);                        let target_dir = if to_pictures {
                            Some(pictures.clone())
                        } else {
                            app_for_download
                                .path()
                                .app_cache_dir()
                                .map(|cache| cache.join("d2").join("downloads"))
                                .ok()
                        };
                        if let Some(dir) = target_dir {
                            let _ = std::fs::create_dir_all(&dir);
                            *destination = dir.join(safe_download_name(destination, &url));
                        }
                        log_for(
                            &label_for_download,
                            &format!("下载开始：{url} → {}", destination.display()),
                        );
                        // 只给压缩包抓元数据：图片另存不需要标签，也省一次 eval。
                        if !destination.starts_with(&pictures) {
                            let key = destination.to_string_lossy().to_string();
                            let view = webview.clone();
                            std::thread::spawn(move || {
                                if let Some(meta) = read_page_meta(&view) {
                                    if let Ok(mut map) = DOWNLOAD_META.lock() {
                                        // 清掉早就没下文的旧条目，别让表无限长。
                                        if map.len() > 24 {
                                            map.clear();
                                        }
                                        map.insert(key, meta);
                                    }
                                }
                            });
                        }
                    }
                    DownloadEvent::Finished { url, path, success } => {
                        log_for(
                            &label_for_download,
                            &format!(
                                "下载{}：{url} {}",
                                if success { "完成" } else { "失败" },
                                path.as_ref()
                                    .map(|p| format!("→ {}", p.display()))
                                    .unwrap_or_default()
                            ),
                        );
                        if success {
                            if let Some(file) = path {
                                if file.starts_with(default_download_dir()) {
                                    // 图片/视频另存：不导入，告诉用户去哪找。
                                    log_for(
                                        &label_for_download,
                                        &format!("已另存：{}", file.display()),
                                    );
                                    toast_toolbar(&label_for_download, "已另存到 图片\\画匣下载", "ok");
                                } else {
                                    let app_import = app_for_download.clone();
                                    let label_import = label_for_download.clone();
                                    let cached = file.clone();
                                    // 导入是阻塞的磁盘/数据库操作，别卡住 webview 线程。
                                    std::thread::spawn(move || {
                                        let meta = take_download_meta(&cached);
                                        // 1.4.0：浏览器下载这条路也带上来源。
                                        // 以前这里传 None，同一本从「加入下载」进来有源、
                                        // 从网页直接下载就没有，详情页点不回原页。
                                        let source = if meta.url.trim().is_empty() {
                                            None
                                        } else {
                                            Some(meta.url.as_str())
                                        };
                                        let outcome = crate::d2::import_downloaded_meta(
                                            &app_import,
                                            cached.clone(),
                                            &meta.title,
                                            &meta.tags,
                                            source,
                                        );
                                        match outcome {
                                            Ok(message) => {
                                                log_for(&label_import, &format!("自动入库：{message}"));
                                                toast_toolbar(&label_import, &format!("✅ 已入库：{message}（不用再下一次）"), "ok");
                                                // 导入是「复制临时文件再改名」，源文件还留在
                                                // d2/downloads 里。库在别的盘时这就是每本多一份
                                                // 副本（管理员库在 F:，缓存会在 C: 越堆越大）。
                                                // 入库成功就把缓存清掉；移动型导入时文件已不
                                                // 存在，remove 失败也无所谓。
                                                if let Ok(dir) = app_import.path().app_cache_dir() {
                                                    let downloads = dir.join("d2").join("downloads");
                                                    if cached.starts_with(downloads) {
                                                        let _ = std::fs::remove_file(&cached);
                                                    }
                                                }
                                            }
                                            Err(error) => {
                                                log_for(&label_import, &format!("自动入库失败：{error}"));
                                                toast_toolbar(
                                                    &label_import,
                                                    &format!("入库失败：{error}"),
                                                    "bad",
                                                );
                                            }
                                        }
                                    });
                                }
                            }
                        }
                    }
                    // DownloadEvent 标记 #[non_exhaustive]
                    _ => {}
                }
                true // 放行下载（目的地已改到画匣缓存）
            }
        })
        .on_navigation({
            let label_for_navigation = label_for_nav.clone();
            let tab_id_for_navigation = tab_id_for_nav.clone();
            let app_for_history = app.clone();
            move |url| {
                crumb(format!("导航 {url}"));
                // 浏览历史：异步落库，别在主线程抢锁。
                crate::record_browser_history_async(&app_for_history, url.to_string());
                note_tab_url(&label_for_navigation, &tab_id_for_navigation, &url.to_string());
                // 导航一发生就先进「加载中」，工具栏刷新键立刻变成停止键。
                note_tab_loading(&label_for_navigation, &tab_id_for_navigation, true);
                true
            }
        })
        // 页面标题（之前没接，标签芯片只能显示 URL）。
        .on_document_title_changed({
            let label_for_title = label_for_nav.clone();
            let tab_id_for_title = tab_id_for_nav.clone();
            move |_webview, title| {
                note_tab_title(&label_for_title, &tab_id_for_title, &title);
            }
        })
        // 加载完成（含失败）：把「加载中」清掉，进度指示收尾。
        .on_page_load({
            let label_for_load = label_for_nav.clone();
            let tab_id_for_load = tab_id_for_nav.clone();
            let app_for_block = app.clone();
            move |webview, payload| {
                crumb(format!("加载事件 {:?}", payload.event()));
                let loading = payload.event() == tauri::webview::PageLoadEvent::Started;
                note_tab_loading(&label_for_load, &tab_id_for_load, loading);
                // 只在「加载完成」后写快捷键开关：新文档上下文此时才稳定，
                // 写入的 __xkShortcuts 不会被随后的导航重置掉。
                if !loading {
                    sync_shortcuts_flag(&label_for_load, &webview);
                    // 注入该站点已屏蔽的元素规则（元素选择器选中的，display:none）。
                    if let Ok(url) = webview.url() {
                        if let Some(host) = url.host_str() {
                            let css = crate::blocked_elements::css_for(&app_for_block, host);
                            if !css.is_empty() {
                                let script = format!(
                                    "(function(){{var s=document.getElementById('__xkBlocked');\
                                     if(!s){{s=document.createElement('style');s.id='__xkBlocked';\
                                     (document.head||document.documentElement).appendChild(s);}}\
                                     s.textContent={};}})();",
                                    serde_json::to_string(&css).unwrap_or_else(|_| "\"\"".to_string())
                                );
                                let _ = webview.eval(&script);
                            }
                        }
                    }
                }
            }
        })
        .initialization_script(CONTENT_SHORTCUTS_SCRIPT)
        // 1.3.0：后台休眠信号（切走标签/宿主隐藏时由 Rust 调 __hxSuspend）。
        .initialization_script(CONTENT_IDLE_SCRIPT)
        // 元素选择器（恒注入，Alt+E 等依赖 __hxPickerApi）。
        .initialization_script(CONTENT_PICKER_SCRIPT)
        // 登录框自动填充：探测到密码框就问账号簿要凭据（账号簿里没这站就什么都不做）。
        .initialization_script(AUTOFILL_SCRIPT)
        // 右键菜单（引擎级）：页面 preventDefault 掉 WebView2 原生菜单后，
        // 由本脚本画匣系自己的菜单。
        .initialization_script(CONTEXT_MENU_SCRIPT)
        // 18comic 登录桥：网页 reCAPTCHA 在墙内加载不出来导致登录键无响应，
        // 拦下点击交给引擎走 jm API 登录。
        .initialization_script(JM_LOGIN_HOOK)
}

/// 下载瞬间抓到的作品页元数据（标题 + tag 分组）。
///
/// 只从页面拿，不经网络：`__d2Meta()` 是宿主注入的站点解析器（e-hentai /
/// nhentai / 18comic / wnacg 各一套），拿不到就返回 None，导入退化为普通入库。
#[derive(Clone, Debug, Default, serde::Deserialize)]
struct PageMeta {
    #[serde(default)]
    title: String,
    #[serde(default)]
    tags: HashMap<String, Vec<String>>,
    /// 作品页地址（1.4.0）。浏览器下载这条路以前只带标题和标签，
    /// 来源链接是空的——同一本从「加入下载」进来有源、从网页直接下载就没有，
    /// 详情页点不回原页。这里把 location.href 一起带出来，两条路对齐。
    #[serde(default)]
    url: String,
}

impl PageMeta {
    fn is_empty(&self) -> bool {
        self.title.trim().is_empty() && self.tags.is_empty() && self.url.trim().is_empty()
    }
}

/// 下载目标路径 → 元数据。下载开始与结束是两条 WebView2 事件，中间隔着整个
/// 传输过程，只能借这张表接力。
static DOWNLOAD_META: std::sync::LazyLock<Mutex<HashMap<String, PageMeta>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// 图片/视频/文档类下载（右键「打开原图并另存」、页面直链下载走这条）。
///
/// 这类文件不该进图集库，也不该报「只支持 zip / cbz」——落到
/// `图片\画匣下载` 就好。
fn is_media_download(destination: &std::path::Path) -> bool {
    let ext = destination
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "jpg"
            | "jpeg"
            | "png"
            | "gif"
            | "webp"
            | "avif"
            | "bmp"
            | "svg"
            | "mp4"
            | "webm"
            | "mkv"
            | "mp3"
            | "m4a"
            | "wav"
            | "pdf"
            | "txt"
            | "csv"
            | "json"
            | "html"
            | "htm"
    )
}

/// 非图集下载的落点：`%USERPROFILE%\Pictures\画匣下载`（与 gallery_dl 一致）。
fn default_download_dir() -> std::path::PathBuf {
    match std::env::var("USERPROFILE") {
        Ok(profile) => std::path::PathBuf::from(profile)
            .join("Pictures")
            .join("画匣下载"),
        Err(_) => std::env::temp_dir().join("画匣下载"),
    }
}

/// WebView2 给的「建议文件名」→ 可落地的压缩包名。
///
/// 页面 `<a download="…">` 里的名字常常带 Windows 非法字符（e-hentai 标题里
/// 的 `?` `:` `|` 很常见），直接塞进 `SetResultFilePath` 会让下载直接失败，
/// 所以统一过一遍 d2 的文件名清洗，只保留压缩包类扩展名。
fn archive_name_from(destination: &std::path::Path) -> Option<String> {
    let name = destination.file_name()?.to_string_lossy().to_string();
    let path = std::path::Path::new(&name);
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(ext.as_str(), "zip" | "cbz" | "rar" | "7z") {
        return None;
    }
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("下载");
    let cleaned = crate::d2::sanitize_file_name(stem);
    Some(format!("{cleaned}.{ext}"))
}

/// 最终落盘文件名：优先保留页面给的名字（只清非法字符），实在没有才用 URL 推导。
///
/// 图片另存以前走到 `download_file_name(url)`：blob URL 末段是 uuid、没有扩展名，
/// 存出来叫 `download.bin`，用户双击都打不开（2026-11-24 修）。
fn safe_download_name(destination: &std::path::Path, url: &Url) -> String {
    if let Some(name) = archive_name_from(destination) {
        return name;
    }
    if let Some(name) = destination.file_name().map(|name| name.to_string_lossy().to_string()) {
        let path = std::path::Path::new(&name);
        let stem = path.file_stem().and_then(|value| value.to_str()).unwrap_or("");
        let ext = path.extension().and_then(|value| value.to_str()).unwrap_or("");
        if !stem.is_empty() && !ext.is_empty() {
            let cleaned = crate::d2::sanitize_file_name(stem);
            return format!("{cleaned}.{ext}");
        }
    }
    download_file_name(url)
}

/// 读当前页面的作品元数据（最多等 3 秒，页面忙也不拖死下载）。
fn read_page_meta(webview: &Webview) -> Option<PageMeta> {
    let raw = eval_json(
        webview,
        "JSON.stringify((function(){ \
           try { \
             var href = location.href || ''; \
             if (typeof window.__d2Meta === 'function') { var m = window.__d2Meta(); \
               if (m && (m.title || (m.tags && Object.keys(m.tags).length))) { m.url = m.url || href; return m; } } \
             return { title: document.title || '', tags: {}, url: href }; \
           } catch (e) { return { title: '', tags: {}, url: '', error: String(e) }; } \
         })())",
        Duration::from_secs(3),
    )
    .ok()?;
    if raw.trim().is_empty() {
        return None;
    }
    let meta: PageMeta = serde_json::from_str(&raw).ok()?;
    if meta.is_empty() {
        None
    } else {
        Some(meta)
    }
}

/// 取（并移除）某次下载的元数据。下载可能比抓取快，所以给一小段等待窗口；
/// 路径分隔符/规范化的细微差异按文件名再兜一层。
fn take_download_meta(path: &std::path::Path) -> PageMeta {
    let key = path.to_string_lossy().to_string();
    let name = path
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    for _ in 0..25 {
        if let Ok(mut map) = DOWNLOAD_META.lock() {
            if let Some(meta) = map.remove(&key) {
                return meta;
            }
            if !name.is_empty() {
                let matched = map
                    .keys()
                    .find(|candidate| candidate.ends_with(&name))
                    .cloned();
                if let Some(found) = matched {
                    if let Some(meta) = map.remove(&found) {
                        return meta;
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    PageMeta::default()
}

/// 往工具栏弹一句提示（kind: ok / bad）。工具栏是唯一始终可见的窗格。
fn toast_toolbar(label: &str, text: &str, kind: &str) {
    let Some(toolbar) = toolbar_of(label) else {
        return;
    };
    let message = serde_json::to_string(text).unwrap_or_else(|_| "\"完成\"".to_string());
    let kind = serde_json::to_string(kind).unwrap_or_else(|_| "\"bad\"".to_string());
    let _ = toolbar.eval(&format!(
        "window.__xkToast && window.__xkToast({message}, {kind});"
    ));
}

/// 从下载 URL 提取安全文件名（去掉查询串与路径穿越字符）。
fn download_file_name(url: &Url) -> String {
    let raw = url
        .path_segments()
        .and_then(|segments| segments.filter(|part| !part.is_empty()).last())
        .unwrap_or("download.bin");
    let decoded = raw.replace("%20", " ");
    let cleaned: String = decoded
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | ' ') || !ch.is_ascii() {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() || !cleaned.contains('.') {
        format!("download-{}.bin", crate::fsutil::now_ms())
    } else {
        cleaned.to_string()
    }
}

/// 挂油猴加载器（含日志），返回追加后的 builder。
fn attach_userscripts(
    builder: tauri::WebviewBuilder<tauri::Wry>,
    store: &PathBuf,
    label: &str,
) -> tauri::WebviewBuilder<tauri::Wry> {
    let enabled: Vec<ScriptMeta> = userscripts::list_scripts(store)
        .into_iter()
        .filter(|meta| meta.enabled)
        .collect();
    if enabled.is_empty() {
        return builder;
    }
    let sources = enabled
        .iter()
        .filter_map(|meta| {
            let path = store.join(format!("{}.user.js", meta.id));
            std::fs::read_to_string(path).ok().map(|code| (meta.clone(), code))
        })
        .collect::<Vec<_>>();
    log_for(label, &format!("油猴：注入 {} 个脚本", sources.len()));
    builder.initialization_script(userscripts::loader_source(&sources))
}


/// 登录框自动填充脚本（引擎级，所有内容标签注入）。
///
/// 页面里发现密码框就通过 __xkReqQ 报一次 { action:"autofill", host }，引擎按 host
/// 从账号簿（DPAPI 密文）取一组账号密码，回调 window.__xkAutofill 填进表单。
/// 「只报一次 + 只填有账号的站」是关键：没保存过账号的站点完全不受影响。
/// 填值走原生 setter + input/change 事件，React/Vue 的受控输入框才认。
const AUTOFILL_SCRIPT: &str = r###"
(function () {
  if (window.__xkAutofillReady) return;
  window.__xkAutofillReady = true;

  window.__xkAutofill = function (user, pass) {
    var inputs = Array.prototype.slice.call(document.querySelectorAll('input'));
    var passEl = null, userEl = null;
    for (var i = 0; i < inputs.length; i++) {
      var el = inputs[i];
      var type = (el.type || 'text').toLowerCase();
      if (type === 'password' && !passEl) { passEl = el; continue; }
      if (!userEl && (type === 'text' || type === 'email' || type === 'tel')) {
        var hint = ((el.name || '') + ' ' + (el.id || '') + ' ' + (el.placeholder || '')).toLowerCase();
        if (/user|login|account|email|name|账号|用户名|邮箱/.test(hint)) userEl = el;
      }
    }
    if (!passEl) return false;
    if (!userEl) {
      var at = inputs.indexOf(passEl);
      for (var j = at - 1; j >= 0; j--) {
        var t = (inputs[j].type || 'text').toLowerCase();
        if (t === 'text' || t === 'email') { userEl = inputs[j]; break; }
      }
    }
    function fill(el, value) {
      if (!el || !value) return;
      var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      var setter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (setter && setter.set) setter.set.call(el, value); else el.value = value;
      try {
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (e) {}
    }
    fill(userEl, user);
    fill(passEl, pass);
    return true;
  };

  // 选择式填充（管理员 2026-11-27：不要自动填，提示供选择，选了才填）。
  window.__xkCredentialChip = function (user, pass) {
    try {
      var old = document.getElementById("__xkCredChip");
      if (old) old.remove();
      var chip = document.createElement("div");
      chip.id = "__xkCredChip";
      chip.setAttribute("style",
        "position:fixed;right:18px;bottom:18px;z-index:2147483647;background:rgba(24,26,32,.96);" +
        "color:#dfe3ea;border:1px solid #3a3f4a;border-radius:10px;padding:10px 12px;" +
        "font:12.5px 'Segoe UI','Microsoft YaHei UI',sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.45);" +
        "display:flex;gap:8px;align-items:center;");
      var label = document.createElement("span");
      label.textContent = "🔒 使用保存的账密（" + user + "）？";
      var yes = document.createElement("button");
      yes.textContent = "填入";
      yes.setAttribute("style",
        "background:#e8a35c;color:#141519;border:none;border-radius:7px;padding:5px 14px;" +
        "cursor:pointer;font:12.5px inherit;");
      var no = document.createElement("button");
      no.textContent = "忽略";
      no.setAttribute("style",
        "background:transparent;color:#9aa0ad;border:1px solid #3a3f4a;border-radius:7px;" +
        "padding:5px 12px;cursor:pointer;font:12.5px inherit;");
      function close() { chip.remove(); }
      yes.addEventListener("click", function () {
        window.__xkAutofill(user, pass);
        close();
      });
      no.addEventListener("click", close);
      chip.appendChild(label);
      chip.appendChild(yes);
      chip.appendChild(no);
      document.body.appendChild(chip);
      // 30 秒没人理就收掉，别一直挂在页面上。
      setTimeout(function () { if (chip.isConnected) chip.remove(); }, 30000);
    } catch (e) {}
  };

  // 密码框是否「真的可见」：b 站这类站点把隐藏登录框常驻 DOM，只查存在
  // 会让提示在每一页都弹（管理员 2026-11-28：登录时要填账密的时候再弹出）。
  // rect 尺寸 + display/visibility/opacity 三重校验，凑不够就当没有。
  function passVisible(el) {
    if (!el) return false;
    try {
      var rect = el.getBoundingClientRect();
      if (rect.width < 6 || rect.height < 6) return false;
      var style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      if (parseFloat(style.opacity || '1') === 0) return false;
      return true;
    } catch (e) { return false; }
  }

  function probe() {
    if (window.__xkAutofillAsked) return;
    var pass = document.querySelector('input[type="password"]');
    if (!passVisible(pass)) return;
    window.__xkAutofillAsked = true;
    try {
      (window.__xkReqQ = window.__xkReqQ || []).push({
        action: 'autofill', host: location.hostname
      });
    } catch (e) {}
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', probe);
  else probe();
  // 动态渲染的登录框（SPA / 延迟弹窗）未必在 DOMContentLoaded 时就在，补两轮。
  setTimeout(probe, 1200);
  setTimeout(probe, 4000);
  document.addEventListener('focusin', function (e) {
    if (e.target && e.target.tagName === 'INPUT' && e.target.type === 'password') probe();
  }, true);
})();
"###;

/// 内容页快捷键脚本（引擎级，所有内容标签注入）。
/// 元素选择器（圆点 + __hxPickerApi）：引擎恒注入，不依赖「画匣盾」用户脚本
///（用户脚本可被停用/某页漏注入，导致 Alt+E 弹「没启用」——管理员 2026-11-28）。
/// 源码在 public/huaxia-picker.js，编译时内嵌。
const CONTENT_PICKER_SCRIPT: &str = include_str!("../../public/huaxia-picker.js");

///
/// 内嵌 WebView2 里，焦点在网页上时工具栏收不到键盘事件，所以快捷键必须
/// 在内容页捕获、写成 `__xkReqQ` 交给引擎执行。`window.__xkShortcuts` 是
/// 开关（设置面板可关，避免和站点自己的 Ctrl+W 之类冲突）。
/// 1.3.0 后台休眠：WebView2 的 hide() 只停绘制，页面 JS/定时器照跑。这个脚本
/// 在 document-start 注册一对钩子，切走标签时暂停媒体、把 visibilityState 报告成
/// hidden 并派发事件——站点（尤其漫画站的轮播/动画）据此自己停下来，切回来恢复。
/// 不碰 COM、不改 Cookie/登录态，风险可控。
const CONTENT_IDLE_SCRIPT: &str = r###"
(function () {
  if (window.__hxIdleScript) return;
  window.__hxIdleScript = true;
  function fire() {
    try { document.dispatchEvent(new Event("visibilitychange")); } catch (e) {}
  }
  window.__hxSuspend = function () {
    var media = document.querySelectorAll("video, audio");
    for (var i = 0; i < media.length; i++) {
      try { if (!media[i].paused) media[i].pause(); } catch (e) {}
    }
    try {
      Object.defineProperty(document, "visibilityState", {
        configurable: true, get: function () { return "hidden"; }
      });
    } catch (e) {}
    fire();
  };
  window.__hxResume = function () {
    try { delete document.visibilityState; } catch (e) {}
    fire();
  };
})();
"###;

const CONTENT_SHORTCUTS_SCRIPT: &str = r###"
(function () {
  if (window.__xkKeys) return;
  window.__xkKeys = true;
  // SPA 路由（pushState/replaceState）不会触发引擎的 on_navigation，
  // 地址栏会一直停在进入时的 URL（管理员 2026-11-26：拿不到画廊链接）。
  // hook history 把真实地址推给引擎。
  (function () {
    function report() {
      try {
        (window.__xkReqQ = window.__xkReqQ || []).push({
          action: "noteUrl",
          url: location.href,
        });
        // M6②：顺手上报 favicon（收藏时随条目落盘，书签栏/新页卡片展示用）。
        var iconLink = document.querySelector('link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]');
        var icon = iconLink && iconLink.href ? iconLink.href : null;
        (window.__xkReqQ = window.__xkReqQ || []).push({
          action: "noteIcon",
          url: location.href,
          icon: icon,
        });
      } catch (e) {}
    }
    try {
      var push = history.pushState;
      history.pushState = function () {
        var result = push.apply(this, arguments);
        report();
        return result;
      };
      var replace = history.replaceState;
      history.replaceState = function () {
        var result = replace.apply(this, arguments);
        report();
        return result;
      };
    } catch (e) {}
    window.addEventListener("popstate", report);
    window.addEventListener("hashchange", report);
  })();
  // 默认开；引擎在每次「加载完成」和「保存设置」后写入真实开关值。
  if (window.__xkShortcuts === undefined) window.__xkShortcuts = true;

  // ------------------------------------------------------------------
  // M6+：「一键下载」悬浮按钮（管理员 2026-11-29）。
  // · 只在已适配站点（supported_site 同名单）显示
  // · 位置：右下角织机圆点（⊘）上方——「跟随漫画织机按钮，在其上方一些」
  // · 形式：圆形橙色背景板 + 白色向下箭头
  // · 点击 → __xkReqQ {action:"quick-download", url} → 本机链接下载管线
  //   （解析作品页 → 并发下原图 → zip 打包 → 备注带 tag 入库）
  // · 显隐由设置控制（quick_download_btn），引擎保存设置时 eval __hxQuickDlSet
  // ------------------------------------------------------------------
  (function () {
    if (window.__hxQuickDlBtn) return;
    window.__hxQuickDlBtn = true;
    if (window.__hxQuickDl === undefined) window.__hxQuickDl = true;
    // 与 d2.rs supported_site() 保持同一份名单
    var QUICK_HOSTS = /(^|\\.)(exhentai\\.org|e-hentai\\.org|nhentai\\.[a-z]+|18comic\\.[a-z]+|jmcomic\\.[a-z]+|comic18\\.[a-z]+|wnacg\\.[a-z]+|wn\\d{2}\\.[a-z]+)$/i;
    var host = location.hostname.replace(/^www\\./, "");
    if (!QUICK_HOSTS.test(host)) return;
    var btn = document.createElement("button");
    btn.setAttribute("style",
      "position:fixed;right:22px;bottom:70px;z-index:2147483646;" +
      "width:46px;height:46px;border-radius:50%;border:none;" +
      "background:linear-gradient(180deg,#f5a623,#e8890c);color:#fff;" +
      "font-size:20px;line-height:1;cursor:pointer;" +
      "box-shadow:0 6px 18px rgba(0,0,0,.5);transition:transform .12s ease;" +
      "display:" + (window.__hxQuickDl ? "block" : "none") + ";");
    btn.title = "一键下载本作品（解析 → 下载 → 打包 → 带 tag 入库）";
    btn.textContent = "↓";
    btn.addEventListener("mouseenter", function () { btn.style.transform = "scale(1.1)"; });
    btn.addEventListener("mouseleave", function () { btn.style.transform = ""; });
    btn.addEventListener("click", function () {
      (window.__xkReqQ = window.__xkReqQ || []).push({
        action: "quick-download",
        url: location.href,
      });
      try {
        var tip = document.createElement("div");
        tip.textContent = "✓ 已发送一键下载（进度见「链接下载」标签）";
        tip.setAttribute("style",
          "position:fixed;right:22px;bottom:124px;z-index:2147483646;" +
          "background:rgba(24,26,32,.94);color:#dfe3ea;padding:7px 14px;" +
          "border-radius:8px;font:12.5px 'Segoe UI','Microsoft YaHei UI',sans-serif;" +
          "box-shadow:0 6px 18px rgba(0,0,0,.4);pointer-events:none;");
        document.body.appendChild(tip);
        setTimeout(function () { tip.remove(); }, 2400);
      } catch (e) {}
    });
    document.documentElement.appendChild(btn);
    // 设置开关（引擎保存设置时调用）
    window.__hxQuickDlSet = function (enabled) {
      window.__hxQuickDl = enabled !== false;
      btn.style.display = window.__hxQuickDl ? "block" : "none";
    };
  })();
  function push(action, extra) {
    var item = { action: action };
    if (extra) for (var k in extra) item[k] = extra[k];
    (window.__xkReqQ = window.__xkReqQ || []).push(item);
  }
  // 页面内提示：快捷键没有可汇报的东西时（例如元素选择器没开）就地给个反馈，
  // 不去惊动宿主。position/z-index 拉满，广告也压不住。
  function tip(text) {
    try {
      var t = document.createElement("div");
      t.textContent = text;
      t.setAttribute("style",
        "position:fixed;left:50%;bottom:26px;transform:translateX(-50%);" +
        "z-index:2147483647;background:rgba(20,22,27,.96);color:#e8e8ee;" +
        "border:1px solid rgba(255,255,255,.16);padding:8px 16px;border-radius:9px;" +
        "font:13px 'Segoe UI','Microsoft YaHei UI',sans-serif;" +
        "box-shadow:0 10px 26px rgba(0,0,0,.5);pointer-events:none;");
      (document.body || document.documentElement).appendChild(t);
      setTimeout(function () { t.remove(); }, 2200);
    } catch (e) {}
  }

  // 元素屏蔽（Alt+E / Ctrl+Shift+E）：**不点页面上的圆点**也能进/出选择模式。
  // 广告把右下角圆点盖住、或者站点脚本把圆点删掉时，这是唯一入口。
  function togglePicker() {
    try {
      if (window.__hxPickerApi && window.__hxPickerApi.toggle) {
        var on = window.__hxPickerApi.toggle();
        tip(on ? "元素选择已开启：点要屏蔽的元素（Esc / Alt+E 退出）" : "已退出元素选择");
        return true;
      }
    } catch (err) {}
    return false;
  }

  window.__xkTip = tip;

  document.addEventListener("keydown", function (e) {
    if (window.__xkShortcuts === false) return;
    var ctrl = e.ctrlKey || e.metaKey;
    var k = (e.key || "").toLowerCase();

    // 元素屏蔽：Alt+E 单键（管理员 2026-11-28：Ctrl+Shift 组合全砍）。
    // __hxPickerApi 由引擎恒注入脚本（huaxia-picker.js）注册，永远可用。
    if (e.altKey && !ctrl && !e.shiftKey && k === "e") {
      e.preventDefault();
      if (!togglePicker()) tip("这个页面没有元素屏蔽（脚本未注入，内页可能被站点拦了）");
      return;
    }

    if (ctrl && !e.altKey && !e.shiftKey) {
      if (k === "t") { e.preventDefault(); push("new"); return; }
      if (k === "w") { e.preventDefault(); push("close"); return; }
      if (k === "r") { e.preventDefault(); push("reload"); return; }
      if (k === "l") { e.preventDefault(); push("focusAddr"); return; }
      if (k === "=" || k === "+") { e.preventDefault(); push("zoomIn"); return; }
      if (k === "-") { e.preventDefault(); push("zoomOut"); return; }
      if (k === "0") { e.preventDefault(); push("zoomReset"); return; }
      // Ctrl+,：打开浏览器设置浮层（⚙ 被网页盖住时的快捷路）。
      if (k === ",") { e.preventDefault(); push("openSettings"); return; }
    }
    if (e.altKey && !ctrl && e.key === "ArrowLeft") {
      e.preventDefault(); push("back"); return;
    }
    if (e.altKey && !ctrl && e.key === "ArrowRight") {
      e.preventDefault(); push("forward"); return;
    }
    // Alt+H：回主页（工具栏被网页内容挤掉时也能用）。
    if (e.altKey && !ctrl && !e.shiftKey && k === "h") {
      e.preventDefault(); push("home"); return;
    }
    // Alt+C：复制当前页地址（拿到链接最快的路，不用去点地址栏）。
    if (e.altKey && !ctrl && !e.shiftKey && k === "c") {
      e.preventDefault();
      try {
        navigator.clipboard.writeText(location.href).then(function () {
          tip("已复制当前页地址");
        }, function () { tip(location.href); });
      } catch (err) { tip(location.href); }
      return;
    }
    // F12：开发者工具（排查屏蔽规则时用）。
    if (e.key === "F12") {
      e.preventDefault(); push("devtools"); return;
    }
    if (e.key === "F5") { e.preventDefault(); push("reload"); return; }
    if (e.ctrlKey && e.key === "Tab") {
      // Ctrl+Tab：循环切换到下一个标签（管理员 2026-11-28：单键循环即可）。
      e.preventDefault();
      push("nextTab");
    }
  }, true);
  // 鼠标侧键：XButton1(button 3)=后退，XButton2(button 4)=前进。
  // 只挂 auxclick：mousedown 也会收到侧键，两处都挂会一次后退两步。
  window.addEventListener("auxclick", function (e) {
    if (window.__xkShortcuts === false) return;
    if (e.button === 3) { e.preventDefault(); push("back"); }
    else if (e.button === 4) { e.preventDefault(); push("forward"); }
  }, true);
})();
"###;

/// 内容页 18comic 登录桥脚本（引擎级，所有内容标签注入；非 jm 域名不生效）。
///
/// 2026-11-27 三轮：curl 过不了 Cloudflare——cf_clearance 绑定客户端 TLS
/// 指纹，curl 的指纹必被重新挑战（管理员：浏览器里明明过了盾还是被拦）。
/// 所以登录**整个在页面里完成**：同源 fetch('/login') 带着浏览器自己的
/// TLS 指纹、cf_clearance、session cookie，CF 自动放行；AVS 由响应的
/// Set-Cookie 直接落进浏览器 cookie jar，刷新页面即登录态。宿主完全
/// 不参与网络，也就没有「注入 cookie」这一步。站点服务端不校验验证码
/// （官方 python 库同款表单），验证码只存在于浏览器交互流程里。
const JM_LOGIN_HOOK: &str = r###"
(function () {
  if (window.__xkJmLoginHook) return;
  window.__xkJmLoginHook = true;
  var h = location.hostname || '';
  if (h.indexOf('18comic') === -1 && h.indexOf('jmcomic') === -1) return;

  function toast(text, bad) {
    try {
      var t = document.createElement("div");
      t.textContent = text;
      t.setAttribute("style",
        "position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:2147483647;" +
        "background:" + (bad ? "#c0392b" : "#1f8a4c") + ";color:#fff;padding:9px 20px;" +
        "border-radius:8px;font:13px 'Segoe UI','Microsoft YaHei UI',sans-serif;" +
        "box-shadow:0 6px 18px rgba(0,0,0,.4);");
      document.documentElement.appendChild(t);
      setTimeout(function () { t.remove(); }, 6000);
    } catch (e) {}
  }

  document.addEventListener("click", function (e) {
    var el = e.target;
    while (el && el !== document) {
      if (el.tagName === "BUTTON" || el.tagName === "A" ||
          (el.tagName === "INPUT" && (el.type === "submit" || el.type === "button"))) break;
      el = el.parentNode;
    }
    if (!el || el === document) return;
    var text = (el.textContent || el.value || "").trim();
    if (!/^(登錄|登录|login|sign\s*in)$/i.test(text)) return;
    // 从按钮往上找 3 层，容出弹窗的容器结构；没有账密就不拦（站点自己报错）。
    var box = el, user = null, pass = null;
    for (var i = 0; i < 3 && box; i++) {
      user = box.querySelector &&
        box.querySelector('input[name*="user" i], input[type="text"], input[type="email"]');
      pass = box.querySelector && box.querySelector('input[type="password"]');
      if (user && pass) break;
      box = box.parentNode;
    }
    if (!box || !user || !pass || !user.value || !pass.value) return;
    e.preventDefault();
    e.stopPropagation();
    var orig = text;
    el.textContent = "登入中…";
    el.disabled = true;
    var form = new URLSearchParams();
    form.set("username", user.value);
    form.set("password", pass.value);
    form.set("id_remember", "on");
    form.set("login_remember", "on");
    form.set("submit_login", "");
    fetch("/login", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/x-www-form-urlencoded",
                 "x-requested-with": "XMLHttpRequest" },
      body: form.toString(),
    }).then(function (resp) {
      return resp.json().catch(function () { throw new Error("HTTP " + resp.status); });
    }).then(function (data) {
      if (data && (data.status === 1 || data.status === "1")) {
        toast("18comic 登录成功，正在刷新…", false);
        setTimeout(function () { location.reload(); }, 800);
      } else {
        var msg = (data && data.errors && data.errors[0]) || (data && data.msg) || "账号或密码不对";
        toast("18comic 登录失败：" + msg, true);
        el.textContent = orig;
        el.disabled = false;
      }
    }).catch(function (err) {
      toast("18comic 登录失败：" + (err && err.message ? err.message : "网络错误"), true);
      el.textContent = orig;
      el.disabled = false;
    });
  }, true);
})();
"###;

/// 内容页右键菜单脚本（引擎级，所有内容标签注入）。
///
/// WebView2 的规则：页面在 `contextmenu` 事件里 `preventDefault()`，原生默认
/// 菜单就不弹——所以纯页内实现即可。
///
/// 2026-11-27 二轮重造（管理员两次反馈「各项点了没用」）：旧版用 Shadow DOM +
/// document 捕获阶段的 closeMenu，点菜单项时先在捕获期把宿主从 DOM 摘掉，
/// 各家 WebView2/Chromium 对「派发中节点被移除后剩余监听是否继续走」的实现
/// 差异正好踩在这里——headless 测试全通、真机全哑。新版改成：
///   ① 菜单挂普通 DOM（内联样式），点项用 **mousedown** 直接执行（先于一切
///      click/捕获清理逻辑，不存在「元素先被摘掉」的问题）；
///   ② 后退/前进/刷新/全选/复制全部**页面内立即执行**（这些根本不需要宿主，
///      不该进队列绕一圈）；需要宿主的动作（开新标签/另存）才推 __xkReqQ；
///   ③ 推队列的动作给出页内可见回执（「已发送…」），宿主侧若没消费，
///      管理员能看到「发送了但没发生」，不再是静默失败。
const CONTEXT_MENU_SCRIPT: &str = r###"
(function () {
  if (window.__xkCtxMenu) return;
  window.__xkCtxMenu = true;
  var menuEl = null;

  function closeMenu() {
    if (menuEl) { menuEl.remove(); menuEl = null; }
  }

  function ack(text) {
    try {
      var t = document.createElement("div");
      t.textContent = "✓ " + text;
      t.setAttribute("style",
        "position:fixed;left:50%;bottom:36px;transform:translateX(-50%);" +
        "z-index:2147483647;background:rgba(24,26,32,.94);color:#dfe3ea;" +
        "padding:7px 16px;border-radius:8px;font:12.5px 'Segoe UI','Microsoft YaHei UI',sans-serif;" +
        "box-shadow:0 6px 18px rgba(0,0,0,.4);pointer-events:none;");
      document.documentElement.appendChild(t);
      setTimeout(function () { t.remove(); }, 1800);
    } catch (e) {}
  }

  function copyText(text) {
    if (!text) return false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(function () { legacyCopy(text); });
      return true;
    }
    legacyCopy(text);
    return true;
  }
  function legacyCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("style", "position:fixed;opacity:0;");
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (e) {}
    ta.remove();
  }

  function enqueue(action, url, ackText) {
    window.__xkReqQ = window.__xkReqQ || [];
    window.__xkReqQ.push({ action: action, url: url });
    if (ackText) ack(ackText);
  }

  function item(label, fn) {
    var it = document.createElement("div");
    it.textContent = label;
    it.setAttribute("style",
      "padding:7px 14px;border-radius:6px;cursor:pointer;color:#e8eaf0;white-space:nowrap;");
    it.addEventListener("mouseenter", function () { it.style.background = "#2c313c"; });
    it.addEventListener("mouseleave", function () { it.style.background = "transparent"; });
    // mousedown 直接执行：不参与 click 派发，天然免疫「菜单先被关掉/摘掉」。
    it.addEventListener("mousedown", function (e) {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      fn();
    });
    return it;
  }
  function sep() {
    var s = document.createElement("div");
    s.setAttribute("style", "height:1px;margin:4px 8px;background:#3a3f4a;");
    return s;
  }

  function openMenu(x, y, target) {
    closeMenu();
    var link = target.closest ? target.closest("a") : null;
    var img = target.tagName === "IMG" ? target : (target.closest ? target.closest("img") : null);
    var selection = String(window.getSelection ? window.getSelection() : "");
    // 1.3.2：输入框/可编辑区必须有剪切/复制/粘贴/全选——原生菜单被我们拦掉后，
    // 不补这些等于把网页输入框的右键能力废了（兼容性缺口）。
    var editable = target.closest
      ? target.closest("input, textarea, [contenteditable='true']")
      : null;
    if (editable) {
      var field = editable;
      menu.appendChild(item("剪切", function () {
        try { field.focus(); document.execCommand("cut"); ack("已剪切"); } catch (e) { ack("剪切失败"); }
      }));
      menu.appendChild(item("复制", function () {
        try { field.focus(); document.execCommand("copy"); ack("已复制"); } catch (e) { ack("复制失败"); }
      }));
      menu.appendChild(item("粘贴", function () {
        try {
          field.focus();
          if (navigator.clipboard && navigator.clipboard.readText) {
            navigator.clipboard.readText().then(function (text) {
              if (text) document.execCommand("insertText", false, text);
              ack("已粘贴");
            }).catch(function () { ack("浏览器没有剪贴板读取权限"); });
          } else {
            document.execCommand("paste");
          }
        } catch (e) { ack("粘贴失败"); }
      }));
      menu.appendChild(item("全选", function () {
        try { field.focus(); document.execCommand("selectAll"); } catch (e) {}
      }));
      menu.appendChild(sep());
    }

    var menu = document.createElement("div");
    menu.setAttribute("style",
      "position:fixed;min-width:180px;padding:5px;border-radius:10px;" +
      "background:rgba(20,22,27,.98);border:1px solid #333842;" +
      "box-shadow:0 8px 24px rgba(0,0,0,.45);z-index:2147483647;" +
      "font:12px 'Segoe UI','Microsoft YaHei UI',sans-serif;");

    if (link && link.href) {
      menu.appendChild(item("在新标签打开链接", function () {
        enqueue("new", link.href, "已发送：新标签打开");
      }));
      menu.appendChild(item("复制链接地址", function () {
        copyText(link.href); ack("已复制链接地址");
      }));
    }
    if (img && (img.currentSrc || img.src)) {
      var src = img.currentSrc || img.src;
      menu.appendChild(item("在新标签打开图片", function () {
        enqueue("new", src, "已发送：新标签打开图片");
      }));
      menu.appendChild(item("复制图片地址", function () {
        copyText(src); ack("已复制图片地址");
      }));
      menu.appendChild(item("打开原图并另存", function () {
        enqueue("save", src, "正在另存原图…");
      }));
    }
    if (selection) {
      menu.appendChild(item("复制选中文本", function () {
        copyText(selection); ack("已复制选中文本");
      }));
      // M6②：选中文字一键当标签搜（库搜索框直接落词）。截断过长选区。
      var q = selection.trim().slice(0, 60);
      if (q) {
        menu.appendChild(item("在画匣搜索标签：" + q, function () {
          enqueue("search-tag", q, "已发送：搜索 " + q);
        }));
        menu.appendChild(item("用 Bing 搜索：" + q, function () {
          enqueue("new", "https://www.bing.com/search?q=" + encodeURIComponent(q), "已发送：Bing 搜索");
        }));
      }
    }
    // 屏蔽元素：广告把右下角圆点盖住时，右键这里照样能进选择模式
    // （管理员 2026-11-27：圆点被覆盖就没法操作了）。__hxPickerApi 由画匣盾
    // 恒注册（圆点开关只管圆点显隐），只有脚本没注入的页面才会走到兜底。
    menu.appendChild(item("屏蔽这个元素…（Alt+E）", function () {
      try {
        if (window.__hxPickerApi && window.__hxPickerApi.start) {
          window.__hxPickerApi.start();
          return;
        }
      } catch (err) {}
      ack("这个页面没有元素屏蔽（脚本未注入，刷新后再试）");
    }));
    menu.appendChild(sep());
    // 历史导航页面内直接执行——本来就不需要宿主，绕队列只会多一层失灵面。
    menu.appendChild(item("后退", function () {
      if (history.length > 1) history.back(); else ack("没有可后退的页面");
    }));
    menu.appendChild(item("前进", function () { history.forward(); }));
    menu.appendChild(item("刷新", function () { location.reload(); }));
    menu.appendChild(sep());
    menu.appendChild(item("全选", function () {
      var range = document.createRange();
      range.selectNodeContents(document.body);
      var sel = window.getSelection();
      if (sel) { sel.removeAllRanges(); sel.addRange(range); }
    }));
    menu.appendChild(item("复制页面地址", function () {
      copyText(location.href); ack("已复制页面地址");
    }));

    document.documentElement.appendChild(menu);
    // 视口内收放
    var rect = menu.getBoundingClientRect();
    var maxX = window.innerWidth - rect.width - 4;
    var maxY = window.innerHeight - rect.height - 4;
    menu.style.left = Math.max(0, Math.min(x, maxX)) + "px";
    menu.style.top = Math.max(0, Math.min(y, maxY)) + "px";
    menuEl = menu;

    // 点菜单外面 / Esc / 滚动 → 关。mousedown 捕获：菜单项自己的 mousedown
    // 已经 stopPropagation，不会误关自己。
    document.addEventListener("mousedown", function (e) {
      if (menuEl && !menuEl.contains(e.target)) closeMenu();
    }, true);
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closeMenu();
    }, true);
  }

  document.addEventListener("contextmenu", function (e) {
    e.preventDefault();
    openMenu(e.clientX, e.clientY, e.target);
  }, false);
})();
"###;

/// 待建标签的进程级队列（弹窗/工具栏入口都往里塞，消化线程统一建）。
/// 第三项 activate：跨源弹窗转后台（false），同源/工具栏入口开在前面（true）。
static PENDING_TABS: Mutex<Vec<(String, String, bool)>> = Mutex::new(Vec::new());

fn queue_pending_tab(label: &str, url: &str, activate: bool) {
    if let Ok(mut queue) = PENDING_TABS.lock() {
        queue.push((label.to_string(), url.to_string(), activate));
    }
}

/// 消化待建标签的线程（每个浏览器实例一份）。
fn start_pending_tab_worker(app: &AppHandle, label: &str, stop: Arc<AtomicBool>) {
    let label = label.to_string();
    let app = app.clone();
    std::thread::spawn(move || {
        loop {
            if stop.load(Ordering::SeqCst) {
                return;
            }
            if !browser_exists(&label) {
                return;
            }
            let next = PENDING_TABS
                .lock()
                .ok()
                .and_then(|mut queue| {
                    let index = queue
                        .iter()
                        .position(|(queued_label, _, _)| queued_label == &label)?;
                    Some(queue.remove(index))
                });
            if let Some((_, url, activate)) = next {
                if let Err(error) = new_tab(&app, &label, &url, activate) {
                    log_for(&label, &format!("弹窗开标签失败：{error}"));
                }
            } else {
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    });
}

fn register_browser(label: &str, state: BrowserState, app: &AppHandle) {
    // 窗口销毁 → 状态表里摘除（轮询器靠 browser_exists 自行退场）。
    let label_for_close = label.to_string();
    state.window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            if let Ok(mut map) = BROWSERS.lock() {
                map.remove(&label_for_close);
            }
        }
    });
    // 注册失败直接炸出来（以前 insert 静默丢失，整台引擎哑掉还查不出原因）。
    match BROWSERS.lock() {
        Ok(mut map) => {
            map.insert(label.to_string(), state);
        }
        Err(error) => {
            eprintln!("[browser] 注册浏览器失败（状态表中毒）：{error}");
            return;
        }
    }
    // 重算布局（窗口尺寸可能在建标签期间变了）。
    reposition(label);
    // 引擎轮询器：工具栏请求 + 待建标签消化 + 油猴跨域 XHR。
    start_toolbar_poller(label, app.clone());
    start_pending_tab_worker(app, label, Arc::new(AtomicBool::new(false)));
    start_gm_poller(label, app.clone());
}

/// 工具栏请求队列轮询器：读 `__xkReqQ` 执行动作，把最新状态写回 `__xkState`。
///
/// 用**数组队列**而不是单槽：单槽下 200ms 内连点两次（很常见：连点两下放大、
/// 快速切标签再刷新）第二次会直接覆盖第一次，表现就是「点了没反应」。
fn start_toolbar_poller(label: &str, app: AppHandle) {
    let label = label.to_string();
    std::thread::spawn(move || {
        // 留一行启动日志：引擎活着还是哑掉，事后能一眼看出来。
        log_for(&label, "工具栏轮询器已启动（200ms/轮）");
        loop {
            std::thread::sleep(TOOLBAR_POLL_INTERVAL);
            if !browser_exists(&label) {
                log_for(&label, "工具栏轮询器退场（浏览器已关闭）");
                return;
            }
            // 1.3.0：内嵌引擎被宿主隐藏（切走标签/模态挡住）时，页面里的队列没人
            // 看得到，继续 eval 纯属白烧 CPU——任务管理器里十几个 WebView2 一起
            // 空转就是这么来的。这里直接跳过整轮 IPC，恢复可见后下一轮自动续上。
            if with_state(&label, |state| state.embedded && !state.visible).unwrap_or(false) {
                continue;
            }
            // 工具栏 webview 偶尔会在重建/隐藏时短暂取不到；原来直接 return
            // 会让轮询线程永久退出（刷新/地址栏从此全失效），改为跳过本轮。
            let Some(toolbar) = toolbar_of(&label) else {
                continue;
            };
            // 原生加速键拦截器压进来的动作优先消费（COM 回调只压队不执行，
            // 动作统一走工具栏那套分发，与页面 JS 队列同一通路）。
            let accel: Vec<(String, String)> = with_state(&label, |state| {
                std::mem::take(&mut state.accel_queue)
                    .into_iter()
                    .collect()
            })
            .unwrap_or_default();
            for (action, arg) in accel {
                let req = serde_json::json!({ "action": action, "url": arg });
                if let Err(error) =
                    handle_toolbar_action(&app, &label, &toolbar, &req, &action, &arg)
                {
                    log_for(&label, &format!("加速键动作 {action} 失败：{error}"));
                }
            }
            // 读取与清空放在同一次 eval 里完成（原子取走），避免执行期间新点的
            // 动作被误清，也避免同一批动作重复执行。
            // 队列有两个来源：工具栏 webview（按钮）和**当前内容页**（快捷键 / 鼠标侧键 /
            // 右键菜单）。以前只读工具栏，内容页写的动作永远没人消费——Ctrl+R / F5 /
            // Alt+←→ / Ctrl+滚轮缩放全部静默失效（管理员 2026-11-26 反馈的「快捷键无用」）。
            // 先做长度探针再做 JSON 序列化：队列绝大多数时候是空的，
            // `JSON.stringify` 在长页面上是笔实打实的开销，每 200ms 一次会拖慢页面。
            const QUEUE_LEN_JS: &str = "window.__xkReqQ ? window.__xkReqQ.length : 0";
            const QUEUE_JS: &str =
                "JSON.stringify((function(){var q = window.__xkReqQ || []; window.__xkReqQ = []; return q;})())";
            let mut reqs: Vec<serde_json::Value> = Vec::new();
            let drain = |view: &Webview, wait: Duration, reqs: &mut Vec<serde_json::Value>| {
                let pending = eval_json(view, QUEUE_LEN_JS, wait)
                    .unwrap_or_default()
                    .trim()
                    .parse::<i64>()
                    .unwrap_or(0);
                if pending <= 0 {
                    return;
                }
                if let Ok(raw) = eval_json(view, QUEUE_JS, Duration::from_millis(800)) {
                    if !raw.trim().is_empty() && raw != "[]" {
                        if let Ok(mut list) = serde_json::from_str::<Vec<serde_json::Value>>(&raw) {
                            reqs.append(&mut list);
                        }
                    }
                }
            };
            drain(&toolbar, Duration::from_millis(1200), &mut reqs);
            let active_webview = with_state(&label, |state| {
                state
                    .tabs
                    .iter()
                    .find(|tab| tab.id == state.active)
                    .map(|tab| tab.webview.clone())
            })
            .flatten();
            if let Some(active) = active_webview {
                drain(&active, Duration::from_millis(500), &mut reqs);
            }
            if reqs.is_empty() {
                push_state(&label);
                continue;
            }
            for req in reqs {
                let action = req
                    .get("action")
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
                    .to_string();
                let arg = req
                    .get("url")
                    .or_else(|| req.get("tabId"))
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
                    .to_string();
                let result = handle_toolbar_action(&app, &label, &toolbar, &req, &action, &arg);
                if let Err(error) = result {
                    log_for(&label, &format!("工具栏动作 {action} 失败：{error}"));
                    // 失败要让用户看见，不能只在日志里安静地躺着。
                    let _ = toolbar.eval(&format!(
                        "window.__xkToast && window.__xkToast({});",
                        serde_json::to_string(&format!("{action} 失败：{error}"))
                            .unwrap_or_else(|_| "\"操作失败\"".to_string())
                    ));
                }
            }
            push_state(&label);
        }
    });
}

/// 单个工具栏动作的执行体（拆出来是为了 poller 循环短、错误处理统一）。
fn handle_toolbar_action(
    app: &AppHandle,
    label: &str,
    toolbar: &Webview,
    req: &serde_json::Value,
    action: &str,
    arg: &str,
) -> Result<(), String> {
    match action {
        // 工具栏页 JS 就绪后主动握手：无条件推一次全量状态。
        // 原来的去重（last_pushed）会在首次 eval 早于页面就绪时把
        // 那次状态记为"已推"，之后相同 JSON 不再推送 → 地址栏永久空白。
        "__pull" => {
            with_state(label, |state| state.last_pushed.clear());
            push_state(label);
            Ok(())
        }
        "nav" if !arg.is_empty() => {
            let target = resolve_address(label, arg);
            navigate_active(label, &target)
        }
        "back" => history_action(label, "back"),
        "forward" => history_action(label, "forward"),
        "reload" => history_action(label, "reload"),
        // SPA 路由通知（pushState/replaceState/popstate）：更新激活标签的真实 URL。
        "noteUrl" => {
            let url = req.get("url").and_then(|v| v.as_str()).unwrap_or("");
            if !url.is_empty() {
                if let Some(tab_id) = with_state(label, |state| state.active.clone()) {
                    note_tab_url(label, &tab_id, url);
                }
            }
            Ok(())
        }
        // M6②：内容页上报 favicon（report() 随导航触发），存进标签记录，
        // 收藏时随条目落盘；换标签/刷新后由新一轮上报覆盖。
        "noteIcon" => {
            let url = req.get("url").and_then(|v| v.as_str()).unwrap_or("");
            let icon = req.get("icon").and_then(|v| v.as_str()).map(|v| v.to_string());
            if !url.is_empty() {
                with_state(label, |state| {
                    if let Some(tab) = state.tabs.iter_mut().find(|tab| tab.url == url) {
                        tab.icon = icon;
                    }
                });
            }
            Ok(())
        }
        // 登录框自动填充：按 host 查账号簿（DPAPI 密文），回调页面填表。
        // 没保存过这站账号就安静跳过，绝不影响正常浏览。明文只在这一次 eval 里
        // 出现，不写日志、不落盘。
        "autofill" => {
            let host = req.get("host").and_then(|value| value.as_str()).unwrap_or("");
            if host.is_empty() {
                return Ok(());
            }
            // 账号簿没有就退回登录态快照：18comic 的 remember_id cookie 里
            // 带着明文账号密码（管理员拍板「不接外接浏览器，做好自动填充」）。
            if let Some((username, password)) = crate::credential_for_host(app, host)
                .or_else(|| crate::site_login::credential_from_snapshot(app, host))
            {
                let webview = active_webview(label)?;
                let user = serde_json::to_string(&username).unwrap_or_else(|_| "\"\"".to_string());
                let pass = serde_json::to_string(&password).unwrap_or_else(|_| "\"\"".to_string());
                // 选择式：弹「使用保存的账密？」chip，用户点填入才写表单
                // （管理员 2026-11-27：不要自动填，要供选择）。
                webview
                    .eval(&format!(
                        "window.__xkCredentialChip && window.__xkCredentialChip({user}, {pass});"
                    ))
                    .map_err(|error| format!("填充提示失败: {error}"))?;
            }
            Ok(())
        }
        // 元素选择器（画匣盾悬浮圆点）：把选中的选择器永久写进屏蔽列表。
        "blockElement" => {
            let selector = req.get("selector").and_then(|v| v.as_str()).unwrap_or("");
            let host = req.get("host").and_then(|v| v.as_str()).unwrap_or("");
            crate::blocked_elements::add(app, host, selector)
        }
        "stop" => stop_loading(label),
        // M5③ 逃生舱：内嵌引擎一键弹出为独立原生窗口。
        // 取当前激活标签的网址与引擎配置，开一个独立窗承载它，然后拆掉内嵌
        // 实例并通知外壳关掉对应工作台标签。
        "detach" => {
            if !is_embedded(label) {
                return Ok(());
            }
            let (active_url, opts) = with_state(label, |state| {
                let url = state
                    .tabs
                    .iter()
                    .find(|tab| tab.id == state.active)
                    .map(|tab| tab.url.clone())
                    .unwrap_or_else(|| "about:blank".to_string());
                (url, state.opts.clone())
            })
            .ok_or_else(|| "浏览器不存在".to_string())?;
            let target = tauri::Url::parse(&active_url)
                .unwrap_or_else(|_| tauri::Url::parse("about:blank").expect("常量 URL 合法"));
            let new_label = format!("d2-browser-{}", uuid::Uuid::new_v4().simple());
            let opened = open(app, target, new_label, opts)?;
            // 新窗开起来后拆内嵌：embed_close 会发 browser-closed 让主窗关外壳标签。
            let _ = opened;
            embed_close(label)
        }
        "reorder" => {
            let tab_id = req
                .get("tabId")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            let index = req
                .get("index")
                .and_then(|value| value.as_u64())
                .unwrap_or(0) as usize;
            reorder_tab(label, &tab_id, index)
        }
        // 工具栏「+」：url 为空时按设置决定开主页还是空白页。
        "new" => {
            let url = if arg.trim().is_empty() {
                with_state(label, |state| match state.settings.new_tab.as_str() {
                    "blank" => "about:blank".to_string(),
                    _ => {
                        let home = state.settings.home.clone();
                        // 主页是画匣新页时 webview 开不了，退回空白页。
                        if home.trim().starts_with(HUAXIA_NEWTAB) {
                            "about:blank".to_string()
                        } else {
                            home
                        }
                    }
                })
                .unwrap_or_else(|| "about:blank".to_string())
            } else {
                arg.to_string()
            };
            new_tab(app, label, &url, true).map(|_| ())
        }
        "home" => {
            let home = with_state(label, |state| state.settings.home.clone())
                .unwrap_or_default();
            if home.trim().starts_with(HUAXIA_NEWTAB) {
                // 画匣新页由主窗渲染：通知它把本标签切回新页，webview 随卸载退出。
                let _ = tauri::Emitter::emit(app, "huaxia://newtab", label.to_string());
                Ok(())
            } else if home.trim().is_empty() {
                Err("主页还没设置（点 ⚙ 配一个）".to_string())
            } else {
                navigate_active(label, &home)
            }
        }
        "close" => {
            if arg.is_empty() {
                // 没有指定标签时关当前激活标签，符合「点 × 」的直觉。
                let active = with_state(label, |state| state.active.clone()).unwrap_or_default();
                close_tab(label, &active)
            } else {
                close_tab(label, arg)
            }
        }
        "switch" => switch_tab(label, arg),
        // Ctrl+Tab：循环切换标签。**内嵌模式切外壳**：引擎里通常只有 1 个内容
        // 标签（「新建」都转成外壳工作台标签了），切内层看不到任何变化——
        // 管理员 2026-11-28「ctrl+tab 是不是被前进后退挡住了」的真因。
        // 发事件让外壳工作台切到下一个标签；独立窗口仍切内层标签。
        "nextTab" => {
            if is_embedded(label) {
                use tauri::Emitter;
                let _ = app.emit("huaxia://cycle-tab", 1i32);
                Ok(())
            } else {
                cycle_tab(label, 1)
            }
        }
        "prevTab" => {
            if is_embedded(label) {
                use tauri::Emitter;
                let _ = app.emit("huaxia://cycle-tab", -1i32);
                Ok(())
            } else {
                cycle_tab(label, -1)
            }
        }
        "zoomIn" => adjust_zoom(label, zoom_step(label)),
        "zoomOut" => adjust_zoom(label, -zoom_step(label)),
        "zoomReset" => set_zoom(label, 1.0),
        // Ctrl+L / 地址栏快捷键：把焦点交给工具栏里的地址栏。
        "focusAddr" => {
            let _ = toolbar.set_focus();
            let _ = toolbar.eval(
                "window.__xkFocusAddr = true; setTimeout(function(){ window.__xkFocusAddr = false; }, 800);",
            );
            Ok(())
        }
        // Alt+C：复制当前页地址（原生拦截器路径；页面脚本被站点脚本覆盖时也能用）。
        "copyAddr" => {
            let webview = active_webview(label)?;
            let _ = webview.eval(
                "try{navigator.clipboard.writeText(location.href).then(\
function(){if(window.__xkTip)window.__xkTip('已复制当前页地址');},\
function(){if(window.__xkTip)window.__xkTip(location.href);});}catch(e){}",
            );
            Ok(())
        }
        // 工具栏 ⚙：打开设置浮层。
        "openSettings" => open_settings_window(app, label),
        // 工具栏侧 Alt+E：焦点在地址栏时内容页收不到键，由这里转给页面。
        "pickElement" => {
            let webview = active_webview(label)?;
            let _ = webview.eval(
                "try{(function(){var a=window.__hxPickerApi;\
if(a&&a.toggle){var on=a.toggle();\
if(window.__xkTip)window.__xkTip(on?'元素选择已开启：点要屏蔽的元素（Esc / Alt+E 退出）':'已退出元素选择');}\
else if(window.__xkTip)window.__xkTip('这个页面没有元素屏蔽（脚本未注入，内页可能被站点拦了）');\
})()}catch(e){}",
            );
            Ok(())
        }
        // F12 / Ctrl+Shift+I：开发者工具（调屏蔽规则、看站点结构时用）。
        "devtools" => {
            active_webview(label)?.open_devtools();
            Ok(())
        }
        // 右键菜单「打开原图并另存」：跨源 <a download> 的 download 属性会被
        // Chromium 无视（点了变成普通导航，on_download 管线根本触发不了），
        // 所以菜单改成推 {action:"save", url}，由这里用 curl 直接抓原图
        // （带浏览器真实 UA / cookie / referer，过 Cloudflare 与防盗链），
        // 存进 图片\画匣下载。下载在后台线程跑，完成用工具栏提示汇报。
        "save" => {
            let url = req
                .get("url")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            if url.trim().is_empty() {
                return Ok(());
            }
            save_image_via_host(app, label, &url);
            Ok(())
        }
        // ⚙ 设置面板保存：写运行态 + 落盘，立即生效（主页/步进/快捷键不用重开）。
        "config" => {
            let incoming = req.get("config").cloned().unwrap_or(serde_json::Value::Null);
            let parsed: BrowserSettings = serde_json::from_value(incoming)
                .map_err(|error| format!("设置格式不对：{error}"))?;
            let settings = parsed.sanitized();
            let old = load_settings_with_fallback(None);
            save_settings(&settings)?;
            if !settings.login_keepalive
                || settings.login_keepalive_hosts != old.login_keepalive_hosts
            {
                remove_login_keepalive();
            }
            if settings.theme_accent != old.theme_accent {
                apply_theme_accent(&settings.theme_accent);
            }
            let shortcuts = settings.shortcuts;
            let picker = settings.picker;
            let adblock = settings.adblock;
            set_adblock_enabled(adblock && with_state(label, |state| state.opts.adblock).unwrap_or(true));
            with_state(label, |state| {
                state.settings = settings.clone();
                state.opts.home = Url::parse(&settings.home)
                    .unwrap_or_else(|_| state.opts.home.clone());
                state.last_pushed.clear();
            });
            // 快捷键 / 圆点开关要立刻作用到已经打开的标签（它们早就注入完脚本了）。
            if let Some(views) = tab_webviews(label) {
                for view in views {
                    let quick = settings.quick_download_btn;
                    let _ = view.eval(&format!(
                        "window.__xkShortcuts = {shortcuts}; window.__hxSetPicker && window.__hxSetPicker({picker}); window.__hxQuickDlSet && window.__hxQuickDlSet({quick});"
                    ));
                }
            }
            Ok(())
        }
        // M6：书签栏右键/文件夹点击 → 移交宿主 React 弹管理面板。
        // 引擎工具栏 webview 只有 38/66px 高，任何弹层都会被窗口边界裁掉
        // （2026-11-29 反馈「右键菜单被网页内容遮挡完」）；宿主收到事件后
        // 先 d2EmbedShow(label,false) 隐藏引擎再弹面板，关闭时恢复。
        "bm-manage" => {
            use tauri::Emitter;
            let folder_id = req
                .get("folderId")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            let _ = app.emit(
                "huaxia://bm-manage",
                serde_json::json!({ "label": label, "folderId": folder_id }),
            );
            Ok(())
        }
        // 1.3.1：书签栏右键（空白/文件夹/条目）→ 宿主 React 全功能菜单。
        // 同样不能在 38/66px 的工具栏 webview 里画弹层；preventDefault 必须由
        // 工具栏页自己做——不拦的话 WebView2 原生菜单会弹出来（含「打印」，
        // 误触后打印预览模态把主线程堵死，管理员 2026-11-29 的「右键卡死」）。
        "bm-context" => {
            use tauri::Emitter;
            let kind = req
                .get("kind")
                .and_then(|value| value.as_str())
                .unwrap_or("bar")
                .to_string();
            let id = req
                .get("id")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            let folder_id = req
                .get("folderId")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            let x = req.get("x").and_then(|value| value.as_f64()).unwrap_or(0.0);
            let y = req.get("y").and_then(|value| value.as_f64()).unwrap_or(0.0);
            let _ = app.emit(
                "huaxia://bm-context",
                serde_json::json!({
                    "label": label, "kind": kind, "id": id,
                    "folderId": folder_id, "x": x, "y": y,
                }),
            );
            Ok(())
        }
        // M6：☆ 呼出/收起收藏夹栏（管理员 2026-11-29 拍板的 ☆ 新语义）。
        // 手动值覆盖常驻设置；翻转后 last_bar_visible 走 push_state 的
        // 翻转检测 → reposition 自动把内容区平移回来。
        "bar-toggle" => {
            with_state(label, |state| {
                let visible = state.bar_manual.unwrap_or(state.settings.bookmark_bar_always);
                state.bar_manual = Some(!visible);
                state.last_pushed.clear();
            });
            push_state(label);
            Ok(())
        }
        // M6① 收藏/取消收藏当前页：书签栏右键「收藏当前页」（favicon 一并落盘）。
        "bookmark-toggle" => {
            let (url, title, icon) = with_state(label, |state| {
                state
                    .tabs
                    .iter()
                    .find(|tab| tab.id == state.active)
                    .map(|tab| {
                        (
                            tab.url.clone(),
                            tab.title.clone(),
                            tab.icon.clone(),
                        )
                    })
                    .unwrap_or_default()
            })
            .unwrap_or_default();
            if url.trim().is_empty() || url.starts_with("about:") {
                let _ = toolbar.eval(
                    "window.__xkToast && window.__xkToast('当前页没有可收藏的地址', 'bad');",
                );
                return Ok(());
            }
            let clean = crate::bookmarks::clean_title(&title, &url);
            match crate::bookmarks::toggle(app, &url, &clean, icon) {
                Ok(true) => {
                    let _ = toolbar.eval(
                        "window.__xkToast && window.__xkToast('已加入收藏夹', 'ok');",
                    );
                }
                Ok(false) => {
                    let _ = toolbar.eval(
                        "window.__xkToast && window.__xkToast('已从收藏夹移除', 'ok');",
                    );
                }
                Err(error) => {
                    let _ = toolbar.eval(&format!(
                        "window.__xkToast && window.__xkToast({}, 'bad');",
                        serde_json::to_string(&format!("收藏失败：{error}"))
                            .unwrap_or_else(|_| "\"收藏失败\"".to_string())
                    ));
                }
            }
            // ⭐ 填充态跟着变（state 里的 bookmarked 由 push_state 重算，这里强制推）
            with_state(label, |state| state.last_pushed.clear());
            push_state(label);
            push_bookmarks(label);
            Ok(())
        }
        // M6① 收藏夹全量数据推给工具栏页（folders + items，书签栏/下拉/编辑面板共用）。
        "bookmark-list" => {
            push_bookmarks(label);
            Ok(())
        }
        // M6 完全体：文件夹新建 / 收藏编辑 / Edge 导入，都由工具栏页表单提交。
        "bookmark-add-folder" => {
            let name = req
                .get("name")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            crate::bookmarks::add_folder(app, &name)?;
            push_bookmarks(label);
            Ok(())
        }
        "bookmark-update" => {
            let id = req.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let title = req.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let url = req.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let folder_id = req
                .get("folderId")
                .and_then(|v| v.as_str())
                .map(|v| v.to_string());
            crate::bookmarks::update_item(app, &id, &title, &url, folder_id)?;
            with_state(label, |state| state.last_pushed.clear());
            push_state(label);
            push_bookmarks(label);
            Ok(())
        }
        "bookmark-import" => {
            let folders: Vec<(String, Vec<crate::bookmarks::BookmarkItem>)> = req
                .get("folders")
                .and_then(|value| serde_json::from_value(value.clone()).ok())
                .unwrap_or_default();
            let standalone: Vec<crate::bookmarks::BookmarkItem> = req
                .get("standalone")
                .and_then(|value| serde_json::from_value(value.clone()).ok())
                .unwrap_or_default();
            match crate::bookmarks::import(app, folders, standalone) {
                Ok(count) => {
                    let _ = toolbar.eval(&format!(
                        "window.__xkToast && window.__xkToast({}, 'ok');",
                        serde_json::to_string(&format!("导入完成：{count} 条"))
                            .unwrap_or_else(|_| "\"导入完成\"".to_string())
                    ));
                    push_bookmarks(label);
                }
                Err(error) => {
                    let _ = toolbar.eval(&format!(
                        "window.__xkToast && window.__xkToast({}, 'bad');",
                        serde_json::to_string(&format!("导入失败：{error}"))
                            .unwrap_or_else(|_| "\"导入失败\"".to_string())
                    ));
                }
            }
            Ok(())
        }
        // M6+ 一键下载：已适配站点悬浮按钮 → 完全走本机链接下载管线
        // （解析→并发下原图→打包→备注带 tag 入库），进度在「链接下载」标签可见。
        "quick-download" => {
            let url = arg.trim().to_string();
            if url.trim().is_empty() || !url.starts_with("http") {
                return Ok(());
            }
            match crate::netdl::quick_download_start(app, &url) {
                Ok(_) => {
                    let _ = toolbar.eval(
                        "window.__xkToast && window.__xkToast('已开始一键下载（进度见链接下载标签）', 'ok');",
                    );
                }
                Err(error) => {
                    let _ = toolbar.eval(&format!(
                        "window.__xkToast && window.__xkToast({}, 'bad');",
                        serde_json::to_string(&format!("一键下载启动失败：{error}"))
                            .unwrap_or_else(|_| "\"启动失败\"".to_string())
                    ));
                }
            }
            Ok(())
        }
        // M6② 选中文字搜标签：引擎右键「在画匣搜索」→ 宿主切回主页并落搜索词。
        "search-tag" => {
            use tauri::Emitter;
            let text = arg.trim().to_string();
            if !text.is_empty() {
                let _ = app.emit("huaxia://search-tag", text);
            }
            Ok(())
        }
        // M6① 收藏夹下拉里的删除。
        "bookmark-remove" => {
            let key = req
                .get("key")
                .or_else(|| req.get("url"))
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            crate::bookmarks::remove(app, &key)?;
            with_state(label, |state| state.last_pushed.clear());
            push_state(label);
            push_bookmarks(label);
            Ok(())
        }
        // M6 收藏夹点击跳转：在当前引擎开新标签并激活。
        "open-url" => {
            let url = req
                .get("url")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            if !url.trim().is_empty() {
                return handle_toolbar_action(app, label, toolbar, req, "new", &url);
            }
            Ok(())
        }
        // M6 导出收藏：拼 Netscape 格式（Edge「导入收藏夹」可直接吃），推回工具栏
        // 页触发浏览器下载（favorites_yyyy_mm_dd.html）。
        "bookmark-export" => {
            let out = crate::bookmarks::export_html(app);
            let _ = toolbar.eval(&format!(
                "window.__xkExportHtml && window.__xkExportHtml({});",
                serde_json::to_string(&out)
                    .unwrap_or_else(|_| "\"\"".to_string())
            ));
            Ok(())
        }
        _ => Ok(()),
    }
}

/// 缩放步进（设置面板可调，非法值退回 0.1）。
fn zoom_step(label: &str) -> f64 {
    with_state(label, |state| state.settings.zoom_step)
        .unwrap_or(0.1)
        .clamp(0.05, 0.5)
}

/// 地址栏输入 → 真正要导航的 URL。
///
/// 看起来不像网址（没有点、带空格、不是 localhost）就走搜索模板：
/// 以前直接 `https://{arg}`，用户输入「xxx 漫画」会得到一个坏网址，表现就是
/// 「地址栏按回车没反应」。
fn resolve_address(label: &str, raw: &str) -> String {
    let template = with_state(label, |state| state.settings.clone()).unwrap_or_default();
    address_target(raw, &template)
}

/// `resolve_address` 的纯函数部分（单测直接测它，不必造浏览器状态）。
fn address_target(raw: &str, settings: &BrowserSettings) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("about:")
        || trimmed.starts_with("file:")
    {
        return trimmed.to_string();
    }
    // 像域名的判据：第一段（到第一个 / 之前）带点、整串没空格、不是以点
    // 开头/结尾。这样粘贴「e-hentai.org/g/1/2/」这种没写 scheme 的作品
    // 地址也能直接去，而不是被当成搜索词。
    let host_part = trimmed.split('/').next().unwrap_or("");
    let host_ok = !trimmed.contains(' ')
        && !host_part.starts_with('.')
        && !host_part.ends_with('.')
        && (host_part.contains('.')
            || host_part == "localhost"
            || host_part.starts_with("localhost:"));
    if host_ok {
        return format!("https://{trimmed}");
    }
    settings.search_url_for(trimmed)
}

fn adjust_zoom(label: &str, delta: f64) -> Result<(), String> {
    // 死锁修复（2026-11-24）：navigate/eval/reload/set_zoom/set_position/hide/close 这类
    // 调用会同步派发到主线程并阻塞等结果；主线程的页面回调此时可能正等着拿
    // BROWSERS 锁 → 两边互等，整窗白屏卡死。铁律：持锁期间绝不碰 webview，
    // 锁内只把句柄/数据拿出来，动作全部放到锁外执行。
    let (webview, record_err) = with_state(label, |state| {
        match state.tabs.iter_mut().find(|tab| tab.id == state.active) {
            Some(tab) => {
                let zoom = (tab.zoom + delta).clamp(0.25, 4.0);
                tab.zoom = zoom;
                (Some((tab.webview.clone(), zoom)), None)
            }
            None => (None, Some("浏览器没有激活标签")),
        }
    })
    .ok_or_else(|| "浏览器不存在".to_string())?;
    let result = match webview {
        Some((webview, factor)) => webview
            .set_zoom(factor)
            .map_err(|e| format!("缩放失败: {e}")),
        None => Err(record_err.unwrap_or_default().to_string()),
    };
    // 缩放值现在进状态：不推的话工具栏那个百分比永远停在旧值。
    if result.is_ok() {
        push_state(label);
    }
    result
}

/// 停止加载（刷新键在加载中时的第二种形态）。
///
/// Tauri 2 的 Webview 没有暴露 Stop，页面侧 `window.stop()` 效果等价
/// （中止后续资源请求，已渲染内容保留）。
fn stop_loading(label: &str) -> Result<(), String> {
    let webview = active_webview(label)?;
    webview
        .eval("try { window.stop(); } catch (e) {}")
        .map_err(|error| format!("停止加载失败：{error}"))?;
    let active = with_state(label, |state| state.active.clone()).unwrap_or_default();
    if !active.is_empty() {
        note_tab_loading(label, &active, false);
    }
    Ok(())
}

/// 在标签间循环切换（Ctrl+Tab 语义；到头回绕）。
fn cycle_tab(label: &str, delta: i32) -> Result<(), String> {
    let target = with_state(label, |state| {
        if state.tabs.len() < 2 {
            return String::new();
        }
        let current = state
            .tabs
            .iter()
            .position(|tab| tab.id == state.active)
            .unwrap_or(0) as i32;
        let len = state.tabs.len() as i32;
        let next = ((current + delta) % len + len) % len;
        state.tabs[next as usize].id.clone()
    })
    .ok_or_else(|| "浏览器不存在".to_string())?;
    if target.is_empty() {
        return Ok(());
    }
    switch_tab(label, &target)
}

/// 把「快捷键开关」同步给某条内容页（设置改了要立刻作用于已开标签）。
fn sync_shortcuts_flag(label: &str, webview: &Webview) {
    let on = with_state(label, |state| state.settings.shortcuts).unwrap_or(true);
    let _ = webview.eval(&format!("window.__xkShortcuts = {on};"));
}

fn toolbar_of(label: &str) -> Option<Webview> {
    with_state(label, |state| state.toolbar.clone())
}

/// 油猴跨域 XHR 轮询器。
///
/// 2026-11-26 性能修复：原来每 250ms 遍历**全部标签**、每个标签 2 次 eval（各带
/// 1~2s 超时）。开 4~5 个标签时就是每秒几十次 WebView2 IPC，页面一重（漫画织机）
/// 就明显发卡、甚至看起来死住。现在改成：
/// - 当前标签每轮都服务（织机就在当前页上跑）；
/// - 后台标签**轮转**，每轮只服务一个，标签数不再线性放大开销；
/// - 空标签列表不再 `return`（原来会让轮询线程永久退场）。
fn start_gm_poller(label: &str, app: AppHandle) {
    let label = label.to_string();
    std::thread::spawn(move || {
        let _ = app;
        let mut cursor = 0usize;
        loop {
            std::thread::sleep(GM_XHR_POLL_INTERVAL);
            if with_state(&label, |state| state.embedded && !state.visible).unwrap_or(false) {
                continue;
            }
            let Some(webviews) = tab_webviews(&label) else {
                return;
            };
            if webviews.is_empty() {
                continue;
            }
            let active = active_webview(&label).ok();
            let active_label = active.as_ref().map(|view| view.label().to_string());
            if let Some(view) = active.as_ref() {
                poll_tab_req(&label, view);
                poll_gm_xhr_queue(view);
            }
            if webviews.len() > 1 {
                cursor = (cursor + 1) % webviews.len();
                let view = &webviews[cursor];
                if active_label.as_deref() != Some(view.label()) {
                    poll_tab_req(&label, view);
                    poll_gm_xhr_queue(view);
                }
            }
        }
    });
}

fn tab_webviews(label: &str) -> Option<Vec<Webview>> {
    with_state(label, |state| {
        state
            .tabs
            .iter()
            .filter(|tab| !tab.keep_alive)
            .map(|tab| tab.webview.clone())
            .collect()
    })
}

fn app_of(label: &str) -> Option<AppHandle> {
    with_state(label, |state| state.window.app_handle().clone())
}

/// 内容页请求（右键菜单「在新标签打开」等）：与工具栏同一套队列契约。
///
/// 注意：这里**只认领 `new`，其余动作原样留在队列里**。以前是整条队列
/// 原子清空再过滤——本轮询器（250ms）和工具栏轮询器（200ms）同时在跑，
/// 谁先抢到算谁的，而这里不认识的 back/forward/reload/save 会被直接丢掉，
/// 表现就是「右键菜单/快捷键点了没反应、时灵时不灵」。
/// 认领与保留在同一次 eval 里完成（原子），两边各取所需。
fn poll_tab_req(label: &str, webview: &Webview) {
    // 先看长度：绝大多数轮次队列是空的，不必做认领序列化。
    let pending = eval_json(
        webview,
        "window.__xkReqQ ? window.__xkReqQ.length : 0",
        Duration::from_millis(500),
    )
    .unwrap_or_default()
    .trim()
    .parse::<i64>()
    .unwrap_or(0);
    if pending <= 0 {
        return;
    }
    // 认领 new + save（右键菜单/快捷键的宿主侧动作），其余留给工具栏轮询器。
    // 认领与保留在同一次 eval 里原子完成，两个轮询器按动作分家、互不吞占。
    const CLAIM_NEW_JS: &str = "JSON.stringify((function(){\
var q = window.__xkReqQ || [], take = [], rest = [];\
for (var i = 0; i < q.length; i++) { var it = q[i];\
if (it && (it.action === 'new' || it.action === 'save') && it.url) { take.push(it); } else { rest.push(it); } }\
window.__xkReqQ = rest; return take; })())";
    let raw = match eval_json(webview, CLAIM_NEW_JS, Duration::from_millis(1200)) {
        Ok(raw) if !raw.trim().is_empty() && raw != "[]" => raw,
        _ => return,
    };
    let reqs: Vec<serde_json::Value> = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(_) => return,
    };
    let Some(app) = app_of(label) else {
        return;
    };
    for req in reqs {
        let action = req
            .get("action")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .to_string();
        let Some(url) = req.get("url").and_then(|value| value.as_str()) else {
            continue;
        };
        if url.is_empty() {
            continue;
        }
        match action.as_str() {
            "new" => {
                if let Err(error) = new_tab(&app, label, url, true) {
                    log_for(label, &format!("右键新标签失败：{error}"));
                }
            }
            "save" => save_image_via_host(&app, label, url),
            _ => {}
        }
    }
}

/// 右键「打开原图并另存」的执行体：curl 抓原图（浏览器真实 UA / cookie /
/// 当前页 referer / 系统代理），存进 图片\画匣下载，结果用工具栏提示汇报。
/// 菜单侧（poll_tab_req）和工具栏动作分发侧共用。
fn save_image_via_host(app: &AppHandle, label: &str, url: &str) {
    let Ok(parsed) = Url::parse(url) else {
        toast_toolbar(label, "另存失败：图片地址无效", "bad");
        return;
    };
    // 当前页地址做 referer：图床的防盗链按来源放行，没有会 403。
    let referer = with_state(label, |state| {
        state
            .tabs
            .iter()
            .find(|tab| tab.id == state.active)
            .map(|tab| tab.url.clone())
    })
    .flatten()
    .unwrap_or_default();
    let app_for_save = app.clone();
    let url_for_save = url.to_string();
    let label_for_save = label.to_string();
    let ask_dir = with_state(label, |state| state.settings.save_ask_dir).unwrap_or(false);
    let configured_dir = with_state(label, |state| state.settings.save_dir.clone())
        .unwrap_or_default();
    std::thread::spawn(move || {
        let app = &app_for_save;
        let url = &url_for_save;
        // 目的地优先级：设置开「询问」→ 系统保存对话框（可直接选散图收藏夹
        // 之类的任意文件夹）；否则用设置的默认文件夹；再否则 图片\画匣下载。
        let dest =         if ask_dir {
            use tauri_plugin_dialog::DialogExt;
            let file_name = download_file_name(&parsed);
            // 挂父窗：没父窗的系统对话框可能开在主窗后面，用户只看到「点了没反应」。
            let parent = with_state(&label_for_save, |state| state.window.clone());
            let mut dialog = app_for_save.dialog().file().set_file_name(&file_name);
            if let Some(parent) = parent {
                dialog = dialog.set_parent(&parent);
            }
            let picked = dialog.blocking_save_file();
            match picked {
                Some(path) => match path.into_path() {
                    Ok(path) => path,
                    Err(error) => {
                        toast_toolbar(&label_for_save, &format!("另存失败：路径无效 {error}"), "bad");
                        return;
                    }
                },
                None => {
                    toast_toolbar(&label_for_save, "已取消另存", "ok");
                    return;
                }
            }
        } else {
            let dir = if configured_dir.trim().is_empty() {
                default_download_dir()
            } else {
                std::path::PathBuf::from(configured_dir.trim())
            };
            let _ = std::fs::create_dir_all(&dir);
            dir.join(download_file_name(&parsed))
        };
        let mut command = crate::netdl::curl_base();
        let cookie = crate::netdl::cookie_for(app, url);
        if !cookie.is_empty() {
            command.arg("-H").arg(format!("Cookie: {cookie}"));
        }
        if !referer.trim().is_empty() {
            command.arg("-e").arg(&referer);
        }
        if let Some(proxy) = crate::netdl::proxy_arg() {
            command.arg("--proxy").arg(proxy);
        }
        command.arg("--fail").arg("--max-time").arg("120");
        let outcome = command.arg("-o").arg(&dest).arg(url).output();
        // 空/失败的残留文件清掉，别让用户在下载目录里捡到 0 字节的假图。
        let ok = match &outcome {
            Ok(output) if output.status.success() => {
                std::fs::metadata(&dest).map(|meta| meta.len() > 0).unwrap_or(false)
            }
            _ => false,
        };
        if ok {
            // 报真实路径：之前固定写「已另存到 图片\画匣下载」，选了别处也这么提示，
            // 用户根本不知道图落在哪（管理员 2026-11-27）。
            toast_toolbar(&label_for_save, &format!("已另存：{}", dest.display()), "ok");
        } else {
            let _ = std::fs::remove_file(&dest);
            log_for(&label_for_save, &format!("另存原图失败：{url}"));
            toast_toolbar(&label_for_save, "另存失败：原图拉不下来", "bad");
        }
    });
}

/// 油猴跨域 XHR：轮询页面侧 `window.__xkGmXhr` 队列，把 pending 的请求用
/// curl 发出去，结果写回队列，页面侧垫片轮到自己时 resolve。
/// 页面始终拿不到 IPC，跨域能力由宿主进程代劳——安全边界不变。
/// 页内「认领」脚本：把所有 pending 条目原子地置成 running 并原样带回。
///
/// 取内容与改状态必须在同一次 eval 里完成。以前是「读一遍 → Rust 判 pending
/// → 阻塞发请求 → 写回」，而轮询间隔只有 250ms：一个慢请求（图片动辄几秒）
/// 就能让同一批里的其余条目被反复重发，也会把这一整条轮询线程（连工具栏
/// 请求一起）堵住。现在认领即置忙，真正的 curl 放到独立线程并发跑。
const GM_CLAIM_SCRIPT: &str = "JSON.stringify((function(){\
var q = window.__xkGmXhr, out = {}; if (!q || !q.items) return out;\
for (var k in q.items) { var it = q.items[k];\
if (it && it.state === 'pending' && !it.aborted) { it.state = 'running'; out[k] = it; } }\
return out; })())";

/// 同时在飞的 GM 跨域请求上限。漫画织机的批量下载会一次抛十几个，
/// 全放出去会互相抢带宽还容易触发站点限流；超出的留在 pending 下一轮再取。
const GM_XHR_MAX_INFLIGHT: usize = 6;
static GM_XHR_INFLIGHT: AtomicUsize = AtomicUsize::new(0);
static GM_XHR_SEQ: AtomicU64 = AtomicU64::new(0);

fn poll_gm_xhr_queue(webview: &Webview) {
    // 这里不再先跑 window_is_alive 探针：那也是次 IPC，而 eval 本身在标签已关时
    // 就会返回 Err，等于自带存活判定。
    if GM_XHR_INFLIGHT.load(Ordering::Relaxed) >= GM_XHR_MAX_INFLIGHT {
        return;
    }
    let raw = match eval_json(webview, GM_CLAIM_SCRIPT, Duration::from_secs(2)) {
        Ok(raw) if !raw.trim().is_empty() && raw != "{}" => raw,
        _ => return,
    };
    let items: HashMap<String, serde_json::Value> = match serde_json::from_str(&raw) {
        Ok(items) => items,
        Err(_) => return,
    };

    for (id, item) in items {
        let url = item
            .get("url")
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string();
        if url.is_empty() {
            continue;
        }
        let method = item
            .get("method")
            .and_then(|value| value.as_str())
            .unwrap_or("GET")
            .to_string();
        let data = item
            .get("data")
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string();
        // blob / arraybuffer 说明脚本要的是字节，不是文本 —— 走 base64 回传。
        let response_type = item
            .get("responseType")
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string();
        let binary = matches!(response_type.as_str(), "blob" | "arraybuffer");
        // 脚本挂了 onprogress 才开进度探针——没挂就别每 150ms 白 eval 一次。
        let has_progress = item
            .get("hasProgress")
            .and_then(|value| value.as_bool())
            .unwrap_or(false);
        let mut headers: Vec<(String, String)> = Vec::new();
        if let Some(map) = item.get("headers").and_then(|value| value.as_object()) {
            for (key, value) in map {
                if let Some(value) = value.as_str() {
                    headers.push((key.clone(), value.to_string()));
                }
            }
        }

        GM_XHR_INFLIGHT.fetch_add(1, Ordering::Relaxed);
        let webview = webview.clone();
        std::thread::spawn(move || {
            let mut probe = has_progress.then(|| ProgressProbe::new(&webview, &id));
            // 取消探针总开：文本请求也可能是大 JSON/慢接口，点了取消同样该停。
            let mut canceller = CancelProbe::new(&webview, &id);
            let mut outcome = curl_xhr(
                &url,
                &method,
                &headers,
                &data,
                binary,
                probe.as_mut().map(|probe| probe as &mut dyn ProgressSink),
                Some(&mut canceller as &mut dyn Canceller),
            );
            // 自动重试（管理员 2026-11-26：织机下载报错，还得手动重来）：
            // 图床偶发超时/断流占报错的大头。只重试幂等的 GET，且页面主动
            // abort 的不算失败、不重试；最多再补 2 次，间隔递增。
            let mut retries = 0u32;
            while outcome.error && !outcome.aborted && retries < 2 {
                if !method.eq_ignore_ascii_case("GET") {
                    break;
                }
                retries += 1;
                std::thread::sleep(std::time::Duration::from_millis(800 * u64::from(retries)));
                if canceller.cancelled() {
                    break;
                }
                probe = has_progress.then(|| ProgressProbe::new(&webview, &id));
                outcome = curl_xhr(
                    &url,
                    &method,
                    &headers,
                    &data,
                    binary,
                    probe.as_mut().map(|probe| probe as &mut dyn ProgressSink),
                    Some(&mut canceller as &mut dyn Canceller),
                );
            }
            let result = serde_json::json!({
                "state": "done",
                "status": outcome.status,
                "responseText": outcome.text,
                "responseB64": outcome.base64,
                "responseHeaders": outcome.headers,
                "error": outcome.error,
                "errorText": outcome.error_text,
                "aborted": outcome.aborted,
            })
            .to_string();
            let script = format!(
                "(function(){{ var q = window.__xkGmXhr && window.__xkGmXhr.items['{id}']; \
                 if (!q) return; var r = {result}; \
                 q.state = r.state; q.status = r.status; q.responseText = r.responseText; \
                 q.responseB64 = r.responseB64; q.responseHeaders = r.responseHeaders; \
                 q.error = r.error; q.errorText = r.errorText; q.aborted = r.aborted; }})();",
                id = id.replace('\\', "\\\\").replace('\'', "\\'"),
                result = result.replace('\'', "\\'"),
            );
            let _ = webview.eval(&script);
            GM_XHR_INFLIGHT.fetch_sub(1, Ordering::Relaxed);
        });
    }
}

/// 脚本没显式指定 UA 时补的默认值。图床/图库普遍按 UA 拦 curl 的裸请求，
/// 不带 UA 会直接 403，脚本那边只会看到「下载失败」而不知为何。
const DEFAULT_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0";

/// 二进制回传上限。再大就把单个响应序列化成几十 MB 的 JS 字面量去 eval，
/// 页面会明显卡顿；正常漫画单页远低于这个尺寸。
const GM_XHR_MAX_BINARY: usize = 48 * 1024 * 1024;

/// GM 跨域请求的结果。
///
/// `text` 与 `base64` 二选一：脚本要 `blob`/`arraybuffer` 时只填 base64。
/// 以前不管 `responseType` 一律按 UTF-8 文本回，漫画织机取图片就拿到一串
/// U+FFFD，画出来是空白、批量下载必然失败（2026-11-23 补）。
struct XhrOutcome {
    status: u16,
    text: String,
    base64: String,
    headers: String,
    error: bool,
    /// 传输失败时的说明（含 URL）。漫画织机的 `onerror` 里会直接拿它做
    /// `response.error.match(/https?:\/\/.../)` 提域名报错文案——留空或
    /// undefined 会让它自己的回调抛异常、Promise 永不 settle，界面永远
    /// 转圈（2026-11-23 补）。
    error_text: String,
    /// 被页面 `abort()` 取消（curl 子进程已 kill，不是「网络失败」）。
    aborted: bool,
}

/// 取消探针：curl 跑的过程中问一句「页面还要不要结果」。
///
/// 以前 `abort()` 只是页面自己停掉定时器，curl 那头照样把整个文件下完——
/// 用户点了取消，磁盘和带宽还在被吃（织机一次十几张图尤其明显）。
trait Canceller {
    /// 返回 true 表示页面已经放弃这个请求，宿主应立刻杀子进程。
    fn cancelled(&mut self) -> bool;
}

/// 靠 eval 读页面队列里的 `aborted` 标记。
///
/// 用 `eval_with_callback` + 非阻塞 `try_recv`：发起查询立刻返回，结果在
/// 回调里进 channel，主循环不为此等待（否则采样节奏会被拖成 2 秒一次）。
struct CancelProbe {
    webview: Webview,
    id: String,
    tx: mpsc::Sender<bool>,
    rx: mpsc::Receiver<bool>,
    last_probe: std::time::Instant,
    aborted: bool,
}

impl CancelProbe {
    fn new(webview: &Webview, id: &str) -> Self {
        let (tx, rx) = mpsc::channel::<bool>();
        Self {
            webview: webview.clone(),
            id: id.to_string(),
            tx,
            rx,
            // 立刻探一次（页面可能在认领后马上放弃）。
            last_probe: std::time::Instant::now() - Duration::from_secs(1),
            aborted: false,
        }
    }
}

impl Canceller for CancelProbe {
    fn cancelled(&mut self) -> bool {
        if self.aborted {
            return true;
        }
        // 800ms 一次：取消是人的操作，不需要毫秒级响应；织机一次十几个
        // 并发，探得太勤会白烧 eval。
        if self.last_probe.elapsed() >= Duration::from_millis(800) {
            self.last_probe = std::time::Instant::now();
            let id = self.id.replace('\\', "\\\\").replace('\'', "\\'");
            let script = format!(
                "JSON.stringify(!!(window.__xkGmXhr && window.__xkGmXhr.items['{id}'] && \
                 window.__xkGmXhr.items['{id}'].aborted))"
            );
            let tx = self.tx.clone();
            let _ = self.webview.eval_with_callback(&script, move |value| {
                let _ = tx.send(value.contains("true"));
            });
        }
        while let Ok(flag) = self.rx.try_recv() {
            self.aborted = flag;
        }
        self.aborted
    }
}

/// 下载进度出口。抽象成 trait 是为了能在单测里换成计数器，不用造 Webview。
trait ProgressSink {
    fn report(&mut self, loaded: u64, total: u64);
}

/// 把 curl 已落盘的字节数转给页面的 `onprogress`。
struct ProgressProbe {
    webview: Webview,
    id: String,
    last_loaded: u64,
    last_total: u64,
}

impl ProgressProbe {
    fn new(webview: &Webview, id: &str) -> Self {
        Self {
            webview: webview.clone(),
            id: id.to_string(),
            // 用 u64::MAX 起手，保证第一次 report（哪怕 0 字节）也会发出去。
            last_loaded: u64::MAX,
            last_total: u64::MAX,
        }
    }
}

impl ProgressSink for ProgressProbe {
    fn report(&mut self, loaded: u64, total: u64) {
        if loaded == self.last_loaded && total == self.last_total {
            return;
        }
        self.last_loaded = loaded;
        self.last_total = total;
        let script = format!(
            "(function(){{ var q = window.__xkGmXhr && window.__xkGmXhr.items['{id}']; \
             if (!q || !q.onProgress) return; \
             try {{ q.onProgress({loaded}, {total}); }} catch (e) {{}} }})();",
            id = self.id.replace('\\', "\\\\").replace('\'', "\\'"),
            loaded = loaded,
            total = total,
        );
        let _ = self.webview.eval(&script);
    }
}

/// 用 Windows 自带 curl 执行 GM 跨域请求。
///
/// 有进度出口时不走 `output()` 阻塞等待，而是 spawn 后每 150ms 看一眼
/// 落盘文件大小，把 `loaded/total` 报给页面。`total` 从响应头里的
/// `Content-Length` 取，拿不到就报 0（页面那边对应 `lengthComputable=false`）。
fn curl_xhr(
    url: &str,
    method: &str,
    headers: &[(String, String)],
    data: &str,
    binary: bool,
    mut progress: Option<&mut dyn ProgressSink>,
    mut cancel: Option<&mut dyn Canceller>,
) -> XhrOutcome {
    let seq = GM_XHR_SEQ.fetch_add(1, Ordering::Relaxed);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_millis())
        .unwrap_or(0);
    let dir = std::env::temp_dir();
    let stem = format!("xk-gm-{}-{}-{}", std::process::id(), stamp, seq);
    let body_path = dir.join(format!("{stem}.bin"));
    let head_path = dir.join(format!("{stem}.hdr"));

    let mut command = std::process::Command::new("curl");
    // GUI 子系统进程拉控制台程序，不带 CREATE_NO_WINDOW 每次都会闪一个黑窗口；
    // 打开网页标签时 GM 请求成片并发，用户看到的就是满屏 curl.exe 窗口。
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
        // -S 才把错误打到 stderr（-s 会连错误一起吞掉），错误文本要给页面。
        .arg("-sS")
        // 图片 CDN 几乎都是 302 跳到实际地址，不跟就只能拿到一段空壳 HTML。
        .arg("-L")
        .arg("--max-redirs")
        .arg("10")
        .arg("--max-time")
        .arg(if binary { "180" } else { "60" })
        // 连接建立限时：直连已死（需要走代理）的站点别傻等系统默认超时，
        // 15 秒内连不上就报错给脚本，让它走自己的重试/onerror。
        .arg("--connect-timeout")
        .arg("15")
        // 头与体分两个文件：二进制体里随时会出现 "\r\n\r\n"，把它们混在
        // 一个输出流里没法可靠切分（旧实现用 `-i`，再被 from_utf8_lossy
        // 过一遍，字节早就废了）。
        .arg("-D")
        .arg(&head_path)
        .arg("-o")
        .arg(&body_path)
        .arg("-X")
        .arg(method)
        .arg(url);
    if !headers
        .iter()
        .any(|(key, _)| key.eq_ignore_ascii_case("user-agent"))
    {
        command.arg("-A").arg(DEFAULT_UA);
    }
    // 关键修复（2026-11-27 管理员反馈「漫画织机对 18comic 全部 timeout」）：
    // 这条 curl 一直没接代理——WebView2 走系统代理能开 18comic，织机的图片
    // 请求却用 curl 裸连直连出口，直连不通就整页 Error: timeout。jm_api /
    // netdl 的 curl 早就接了 proxy_arg()（11-26 修过同类事故），这里补齐。
    if let Some(proxy) = crate::netdl::proxy_arg() {
        command.arg("--proxy").arg(proxy);
    }
    for (key, value) in headers {
        command.arg("-H").arg(format!("{key}: {value}"));
    }
    if !data.is_empty() && method != "GET" {
        command.arg("--data").arg(data);
    }
    command.stdout(Stdio::null()).stderr(Stdio::piped());

    let spawned = command.spawn();
    let mut aborted = false;
    let (success, stderr_text) = match spawned {
        Ok(mut child) => {
            // 边下边报进度：文件大小就是已收字节数。
            let mut exited = None;
            loop {
                // 页面点了 abort：立刻杀子进程，别再白下几十兆。
                if let Some(probe) = &mut cancel {
                    if probe.cancelled() {
                        aborted = true;
                        let _ = child.kill();
                        // 不再 child.wait()：实测在 Windows 上 kill 后等它
                        // 回收会把整条线程挂住（进程已经 TerminateProcess，
                        // 句柄随作用域释放即可）。
                        break;
                    }
                }
                match child.try_wait() {
                    Ok(Some(status)) => {
                        exited = Some(status);
                        break;
                    }
                    Ok(None) => {
                        if let Some(sink) = &mut progress {
                            let loaded = std::fs::metadata(&body_path)
                                .map(|meta| meta.len())
                                .unwrap_or(0);
                            let total = content_length_of(&head_path);
                            sink.report(loaded, total);
                        }
                        std::thread::sleep(Duration::from_millis(150));
                    }
                    Err(_) => break,
                }
            }
            // 取消时不要读 stderr：子进程刚被 kill，管道可能还没彻底关，
            // read_to_string 会一直等 EOF（实测能把测试挂住 60 秒）。
            let stderr_text = if aborted {
                let _ = child.stderr.take();
                String::new()
            } else {
                child
                    .stderr
                    .take()
                    .and_then(|mut pipe| {
                        use std::io::Read;
                        let mut buffer = String::new();
                        pipe.read_to_string(&mut buffer).ok().map(|_| buffer)
                    })
                    .unwrap_or_default()
            };
            // 收尾补一次：最后一块写完后 curl 立刻退出，循环里可能还没轮到
            // 那次 150ms 的采样，进度条就会停在 99%。
            if let Some(sink) = &mut progress {
                let loaded = std::fs::metadata(&body_path)
                    .map(|meta| meta.len())
                    .unwrap_or(0);
                let total = content_length_of(&head_path);
                sink.report(loaded, total);
            }
            match exited {
                Some(status) => (status.success(), stderr_text),
                None => (false, stderr_text),
            }
        }
        Err(_) => (false, String::new()),
    };

    let head_raw = std::fs::read(&head_path)
        .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
        .unwrap_or_default();
    let body_bytes = std::fs::read(&body_path).unwrap_or_default();
    let _ = std::fs::remove_file(&body_path);
    let _ = std::fs::remove_file(&head_path);

    let (status, headers_text) = parse_header_dump(&head_raw);
    let error = !success && status == 0;
    let error_text = if error {
        let detail = stderr_text.trim();
        if detail.is_empty() {
            format!("curl: 请求失败 {url}")
        } else {
            format!("{} {url}", detail.replace('\n', " "))
        }
    } else {
        String::new()
    };
    if binary && body_bytes.len() > GM_XHR_MAX_BINARY {
        return XhrOutcome {
            status,
            text: String::new(),
            base64: String::new(),
            headers: headers_text,
            error: true,
            error_text: format!(
                "响应超过 {}MB 上限，未回传：{url}",
                GM_XHR_MAX_BINARY / 1024 / 1024
            ),
            aborted,
        };
    }
    // 被取消的请求不回半截数据：页面那边只认「已取消」，不会拿残缺字节
    // 去拼图片（半张图比没有更糟）。
    XhrOutcome {
        status,
        text: if aborted {
            String::new()
        } else if binary {
            String::new()
        } else {
            String::from_utf8_lossy(&body_bytes).to_string()
        },
        base64: if !aborted && binary && !body_bytes.is_empty() {
            BASE64.encode(&body_bytes)
        } else {
            String::new()
        },
        headers: headers_text,
        error: if aborted { false } else { error },
        error_text,
        aborted,
    }
}

/// 从 `curl -D` 的头文件里读 `Content-Length`（取最后一次出现的值，
/// 重定向后真正的响应在最后）。读不到就当 0 —— 分块传输本来也没有。
fn content_length_of(path: &std::path::Path) -> u64 {
    let Ok(raw) = std::fs::read(path) else {
        return 0;
    };
    let text = String::from_utf8_lossy(&raw);
    let mut total = 0u64;
    for line in text.lines() {
        let line = line.trim();
        if line.len() < 15 {
            continue;
        }
        let (name, value) = line.split_at(15);
        if name.eq_ignore_ascii_case("content-length:") {
            if let Ok(parsed) = value.trim().parse::<u64>() {
                total = parsed;
            }
        }
    }
    total
}

/// 解析 `curl -D` 抓下来的响应头。跟重定向时这份文件里会有多段，
/// 取**最后一段**（真正的响应）；返回（状态码, 该段头文本）。
fn parse_header_dump(raw: &str) -> (u16, String) {
    let mut status = 0u16;
    let mut headers = String::new();
    for block in raw.split("\r\n\r\n") {
        let block = block.trim_start_matches("\r\n");
        let Some(first) = block.lines().next() else {
            continue;
        };
        let Some(value) = first.trim().strip_prefix("HTTP/") else {
            continue;
        };
        // "HTTP/1.1 200 OK" 去掉前缀是 "1.1 200 OK"，版本号在第 0 位。
        if let Some(code) = value.split_whitespace().nth(1) {
            if let Ok(parsed) = code.parse::<u16>() {
                if parsed > 0 {
                    status = parsed;
                    headers = block.trim_end().to_string();
                }
            }
        }
    }
    (status, headers)
}

fn log_for(label: &str, message: &str) {
    if let Some(log) =
        with_state(label, |state| state.opts.log.clone()).flatten()
    {
        log(message);
    }
}

fn note_tab_url(label: &str, tab_id: &str, url: &str) {
    with_state(label, |state| {
        if let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == tab_id) {
            tab.url = url.to_string();
        }
    });
    push_state(label);
}
/// 页面标题变化（之前完全没接这个事件，标签芯片只能显示 URL）。
fn note_tab_title(label: &str, tab_id: &str, title: &str) {
    with_state(label, |state| {
        if let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == tab_id) {
            tab.title = title.to_string();
        }
    });
    push_state(label);
}

/// 加载开始/结束（工具栏刷新按钮靠它显示转圈与「停止」）。
fn note_tab_loading(label: &str, tab_id: &str, loading: bool) {
    with_state(label, |state| {
        if let Some(tab) = state.tabs.iter_mut().find(|tab| tab.id == tab_id) {
            tab.loading = loading;
        }
    });
    push_state(label);
}

/// 把最新状态（标签列表/激活项/当前 URL/缩放/加载中/设置）写进工具栏页。
fn push_state(label: &str) {
    let Some(toolbar) = toolbar_of(label) else {
        return;
    };
    let mut bar_changed = false;
    let state_json = with_state(label, |state| {
        // M6：书签栏可见性翻转 → 工具栏总高变化，闭包外触发一次 reposition
        let visible = bar_visible_of(state);
        if state.last_bar_visible != visible {
            state.last_bar_visible = visible;
            bar_changed = true;
        }
        let tabs: Vec<serde_json::Value> = state
            .tabs
            .iter()
            .filter(|tab| !tab.keep_alive)
            .map(|tab| {
                serde_json::json!({
                    "id": tab.id,
                    "title": if tab.title.is_empty() { tab.url.clone() } else { tab.title.clone() },
                    "url": tab.url,
                    "active": tab.id == state.active,
                })
            })
            .collect();
        let active = state.tabs.iter().find(|tab| tab.id == state.active);
        let active_url = active.map(|tab| tab.url.clone()).unwrap_or_default();
        // 1.3.2：URL 不变就用缓存；收藏变更时 push_bookmarks 会清空缓存。
        if state.bookmark_checked_url != active_url {
            state.bookmark_checked_url = active_url.clone();
            state.bookmark_hit = !active_url.is_empty()
                && crate::bookmarks::contains(state.window.app_handle(), &active_url);
        }
        let bookmarked = state.bookmark_hit;
        serde_json::json!({
            "label": label,
            "tabs": tabs,
            "activeUrl": active_url,
            // 缩放/加载态必须进状态：工具栏原来自己维护 zoomPct，切标签后
            // 显示停在别的标签的百分比上，看着就像「缩放键坏了」。
            "zoom": active.map(|tab| tab.zoom).unwrap_or(1.0),
            "loading": active.map(|tab| tab.loading).unwrap_or(false),
            // M6①：当前页是否已收藏（⭐ 填充态）。
            "bookmarked": bookmarked,
            // M6：书签栏可见性（JS 跟随渲染第二行；高度由 reposition 同步调）
            "barVisible": bar_visible_of(state),
            "embedded": state.embedded,
            "settings": state.settings,
        })
        .to_string()
    })
    .unwrap_or_else(|| "{}".to_string());
    let unchanged = with_state(label, |state| {
        if state.last_pushed == state_json {
            true
        } else {
            state.last_pushed = state_json.clone();
            false
        }
    })
    .unwrap_or(true);
    if unchanged {
        return;
    }
    let _ = toolbar.eval(&format!("window.__xkState = {state_json};"));
    // 可见性翻转要在状态推给 JS 的同时把摆位挪好，两侧行为保持一致。
    if bar_changed {
        reposition(label);
    }
}

fn is_embedded(label: &str) -> bool {
    with_state(label, |state| state.embedded).unwrap_or(false)
}

/// M6：把收藏全量数据（folders + items）推给工具栏页。
/// 书签栏 / 收藏夹下拉 / 编辑面板共用这一份数据（`window.__xkBookmarks`）。
/// 不塞进 push_state：条目带 favicon dataURL 时体积可能很大，200ms 轮询推不动。
pub(crate) fn push_bookmarks(label: &str) {
    let Some(toolbar) = toolbar_of(label) else {
        return;
    };
    let Some(app) = with_state(label, |state| state.window.app_handle().clone()) else {
        return;
    };
    let json = serde_json::to_string(&crate::bookmarks::store(&app))
        .unwrap_or_else(|_| "{\"folders\":[],\"items\":[]}".to_string());
    // 收藏变更：让下一轮 push_state 重算 ⭐ 状态（缓存失效）。
    with_state(label, |state| {
        state.bookmark_checked_url.clear();
    });
    let _ = toolbar.eval(&format!(
        "window.__xkBookmarks = {json}; if (window.__xkBookmarksReady) window.__xkBookmarksReady();"
    ));
}

/// 内置模式：同步 React 占位矩形（逻辑像素），随即重摆。
pub fn embed_sync(label: &str, x: f64, y: f64, w: f64, h: f64) -> Result<(), String> {
    with_state(label, |state| {
        state.embedded = true;
        state.embed_rect = Some((x, y, w, h));
    })
    .ok_or_else(|| "浏览器不存在".to_string())?;
    reposition(label);
    Ok(())
}

/// 内置模式：整体显/隐（切标签、开模态时用；原生子 webview 盖不住 React 模态）。
pub fn embed_show(label: &str, visible: bool) -> Result<(), String> {
    #[allow(clippy::type_complexity)]
    let parts: (Webview, Vec<(Webview, bool, bool, bool)>, Option<Webview>) =
        with_state(label, |state| {
            state.visible = visible;
            (
                state.toolbar.clone(),
                state
                    .tabs
                    .iter_mut()
                    .map(|tab| {
                        let suspend = !visible && !tab.keep_alive && !tab.suspended;
                        let resume = visible && tab.suspended;
                        if suspend {
                            tab.suspended = true;
                        }
                        if resume {
                            tab.suspended = false;
                        }
                        (tab.webview.clone(), tab.keep_alive, suspend, resume)
                    })
                    .collect(),
                state.settings_view.clone(),
            )
        })
        .ok_or_else(|| "浏览器不存在".to_string())?;
    let (toolbar, tabs, settings_view) = parts;
    let apply = |webview: &Webview| {
        if visible {
            let _ = webview.show();
        } else {
            let _ = webview.hide();
        }
    };
    apply(&toolbar);
    for (webview, keep_alive, suspend, resume) in &tabs {
        if *keep_alive {
            let _ = webview.hide();
            continue;
        }
        if *resume {
            set_tab_suspended(webview, false);
        }
        apply(webview);
        if *suspend {
            set_tab_suspended(webview, true);
        }
    }
    if let Some(view) = &settings_view {
        apply(view);
    }
    Ok(())
}

/// 内置模式：整体拆除（只关 webview，绝不碰宿主窗口），并从状态表摘除。
pub fn embed_close(label: &str) -> Result<(), String> {
    let parts = with_state(label, |state| {
        (
            state.toolbar.clone(),
            state.window.clone(),
            state
                .tabs
                .iter()
                .map(|tab| tab.webview.clone())
                .collect::<Vec<_>>(),
            state.settings_view.clone(),
        )
    })
    .ok_or_else(|| "浏览器不存在".to_string())?;
    let (toolbar, window, tabs, settings_view) = parts;
    let _ = toolbar.close();
    for webview in tabs {
        let _ = webview.close();
    }
    if let Some(view) = settings_view {
        let _ = view.close();
    }
    if let Ok(mut map) = BROWSERS.lock() {
        map.remove(label);
    }
    if let Ok(mut owner) = KEEPALIVE_OWNER.lock() {
        if owner.as_deref() == Some(label) {
            *owner = None;
        }
    }
    // 通知外壳：内嵌浏览器整个拆掉了（最后一个内容标签被 Ctrl+W 关掉等）。
    // 壳的 BrowserHost 收到后把对应的网页标签一并关掉——不然标签还在、
    // 内容区只剩一块黑（管理员 2026-11-28「Ctrl+W 直接黑了」）。
    {
        use tauri::Emitter;
        let _ = window.app_handle().emit("huaxia://browser-closed", label.to_string());
    }
    Ok(())
}

/// 宿主窗口销毁时兜底：把挂在这个窗口上的内嵌引擎全部拆掉。
///
/// 正常路径是前端 BrowserHost 卸载时调 `d2_embed_close`；但拆出的独立窗
/// 被直接关掉时 React 的 cleanup 未必来得及跑，引擎会残留在 BROWSERS 里
/// （toolbar webview 的句柄还指着已销毁的窗口）。这里按宿主 label 兜底清一遍。
/// 返回清理掉的引擎数。
pub fn close_embeds_hosted_by(host_label: &str) -> usize {
    // 持锁期间只收集 label，绝不调 webview（见 reposition 顶部的死锁铁律）。
    let labels: Vec<String> = {
        let Ok(map) = BROWSERS.lock() else {
            return 0;
        };
        map.iter()
            .filter(|(_, state)| state.window.label() == host_label)
            .map(|(label, _)| label.clone())
            .collect()
    };
    let count = labels.len();
    for label in labels {
        let _ = embed_close(&label);
    }
    count
}

/// 窗口尺寸变化时重排工具栏与全部内容标签。
fn reposition(label: &str) {
    // 死锁修复（2026-11-24）：navigate/eval/reload/set_zoom/set_position/hide/close 这类
    // 调用会同步派发到主线程并阻塞等结果；主线程的页面回调此时可能正等着拿
    // BROWSERS 锁 → 两边互等，整窗白屏卡死。铁律：持锁期间绝不碰 webview，
    // 锁内只把句柄/数据拿出来，动作全部放到锁外执行。
    let Some((window, toolbar, tabs, settings_view, rect)) = with_state(label, |state| {
        (
            state.window.clone(),
            state.toolbar.clone(),
            state
                .tabs
                .iter()
                .map(|tab| tab.webview.clone())
                .collect::<Vec<_>>(),
            state.settings_view.clone(),
            if state.embedded {
                state.embed_rect
            } else {
                None
            },
        )
    })
    else {
        return;
    };
    // 内置模式：占位矩形（逻辑像素 x,y,w,h）驱动摆位；没同步过就先不摆。
    let (origin_x, origin_y, width, height) = match rect {
        Some((x, y, w, h)) => (x, y, w, h),
        None => {
            if is_embedded(label) {
                return;
            }
            // scale_factor / inner_size 同样走主线程，一并放到锁外。
            let scale = window.scale_factor().unwrap_or(1.0);
            let Ok(inner) = window.inner_size() else {
                return;
            };
            (
                0.0,
                0.0,
                inner.width as f64 / scale,
                inner.height as f64 / scale,
            )
        }
    };
    // M6：书签栏可见时工具栏多占一行，内容区 top/高同步平移。
    let bar_total = toolbar_height(label);
    // 1.3.0 性能核心：Rect 没变就一个原生调用都不发。前端 800ms 兜底 sync
    // 每轮都会走到这里，原来对每条 webview 做 set_position + set_size（4 次
    // 主线程派发 × N 标签），这是多开后 CPU 一直下不来的主要来源。
    let key = (origin_x, origin_y, width, height, bar_total);
    if with_state(label, |state| {
        if state.last_rect == Some(key) {
            true
        } else {
            state.last_rect = Some(key);
            false
        }
    })
    .unwrap_or(false)
    {
        return;
    }
    let _ = toolbar.set_position(LogicalPosition::new(origin_x, origin_y));
    let _ = toolbar.set_size(LogicalSize::new(width, bar_total));
    for webview in tabs {
        let _ = webview.set_position(LogicalPosition::new(origin_x, origin_y + bar_total));
        let _ = webview.set_size(LogicalSize::new(width, height - bar_total));
    }
    // 设置浮层是悬浮卡片：摆位变化时重新居中，不再铺满整窗
    // （1.1.97 悬浮窗化——以前这里会把它重置回整窗，卡片尺寸立刻被冲掉）。
    if let Some(view) = settings_view {
        let card_w = (width - 24.0).clamp(360.0, 540.0);
        let card_h = (height - 24.0).clamp(420.0, 640.0);
        let _ = view.set_position(LogicalPosition::new(
            origin_x + ((width - card_w) / 2.0).max(0.0),
            origin_y + ((height - card_h) / 2.0).max(0.0),
        ));
        let _ = view.set_size(LogicalSize::new(card_w, card_h));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_name_sanitizes_illegal_windows_chars() {
        // 织机打包名常带 `?` `:`（e-hentai 标题原样），不清洗会让 SetResultFilePath 失败。
        let dest = std::path::Path::new("C:/Users/x/Downloads/[Circle] Title? Vol:1.zip");
        let name = archive_name_from(dest).expect("zip 应该被识别");
        assert!(!name.contains('?'));
        assert!(!name.contains(':'));
        assert!(name.ends_with(".zip"), "扩展名要留住：{name}");
        assert!(name.contains("Circle"), "标题部分要留住：{name}");
    }

    #[test]
    fn media_downloads_are_not_treated_as_archives() {
        // 右键「打开原图并另存」走的是网页下载，不能当成图集去导入。
        assert!(is_media_download(std::path::Path::new("C:/x/原图.jpg")));
        assert!(is_media_download(std::path::Path::new("C:/x/a.PNG")));
        assert!(!is_media_download(std::path::Path::new(
            "C:/x/(C102) [Circle] Title.zip"
        )));
    }

    #[test]
    fn media_download_keeps_suggested_name() {
        // blob URL 没有可用文件名，必须用 WebView2 给的建议名，别退化成 download.bin。
        let url = Url::parse("blob:https://example.com/f59a13ae-8318").unwrap();
        let dest = std::path::Path::new("C:/Users/x/Downloads/原图测试.png");
        assert_eq!(safe_download_name(dest, &url), "原图测试.png");
    }

    #[test]
    fn archive_name_rejects_non_archives() {
        assert!(archive_name_from(std::path::Path::new("C:/a/b.png")).is_none());
        // blob 下载丢了扩展名的情况：交给魔数嗅探兜底，这里不硬猜。
        assert!(archive_name_from(std::path::Path::new("C:/a/6f1c-2b")).is_none());
    }

    #[test]
    fn parse_header_dump_takes_final_response() {
        // curl -L 跟一次 302 后，头文件里是两段，要取最后一段的状态与头。
        let raw = "HTTP/1.1 302 Found\r\nLocation: https://b/\r\n\r\n\
                   HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\n\r\n";
        let (status, headers) = parse_header_dump(raw);
        assert_eq!(status, 200, "取最后一段响应的状态码");
        assert!(headers.contains("200 OK"));
        assert!(headers.contains("Content-Type: image/jpeg"));
        assert!(!headers.contains("Location:"), "不该残留重定向那段的头");
    }

    #[test]
    fn parse_header_dump_handles_http2_and_continue() {
        let raw = "HTTP/1.1 100 Continue\r\n\r\nHTTP/2 206 Partial Content\r\nContent-Length: 12\r\n\r\n";
        let (status, headers) = parse_header_dump(raw);
        assert_eq!(status, 206);
        assert!(headers.starts_with("HTTP/2 206"));
    }

    #[test]
    fn parse_header_dump_on_garbage_returns_zero() {
        assert_eq!(parse_header_dump(""), (0, String::new()));
        assert_eq!(parse_header_dump("not a header"), (0, String::new()));
    }

    #[test]
    fn binary_body_survives_base64_roundtrip() {
        // 二进制体里带 CRLFCRLF（旧实现按这个切头/体，必然把图切坏）。
        let bytes: Vec<u8> = (0u8..=255).chain([13, 10, 13, 10, 0, 255]).collect();
        let encoded = BASE64.encode(&bytes);
        let decoded = BASE64.decode(encoded.as_bytes()).expect("base64 应可解码");
        assert_eq!(decoded, bytes);
        assert!(encoded.chars().all(|c| c.is_ascii()), "回传串必须是纯 ASCII");
    }

    /// 起一个只回一次的极简 HTTP 服务，返回（地址, 收工句柄）。
    fn serve_once(body: Vec<u8>, content_type: &str) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("绑本地端口");
        let port = listener.local_addr().unwrap().port();
        let content_type = content_type.to_string();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut scratch = [0u8; 2048];
                let _ = stream.read(&mut scratch);
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\n\
                     Content-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&body);
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}/page.jpg"), handle)
    }

    fn curl_ready() -> bool {
        std::process::Command::new("curl")
            .arg("--version")
            .output()
            .is_ok()
    }

    #[test]
    fn curl_xhr_keeps_binary_bytes_intact() {
        if !curl_ready() {
            return; // Windows 10+ 自带 curl；没有就跳过，不算失败
        }
        // 体里塞 JPEG 头、CRLFCRLF、非 UTF-8 字节：旧实现 `-i` + 按 "\r\n\r\n"
        // 切分 + from_utf8_lossy，这三步任一步都足以把这几个字节弄坏。
        let body: Vec<u8> = [
            vec![0xff, 0xd8, 0xff, 0xe0],
            b"\r\n\r\n".to_vec(),
            vec![0x00, 0xc8, 0x0d, 0x0a],
        ]
        .concat();
        let (url, server) = serve_once(body.clone(), "image/jpeg");
        let outcome = curl_xhr(&url, "GET", &[], "", true, None, None);
        assert_eq!(outcome.status, 200);
        assert!(!outcome.error, "本地 200 不该判成错误");
        assert!(outcome.text.is_empty(), "二进制请求不该回文本");
        assert!(outcome.headers.contains("image/jpeg"));
        let decoded = BASE64.decode(outcome.base64.as_bytes()).expect("base64 可解");
        assert_eq!(decoded, body, "字节必须一字节不差地回传");
        server.join().unwrap();
    }

    #[test]
    fn curl_xhr_returns_text_for_plain_requests() {
        if !curl_ready() {
            return;
        }
        let (url, server) = serve_once(b"<html>ok</html>".to_vec(), "text/html");
        let outcome = curl_xhr(&url, "GET", &[], "", false, None, None);
        assert_eq!(outcome.status, 200);
        assert_eq!(outcome.text, "<html>ok</html>");
        assert!(outcome.base64.is_empty(), "文本请求不必编 base64");
        server.join().unwrap();
    }

    /// 慢慢吐字节的服务端：分块发出、块间停顿，用来验证下载中的进度上报。
    fn serve_slow(chunks: Vec<Vec<u8>>, gap: Duration) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("绑本地端口");
        let port = listener.local_addr().unwrap().port();
        let total: usize = chunks.iter().map(|chunk| chunk.len()).sum();
        let handle = std::thread::spawn(move || {
            // accept 必须有上限：客户端可能在连接建立前就被取消，裸 accept
            // 会把整个测试挂死（实测 60 秒都等不回来）。
            listener.set_nonblocking(true).ok();
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            let stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break Some(stream),
                    Err(ref error)
                        if error.kind() == std::io::ErrorKind::WouldBlock =>
                    {
                        if std::time::Instant::now() > deadline {
                            break None;
                        }
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    Err(_) => break None,
                }
            };
            let Some(mut stream) = stream else { return };
            let _ = stream.set_nonblocking(false);
            let mut scratch = [0u8; 2048];
            let _ = stream.read(&mut scratch);
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\n\
                 Content-Length: {total}\r\nConnection: close\r\n\r\n"
            );
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.flush();
            for (index, chunk) in chunks.iter().enumerate() {
                if index > 0 {
                    std::thread::sleep(gap);
                }
                let _ = stream.write_all(chunk);
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}/slow.jpg"), handle)
    }

    struct CollectedProgress(Vec<(u64, u64)>);

    impl ProgressSink for CollectedProgress {
        fn report(&mut self, loaded: u64, total: u64) {
            self.0.push((loaded, total));
        }
    }

    #[test]
    fn curl_xhr_reports_progress_while_downloading() {
        if !curl_ready() {
            return;
        }
        // 三块、块间 400ms：150ms 一次的探针一定能踩到中间态。
        let chunks = vec![vec![7u8; 8192], vec![8u8; 8192], vec![9u8; 8192]];
        let total = 8192u64 * 3;
        let (url, server) = serve_slow(chunks, Duration::from_millis(400));
        let mut sink = CollectedProgress(Vec::new());
        let outcome = curl_xhr(&url, "GET", &[], "", true, Some(&mut sink), None);
        server.join().unwrap();

        assert_eq!(outcome.status, 200, "慢速服务也应返回 200");
        let seen = &sink.0;
        assert!(
            seen.len() >= 2,
            "下载过程中应至少报两次进度，实际 {} 次：{:?}",
            seen.len(),
            seen
        );
        let mut last = 0u64;
        for (loaded, _) in seen {
            assert!(*loaded >= last, "进度不能倒退：{:?}", seen);
            last = *loaded;
        }
        assert_eq!(
            seen.last().map(|(loaded, _)| *loaded),
            Some(total),
            "最后一次进度应等于总字节数：{:?}",
            seen
        );
        assert!(
            seen.iter().any(|(loaded, reported_total)| *loaded < total
                && *reported_total == total),
            "中途应能报出 Content-Length 作为 total：{:?}",
            seen
        );
    }

    #[test]
    fn curl_xhr_reports_error_text_with_url() {
        if !curl_ready() {
            return;
        }
        // 连不上的端口：curl 立刻报错，错文里要带 URL，供脚本提取域名。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let url = format!("http://127.0.0.1:{port}/gone.jpg");
        let outcome = curl_xhr(&url, "GET", &[], "", false, None, None);
        assert!(outcome.error, "连不上应判成传输失败");
        assert_eq!(outcome.status, 0);
        assert!(
            outcome.error_text.contains(&url),
            "错误文本要带 URL：{}",
            outcome.error_text
        );
    }

    #[test]
    fn gm_claim_script_marks_running() {
        // 认领脚本必须自己把 pending → running 并带回内容：轮询线程只管发请求，
        // 否则同一批条目会被反复取走（重复下载同一张图）。
        assert!(GM_CLAIM_SCRIPT.contains("state = 'running'"));
        assert!(GM_CLAIM_SCRIPT.contains("state === 'pending'"));
        assert!(GM_CLAIM_SCRIPT.contains("__xkGmXhr"));
        // 已取消的条目不该再被认领（用户点了取消还继续下载是最气人的）。
        assert!(GM_CLAIM_SCRIPT.contains("!it.aborted"));
    }

    /// 第 n 次被问「还要不要」时回答「不要了」。
    struct CancelAfterN {
        ask_count: usize,
        cancel_at: usize,
    }

    impl Canceller for CancelAfterN {
        fn cancelled(&mut self) -> bool {
            self.ask_count += 1;
            self.ask_count >= self.cancel_at
        }
    }

    #[test]
    fn curl_xhr_kills_curl_when_page_aborts() {
        if !curl_ready() {
            return;
        }
        // 三块、块间 500ms：不取消的话至少要 1 秒才下完。
        let chunks = vec![vec![3u8; 8192], vec![4u8; 8192], vec![5u8; 8192]];
        let (url, server) = serve_slow(chunks, Duration::from_millis(500));
        let started = std::time::Instant::now();
        // 第 3 次问（约 300ms，curl 已连上并收到第一块）才取消——第一次就
        // 取消的话 curl 还没建立连接，等于没测到「下载中途取消」。
        let mut cancel = CancelAfterN {
            ask_count: 0,
            cancel_at: 3,
        };
        let outcome = curl_xhr(&url, "GET", &[], "", true, None, Some(&mut cancel));
        let elapsed = started.elapsed();
        let _ = server.join();

        assert!(outcome.aborted, "页面取消后应标记 aborted");
        assert!(
            outcome.base64.is_empty() && outcome.text.is_empty(),
            "取消的请求不能回半截数据"
        );
        assert!(!outcome.error, "取消不是网络错误，别触发 onerror");
        assert!(
            elapsed < Duration::from_millis(1200),
            "应在第一块之后就杀进程，实际耗时 {:?}",
            elapsed
        );
    }

    #[test]
    fn address_target_tells_url_from_query() {
        let settings = BrowserSettings::default();
        assert_eq!(
            address_target("e-hentai.org/g/1/2/", &settings),
            "https://e-hentai.org/g/1/2/"
        );
        assert_eq!(
            address_target("https://e-hentai.org", &settings),
            "https://e-hentai.org"
        );
        assert_eq!(address_target("localhost:3000", &settings), "https://localhost:3000");
        // 带空格的词当搜索：以前会拼成 https://xxx 漫画 这种坏地址。
        assert_eq!(
            address_target("百合 漫画", &settings),
            "https://www.bing.com/search?q=%E7%99%BE%E5%90%88+%E6%BC%AB%E7%94%BB"
        );
        // 不像域名的单词也走搜索。
        assert_eq!(
            address_target("nhentai", &settings),
            "https://www.bing.com/search?q=nhentai"
        );
    }

    #[test]
    fn browser_settings_sanitizes_bad_values() {
        let broken = BrowserSettings {
            home: "  ".to_string(),
            new_tab: "weird".to_string(),
            search_url: "https://x/?no-placeholder".to_string(),
            zoom_step: 9.0,
            shortcuts: false,
            show_titles: false,
            tabs_width: 3.0,
            save_ask_dir: true,
            save_dir: "  ".to_string(),
            picker: false,
            adblock: false,
            bookmark_bar_always: true,
            quick_download_btn: false,
            download_preview: false,
            login_keepalive: false,
            login_keepalive_hosts: vec!["18comic.vip".to_string()],
            theme_accent: "#e8a35c".to_string(),
        }
        .sanitized();
        assert_eq!(broken.home, BrowserSettings::default().home, "空主页回退默认");
        assert_eq!(broken.new_tab, "home", "非法新建行为回退主页");
        assert!(
            broken.search_url.contains("{q}"),
            "缺占位符的搜索模板必须回退：{}",
            broken.search_url
        );
        assert_eq!(broken.zoom_step, 0.5, "步进上限 50%");
        assert_eq!(broken.tabs_width, 0.7, "标签栏上限 70%");
        // 布尔开关原样保留（用户明确关掉的不能被“修正”回去）。
        assert!(!broken.shortcuts);
        assert!(!broken.picker, "圆点开关原样保留");
        assert!(!broken.adblock, "广告拦截开关原样保留");
        assert!(!broken.show_titles);
    }
}
