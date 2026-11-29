/**
 * 网络收藏（书签）——统一数据源（M6 完全体）。
 *
 * 唯一真源：Rust `config/browser-bookmarks.json` v2（folders + items + favicon）。
 * 新页卡片、引擎书签栏、收藏夹下拉、编辑面板、Edge 导入导出全走这一份。
 * 历史数据迁移：1.2.22 前新页卡片存在 localStorage `huaxia.bookmarks` 里，
 * 首次读取时合并进 Rust 后清掉，从此不再用 localStorage。
 */
import { invoke } from "@tauri-apps/api/core";

export interface BookmarkItem {
  id: string;
  url: string;
  title: string;
  folder_id: string | null;
  icon: string | null;
  ts: number;
}

export interface BookmarkFolder {
  id: string;
  name: string;
  order: number;
}

export interface BookmarkStore {
  version: number;
  folders: BookmarkFolder[];
  items: BookmarkItem[];
}

const LEGACY_KEY = "huaxia.bookmarks";

/** 全量收藏（含自动迁移 localStorage 旧数据，只迁一次）。 */
export async function loadBookmarkStore(): Promise<BookmarkStore> {
  let store = await invoke<BookmarkStore>("browser_bookmark_list").catch(() => ({
    version: 2,
    folders: [],
    items: [],
  }) as BookmarkStore);
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (raw && store.items.length === 0 && store.folders.length === 0) {
      const legacy = JSON.parse(raw) as { id?: string; name?: string; url?: string }[];
      if (Array.isArray(legacy) && legacy.length > 0) {
        for (const entry of legacy) {
          if (entry?.url) {
            await invoke("browser_bookmark_toggle", {
              url: entry.url,
              title: entry.name || "",
              icon: null,
            }).catch(() => {});
          }
        }
        localStorage.removeItem(LEGACY_KEY);
        store = await invoke<BookmarkStore>("browser_bookmark_list").catch(() => store);
      }
    }
  } catch {
    // 迁移失败不打断读取
  }
  return store;
}

/** 收藏/取消（根层）。返回 true = 已收藏。 */
export function toggleBookmark(url: string, title: string, icon?: string | null): Promise<boolean> {
  return invoke<boolean>("browser_bookmark_toggle", {
    url,
    title,
    icon: icon ?? null,
  });
}

/** 删除收藏（id）。 */
export function removeBookmarkById(id: string): Promise<void> {
  return invoke<void>("browser_bookmark_remove", { key: id });
}

/** 域名转成可读名，用于「添加收藏」时的默认名字。 */
export function defaultBookmarkName(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return host || url;
  } catch {
    return url;
  }
}

/** favicon 兜底：没有图标时给域名首字母的 SVG dataURL（不依赖外网服务）。 */
export function bookmarkIcon(icon: string | null | undefined, url: string): string {
  if (icon) return icon;
  let host = "";
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    host = "";
  }
  const ch = (host[0] || "?").toUpperCase();
  return (
    "data:image/svg+xml;utf8," +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15">' +
        '<rect width="15" height="15" rx="3" fill="#39415a"/>' +
        '<text x="7.5" y="11" font-size="9" text-anchor="middle" fill="#c9d1ee" font-family="Segoe UI">' +
        ch +
        "</text></svg>",
    )
  );
}
