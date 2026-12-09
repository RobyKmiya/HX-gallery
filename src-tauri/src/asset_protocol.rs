//! `gallery://` 自定义协议：把阅读器页面字节直接交给 webview。
//!
//! 之前整页图片走 IPC 的 base64 字符串（单页上限 32MB → 43MB JSON），
//! 现在命令层只负责「把页面解码进缓存」，图片由这里按 URL 提供。
//!
//! 三条硬约束：
//! 1. 处理器跑在 webview 的 UI 线程上，**不能**查数据库、不能解压、不能解码；
//! 2. 路径只能来自命令层登记过的画集（`reader::remembered_archive`），
//!    绝不接受 URL 里的文件路径，避免任意文件读取；
//! 3. 缓存未命中必须立刻返回 404，让前端回到命令层重新预热，
//!    而不是在这里做重活把界面卡住。

use tauri::http::{Request, Response, StatusCode};

use crate::reader;
use std::io::{Read, Seek, SeekFrom};

fn plain(status: StatusCode, message: &str) -> Response<Vec<u8>> {
    let body = message.as_bytes().to_vec();
    Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Cache-Control", "no-store")
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

/// 解析 `/page/<archiveId>/<index>`。
fn parse_page_path(path: &str) -> Option<(i64, i64)> {
    let mut parts = path.trim_start_matches('/').split('/');
    if parts.next()? != "page" {
        return None;
    }

    let archive_id: i64 = parts.next()?.parse().ok()?;
    let index: i64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    if archive_id <= 0 || index < 0 {
        return None;
    }

    Some((archive_id, index))
}

/// 从 query 里取 `v=`（压缩包版本号）。
fn query_version(query: Option<&str>) -> Option<&str> {
    query?
        .split('&')
        .find_map(|pair| pair.strip_prefix("v="))
        .filter(|value| !value.is_empty())
}

/// 解析 `/stream/<archiveId>/<index>`（1.5.27：压缩包内视频按 Range 流式播放）。
fn parse_stream_path(path: &str) -> Option<(i64, i64)> {
    let mut parts = path.trim_start_matches('/').split('/');
    if parts.next()? != "stream" {
        return None;
    }
    let archive_id: i64 = parts.next()?.parse().ok()?;
    let index: i64 = parts.next()?.parse().ok()?;
    if parts.next().is_some() || archive_id <= 0 || index < 0 {
        return None;
    }
    Some((archive_id, index))
}

/// 解析 `Range: bytes=a-b` / `bytes=a-` / `bytes=-n`。
fn parse_range(header: &str, total: u64) -> Option<(u64, u64)> {
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_raw, end_raw) = first.split_once('-')?;
    if start_raw.is_empty() {
        let suffix: u64 = end_raw.trim().parse().ok()?;
        if suffix == 0 || total == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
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

fn read_range(file: &std::path::Path, start: u64, length: u64) -> std::io::Result<Vec<u8>> {
    let mut handle = std::fs::File::open(file)?;
    handle.seek(SeekFrom::Start(start))?;
    let mut buffer = vec![0u8; length as usize];
    handle.read_exact(&mut buffer)?;
    Ok(buffer)
}

/// 从落盘缓存按 Range 回一段（视频拖动进度条要靠它）。
fn serve_stream_file(request: &Request<Vec<u8>>, file: &std::path::Path) -> Response<Vec<u8>> {
    let total = match std::fs::metadata(file) {
        Ok(meta) => meta.len(),
        Err(_) => return plain(StatusCode::NOT_FOUND, "视频缓存不存在"),
    };
    if total == 0 {
        return plain(StatusCode::NOT_FOUND, "视频缓存是空的");
    }
    let mime = match file.extension().and_then(|value| value.to_str()) {
        Some("webm") => "video/webm",
        Some("ogv") => "video/ogg",
        Some("mov") => "video/quicktime",
        _ => "video/mp4",
    };
    let range = request
        .headers()
        .get("range")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| parse_range(value, total));
    match range {
        Some((start, end)) => {
            let length = end - start + 1;
            match read_range(file, start, length) {
                Ok(bytes) => Response::builder()
                    .status(StatusCode::PARTIAL_CONTENT)
                    .header("Content-Type", mime)
                    .header("Accept-Ranges", "bytes")
                    .header("Content-Length", length)
                    .header("Content-Range", format!("bytes {start}-{end}/{total}"))
                    .header("Cache-Control", "private, max-age=3600")
                    .body(bytes)
                    .unwrap_or_else(|_| Response::new(Vec::new())),
                Err(error) => plain(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string()),
            }
        }
        None => match std::fs::read(file) {
            Ok(bytes) => Response::builder()
                .status(StatusCode::OK)
                .header("Content-Type", mime)
                .header("Accept-Ranges", "bytes")
                .header("Content-Length", total)
                .header("Cache-Control", "private, max-age=3600")
                .body(bytes)
                .unwrap_or_else(|_| Response::new(Vec::new())),
            Err(error) => plain(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string()),
        },
    }
}

pub fn serve(
    context: tauri::UriSchemeContext<'_, tauri::Wry>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    // 1.5.27：视频流分支（压缩包内条目 → 落盘缓存 → Range 读取）。
    if let Some((archive_id, index)) = parse_stream_path(request.uri().path()) {
        let Some(path) = reader::remembered_archive(archive_id) else {
            return plain(StatusCode::NOT_FOUND, "画集未在阅读器中打开");
        };
        let app = context.app_handle();
        let Ok(file) = reader::stream_cache_path(app, &path, index) else {
            return plain(StatusCode::INTERNAL_SERVER_ERROR, "无法定位视频缓存");
        };
        if !file.exists() {
            return plain(StatusCode::NOT_FOUND, "视频尚未准备完成");
        }
        return serve_stream_file(&request, &file);
    }

    let Some((archive_id, index)) = parse_page_path(request.uri().path()) else {
        return plain(StatusCode::BAD_REQUEST, "请求路径无效");
    };

    let Some(path) = reader::remembered_archive(archive_id) else {
        return plain(StatusCode::NOT_FOUND, "画集未在阅读器中打开");
    };

    let version = query_version(request.uri().query());

    // URL 带版本号时，压缩包换过就必须重新预热（否则会拿到旧图）。
    if let Some(version) = version
        && version != reader::file_version(&path)
    {
        return plain(StatusCode::NOT_FOUND, "画集文件已更新，请重新打开");
    }

    // 未预热（或已被 LRU 淘汰）：交给前端重新走一次命令，别在这里解压/解码。
    let Some(payload) = reader::cached_page(&path, index) else {
        return plain(StatusCode::NOT_FOUND, "页面尚未准备完成");
    };

    // 带 `?v=` 的 URL 与压缩包内容一一对应，可以放心让 webview 自己缓存：
    // 动图动辄二三十兆，之前 `no-store` 意味着每次重挂 <img>（重试、切页回来）
    // 都要重走一遍协议、再 memcpy 一份到 JS 侧。
    let cache_control = if version.is_some() {
        "private, max-age=3600"
    } else {
        "no-store"
    };

    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", payload.mime)
        .header("Content-Length", payload.bytes.len())
        .header("Cache-Control", cache_control)
        .body(payload.bytes.as_ref().clone())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::parse_page_path;

    #[test]
    fn parses_only_well_formed_page_paths() {
        assert_eq!(parse_page_path("/page/12/3"), Some((12, 3)));
        assert_eq!(parse_page_path("page/1/0"), Some((1, 0)));
        assert_eq!(parse_page_path("/page/12"), None);
        assert_eq!(parse_page_path("/page/0/3"), None);
        assert_eq!(parse_page_path("/page/12/-1"), None);
        assert_eq!(parse_page_path("/page/abc/3"), None);
        assert_eq!(parse_page_path("/page/12/3/extra"), None);
        assert_eq!(parse_page_path("/thumb/12/3"), None);
        assert_eq!(parse_page_path("/frame/12/3/7"), None);
        assert_eq!(parse_page_path("/page/12/3/../../../etc/passwd"), None);
    }
}
