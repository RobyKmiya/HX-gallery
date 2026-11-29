//! 浏览器收藏夹 v2（M6 完全体）。
//!
//! v2 相比 v1（1.2.22 的扁平 {url,title,ts}）新增：
//! · **文件夹**（两层：根 + 文件夹，与 Edge 收藏夹栏一致；文件夹不再嵌套）
//! · **图标**（favicon：优先导入 HTML 里的 dataURL，其次页面 link[rel~=icon]）
//! · **Edge 兼容导入**（Netscape bookmark HTML，前端 DOMParser 解析后提交）
//!
//! 数据落在 `app_data_dir/config/browser-bookmarks.json`。旧格式（扁平数组）
//! 读入时自动迁移到 v2。新页 React 的 localStorage 书签由前端首次合并。
//!
//! 工具栏 ⭐ / 书签栏 / 新页卡片 / 引擎右键都通过 `browser_bookmark_*` 命令读写；
//! 工具栏动作队列里的 bookmark-* 走 `browser.rs::handle_toolbar_action`。

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::Manager;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookmarkFolder {
    pub id: String,
    pub name: String,
    /// 同层排序键（新建顺序）。
    pub order: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BookmarkItem {
    pub id: String,
    pub url: String,
    pub title: String,
    /// 所属文件夹；None = 收藏夹栏根。
    #[serde(default)]
    pub folder_id: Option<String>,
    /// favicon：dataURL 或图标 URL（webview 里 <img> 直接能加载）。
    #[serde(default)]
    pub icon: Option<String>,
    pub ts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BookmarkStore {
    #[serde(default = "default_version")]
    pub version: i32,
    #[serde(default)]
    pub folders: Vec<BookmarkFolder>,
    #[serde(default)]
    pub items: Vec<BookmarkItem>,
}

fn default_version() -> i32 {
    2
}

fn store_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?.join("config");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join("browser-bookmarks.json"))
}

/// 读入 + 自动迁移：v1 扁平数组 → v2（条目进根）。
fn load(app: &tauri::AppHandle) -> BookmarkStore {
    let Some(path) = store_path(app) else {
        return BookmarkStore::default();
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return BookmarkStore::default();
    };
    // 先按 v2 试
    if let Ok(store) = serde_json::from_str::<BookmarkStore>(&raw) {
        return store;
    }
    // 再按 v1 扁平数组迁移
    if let Ok(items) = serde_json::from_str::<Vec<BookmarkItem>>(&raw) {
        return BookmarkStore {
            version: 2,
            folders: Vec::new(),
            items,
        };
    }
    BookmarkStore::default()
}

fn save(app: &tauri::AppHandle, store: &BookmarkStore) -> Result<(), String> {
    let Some(path) = store_path(app) else {
        return Err("拿不到数据目录".to_string());
    };
    let json = serde_json::to_string_pretty(store).map_err(|error| error.to_string())?;
    std::fs::write(path, json).map_err(|error| error.to_string())
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
}

fn new_id(prefix: &str) -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    // millis 的 36 进制得手写（u128 没有 to_string(radix)），nano 直接拼十进制
    let millis = now.as_millis();
    let mut base = String::new();
    let mut value = millis;
    if value == 0 {
        base.push('0');
    }
    while value > 0 {
        let digit = char::from_digit((value % 36) as u32, 36).unwrap_or('0');
        base.insert(0, digit);
        value /= 36;
    }
    format!("{prefix}-{base}{}", now.subsec_nanos())
}

/// 全量数据（folders + items，条目新 → 旧）。
pub fn store(app: &tauri::AppHandle) -> BookmarkStore {
    let mut data = load(app);
    data.items.sort_by(|a, b| b.ts.cmp(&a.ts));
    data
}

/// 切换收藏（根层）。返回 true = 已收藏。
pub fn toggle(
    app: &tauri::AppHandle,
    url: &str,
    title: &str,
    icon: Option<String>,
) -> Result<bool, String> {
    let mut data = load(app);
    if let Some(index) = data.items.iter().position(|item| item.url == url) {
        data.items.remove(index);
        save(app, &data)?;
        return Ok(false);
    }
    data.items.push(BookmarkItem {
        id: new_id("bm"),
        url: url.to_string(),
        title: title.to_string(),
        folder_id: None,
        icon,
        ts: now_secs(),
    });
    save(app, &data)?;
    Ok(true)
}

/// 删除指定收藏（按 id；url 兼容旧入口）。
pub fn remove(app: &tauri::AppHandle, key: &str) -> Result<(), String> {
    let mut data = load(app);
    data.items
        .retain(|item| item.id != key && item.url != key);
    save(app, &data)
}

/// 新建文件夹，返回 id。
pub fn add_folder(app: &tauri::AppHandle, name: &str) -> Result<String, String> {
    let mut data = load(app);
    let id = new_id("bf");
    let order = data
        .folders
        .iter()
        .map(|folder| folder.order)
        .max()
        .unwrap_or(0)
        + 1;
    data.folders.push(BookmarkFolder {
        id: id.clone(),
        name: name.trim().to_string(),
        order,
    });
    save(app, &data)?;
    Ok(id)
}

/// 删除文件夹（子条目回到根层，不删条目）。
pub fn remove_folder(app: &tauri::AppHandle, folder_id: &str) -> Result<(), String> {
    let mut data = load(app);
    data.folders.retain(|folder| folder.id != folder_id);
    for item in &mut data.items {
        if item.folder_id.as_deref() == Some(folder_id) {
            item.folder_id = None;
        }
    }
    save(app, &data)
}

/// 1.3.1：文件夹重命名（Edge 式右键菜单用）。
pub fn rename_folder(app: &tauri::AppHandle, folder_id: &str, name: &str) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("文件夹名称不能为空".to_string());
    }
    let mut data = load(app);
    let folder = data
        .folders
        .iter_mut()
        .find(|folder| folder.id == folder_id)
        .ok_or_else(|| "文件夹不存在".to_string())?;
    folder.name = name.to_string();
    save(app, &data)
}

/// 1.3.1：直接新增一条收藏（不去重；复制粘贴用，Edge 允许同 URL 多条）。
pub fn add_item(
    app: &tauri::AppHandle,
    url: &str,
    title: &str,
    folder_id: Option<String>,
    icon: Option<String>,
) -> Result<String, String> {
    let url = url.trim().to_string();
    if url.is_empty() {
        return Err("网址不能为空".to_string());
    }
    let mut data = load(app);
    let valid_folder = folder_id
        .as_deref()
        .filter(|value| !value.is_empty() && data.folders.iter().any(|folder| folder.id == *value))
        .map(|value| value.to_string());
    let id = new_id("bm");
    data.items.push(BookmarkItem {
        id: id.clone(),
        url,
        title: title.trim().to_string(),
        folder_id: valid_folder,
        icon,
        ts: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
    });
    save(app, &data)?;
    Ok(id)
}

/// 编辑收藏（标题/地址/归属文件夹）。
pub fn update_item(
    app: &tauri::AppHandle,
    id: &str,
    title: &str,
    url: &str,
    folder_id: Option<String>,
) -> Result<(), String> {
    let mut data = load(app);
    let valid_folder = folder_id
        .as_deref()
        .filter(|value| !value.is_empty() && data.folders.iter().any(|folder| folder.id == *value))
        .map(|value| value.to_string());
    let Some(item) = data.items.iter_mut().find(|item| item.id == id) else {
        return Err("收藏不存在".to_string());
    };
    item.title = title.trim().to_string();
    item.url = url.trim().to_string();
    item.folder_id = valid_folder;
    save(app, &data)
}

/// 当前 URL 是否已收藏。
pub fn contains(app: &tauri::AppHandle, url: &str) -> bool {
    load(app).items.iter().any(|item| item.url == url)
}

/// Edge 兼容导入（前端 DOMParser 已解析成结构化数据）：
/// folders: [(文件夹名, 条目列表)] + standalone（根层条目）。
/// 按 url 去重，已存在的跳过。返回导入条数。
pub fn import(
    app: &tauri::AppHandle,
    folders: Vec<(String, Vec<BookmarkItem>)>,
    standalone: Vec<BookmarkItem>,
) -> Result<usize, String> {
    let mut imported = 0usize;
    for (name, items) in folders {
        let folder_id = add_folder(app, &name)?;
        let mut data = load(app);
        for mut item in items {
            if data.items.iter().any(|existing| existing.url == item.url) {
                continue;
            }
            item.id = new_id("bm");
            item.folder_id = Some(folder_id.clone());
            item.ts = now_secs();
            data.items.push(item);
            imported += 1;
        }
        save(app, &data)?;
    }
    let mut data = load(app);
    for mut item in standalone {
        if data.items.iter().any(|existing| existing.url == item.url) {
            continue;
        }
        item.id = new_id("bm");
        item.folder_id = None;
        item.ts = now_secs();
        data.items.push(item);
        imported += 1;
    }
    save(app, &data)?;
    Ok(imported)
}

/// 「标题」取干净：网页 title 常带站点后缀，收藏列表里显示主体即可。
pub fn clean_title(title: &str, url: &str) -> String {
    let trimmed = title.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    url.split("://")
        .nth(1)
        .and_then(|rest| rest.split('/').next())
        .unwrap_or(url)
        .to_string()
}

/// 拼 Netscape 格式收藏 HTML（Edge「导入收藏夹」可直接吃）。
/// 文件夹一层 `<H3>+<DL>`，根条目平铺；favicon 以 ICON 属性带回（dataURL）。
pub fn export_html(app: &tauri::AppHandle) -> String {
    let store = store(app);
    let mut out = String::new();
    out.push_str("<!DOCTYPE NETSCAPE-Bookmark-file-1>\n");
    out.push_str("<META HTTP-EQUIV=\"Content-Type\" CONTENT=\"text/html; charset=UTF-8\">\n");
    out.push_str("<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n");
    let item_line = |item: &BookmarkItem| -> String {
        let mut line = format!(
            "    <DT><A HREF=\"{}\" ADD_DATE=\"{}\"",
            item.url.replace('"', "%22"),
            item.ts
        );
        if let Some(icon) = &item.icon {
            if icon.starts_with("data:") {
                line.push_str(&format!(" ICON=\"{}\"", icon.replace('"', "%22")));
            }
        }
        let title = item
            .title
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        line.push_str(&format!(">{title}</A>\n"));
        line
    };
    for folder in &store.folders {
        let name = folder
            .name
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        out.push_str(&format!(
            "    <DT><H3 ADD_DATE=\"{}\">{name}</H3>\n    <DL><p>\n",
            folder.order
        ));
        for item in &store.items {
            if item.folder_id.as_deref() == Some(folder.id.as_str()) {
                out.push_str(&item_line(item));
            }
        }
        out.push_str("    </DL><p>\n");
    }
    for item in &store.items {
        if item.folder_id.is_none() {
            out.push_str(&item_line(item));
        }
    }
    out.push_str("</DL><p>\n");
    out
}
