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
use tauri::AppHandle;

#[derive(Serialize)]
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

#[derive(Serialize)]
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
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedCollection {
    pub id: i64,
    pub name: String,
    pub group: String,
    pub kind: String,
    pub count: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoCollections {
    pub root: String,
    /// 影匣库不可用时的原因；此时 items 为空，但画匣侧照常展示。
    pub error: String,
    pub items: Vec<MergedCollection>,
}

/// 只读列出影匣收藏夹（含分组与条目数）。掉盘/库缺失只返回 error，不 panic。
#[tauri::command]
pub fn video_collections() -> VideoCollections {    let root = match library_root() {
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
    let Ok((conn, _)) = open_db_with_retry() else {
        out.error = "只读打开影匣库失败（外接盘可能已断开，已重试 5 次）".to_string();
        return out;
    };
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
    let rows = statement.query_map([], |row| {
        Ok(MergedCollection {
            id: row.get(0)?,
            name: row.get(1)?,
            group: row.get(2)?,
            kind: row.get(3)?,
            count: row.get(4)?,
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
/// 现在按 0/200/500/1000/2000ms 退避重试 5 次，总共约 3.7 秒——
/// 足够机械盘转起来，又不至于让界面等太久（等太久同样像卡死）。
fn open_db_with_retry() -> Result<(Connection, PathBuf), String> {
    const BACKOFF_MS: [u64; 5] = [0, 200, 500, 1000, 2000];
    let mut last = String::new();
    for (attempt, delay) in BACKOFF_MS.iter().enumerate() {
        if *delay > 0 {
            std::thread::sleep(std::time::Duration::from_millis(*delay));
        }
        match open_db() {
            Ok(opened) => return Ok(opened),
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
fn thumb_of(root: &Path, cover: Option<String>, contact: String) -> String {
    for raw in [cover.unwrap_or_default(), contact] {
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        let path = PathBuf::from(raw.replace('/', "\\"));
        if path.exists() && is_image(&path) {
            return path.to_string_lossy().to_string();
        }
    }
    let _ = root;
    String::new()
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

#[tauri::command]
pub fn video_library_page(app: AppHandle, query: VideoQuery) -> Result<VideoPage, String> {
    let (conn, root) = open_db_with_retry()?;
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
        "duration" => "v.duration_sec DESC",
        "rating" => "v.rating DESC, v.added_at DESC",
        "name" => "v.file_name COLLATE NOCASE ASC",
        _ => "v.added_at DESC, v.id DESC",
    };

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
            // 以前一页 48 条就是 48 次 ffmpeg 子进程，全卡在 IPC 线程上，
            // 界面直接白屏。现在没命中就返回空（前端显示占位），
            // 抽帧丢到后台线程，下次查询自然命中。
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

    Ok(VideoPage {
        total,
        items,
        root: root.to_string_lossy().to_string(),
        tagged,
        with_thumb,
    })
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
    let root = library_root()?;
    let target = PathBuf::from(&path);
    if !inside_root(&root, &target) {
        return Err("拒绝定位库外文件".to_string());
    }
    std::thread::spawn(move || {
        let _ = std::process::Command::new("explorer")
            .arg(format!("/select,{}", target.display()))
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
