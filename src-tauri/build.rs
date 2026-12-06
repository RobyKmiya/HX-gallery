//! 构建脚本。
//!
//! 除了 Tauri 自己的生成步骤，这里还做一件小事：把 `tauri.conf.json` 里
//! 主窗（`label == "main"`）的 `title` 提取出来，通过环境变量
//! `HX_MAIN_WINDOW_TITLE` 交给 `src/instance.rs`。
//!
//! ## 为什么要在构建期做
//!
//! 单实例唤回（点桌面图标 → 把已在运行的窗口提到前面）是按**窗口标题**
//! 找窗口的，标题必须和 `tauri.conf.json` 里的完全一致。
//!
//! 1.5.6 之前 `instance.rs` 里手写了常量 `"画匣 · 本地画廊"`，而配置里
//! 早就是 `"影画匣 · 本地画廊"` —— 两处各改各的，漂移了。后果是：
//!
//! - 精确匹配 `title == MAIN_WINDOW_TITLE` → 不等
//! - 前缀匹配 `title.starts_with("画匣")` → `"影画匣 · 本地画廊"` 以「影」开头，也不等
//!
//! 两条路都匹配不上主窗，`wake_existing()` 只能返回 false，
//! 表现就是「应用已经在跑，再点图标没反应」（除非恰好有一个拆出去的
//! `画匣 · 独立标签` 窗在场，才会误把那个窗提到前面）。
//!
//! 手写常量必然还会漂移，所以改成构建期从配置读 —— 配置是唯一真源，
//! 改标题只需改 `tauri.conf.json` 一处。
//!
//! ## 为什么不用 serde_json
//!
//! `build-dependencies` 多一个依赖就多一份编译时间，而这里只需要
//! 「在一个已知结构的 JSON 里取一个字符串」。下面是一个够用的最小扫描器：
//! 先按括号配平切出 `app.windows` 数组里的每个**对象**，再在对象内找
//! `label` / `title`。按对象切分的好处是与字段顺序无关，也不会被
//! 别的 `windows` 字段（例如 `bundle` 里的同名结构）干扰。
//!
//! 只处理本项目配置里实际出现的写法：双引号字符串、值内不含转义引号。
//! 提取失败时**硬失败**（panic），不静默退回旧值 —— 标题错了是
//! 「点图标没反应」这种静默故障，比编译错误难查得多。

use std::fs;
use std::path::PathBuf;

/// 在 `text` 中从 `from` 起找第一个形如 `"key": "value"` 的键值对，
/// 返回 `(键的起始字节下标, 值的切片)`。值不是字符串时跳过。找不到返回 `None`。
fn find_string_value<'a>(text: &'a str, key: &str, from: usize) -> Option<(usize, &'a str)> {
    let needle = format!("\"{}\"", key);
    let mut cursor = from;
    while let Some(pos) = text[cursor..].find(&needle) {
        let key_at = cursor + pos;
        let key_end = key_at + needle.len();
        let after = text[key_end..].trim_start();
        // 必须是 `"key" : "value"`；是 `"key" : 123` / `"key" ,` 就跳过
        if let Some(rest) = after.strip_prefix(':') {
            if let Some(value) = rest.trim_start().strip_prefix('"') {
                let end = value.find('"')?;
                return Some((key_at, &value[..end]));
            }
        }
        cursor = key_end;
        if cursor >= text.len() {
            return None;
        }
    }
    None
}

/// 找到 `"key"` 对应的值起点（`:` 之后，跳过空白）。不关心值类型。
fn find_value_start(text: &str, key: &str, from: usize) -> Option<usize> {
    let needle = format!("\"{}\"", key);
    let pos = from + text[from..].find(&needle)?;
    let key_end = pos + needle.len();
    let after = &text[key_end..];
    let trimmed = after.trim_start();
    let rest = trimmed.strip_prefix(':')?;
    Some(key_end + (after.len() - rest.len()) + rest.len() - rest.trim_start().len())
}

/// 从 `start`（一个 `[` 或 `{` 的位置）起按括号配平扫描，
/// 返回配平结束后的下标。字符串内部的括号与引号会被正确跳过。
fn scan_balanced(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    if start >= bytes.len() {
        return None;
    }
    let mut depth = 0i32;
    let mut in_string = false;
    let mut escaped = false;
    let mut i = start;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
        } else {
            match b {
                b'"' => in_string = true,
                b'[' | b'{' => depth += 1,
                b']' | b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(i + 1);
                    }
                }
                _ => {}
            }
        }
        i += 1;
    }
    None
}

/// 把数组文本（从 `[` 到配平 `]`）切成一个个顶层对象的切片。
///
/// 只对花括号计数：数组本身的 `[` 不算一层，否则对象会被误判成第二层。
/// 字符串内部的括号与引号会被正确跳过。
fn split_objects(array_text: &str) -> Vec<&str> {
    let bytes = array_text.as_bytes();
    let mut out = Vec::new();
    let mut in_string = false;
    let mut escaped = false;
    let mut depth = 0i32;
    let mut obj_start: Option<usize> = None;
    for (i, &b) in bytes.iter().enumerate() {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'{' => {
                depth += 1;
                if depth == 1 {
                    obj_start = Some(i);
                }
            }
            b'}' => {
                if depth == 1 {
                    if let Some(s) = obj_start.take() {
                        out.push(&array_text[s..=i]);
                    }
                }
                depth -= 1;
            }
            _ => {}
        }
    }
    out
}

/// 取出 `app.windows[]` 里 `label == "main"` 那个窗口的 `title`。
fn extract_main_window_title(text: &str) -> Option<String> {
    // 只认 app 下的 windows，避开 bundle 等其它位置的同名字段
    let app_value = find_value_start(text, "app", 0)?;
    let app_end = scan_balanced(text, app_value)?;
    let app_scope = &text[app_value..app_end];

    let windows_value = find_value_start(app_scope, "windows", 0)?;
    let windows_end = scan_balanced(app_scope, windows_value)?;
    let windows_scope = &app_scope[windows_value..windows_end];

    for object in split_objects(windows_scope) {
        let label = find_string_value(object, "label", 0).map(|(_, v)| v);
        if label != Some("main") {
            continue;
        }
        let (_, title) = find_string_value(object, "title", 0)?;
        return Some(title.to_string());
    }
    None
}

fn main() {
    let manifest_dir = PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR 未设置"),
    );
    let conf_path = manifest_dir.join("tauri.conf.json");

    // 配置变了要重跑本脚本，否则标题会跟着旧配置走
    println!("cargo:rerun-if-changed={}", conf_path.display());

    let conf_text = fs::read_to_string(&conf_path)
        .unwrap_or_else(|e| panic!("读不到 {}: {}", conf_path.display(), e));

    match extract_main_window_title(&conf_text) {
        Some(title) => {
            println!("cargo:rustc-env=HX_MAIN_WINDOW_TITLE={}", title);
        }
        None => {
            panic!(
                "在 {} 里没找到 app.windows[label=\"main\"].title。\
                 instance.rs 的单实例唤回依赖这个值，请确认配置结构未改动。",
                conf_path.display()
            );
        }
    }

    tauri_build::build()
}
