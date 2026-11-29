//! 浏览器收藏夹（M6①）。
//!
//! 数据落在 `app_data_dir/config/browser-bookmarks.json`，与 release.json 同级——
//! 收藏是纯前端偏好数据，不进 SQLite（库是画集元数据，网页收藏和它不是一类东西，
//! 且独立窗/主窗共享同一份文件即可）。
//!
//! 工具栏 ⭐ 与引擎右键都通过 `browser_bookmark_*` 命令读写；工具栏动作队列里的
//! `bookmark-toggle` 走 `browser.rs::handle_toolbar_action` → `toggle()`。

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::Manager;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bookmark {
    pub url: String,
    pub title: String,
    /// 收藏时间（Unix 秒），列表按它倒序展示。
    pub ts: i64,
}

fn store_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?.join("config");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir.join("browser-bookmarks.json"))
}

fn load(app: &tauri::AppHandle) -> Vec<Bookmark> {
    let Some(path) = store_path(app) else {
        return Vec::new();
    };
    let Ok(raw) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save(app: &tauri::AppHandle, list: &[Bookmark]) -> Result<(), String> {
    let Some(path) = store_path(app) else {
        return Err("拿不到数据目录".to_string());
    };
    let json = serde_json::to_string_pretty(list).map_err(|error| error.to_string())?;
    std::fs::write(path, json).map_err(|error| error.to_string())
}

/// 全量收藏（新 → 旧）。
pub fn list(app: &tauri::AppHandle) -> Vec<Bookmark> {
    let mut items = load(app);
    items.sort_by(|a, b| b.ts.cmp(&a.ts));
    items
}

/// 切换收藏：已存在则移除（返回 false），不存在则追加（返回 true）。
pub fn toggle(app: &tauri::AppHandle, url: &str, title: &str) -> Result<bool, String> {
    let mut items = load(app);
    if let Some(index) = items.iter().position(|item| item.url == url) {
        items.remove(index);
        save(app, &items)?;
        return Ok(false);
    }
    items.push(Bookmark {
        url: url.to_string(),
        title: title.to_string(),
        ts: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|value| value.as_secs() as i64)
            .unwrap_or(0),
    });
    save(app, &items)?;
    Ok(true)
}

/// 删除指定收藏。
pub fn remove(app: &tauri::AppHandle, url: &str) -> Result<(), String> {
    let mut items = load(app);
    items.retain(|item| item.url != url);
    save(app, &items)
}

/// 当前 URL 是否已收藏（push_state 用，别每次读盘——文件极小，直接读也够快）。
pub fn contains(app: &tauri::AppHandle, url: &str) -> bool {
    load(app).iter().any(|item| item.url == url)
}

/// 「标题」取干净：网页 title 常带站点后缀，收藏列表里显示主体即可。
pub fn clean_title(title: &str, url: &str) -> String {
    let trimmed = title.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    // 没有 title 就拿域名
    url.split("://")
        .nth(1)
        .and_then(|rest| rest.split('/').next())
        .unwrap_or(url)
        .to_string()
}
