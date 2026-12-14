//! 1.3.3 M7-B：影匣（VideoVault）视频库同源只读接入。
//!
//! 铁律（管理员明令）：
//! - **同一个库、同一份媒体**：只读打开 `库根\.vault\vault.db`，绝不复制视频、
//!   绝不另建库、绝不动影匣的数据。
//! - 条目信息管理照旧（影匣负责），画匣只做「看得见、找得到」的展示层。
//! - 标签以影匣的 `tag_text`（tag 体系）为准；备注只做备注展示，不再把
//!   note 里的「标签：…」当成唯一来源（影匣旧数据 tag 跑进备注的场景兜底解析）。

use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use tauri::{AppHandle, Manager};

#[derive(Serialize, Clone)]
pub struct VideoItem {
    pub id: i64,
    pub path: String,
    pub name: String,
    pub duration: f64,
    pub width: i64,
    pub height: i64,
    pub bytes: i64,
    pub rating: i64,
    pub progress: f64,
    pub completed: bool,
    pub favorite: bool,
    pub note: String,
    pub tags: Vec<String>,
    pub thumb: String,
    /// 1.4.0：中间帧封面（本地缓存路径）。空 = 还没抽/抽不出来，前端退回占位。
    pub cover: String,
    pub added_at: i64,
}

#[derive(Serialize, Clone)]
pub struct VideoPage {
    pub total: i64,
    pub items: Vec<VideoItem>,
    pub root: String,
    pub tagged: i64,
    pub with_thumb: i64,
}

#[derive(serde::Deserialize, Default)]
pub struct VideoQuery {
    #[serde(default)]
    pub search: String,
    #[serde(default)]
    pub tag: String,
    #[serde(default)]
    pub sort: String,
    /// 1.3.6 M7-B3：只看某个影匣收藏夹（0 = 全部）。
    #[serde(default)]
    pub collection: i64,
    /// 1.4.5：只看影匣里标了收藏的视频（同步影匣的 favorite 字段）。
    #[serde(default)]
    pub favorite_only: bool,
    #[serde(default)]
    pub page: usize,
    #[serde(default)]
    pub page_size: usize,
}

/// 1.3.5 M7-B2：影匣收藏夹一条（按 group_name 分组，kind 区分系统/自定义）。
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MergedCollection {
    pub id: i64,
    pub name: String,
    pub group: String,
    pub kind: String,
    pub count: i64,
    /// 1.4.16：这个集合对应的真实物理目录（`kind=auto` 才有）。
    ///
    /// 管理员点名「影匣收藏夹里有 1、10、1400-1599、2…9 等收藏夹，这些收藏夹
    /// 不属于收藏，是文件管理，应创建文件管理并导入这些文件夹，反应数据库
    /// 真实物理格式和地址」。实测 vault.db 里这些是 `kind='auto'`，
    /// 由影匣按磁盘目录自动生成，`name` 就是目录名——所以这里把绝对路径
    /// 一并带出去，前端按 kind 分成「收藏夹」和「文件管理」两组。
    pub path: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VideoCollections {
    pub root: String,
    /// 影匣库不可用时的原因；此时 items 为空，但画匣侧照常展示。
    pub error: String,
    pub items: Vec<MergedCollection>,
}

// ── 只读结果短缓存（1.4.25）──────────────────────────────
//
// 实测：影匣统计（三次 COUNT）在本机 340–400ms（日志 [12-03 01:37] 有记录），
// 根因是外接盘打开 + 全表 COUNT 的 I/O。影匣库在画匣侧是**只读**的（所有写
// 操作都在影匣应用里），所以短缓存完全安全：列表项永远现查（保证刷新即时），
// 只把「统计三个数」按筛选条件缓存 8 秒，连续切视图/开关概览不再重复付 I/O。

use std::sync::Mutex;
use std::time::{Duration, Instant};

static STATS_MEMO: Mutex<Option<(Instant, String, (i64, i64, i64))>> = Mutex::new(None);
static COLLECTIONS_MEMO: Mutex<Option<(Instant, VideoCollections)>> = Mutex::new(None);

const STATS_TTL: Duration = Duration::from_secs(8);
const COLLECTIONS_TTL: Duration = Duration::from_secs(20);

fn memo_stats_get(key: &str) -> Option<(i64, i64, i64)> {
    let guard = STATS_MEMO.lock().ok()?;
    let (at, cached_key, value) = guard.as_ref()?;
    if cached_key == key && at.elapsed() < STATS_TTL {
        Some(*value)
    } else {
        None
    }
}

fn memo_stats_put(key: String, value: (i64, i64, i64)) {
    if let Ok(mut guard) = STATS_MEMO.lock() {
        *guard = Some((Instant::now(), key, value));
    }
}

fn memo_collections_get() -> Option<VideoCollections> {
    let guard = COLLECTIONS_MEMO.lock().ok()?;
    let (at, value) = guard.as_ref()?;
    if at.elapsed() < COLLECTIONS_TTL {
        Some(value.clone())
    } else {
        None
    }
}

fn memo_collections_put(value: &VideoCollections) {
    if let Ok(mut guard) = COLLECTIONS_MEMO.lock() {
        *guard = Some((Instant::now(), value.clone()));
    }
}

/// 只读列出影匣收藏夹（含分组与条目数）。掉盘/库缺失只返回 error，不 panic。
///
/// 1.4.11（管理员点名「切影匣还是卡」）：改成 async + spawn_blocking。
/// 以前是同步命令，Tauri 2 把同步命令放在主线程跑，而 `open_db_with_retry`
/// 在机械盘休眠时会 sleep 最多 3.7 秒——那 3.7 秒里整个界面（含画匣那半边）
/// 一起冻住，看起来就是「切一下就卡死」。现在查询在阻塞线程池里跑，
/// 主线程只等结果，界面照常响应。
#[tauri::command]
pub async fn video_collections() -> VideoCollections {
    if let Some(hit) = memo_collections_get() {
        return hit;
    }
    let value = tauri::async_runtime::spawn_blocking(|| {
        crate::applog::timed("video_collections", video_collections_blocking)
    })
    .await
    .unwrap_or_else(|error| VideoCollections {
        root: String::new(),
        error: format!("影匣收藏夹查询异常结束：{error}"),
        items: Vec::new(),
    });
    // 出错结果不缓存（掉盘恢复后要能立刻重试）
    if value.error.is_empty() {
        memo_collections_put(&value);
    }
    value
}

/// 同步版本：`collections_overview` 已经在阻塞线程里了，直接调它，
/// 不要再套一层 spawn_blocking。
pub fn video_collections_blocking() -> VideoCollections {
    let root = match library_root() {
        Ok(root) => root,
        Err(error) => {
            return VideoCollections {
                root: String::new(),
                error,
                items: Vec::new(),
            }
        }
    };
    let mut out = VideoCollections {
        root: root.to_string_lossy().to_string(),
        error: String::new(),
        items: Vec::new(),
    };
    let Ok(shared) = open_db_with_retry() else {
        out.error = "只读打开影匣库失败（外接盘可能已断开，已重试 5 次）".to_string();
        return out;
    };
    let Ok(guard) = shared.lock() else {
        out.error = "影匣库连接被占用".to_string();
        return out;
    };
    let (conn, root) = (&guard.0, &guard.1);
    let sql = "SELECT c.id, c.name, c.group_name, c.kind,
                      (SELECT COUNT(*) FROM collection_videos cv
                        JOIN videos v ON v.id = cv.video_id
                       WHERE cv.collection_id = c.id) AS total
               FROM collections c
               WHERE c.deleted_at = 0
               ORDER BY c.group_name COLLATE NOCASE ASC, c.sort_order ASC, c.name COLLATE NOCASE ASC";
    let Ok(mut statement) = conn.prepare(sql) else {
        out.error = "读取影匣收藏夹失败".to_string();
        return out;
    };
    let root_text = root.to_string_lossy().to_string();
    let rows = statement.query_map([], |row| {
        let kind: String = row.get(3)?;
        let name: String = row.get(1)?;
        // 1.4.16：`kind=auto` 的集合就是磁盘目录，路径 = 库根 + 目录名。
        // 其余（system/custom）是真正的收藏夹，没有对应目录。
        let path = if kind == "auto" {
            PathBuf::from(&root_text)
                .join(&name)
                .to_string_lossy()
                .to_string()
        } else {
            String::new()
        };
        Ok(MergedCollection {
            id: row.get(0)?,
            name,
            group: row.get(2)?,
            kind,
            count: row.get(4)?,
            path,
        })
    });
    if let Ok(iter) = rows {
        out.items = iter.filter_map(Result::ok).collect();
    }
    out
}

/// 影匣库根：读它自己的 settings.json（唯一真源），读不到再看默认位置。
pub fn library_root() -> Result<PathBuf, String> {
    let appdata = std::env::var("APPDATA").map_err(|_| "找不到 APPDATA".to_string())?;
    let settings = Path::new(&appdata)
        .join("com.videovault.desktop")
        .join("settings.json");
    if let Ok(text) = std::fs::read_to_string(&settings) {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
            if let Some(root) = value.get("library_root").and_then(|v| v.as_str()) {
                let root = PathBuf::from(root);
                if root.join(".vault").join("vault.db").exists() {
                    return Ok(root);
                }
            }
        }
    }
    Err("没有找到影匣库（settings.json 的 library_root 或 .vault/vault.db 不存在）".to_string())
}

fn db_path(root: &Path) -> PathBuf {
    root.join(".vault").join("vault.db")
}

/// 1.4.0：外接盘（F: 机械盘）会休眠，第一次 open 可能直接失败。
///
/// 以前一次失败就把「只读打开影匣库失败」甩给用户，界面白屏一片。
/// 现在按 0/200/500/1000/2000ms 退避重试 5 次，总共约 3.7 秒。
///
/// 1.4.16（日志实测「开库耗时 11992ms」，统计和查询都是 0ms）：
/// 12 秒全在这一步。根因是**每次查询都重新开库**——`library_root()` 要读
/// settings.json 再对 F 盘做 `exists()`，`Connection::open` 又要碰盘上的
/// 主库 + WAL + shm 三个文件。机械盘每次寻道几十毫秒，累起来就是十几秒。
///
/// 现在加**连接复用**：进程内只开一次，后续查询直接拿同一个只读连接。
/// 只读连接不会写锁，多线程共享是安全的（SQLite 只读 + NO_MUTEX 由我们
/// 自己串行化——见下面的 `DB_LOCK`）。
fn open_db_with_retry() -> Result<SharedDb, String> {
    // 已经开过：直接复用（路径也一起缓存，省掉 library_root 的盘访问）。
    if let Some(cached) = cached_db() {
        return Ok(cached);
    }

    const BACKOFF_MS: [u64; 5] = [0, 200, 500, 1000, 2000];
    let mut last = String::new();
    for (attempt, delay) in BACKOFF_MS.iter().enumerate() {
        if *delay > 0 {
            std::thread::sleep(std::time::Duration::from_millis(*delay));
        }
        match open_db() {
            Ok(opened) => {
                remember_db(opened);
                // 刚存进去，取回来给调用方。
                return cached_db().ok_or_else(|| "影匣库连接缓存异常".to_string());
            }
            Err(error) => {
                last = error;
                if attempt + 1 < BACKOFF_MS.len() {
                    eprintln!("影匣库打开失败，重试 {}/{}：{last}", attempt + 1, BACKOFF_MS.len());
                }
            }
        }
    }
    Err(format!("{last}（已重试 5 次；外接盘可能仍在休眠，稍后再试）"))
}

/// 缓存的只读连接 + 库根。
///
/// 用 `Arc<Mutex<Connection>>`：`rusqlite::Connection` 不能 clone，
/// 但只读查询串行化完全够用（影匣查询本来就是低频的）。
/// 外接盘拔掉后连接会失效，需要能清掉重开（见 `invalidate_db`）。
type SharedDb = std::sync::Arc<std::sync::Mutex<(Connection, PathBuf)>>;

static DB_CACHE: std::sync::LazyLock<std::sync::Mutex<Option<SharedDb>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(None));

/// 取缓存的连接句柄（Arc clone，廉价）。
fn cached_db() -> Option<SharedDb> {
    let guard = DB_CACHE.lock().ok()?;
    guard.clone()
}

fn remember_db(opened: (Connection, PathBuf)) {
    if let Ok(mut guard) = DB_CACHE.lock() {
        *guard = Some(std::sync::Arc::new(std::sync::Mutex::new(opened)));
    }
}

/// 清掉缓存（查询失败时调用，下次会重新开库）。
fn invalidate_db() {
    if let Ok(mut guard) = DB_CACHE.lock() {
        *guard = None;
    }
}

fn open_db() -> Result<(Connection, PathBuf), String> {
    let root = library_root()?;
    let path = db_path(&root);
    let conn = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("只读打开影匣库失败：{error}"))?;
    // 机械盘上读一页可能要几十毫秒，给足超时；只读连接不会写锁。
    let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
    Ok((conn, root))
}

fn inside_root(root: &Path, path: &Path) -> bool {
    let root = root.to_string_lossy().replace('/', "\\").to_lowercase();
    let path = path.to_string_lossy().replace('/', "\\").to_lowercase();
    path == root || path.starts_with(&(root + "\\"))
}

fn is_image(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "jpg" | "jpeg" | "png" | "webp" | "bmp"
    )
}

/// 解析封面：优先 video_covers，其次接触表 contact_sheet。只返回真实存在的文件。
///
/// 1.4.14：加**进程内存在性缓存**。
///
/// 以前每张卡都做 2 次 `path.exists()`——一页 48 条就是 96 次 stat，
/// 而这些路径全在**外接机械盘**上（`F:\Hthings\Supervideo\.vault\cache\...`）。
/// 机械盘每次 stat 都可能几十毫秒（寻道 + 转速），96 次累起来就是十几秒——
/// 这正是日志里 `video_library_page` 耗时 12 秒的来源（SQL 本身只要 9ms）。
///
/// 缓存键是路径字符串，值是「存在与否」。封面文件一旦生成就不会消失
/// （除非用户手动删缓存），所以缓存不会过期；进程重启后重新探测一次。
fn thumb_of(root: &Path, cover: Option<String>, contact: String) -> String {
    for raw in [cover.unwrap_or_default(), contact] {
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        let path = PathBuf::from(raw.replace('/', "\\"));
        if path_exists_cached(&path) && is_image(&path) {
            return path.to_string_lossy().to_string();
        }
    }
    let _ = root;
    String::new()
}

/// 带缓存的 `Path::exists()`（只用于封面这类「生成后不会消失」的文件）。
fn path_exists_cached(path: &Path) -> bool {
    use std::collections::HashMap;
    use std::sync::Mutex;

    static CACHE: std::sync::LazyLock<Mutex<HashMap<PathBuf, bool>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

    let key = path.to_path_buf();
    if let Ok(cache) = CACHE.lock() {
        if let Some(hit) = cache.get(&key) {
            return *hit;
        }
    }
    let exists = path.exists();
    if let Ok(mut cache) = CACHE.lock() {
        // 上限 4096 条：够覆盖整个库的封面，又不会无限涨。
        if cache.len() > 4096 {
            cache.clear();
        }
        cache.insert(key, exists);
    }
    exists
}

fn parse_tags(tag_text: &str, note: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let source = if tag_text.trim().is_empty() {
        // 影匣旧数据兜底：备注里若有「标签：a, b」段，取出来当标签展示。
        note.split(['\n', '；', ';'])
            .find_map(|part| part.trim().strip_prefix("标签：").or_else(|| part.trim().strip_prefix("标签:")))
            .unwrap_or("")
    } else {
        tag_text
    };
    for piece in source.split(['，', ',', '、', '|']) {
        let piece = piece.trim();
        if !piece.is_empty() && piece.len() < 60 && !out.iter().any(|tag| tag == piece) {
            out.push(piece.to_string());
        }
    }
    out
}

fn clean_note(note: &str) -> String {
    // 只展示备注正文；tags 已经单独成列，避免同一段信息在卡片里出现两遍。
    note.split(['\n'])
        .filter(|line| {
            let line = line.trim();
            !line.starts_with("标签：") && !line.starts_with("标签:")
        })
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

/// 1.4.11：同样改成 async + spawn_blocking。
///
/// 这个命令要开库（可能退避重试 3.7 秒）、扫全表统计、逐条查封面缓存。
/// 同步命令跑在主线程上，切影匣那一下整个窗口都不响应——管理员说的
/// 「画匣切换影匣还是会卡」就是它。现在整段查询在阻塞线程池里跑。
#[tauri::command]
pub async fn video_library_page(app: AppHandle, query: VideoQuery) -> Result<VideoPage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // 1.4.12：慢查询自动记 WARN（含耗时），卡了就有证据，不用事后猜。
        crate::applog::timed_result("video_library_page", || {
            video_library_page_blocking(app, query)
        })
    })
    .await
    .map_err(|error| format!("视频库查询异常结束：{error}"))?
}

fn video_library_page_blocking(app: AppHandle, query: VideoQuery) -> Result<VideoPage, String> {
    /*
        1.4.14：分段计时（日志实测这个命令要 12 秒，但退避重试总共只有 3.7 秒，
        说明卡在别处）。三段分别记：开库 / 统计 / 查询，下次看日志就知道是哪一段。
    */
    let open_started = std::time::Instant::now();
    let shared = open_db_with_retry()?;
    let guard = shared.lock().map_err(|_| "影匣库连接被占用".to_string())?;
    let (conn, root) = (&guard.0, &guard.1);
    let open_ms = open_started.elapsed().as_millis();
    if open_ms >= 200 {
        crate::applog::warn("video_library_page", format!("开库耗时 {open_ms}ms"));
    }
    let page_size = query.page_size.clamp(12, 120);
    let page = query.page.max(1);
    let offset = (page - 1) * page_size;

    let mut where_sql = String::from(" WHERE v.trashed = 0");
    let mut params: Vec<String> = Vec::new();
    let search = query.search.trim();
    if !search.is_empty() {
        where_sql.push_str(
            " AND (v.file_name LIKE ? OR v.note LIKE ? OR v.tag_text LIKE ? OR v.source_author LIKE ?)",
        );
        for _ in 0..4 {
            params.push(format!("%{search}%"));
        }
    }
    let tag = query.tag.trim();
    if !tag.is_empty() {
        where_sql.push_str(
            " AND EXISTS (SELECT 1 FROM video_tags vt JOIN tags t ON t.id = vt.tag_id WHERE vt.video_id = v.id AND t.name = ?)",
        );
        params.push(tag.to_string());
    }
    // 收藏夹筛选直接内联数字（已 parse 成 i64，无注入面），
    // 避免 params 里字符串与 INTEGER 比较被 SQLite 类型亲和性判不等。
    if query.collection > 0 {
        where_sql.push_str(&format!(
            " AND EXISTS (SELECT 1 FROM collection_videos cv WHERE cv.video_id = v.id AND cv.collection_id = {})",
            query.collection
        ));
    }
    // 1.4.5：只看收藏（同步影匣的 favorite 字段）。
    if query.favorite_only {
        where_sql.push_str(" AND v.favorite = 1");
    }
    let order = match query.sort.as_str() {
        "duration" => "v.duration_sec DESC".to_string(),
        "rating" => "v.rating DESC, v.added_at DESC".to_string(),
        "name" => "v.file_name COLLATE NOCASE ASC".to_string(),
        // 1.5.24：收藏夹内「整理顺序」——拖过的那批按 position 排，没拖过的
        // （position 还是 0）接在后面按入库时间。没有选中收藏夹时退回入库时间。
        "manual" if query.collection > 0 => format!(
            "CASE WHEN COALESCE((SELECT cv.position FROM collection_videos cv \
             WHERE cv.collection_id = {} AND cv.video_id = v.id), 0) > 0 THEN 0 ELSE 1 END ASC, \
             COALESCE((SELECT cv.position FROM collection_videos cv \
             WHERE cv.collection_id = {} AND cv.video_id = v.id), 0) ASC, \
             v.added_at DESC, v.id DESC",
            query.collection, query.collection
        ),
        _ => "v.added_at DESC, v.id DESC".to_string(),
    };

    let stats_key = format!("{where_sql}|{params:?}");
    let stats_started = std::time::Instant::now();
    let (total, tagged, with_thumb) = if let Some(hit) = memo_stats_get(&stats_key) {
        hit
    } else {
        let total: i64 = conn
        .query_row(
            &format!("SELECT COUNT(*) FROM videos v{where_sql}"),
            rusqlite::params_from_iter(params.iter()),
            |row| row.get(0),
        )
        .map_err(|error| format!("统计视频失败：{error}"))?;
    let tagged: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM videos WHERE trashed = 0 AND TRIM(tag_text) <> ''",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    let with_thumb: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM videos v WHERE v.trashed = 0 AND (v.contact_sheet <> '' OR EXISTS (SELECT 1 FROM video_covers c WHERE c.video_id = v.id))",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
        let value = (total, tagged, with_thumb);
        memo_stats_put(stats_key, value);
        value
    };
    let stats_ms = stats_started.elapsed().as_millis();
    if stats_ms >= 200 {
        crate::applog::warn("video_library_page", format!("统计耗时 {stats_ms}ms"));
    }

    let sql = format!(
        "SELECT v.id, v.path, v.file_name, v.duration_sec, v.width, v.height, v.size_bytes, \
         v.rating, v.progress_sec, v.completed, v.favorite, v.note, v.tag_text, v.added_at, \
         (SELECT c.path FROM video_covers c WHERE c.video_id = v.id LIMIT 1) AS cover, \
         v.contact_sheet, v.mtime \
         FROM videos v{where_sql} ORDER BY {order} LIMIT {page_size} OFFSET {offset}"
    );
    let mut statement = conn
        .prepare(&sql)
        .map_err(|error| format!("准备视频查询失败：{error}"))?;
    /** 1.4.14：本页需要抽帧的条目（循环外统一提交，避免逐行抢锁）。 */
    let mut pending_covers: Vec<(i64, String, i64, f64)> = Vec::new();
    let items = statement
        .query_map(rusqlite::params_from_iter(params.iter()), |row| {
            let note: String = row.get(11)?;
            let tag_text: String = row.get(12)?;
            let cover: Option<String> = row.get(14)?;
            let contact: String = row.get(15)?;
            let mtime: i64 = row.get(16)?;
            let id: i64 = row.get(0)?;
            let path: String = row.get(1)?;
            let duration: f64 = row.get(3)?;
            // 1.4.4：查询只查缓存，**绝不在这里抽帧**。
            // 1.4.14：连 spawn 也挪到循环外——以前每行都调一次
            // `spawn_cover_job`（内部要抢两把锁：去重表 + 并发名额），
            // 48 行就是 96 次锁竞争，在慢盘/杀软环境下会明显拖慢查询。
            // 现在只把「需要抽帧的」记下来，循环结束后统一提交。
            let mid_cover = crate::vcover::cached_cover(&app, id, mtime)
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            if mid_cover.is_empty() {
                pending_covers.push((id, path.clone(), mtime, duration));
            }
            Ok(VideoItem {
                id,
                path,
                name: row.get(2)?,
                duration,
                width: row.get(4)?,
                height: row.get(5)?,
                bytes: row.get(6)?,
                rating: row.get(7)?,
                progress: row.get(8)?,
                completed: row.get::<_, i64>(9)? != 0,
                favorite: row.get::<_, i64>(10)? != 0,
                tags: parse_tags(&tag_text, &note),
                note: clean_note(&note),
                thumb: thumb_of(&root, cover, contact),
                cover: mid_cover,
                added_at: row.get(13)?,
            })
        })
        .map_err(|error| format!("查询视频失败：{error}"))?
        .filter_map(Result::ok)
        .collect();

    // 1.4.14：循环结束后统一提交抽帧任务（最多 4 个并发，其余直接跳过）。
    for (id, path, mtime, duration) in pending_covers {
        crate::vcover::spawn_cover_job(app.clone(), id, PathBuf::from(path), mtime, duration);
    }

    Ok(VideoPage {
        total,
        items,
        root: root.to_string_lossy().to_string(),
        tagged,
        with_thumb,
    })
}

/// 1.4.11：单条视频的完整详情（详情面板用）。
///
/// 列表页为了速度只带卡片需要的字段；详情面板要展示的更多——编码、码率、
/// 入库时间、最近观看、观看次数、来源站点/作者、合集归属、全部 tag。
/// 单独一条命令按 id 取，避免列表页把 48 条的全量字段都搬一遍。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoDetail {
    pub id: i64,
    pub path: String,
    pub name: String,
    pub duration: f64,
    pub width: i64,
    pub height: i64,
    pub bytes: i64,
    pub rating: i64,
    pub progress: f64,
    pub completed: bool,
    pub favorite: bool,
    pub note: String,
    pub tags: Vec<String>,
    pub thumb: String,
    pub cover: String,
    pub added_at: i64,
    /// 容器格式（mp4 / mkv / webm…）。
    pub container: String,
    pub codec_video: String,
    pub codec_audio: String,
    /// 最近一次观看时间（毫秒时间戳，0 = 没看过）。
    pub last_watched_at: i64,
    pub watch_count: i64,
    pub source_url: String,
    pub source_author: String,
    pub source_site: String,
    /// 所属合集（影匣自己的收藏夹/分组）。
    pub collections: Vec<String>,
    /// 1.4.28：所属合集 id（编辑收藏夹用；与 collections 一一对应）。
    pub collection_ids: Vec<i64>,
    /// 能不能用内置播放器直接播（WebView2 只认 mp4/webm/ogv 这一族）。
    pub playable: bool,
    /// 1.5.24：影匣的整理编号（所在编号夹 / 夹内序号），详情里补齐「详细信息」。
    pub folder_no: i64,
    pub slot_no: i64,
    /// 1.5.24：文件 mtime（秒），和入库时间一起判断「这片最近有没有动过」。
    pub mtime: i64,
}

/// WebView2 内置 `<video>` 能直接解的容器。其余（mkv/avi/wmv/flv…）
/// 仍然只能交给系统播放器——这是浏览器内核的限制，不是没做。
fn is_web_playable(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "mp4" | "m4v" | "webm" | "ogv" | "ogg"
    )
}

#[tauri::command]
pub async fn video_detail(app: AppHandle, id: i64) -> Result<VideoDetail, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::applog::timed_result("video_detail", || video_detail_blocking(app, id))
    })
    .await
    .map_err(|error| format!("视频详情查询异常结束：{error}"))?
}

fn video_detail_blocking(app: AppHandle, id: i64) -> Result<VideoDetail, String> {
    let shared = open_db_with_retry()?;
    let guard = shared.lock().map_err(|_| "影匣库连接被占用".to_string())?;
    let (conn, root) = (&guard.0, &guard.1);
    let mut statement = conn
        .prepare(
            "SELECT v.id, v.path, v.file_name, v.duration_sec, v.width, v.height, v.size_bytes, \
             v.rating, v.progress_sec, v.completed, v.favorite, v.note, v.tag_text, v.added_at, \
             v.mtime, v.container, v.codec_video, v.codec_audio, v.last_watched_at, v.watch_count, \
             v.source_url, v.source_author, v.source_site, \
             (SELECT c.path FROM video_covers c WHERE c.video_id = v.id LIMIT 1) AS cover, \
             v.contact_sheet, v.folder_no, v.slot_no \
             FROM videos v WHERE v.id = ?1",
        )
        .map_err(|error| format!("准备视频详情查询失败：{error}"))?;

    let detail = statement
        .query_row([id], |row| {
            let note: String = row.get(11)?;
            let tag_text: String = row.get(12)?;
            let cover: Option<String> = row.get(23)?;
            let contact: String = row.get(24)?;
            let mtime: i64 = row.get(14)?;
            let path: String = row.get(1)?;
            let duration: f64 = row.get(3)?;
            let mid_cover = crate::vcover::cached_cover(&app, id, mtime)
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            if mid_cover.is_empty() {
                crate::vcover::spawn_cover_job(
                    app.clone(),
                    id,
                    PathBuf::from(&path),
                    mtime,
                    duration,
                );
            }
            Ok(VideoDetail {
                id,
                playable: is_web_playable(Path::new(&path)),
                path,
                name: row.get(2)?,
                duration,
                width: row.get(4)?,
                height: row.get(5)?,
                bytes: row.get(6)?,
                rating: row.get(7)?,
                progress: row.get(8)?,
                completed: row.get::<_, i64>(9)? != 0,
                favorite: row.get::<_, i64>(10)? != 0,
                tags: parse_tags(&tag_text, &note),
                note: clean_note(&note),
                thumb: thumb_of(&root, cover, contact),
                cover: mid_cover,
                added_at: row.get(13)?,
                container: row.get(15)?,
                codec_video: row.get(16)?,
                codec_audio: row.get(17)?,
                last_watched_at: row.get(18)?,
                watch_count: row.get(19)?,
                source_url: row.get(20)?,
                source_author: row.get(21)?,
                source_site: row.get(22)?,
                collections: Vec::new(),
                collection_ids: Vec::new(),
                folder_no: row.get(25)?,
                slot_no: row.get(26)?,
                mtime,
            })
        })
        .map_err(|error| format!("视频不存在或读取失败：{error}"))?;

    // 合集归属单独查一次（一条视频可能同时在多个收藏夹里）。
    let mut detail = detail;
    if let Ok(mut statement) = conn.prepare(
        "SELECT c.id, c.name FROM collection_videos cv JOIN collections c ON c.id = cv.collection_id \
         WHERE cv.video_id = ?1 AND c.deleted_at = 0 ORDER BY c.name COLLATE NOCASE ASC",
    ) {
        if let Ok(rows) = statement.query_map([id], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        }) {
            for (collection_id, name) in rows.flatten() {
                detail.collection_ids.push(collection_id);
                detail.collections.push(name);
            }
        }
    }
    Ok(detail)
}

/// 1.4.17：影匣回收站（管理员点名「影匣回收站缺失，功能与画匣应同步，
/// 同源，全面管理」）。
///
/// 影匣库的 `videos.trashed = 1` 就是回收站。画匣这边**只读**——
/// 铁律是「画匣不写影匣库」，所以这里只提供查看与「在资源管理器定位」，
/// 恢复/彻底删除仍由影匣自己负责（界面上会写明）。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashedVideo {
    pub id: i64,
    pub path: String,
    pub name: String,
    pub duration: f64,
    pub bytes: i64,
    pub added_at: i64,
    pub thumb: String,
    pub cover: String,
}

#[tauri::command]
pub async fn video_trash(app: AppHandle) -> Result<Vec<TrashedVideo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::applog::timed_result("video_trash", || video_trash_blocking(app))
    })
    .await
    .map_err(|error| format!("影匣回收站查询异常结束：{error}"))?
}

fn video_trash_blocking(app: AppHandle) -> Result<Vec<TrashedVideo>, String> {
    let shared = open_db_with_retry()?;
    let guard = shared.lock().map_err(|_| "影匣库连接被占用".to_string())?;
    let (conn, root) = (&guard.0, &guard.1);
    let mut statement = conn
        .prepare(
            "SELECT v.id, v.path, v.file_name, v.duration_sec, v.size_bytes, v.added_at, \
             v.mtime, v.contact_sheet, \
             (SELECT c.path FROM video_covers c WHERE c.video_id = v.id LIMIT 1) AS cover \
             FROM videos v WHERE v.trashed = 1 ORDER BY v.added_at DESC, v.id DESC",
        )
        .map_err(|error| format!("准备影匣回收站查询失败：{error}"))?;

    let items = statement
        .query_map([], |row| {
            let id: i64 = row.get(0)?;
            let path: String = row.get(1)?;
            let mtime: i64 = row.get(6)?;
            let contact: String = row.get(7)?;
            let cover: Option<String> = row.get(8)?;
            let mid_cover = crate::vcover::cached_cover(&app, id, mtime)
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            Ok(TrashedVideo {
                id,
                path,
                name: row.get(2)?,
                duration: row.get(3)?,
                bytes: row.get(4)?,
                added_at: row.get(5)?,
                thumb: thumb_of(&root, cover, contact),
                cover: mid_cover,
            })
        })
        .map_err(|error| format!("查询影匣回收站失败：{error}"))?
        .filter_map(Result::ok)
        .collect();

    Ok(items)
}

/// 1.3.3：在系统默认播放器打开视频（不复制、不转码；文件仍在影匣库原位）。
#[tauri::command]
pub fn video_open(path: String) -> Result<(), String> {
    let root = library_root()?;
    let target = PathBuf::from(&path);
    if !inside_root(&root, &target) {
        return Err("拒绝打开库外文件".to_string());
    }
    std::thread::spawn(move || {
        let _ = open::that(&target);
    });
    Ok(())
}

/// 1.3.3：在资源管理器中定位视频文件。
#[tauri::command]
pub fn video_reveal(path: String) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    let root = library_root()?;
    let target = PathBuf::from(&path);
    if !inside_root(&root, &target) {
        return Err("拒绝定位库外文件".to_string());
    }
    /*
        1.4.18：以前是 `.arg(format!("/select,{}", target.display()))`——
        路径没加引号，文件名里只要有空格（影匣里几乎全都有），
        explorer 就把参数拆成好几段，`/select,` 直接失效。
        现在整段当一个 raw arg 传，并用引号包住路径。
    */
    std::thread::spawn(move || {
        let arg = format!("/select,\"{}\"", target.display());
        let _ = std::process::Command::new("explorer")
            .raw_arg(arg)
            .spawn();
    });
    Ok(())
}

/// 缩略图协议：`http://vhumb.localhost/<percent-encoded-path>`。
/// 只允许库根下 `.vault` 目录里的图片，防止被当成任意文件读取通道。
pub fn serve_thumb(
    _app: &AppHandle,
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
    let encoded = request.uri().path().trim_start_matches('/');
    let path = percent_decode(encoded);
    let root = match library_root() {
        Ok(root) => root,
        Err(error) => return not_found(StatusCode::NOT_FOUND, &error),
    };
    let cache = root.join(".vault");
    let target = PathBuf::from(&path);
    if !target.starts_with(&cache) || !is_image(&target) {
        return not_found(StatusCode::FORBIDDEN, "缩略图路径不允许");
    }
    let bytes = match std::fs::read(&target) {
        Ok(bytes) => bytes,
        Err(_) => return not_found(StatusCode::NOT_FOUND, "缩略图不存在"),
    };
    let mime = crate::sniff_image_mime(&bytes).unwrap_or("image/jpeg");
    tauri::http::Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", mime)
        .body(bytes)
        .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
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
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

/// 1.4.11：影匣视频流协议 `http://vstream.localhost/<percent-encoded-path>`。
///
/// 为什么必须有它：以前双击视频走 `video_open` → `open::that` → 系统默认播放器
/// （这台机器上是 VLC）。管理员要的是「之前做的万能播放器」——也就是阅读器里
/// 那个原生 `<video>`。可 `<video>` 拿不到本地文件：CSP 的 media-src 只放行
/// 'self'，而 `asset:` 协议不支持 Range 请求，几十 GB 的视频会整段读进内存。
///
/// 所以这里给一条**支持 Range 的流式协议**：
/// - 只认库根下的视频文件（`inside_root` + 扩展名白名单），挡路径穿越；
/// - 按 `Range: bytes=a-b` 返回 206 + Content-Range，`<video>` 才能拖动进度条；
/// - 每次只读请求的那一段，不整文件读入内存。
pub fn serve_stream(
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    use tauri::http::StatusCode;

    let fail = |code: StatusCode, message: &str| {
        tauri::http::Response::builder()
            .status(code)
            .header("Content-Type", "text/plain; charset=utf-8")
            .body(message.as_bytes().to_vec())
            .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
    };

    let encoded = request.uri().path().trim_start_matches('/');
    let raw = percent_decode(encoded);
    let target = PathBuf::from(&raw);

    let root = match library_root() {
        Ok(root) => root,
        Err(error) => return fail(StatusCode::NOT_FOUND, &error),
    };
    if !inside_root(&root, &target) {
        return fail(StatusCode::FORBIDDEN, "拒绝读取库外文件");
    }
    // 这里放行**所有**视频容器（不只 WebView2 能解的那几种）：
    // 能不能播由前端按 `playable` 判断，协议层只负责「库内视频文件」这一条边界。
    if !is_any_video(&raw) {
        return fail(StatusCode::FORBIDDEN, "只允许读取视频文件");
    }

    let metadata = match std::fs::metadata(&target) {
        Ok(metadata) => metadata,
        Err(_) => return fail(StatusCode::NOT_FOUND, "视频文件不存在"),
    };
    let total = metadata.len();
    if total == 0 {
        return fail(StatusCode::NOT_FOUND, "视频文件是空的");
    }

    let mime = stream_mime(&raw);
    let range = request
        .headers()
        .get("range")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| parse_range(value, total));

    match range {
        Some((start, end)) => {
            let length = end - start + 1;
            let bytes = match read_range(&target, start, length) {
                Ok(bytes) => bytes,
                Err(error) => return fail(StatusCode::INTERNAL_SERVER_ERROR, &error),
            };
            tauri::http::Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header("Content-Type", mime)
                .header("Accept-Ranges", "bytes")
                .header("Content-Length", length)
                .header("Content-Range", format!("bytes {start}-{end}/{total}"))
                .header("Cache-Control", "no-store")
                .body(bytes)
                .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
        }
        None => {
            // 没有 Range（或 Range 不合法）：整段返回，同时声明支持 Range，
            // 让 `<video>` 下一次拖动进度条时改走 206。
            let bytes = match std::fs::read(&target) {
                Ok(bytes) => bytes,
                Err(error) => {
                    return fail(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        &format!("读取视频失败：{error}"),
                    )
                }
            };
            tauri::http::Response::builder()
                .status(StatusCode::OK)
                .header("Content-Type", mime)
                .header("Accept-Ranges", "bytes")
                .header("Content-Length", total)
                .header("Cache-Control", "no-store")
                .body(bytes)
                .unwrap_or_else(|_| tauri::http::Response::new(Vec::new()))
        }
    }
}

/// 解析 `Range: bytes=a-b` / `bytes=a-` / `bytes=-n`，夹到文件范围内。
fn parse_range(header: &str, total: u64) -> Option<(u64, u64)> {
    let spec = header.trim().strip_prefix("bytes=")?;
    // 多段 Range 不支持（<video> 不会发），只取第一段。
    let first = spec.split(',').next()?.trim();
    let (start_raw, end_raw) = first.split_once('-')?;

    if start_raw.is_empty() {
        // `bytes=-n`：最后 n 个字节。
        let n: u64 = end_raw.trim().parse().ok()?;
        if n == 0 {
            return None;
        }
        let start = total.saturating_sub(n);
        return Some((start, total - 1));
    }

    let start: u64 = start_raw.trim().parse().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_raw.trim().is_empty() {
        total - 1
    } else {
        end_raw.trim().parse::<u64>().ok()?.min(total - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

/// 只读文件的一段，不把整个视频读进内存。
fn read_range(path: &Path, start: u64, length: u64) -> Result<Vec<u8>, String> {
    use std::io::{Read, Seek, SeekFrom};

    let mut file = std::fs::File::open(path).map_err(|error| format!("打开视频失败：{error}"))?;
    file.seek(SeekFrom::Start(start))
        .map_err(|error| format!("定位视频失败：{error}"))?;
    let mut buffer = vec![0u8; length as usize];
    file.read_exact(&mut buffer)
        .map_err(|error| format!("读取视频失败：{error}"))?;
    Ok(buffer)
}

/// 协议层放行的视频扩展名（比 `archive::is_video_name` 宽：
/// 那个只收 WebView2 能解的，这里还要能读 mkv/avi 交给系统播放器）。
fn is_any_video(name: &str) -> bool {
    matches!(
        name.rsplit('.')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "mp4" | "m4v" | "webm" | "ogv" | "ogg" | "mkv" | "mov" | "avi" | "wmv" | "flv" | "ts"
            | "mpg" | "mpeg" | "3gp"
    )
}

fn stream_mime(path: &str) -> &'static str {    match path
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "ogv" | "ogg" => "video/ogg",
        "mkv" => "video/x-matroska",
        "mov" => "video/quicktime",
        "avi" => "video/x-msvideo",
        "wmv" => "video/x-ms-wmv",
        "flv" => "video/x-flv",
        "ts" => "video/mp2t",
        "mpg" | "mpeg" => "video/mpeg",
        "3gp" => "video/3gpp",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::parse_range;

    #[test]
    fn parses_range_headers() {
        // 常规闭区间
        assert_eq!(parse_range("bytes=0-99", 1000), Some((0, 99)));
        // 开区间到文件尾
        assert_eq!(parse_range("bytes=900-", 1000), Some((900, 999)));
        // 末尾 n 字节
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        // 结束位置越界要夹回来
        assert_eq!(parse_range("bytes=0-99999", 1000), Some((0, 999)));
        // 起点越界 / 反向 / 非法
        assert_eq!(parse_range("bytes=1000-", 1000), None);
        assert_eq!(parse_range("bytes=500-100", 1000), None);
        assert_eq!(parse_range("items=0-1", 1000), None);
        assert_eq!(parse_range("bytes=abc-def", 1000), None);
        // 多段只取第一段
        assert_eq!(parse_range("bytes=0-9,20-29", 1000), Some((0, 9)));
    }
}

// ===== 1.4.28：影匣库写入（评分 / 收藏夹 / 回收站）=====
//
// 历史约束是「画匣只读 vault.db」，但影画匣合并后管理员明确要求：详情里能
// 评分、能改分类收藏夹、能进回收站。这里改成**受控写入**：
// - 只改 videos 的 rating/favorite/trashed 和 collection_videos 关联；
// - 不动 file 路径、不动 tag 体系、不做物理删除（回收站是软删）；
// - 每次写前 busy_timeout，避免和影匣同时写时直接 SQLITE_BUSY。

/// 可写连接（短生命周期，每次写完就关，不长期持有锁）。
fn open_db_rw() -> Result<(Connection, PathBuf), String> {
    let root = library_root()?;
    let conn = Connection::open(db_path(&root))
        .map_err(|error| format!("打开影匣库失败：{error}"))?;
    conn.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|error| format!("设置忙等待失败：{error}"))?;
    Ok((conn, root))
}

/// 写操作统一在阻塞线程池跑：F 盘机械盘写事务可能几十到几百毫秒，
/// 放主线程会让整个窗口顿一下。
async fn run_write<T, F>(job: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|error| format!("写入任务异常结束：{error}"))?
}

/// 设置评分（0~10，影匣沿用 0-10 制）。
#[tauri::command]
pub async fn video_set_rating(id: i64, rating: i64) -> Result<(), String> {
    let rating = rating.clamp(0, 10);
    run_write(move || {
        let (conn, _) = open_db_rw()?;
        let changed = conn
            .execute("UPDATE videos SET rating = ?1 WHERE id = ?2", rusqlite::params![rating, id])
            .map_err(|error| format!("写入评分失败：{error}"))?;
        if changed == 0 {
            return Err("视频不存在".to_string());
        }
        Ok(())
    })
    .await
}

/// 收藏 / 取消收藏。
#[tauri::command]
pub async fn video_set_favorite(id: i64, favorite: bool) -> Result<(), String> {
    run_write(move || {
        let (conn, _) = open_db_rw()?;
        conn.execute(
            "UPDATE videos SET favorite = ?1 WHERE id = ?2",
            rusqlite::params![i64::from(favorite), id],
        )
        .map_err(|error| format!("写入收藏失败：{error}"))?;
        Ok(())
    })
    .await
}

/// 覆盖视频的收藏夹归属（传空数组 = 移出全部）。
#[tauri::command]
pub async fn video_set_collections(id: i64, collection_ids: Vec<i64>) -> Result<(), String> {
    run_write(move || {
        let (mut conn, _) = open_db_rw()?;
        let tx = conn
            .transaction()
            .map_err(|error| format!("开启事务失败：{error}"))?;
        tx.execute("DELETE FROM collection_videos WHERE video_id = ?1", [id])
            .map_err(|error| format!("清理旧收藏夹失败：{error}"))?;
        for collection_id in collection_ids {
            tx.execute(
                "INSERT OR IGNORE INTO collection_videos(collection_id, video_id, added_at, position)
                 VALUES(?1, ?2, ?3, 0)",
                rusqlite::params![collection_id, id, now_ms()],
            )
            .map_err(|error| format!("加入收藏夹失败：{error}"))?;
        }
        tx.commit().map_err(|error| format!("提交失败：{error}"))?;
        Ok(())
    })
    .await
}

/// 1.4.28：拖拽用——把视频**追加**到某个收藏夹（不覆盖原有归属）。
#[tauri::command]
pub async fn video_add_to_collection(id: i64, collection_id: i64) -> Result<(), String> {
    run_write(move || {
        let (conn, _) = open_db_rw()?;
        conn.execute(
            "INSERT OR IGNORE INTO collection_videos(collection_id, video_id, added_at, position)
             VALUES(?1, ?2, ?3, 0)",
            rusqlite::params![collection_id, id, now_ms()],
        )
        .map_err(|error| format!("加入收藏夹失败：{error}"))?;
        Ok(())
    })
    .await
}

/// 1.5.24：收藏夹内手工排序（影匣卡片拖拽落位）。
///
/// 主人点名「影匣的卡片拖拽完全没有实现」——拖到另一张卡上要能改顺序。
/// 影匣库本来就有 `collection_videos.position` 这一列（影匣自己建夹内排序
/// 用的），以前画匣写进去的一直是 0。这里只补「把位次写对」这一步：
///
/// - 传进来的是**当前已加载列表的新顺序**（拖完那一刻用户看到的顺序）；
/// - 数据库里的全局顺序 = 现有位次（position>0 的按位次，其余按 added_at）；
/// - 把传入这批 id 占用的**槽位**按升序取出来，依次填上新的先后——
///   这样「第 1 页里把第 40 张拖到第 1 位」不会把这张卡扔到整个收藏夹的
///   第 1 位（那是跨页误伤），只是在本页占用的这几个槽位里对调；
/// - 只写 `collection_videos.position`，不动 videos 表、不动文件、不动 tags。
#[tauri::command]
pub async fn video_reorder_collection(collection_id: i64, ids: Vec<i64>) -> Result<(), String> {
    run_write(move || {
        if ids.is_empty() || collection_id <= 0 {
            return Ok(());
        }
        let (mut conn, _) = open_db_rw()?;
        let tx = conn
            .transaction()
            .map_err(|error| format!("开启事务失败：{error}"))?;
        let current: Vec<i64> = {
            let mut statement = tx
                .prepare(
                    "SELECT video_id FROM collection_videos WHERE collection_id = ?1 \
                     ORDER BY CASE WHEN position > 0 THEN 0 ELSE 1 END, position ASC, added_at DESC",
                )
                .map_err(|error| format!("准备夹内顺序查询失败：{error}"))?;
            let rows = statement
                .query_map([collection_id], |row| row.get::<_, i64>(0))
                .map_err(|error| format!("读取夹内顺序失败：{error}"))?;
            rows.collect::<Result<Vec<i64>, _>>()
                .map_err(|error| format!("解析夹内顺序失败：{error}"))?
        };
        // 取出这批视频在全局顺序里占的槽位（升序），按新顺序填回去。
        let mut slots: Vec<usize> = ids
            .iter()
            .filter_map(|id| current.iter().position(|entry| entry == id))
            .collect();
        slots.sort_unstable();
        for (slot, id) in slots.iter().zip(ids.iter()) {
            tx.execute(
                "UPDATE collection_videos SET position = ?1 WHERE collection_id = ?2 AND video_id = ?3",
                rusqlite::params![(*slot as i64) + 1, collection_id, id],
            )
            .map_err(|error| format!("写入夹内位次失败：{error}"))?;
        }
        tx.commit().map_err(|error| format!("提交失败：{error}"))?;
        Ok(())
    })
    .await
}

/// 1.5.24：记一次观看（管理员点名「影匣部分视频根本没有统计观看次数、
/// 最近观看，详细信息都没导入」）。
///
/// 实测根因（不是字段缺失）：vault.db 里 `watch_count / last_watched_at /
/// progress_sec` 三列一直都在，但**只有影匣自己的播放器会写**；在画匣里用
/// 内置播放器看完，回到详情还是「— / 0 次」。2041 条在库视频里只有 124 条
/// 有观看记录，全是影匣那边点出来的。
///
/// 这里补一条受控写入，语义与影匣 `db::videos::record_watch` 完全一致：
/// - 会话去重：进度没前进（反复 seek / 重开同一个位置）不虚增次数；
/// - 看完（≥95% 或显式 completed）置 completed；
/// - 顺带写 watch_history，影匣那边的「历史」也能看到；
/// - 不动路径、不动 tag、不做物理操作。
#[tauri::command]
pub async fn video_record_watch(
    id: i64,
    progress: f64,
    duration: f64,
    completed: bool,
) -> Result<(), String> {
    run_write(move || {
        let (conn, _) = open_db_rw()?;
        let current: (f64, i64, f64) = conn
            .query_row(
                "SELECT progress_sec, watch_count, duration_sec FROM videos WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(|error| format!("读取观看进度失败：{error}"))?;
        let duration = if duration > 0.0 { duration } else { current.2 };
        // 播放器上报的进度偶尔会略微超过时长（最后一帧），夹一下免得写出脏值。
        let progress = if duration > 0.0 {
            progress.max(0.0).min(duration + 1.0)
        } else {
            progress.max(0.0)
        };
        let finished = completed || (duration > 0.0 && progress >= duration * 0.95);
        // 只有真正前进了才算新的观看会话（与影匣同一条判定）。
        let new_session = current.1 == 0 || progress < current.0 * 0.5 || progress <= 1.0;
        let count = current.1 + i64::from(new_session);
        conn.execute(
            "UPDATE videos SET progress_sec = ?2, watch_count = ?3, last_watched_at = ?4, \
             completed = CASE WHEN ?5 = 1 THEN 1 ELSE completed END WHERE id = ?1",
            rusqlite::params![id, progress, count, now_secs(), i64::from(finished)],
        )
        .map_err(|error| format!("写入观看记录失败：{error}"))?;
        // 历史表由影匣建，个别老库可能没有：写不进去不影响主记录。
        let _ = conn.execute(
            "INSERT INTO watch_history (video_id, watched_at, from_sec, to_sec, finished) \
             VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![id, now_secs(), current.0, progress, i64::from(finished)],
        );
        Ok(())
    })
    .await
}

/// 回收站：软删 / 还原（影匣的 trashed 字段）。
#[tauri::command]
pub async fn video_set_trashed(ids: Vec<i64>, trashed: bool) -> Result<usize, String> {
    run_write(move || {
        let (mut conn, _) = open_db_rw()?;
        let tx = conn
            .transaction()
            .map_err(|error| format!("开启事务失败：{error}"))?;
        let mut changed = 0usize;
        for id in ids {
            changed += tx
                .execute(
                    "UPDATE videos SET trashed = ?1 WHERE id = ?2",
                    rusqlite::params![i64::from(trashed), id],
                )
                .map_err(|error| format!("写入回收站失败：{error}"))?;
        }
        tx.commit().map_err(|error| format!("提交失败：{error}"))?;
        Ok(changed)
    })
    .await
}

/// 1.4.28：用播放器当前帧当封面。
///
/// 写的是**画匣自己的封面缓存**（C 盘 `vcache/<id>-<mtime>.jpg`），
/// 不动影匣库、不动源视频；下次查询 `cached_cover` 直接命中，卡片立即换图。
#[tauri::command]
pub async fn video_capture_cover(
    app: AppHandle,
    id: i64,
    seconds: f64,
) -> Result<String, String> {
    run_write(move || {
        let (conn, _) = open_db_rw()?;
        let row: (String, i64) = conn
            .query_row(
                "SELECT path, mtime FROM videos WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|error| format!("读取视频失败：{error}"))?;
        let path = crate::vcover::capture_frame(
            &app,
            id,
            std::path::Path::new(&row.0),
            row.1,
            seconds.max(0.0),
        )?;
        Ok(path.to_string_lossy().to_string())
    })
    .await
}

#[tauri::command]
pub async fn video_frame_wallpaper(app: AppHandle, id: i64, seconds: f64) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_SETDESKWALLPAPER, SPIF_UPDATEINIFILE, SPIF_SENDCHANGE};
    if !seconds.is_finite() || seconds < 0.0 { return Err("无效的播放时间".into()); }
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("video-wallpaper");
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        static BUSY: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = BUSY.try_lock().map_err(|_| "正在设置壁纸")?;
        let path: String = open_db_rw()?.0.query_row("SELECT path FROM videos WHERE id=?1", [id], |r| r.get(0))
            .map_err(|e| format!("读取视频失败：{e}"))?;
        let ffmpeg = crate::vcover::find_tool("ffmpeg").ok_or("请先在设置中指定 ffmpeg")?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let output = dir.join(format!("frame-{}.png", now_ms()));
        let status = crate::vcover::quiet_command(&ffmpeg)
            .args(["-nostdin", "-loglevel", "error", "-ss", &format!("{seconds:.6}"), "-i"])
            .arg(path).args(["-map", "0:V:0", "-frames:v", "1", "-an"]).arg(&output)
            .status().map_err(|e| e.to_string())?;
        if !status.success() || !output.is_file() {
            let _ = std::fs::remove_file(output);
            return Err("抽帧失败，请检查视频所在磁盘或稍微回退一帧".into());
        }
        let mut wide: Vec<u16> = output.as_os_str().encode_wide().chain(Some(0)).collect();
        // SAFETY: wide is a live, NUL-terminated Windows path for this synchronous call.
        if unsafe { SystemParametersInfoW(SPI_SETDESKWALLPAPER, 0, wide.as_mut_ptr().cast(), SPIF_UPDATEINIFILE | SPIF_SENDCHANGE) } == 0 {
            let error = std::io::Error::last_os_error();
            let _ = std::fs::remove_file(output);
            return Err(format!("设置壁纸失败：{error}"));
        }
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                let file = entry.file_name();
                if file.to_str().and_then(|n| n.strip_prefix("frame-")?.strip_suffix(".png")?.parse::<i64>().ok()).is_some() && entry.path() != output {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
        Ok(())
    }).await.map_err(|e| e.to_string())?
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0)
}

/// 影匣库里 `added_at / last_watched_at` 都是**秒**，写的时候别混进毫秒。
fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
}

// ===== 1.4.32：下载完成的视频登记进影匣库 =====
//
// 管理员 2026-12-05：「下载好的去哪里了，影匣没归类，最近添加也看不到」。
// 根因：hanime1 下载只把 mp4 落到「下载/画匣视频」+ sidecar，从没写 vault.db，
// 影匣模式查的是库，自然一片空白。这里按影匣自己的字段约定做登记：
// - path 唯一（entry_index=0），重复导入只补元数据不重复插；
// - import_seq = MAX+1（影匣约定：只增不改，能当导入顺序用）；
// - tag_text 逗号分隔（影匣列表/搜索都读它），同时写 tags/video_tags 供标签中心用。

/// 用 ffprobe 取时长/分辨率/编码（拿不到就返回零值，不阻塞入库）。
fn probe_video(path: &std::path::Path) -> (f64, i64, i64, String, String) {
    let Some(ffprobe) = crate::vcover::find_tool("ffprobe") else {
        return (0.0, 0, 0, String::new(), String::new());
    };
    let mut command = std::process::Command::new(ffprobe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let output = command
        .args(["-v", "error", "-print_format", "json", "-show_format", "-show_streams"])
        .arg(path)
        .output();
    let Ok(output) = output else {
        return (0.0, 0, 0, String::new(), String::new());
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&output.stdout) else {
        return (0.0, 0, 0, String::new(), String::new());
    };
    let duration = value
        .get("format")
        .and_then(|f| f.get("duration"))
        .and_then(|d| d.as_str())
        .and_then(|d| d.parse::<f64>().ok())
        .unwrap_or(0.0);
    let mut width = 0i64;
    let mut height = 0i64;
    let mut codec_video = String::new();
    let mut codec_audio = String::new();
    if let Some(streams) = value.get("streams").and_then(|s| s.as_array()) {
        for stream in streams {
            match stream.get("codec_type").and_then(|t| t.as_str()) {
                Some("video") if width == 0 => {
                    width = stream.get("width").and_then(|v| v.as_i64()).unwrap_or(0);
                    height = stream.get("height").and_then(|v| v.as_i64()).unwrap_or(0);
                    codec_video = stream
                        .get("codec_name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                }
                Some("audio") if codec_audio.is_empty() => {
                    codec_audio = stream
                        .get("codec_name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                }
                _ => {}
            }
        }
    }
    (duration, width, height, codec_video, codec_audio)
}

/// 影匣收录规矩：每夹 200 条，只往最后一号夹追加，装满才开下一号。
const FOLDER_CAP: i64 = 200;

/// 库里现有的数字夹（`1`、`2`…），按编号升序。旧的 `0-199` 区间夹也折成编号。
fn numeric_folders(root: &std::path::Path) -> Vec<(u64, std::path::PathBuf)> {
    let mut out: Vec<(u64, std::path::PathBuf)> = Vec::new();
    let Ok(entries) = std::fs::read_dir(root) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let trimmed = name.trim();
        // 1.4.36：只认**纯数字夹**。库里还留着历史区间夹（`1800-1999` 之类），
        // 它们和数字夹会映射成同一个夹号，新视频再往里塞就会重演「10 号夹 202 条」。
        let number = trimmed
            .parse::<u64>()
            .ok()
            .filter(|value| *value > 0);
        if let Some(number) = number {
            out.push((number, path));
        }
    }
    out.sort_by_key(|(number, _)| *number);
    out
}

fn folder_counts(conn: &Connection) -> std::collections::HashMap<i64, i64> {
    let mut out = std::collections::HashMap::new();
    if let Ok(mut statement) = conn.prepare(
        "SELECT folder_no, COUNT(*) FROM videos WHERE trashed = 0 AND folder_no > 0 GROUP BY folder_no",
    ) {
        if let Ok(rows) = statement.query_map([], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))) {
            for (folder, count) in rows.flatten() {
                out.insert(folder, count);
            }
        }
    }
    out
}

/// 取下一个可写入的夹：最后一号夹没满就用它，满了在库里新建 `N+1`（不是新库，只是新夹）。
fn pick_ingest_folder(
    conn: &Connection,
    root: &std::path::Path,
) -> Result<(i64, std::path::PathBuf), String> {
    let folders = numeric_folders(root);
    let counts = folder_counts(conn);
    match folders.last() {
        Some((number, path)) => {
            // 1.4.35：物理文件也计数（只算视频，sidecar 不算）。1.4.34 只看库计数，
            // 结果 10 号夹被塞到 202 条——超出影匣「每夹 200」的规矩。
            let db_used = counts.get(&(*number as i64)).copied().unwrap_or(0);
            let physical = std::fs::read_dir(path)
                .map(|entries| {
                    entries
                        .flatten()
                        .filter(|entry| {
                            let p = entry.path();
                            p.is_file()
                                && matches!(
                                    p.extension().and_then(|v| v.to_str()).unwrap_or("").to_lowercase().as_str(),
                                    "mp4" | "webm" | "mkv"
                                )
                        })
                        .count() as i64
                })
                .unwrap_or(0);
            let used = db_used.max(physical);
            if used < FOLDER_CAP {
                return Ok((*number as i64, path.clone()));
            }
            let next = (*number as i64) + 1;
            let dir = root.join(next.to_string());
            std::fs::create_dir_all(&dir).map_err(|error| format!("建 {next} 号夹失败：{error}"))?;
            Ok((next, dir))
        }
        None => {
            let dir = root.join("1");
            std::fs::create_dir_all(&dir).map_err(|error| format!("建 1 号夹失败：{error}"))?;
            Ok((1, dir))
        }
    }
}

/// 夹内不重名的落盘名（冲突加 (2)、(3)…，与影匣 importer 同一套）。
fn unique_target_name(dir: &std::path::Path, file_name: &str) -> std::path::PathBuf {
    let stem = std::path::Path::new(file_name)
        .file_stem()
        .and_then(|v| v.to_str())
        .unwrap_or(file_name);
    let ext = std::path::Path::new(file_name)
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("mp4");
    let first = dir.join(file_name);
    if !first.exists() {
        return first;
    }
    for index in 2..1000 {
        let candidate = dir.join(format!("{stem}({index}).{ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    dir.join(format!("{stem}-{}.{ext}", now_ms()))
}

fn move_file(src: &std::path::Path, dest: &std::path::Path) -> Result<(), String> {
    if std::fs::rename(src, dest).is_ok() {
        return Ok(());
    }
    // 跨盘（D: → F:）rename 会失败，退回复制 + 删除源文件。
    //
    // 1.4.35：先写 `.part` 再改名。1.4.34 直接 copy 到正式名，应用中途退出会留下
    // 「看起来完整、其实半截」的 mp4（影匣扫描/播放都会中招）。
    let part = dest.with_extension(format!(
        "{}part",
        dest.extension()
            .and_then(|v| v.to_str())
            .map(|ext| format!("{ext}."))
            .unwrap_or_default()
    ));
    let _ = std::fs::remove_file(&part);
    std::fs::copy(src, &part).map_err(|error| format!("复制到影匣库失败：{error}"))?;
    let expected = std::fs::metadata(src).map(|m| m.len()).unwrap_or(0);
    let written = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    if expected != 0 && written != expected {
        let _ = std::fs::remove_file(&part);
        return Err(format!("复制不完整（{written}/{expected} 字节），已清理"));
    }
    std::fs::rename(&part, dest).map_err(|error| format!("改名失败：{error}"))?;
    std::fs::remove_file(src).map_err(|error| format!("删除源文件失败：{error}"))?;
    Ok(())
}

/// 插入或更新一条视频记录（按 path 幂等），返回 (video_id, 是否新增)。
fn upsert_video_row(
    conn: &Connection,
    path: &std::path::Path,
    title: &str,
    source_url: &str,
    tags: &[String],
    quality: u32,
    folder_no: i64,
    slot_no: i64,
) -> Result<(i64, bool), String> {
    let path_text = path.to_string_lossy().to_string();
    let meta = std::fs::metadata(path).map_err(|error| format!("读文件信息失败：{error}"))?;
    let size = meta.len() as i64;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0);
    let file_name = path
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or(title)
        .to_string();
    let container = path
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("mp4")
        .to_lowercase();

    // 标签去重（不区分大小写）：sidecar 里的标签可能已带 1080p。
    let mut clean_tags: Vec<String> = Vec::new();
    for tag in tags {
        let tag = tag.trim();
        if tag.is_empty() {
            continue;
        }
        if !clean_tags.iter().any(|value| value.eq_ignore_ascii_case(tag)) {
            clean_tags.push(tag.to_string());
        }
    }
    if quality > 0 {
        let quality_tag = format!("{quality}p");
        if !clean_tags.iter().any(|value| value.eq_ignore_ascii_case(&quality_tag)) {
            clean_tags.push(quality_tag);
        }
    }
    let tag_text = clean_tags.join(",");

    let existing: Option<i64> = conn
        .query_row(
            "SELECT id FROM videos WHERE path = ?1 AND entry_index = 0",
            [&path_text],
            |row| row.get(0),
        )
        .ok();
    if let Some(id) = existing {
        conn.execute(
            "UPDATE videos SET file_name=?2, size_bytes=?3, mtime=?4, folder_no=?5, slot_no=?6,
                source_site='hanime1.me',
                source_url = CASE WHEN ?7 <> '' THEN ?7 ELSE source_url END,
                tag_text = CASE WHEN ?8 <> '' THEN ?8 ELSE tag_text END
             WHERE id=?1",
            rusqlite::params![id, file_name, size, mtime, folder_no, slot_no, source_url, tag_text],
        )
        .map_err(|error| format!("更新影匣库失败：{error}"))?;
        return Ok((id, false));
    }

    let (duration, width, height, codec_video, codec_audio) = probe_video(path);
    conn.execute(
        "INSERT INTO videos (path, file_name, container, size_bytes, mtime, duration_sec,
            width, height, codec_video, codec_audio, entry_index, entry_count, added_at,
            note, tag_text, import_seq, folder_no, slot_no, source_url, source_site)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,0,1,?11,?12,?13,
            (SELECT COALESCE(MAX(import_seq),0)+1 FROM videos),?14,?15,?16,'hanime1.me')",
        rusqlite::params![
            path_text,
            file_name,
            container,
            size,
            mtime,
            duration,
            width,
            height,
            codec_video,
            codec_audio,
            if mtime > 0 { mtime } else { now_ms() / 1000 },
            source_url,
            tag_text,
            folder_no,
            slot_no,
            source_url
        ],
    )
    .map_err(|error| format!("写入影匣库失败：{error}"))?;
    let video_id = conn.last_insert_rowid();
    for name in clean_tags.iter() {
        conn.execute(
            "INSERT OR IGNORE INTO tags(name, category, weight, created_at) VALUES(?1,'tag',0,?2)",
            rusqlite::params![name, now_ms() / 1000],
        )
        .map_err(|error| format!("写标签失败：{error}"))?;
        let tag_id: i64 = conn
            .query_row("SELECT id FROM tags WHERE name = ?1", [name], |row| row.get(0))
            .map_err(|error| format!("读标签失败：{error}"))?;
        conn.execute(
            "INSERT OR IGNORE INTO video_tags(video_id, tag_id) VALUES(?1, ?2)",
            rusqlite::params![video_id, tag_id],
        )
        .map_err(|error| format!("关联标签失败：{error}"))?;
    }
    Ok((video_id, true))
}

/// 把一部视频收进影匣库：先按 200/夹 规则选目标夹并移动文件，再登记。
/// 跨盘复制 + 入库在一把事务外顺序做；失败会返回错误，源文件尽量保留。
pub fn ingest_to_library(
    src: &std::path::Path,
    title: &str,
    source_url: &str,
    tags: &[String],
    quality: u32,
) -> Result<std::path::PathBuf, String> {
    let root = library_root()?;
    let (conn, _) = open_db_rw()?;
    let (folder_no, dir) = pick_ingest_folder(&conn, &root)?;
    let source_name = src
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or("video.mp4")
        .to_string();
    let target = unique_target_name(&dir, &source_name);

    // 1.4.34：移动前先看这条源文件是否已经登记过（1.4.32 曾按 D 盘路径入库）。
    // 有就改它的 path/folder/slot，不能再插新行——否则库里留下指向旧路径的幽灵记录。
    let source_text = src.to_string_lossy().to_string();
    let existing_id: Option<i64> = conn
        .query_row(
            "SELECT id FROM videos WHERE path = ?1 AND entry_index = 0",
            [&source_text],
            |row| row.get(0),
        )
        .ok();

    // 先落盘再登记：移动失败不写库，避免出现「库里有、盘上没有」的幽灵行。
    move_file(src, &target)?;
    let used: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM videos WHERE folder_no = ?1 AND trashed = 0",
            [folder_no],
            |row| row.get(0),
        )
        .unwrap_or(0);
    let slot_no = used + 1;

    // 同名 sidecar 一并搬过去（不参与扫描，只作来源存证）。
    let sidecar_src = src.with_file_name(format!(
        "{}.hxmeta.json",
        src.file_stem().and_then(|v| v.to_str()).unwrap_or("video")
    ));
    if sidecar_src.is_file() {
        let sidecar_dst = target.with_file_name(format!(
            "{}.hxmeta.json",
            target.file_stem().and_then(|v| v.to_str()).unwrap_or("video")
        ));
        let _ = std::fs::rename(&sidecar_src, &sidecar_dst);
    }

    if let Some(id) = existing_id {
        let meta = std::fs::metadata(&target).map_err(|error| format!("读文件信息失败：{error}"))?;
        let mtime = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|value| value.as_secs() as i64)
            .unwrap_or(0);
        let file_name = target
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or(&source_name)
            .to_string();
        conn.execute(
            "UPDATE videos SET path=?2, file_name=?3, size_bytes=?4, mtime=?5,
                folder_no=?6, slot_no=?7,
                source_url = CASE WHEN ?8 <> '' THEN ?8 ELSE source_url END
             WHERE id=?1",
            rusqlite::params![
                id,
                target.to_string_lossy().to_string(),
                file_name,
                meta.len() as i64,
                mtime,
                folder_no,
                slot_no,
                source_url
            ],
        )
        .map_err(|error| format!("更新影匣库路径失败：{error}"))?;
        return Ok(target);
    }
    upsert_video_row(&conn, &target, title, source_url, tags, quality, folder_no, slot_no)?;
    Ok(target)
}

/// 1.4.34：下载中的临时目录（`.vault/incoming`）——不放进编号夹，
/// 避免半截文件被影匣扫描当成品；下完再 ingest_to_library 归夹。
pub fn incoming_dir() -> Result<std::path::PathBuf, String> {
    let root = library_root()?;
    let dir = root.join(".vault").join("incoming");
    std::fs::create_dir_all(&dir).map_err(|error| format!("建 incoming 目录失败：{error}"))?;
    Ok(dir)
}

/// 统一入口：把一部下载好的视频收进影匣库（自动归夹 / 补登记）。
pub fn import_downloaded_video(
    path: &std::path::Path,
    title: &str,
    source_url: &str,
    tags: &[String],
    quality: u32,
) -> Result<bool, String> {
    let root = library_root()?;
    let inside = path.starts_with(&root);
    let in_vault = inside
        && path
            .components()
            .any(|part| part.as_os_str().to_string_lossy().eq_ignore_ascii_case(".vault"));
    if inside && !in_vault {
        // 已经躺在编号夹里：只补登记，别再移动。
        let (conn, _) = open_db_rw()?;
        let (folder_no, _dir) = pick_ingest_folder(&conn, &root)?;
        let used: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM videos WHERE folder_no = ?1 AND trashed = 0",
                [folder_no],
                |row| row.get(0),
            )
            .unwrap_or(0);
        let (_, created) =
            upsert_video_row(&conn, path, title, source_url, tags, quality, folder_no, used + 1)?;
        return Ok(created);
    }
    ingest_to_library(path, title, source_url, tags, quality).map(|_| true)
}

fn read_sidecar(path: &std::path::Path) -> (String, String, Vec<String>, u32) {
    let stem = path
        .file_stem()
        .and_then(|v| v.to_str())
        .unwrap_or("video")
        .to_string();
    let sidecar = path.with_file_name(format!("{stem}.hxmeta.json"));
    let mut title = stem.clone();
    let mut source = String::new();
    let mut tags: Vec<String> = Vec::new();
    let mut quality = 0u32;
    if let Ok(text) = std::fs::read_to_string(&sidecar) {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) {
            if let Some(value) = value.get("title").and_then(|v| v.as_str()) {
                if !value.trim().is_empty() {
                    title = value.to_string();
                }
            }
            source = value.get("source").and_then(|v| v.as_str()).unwrap_or("").to_string();
            quality = value.get("quality").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
            if let Some(list) = value.get("tags").and_then(|v| v.as_array()) {
                for pair in list {
                    if let Some(pair) = pair.as_array() {
                        if let Some(name) = pair.get(1).and_then(|v| v.as_str()) {
                            tags.push(name.to_string());
                        }
                    }
                }
            }
        }
    }
    (title, source, tags, quality)
}

/// 1.4.34：把「下载/画匣视频」和 `.vault/incoming` 里的视频**搬进影匣库**并按规矩归夹。
///
/// 管理员 2026-12-05：D 盘这批打不开/改不了，必须收进 Supervideo；不允许新建视频库。
/// 这里逐个 ingest（选夹→移动→登记），幂等：已经在库里的会被跳过。
pub fn move_downloads_into_library(app: &AppHandle) -> (usize, usize) {
    let mut sources: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(dir) = app.path().download_dir() {
        sources.push(dir.join("画匣视频"));
    }
    if let Ok(dir) = incoming_dir() {
        sources.push(dir);
    }
    let mut moved = 0usize;
    let mut failed = 0usize;
    for dir in sources {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let ext = path
                .extension()
                .and_then(|v| v.to_str())
                .unwrap_or("")
                .to_lowercase();
            if !matches!(ext.as_str(), "mp4" | "webm" | "mkv") {
                continue;
            }
            let (title, source, tags, quality) = read_sidecar(&path);
            match ingest_to_library(&path, &title, &source, &tags, quality) {
                Ok(target) => {
                    moved += 1;
                    crate::applog::info(
                        "videolib",
                        format!("已收入影匣库：{}", target.to_string_lossy()),
                    );
                }
                Err(error) => {
                    failed += 1;
                    crate::applog::warn(
                        "videolib",
                        format!("收入影匣库失败 {}：{error}", path.to_string_lossy()),
                    );
                }
            }
        }
    }
    if moved > 0 || failed > 0 {
        crate::applog::info(
            "videolib",
            format!("下载目录归库：成功 {moved}，失败 {failed}"),
        );
    }
    (moved, failed)
}

/// 手动触发补录（前端「导入下载」按钮 / 启动后自动跑）。
#[tauri::command]
pub async fn video_import_downloads(app: AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (moved, failed) = move_downloads_into_library(&app);
        format!("成功 {moved} 部，失败 {failed} 部")
    })
    .await
    .map_err(|error| format!("归库任务异常结束：{error}"))
}
