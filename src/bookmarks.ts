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

// ---- 1.3.1：书签剪贴板（剪切/复制/粘贴，仅本进程内存，Edge 式菜单用） ----

export type BmClipboard =
  | { op: "copy" | "cut"; kind: "item"; item: BookmarkItem }
  | { op: "copy" | "cut"; kind: "folder"; folder: BookmarkFolder; items: BookmarkItem[] }
  | null;

let bmClipboard: BmClipboard = null;

export function setBookmarkClipboard(value: BmClipboard): void {
  bmClipboard = value;
}

export function getBookmarkClipboard(): BmClipboard {
  return bmClipboard;
}

/** 把 URL 收藏进指定文件夹（根 = null）。已存在同 URL 时改为移动到目标文件夹。 */
export async function addBookmarkTo(
  url: string,
  title: string,
  folderId: string | null,
): Promise<void> {
  const { api } = await import("./api");
  const store = await loadBookmarkStore();
  const existing = (store.items || []).find((item) => item.url === url);
  if (existing) {
    await api.browserBookmarkUpdate(existing.id, existing.title || title, url, folderId);
    return;
  }
  await api.browserBookmarkAdd(url, title || "", folderId, null);
}

/** 把一条收藏**复制**到目标文件夹（原条目保留；同 URL 已存在时退化为移动）。 */
export async function duplicateBookmarkTo(
  item: BookmarkItem,
  folderId: string | null,
): Promise<void> {
  const { api } = await import("./api");
  await api.browserBookmarkAdd(item.url, item.title || "", folderId, item.icon ?? null);
}

/** 把一条收藏**移动**到目标文件夹（剪切粘贴用；同 URL 撞车时合并到已有条目）。 */
export async function moveBookmarkTo(item: BookmarkItem, folderId: string | null): Promise<void> {
  const { api } = await import("./api");
  const store = await loadBookmarkStore();
  const existing = (store.items || []).find(
    (row) => row.url === item.url && row.id !== item.id,
  );
  if (existing) {
    await api.browserBookmarkUpdate(existing.id, item.title || existing.title, item.url, folderId);
    await removeBookmarkById(item.id);
  } else {
    await api.browserBookmarkAdd(item.url, item.title || "", folderId, item.icon ?? null);
    await removeBookmarkById(item.id);
  }
}

/** React 侧改完收藏后，让所有已开引擎的工具栏书签栏立即刷新。 */
export async function refreshEngineBookmarks(): Promise<void> {
  const { api } = await import("./api");
  await api.browserBookmarkRefresh().catch(() => {});
}

// ---- Edge Netscape HTML 导入 / 导出（TabBookmarkBar 与右键菜单共用） ----

export async function pickAndImportNetscape(onDone?: (count: number) => void): Promise<void> {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".html,.htm,text/html";
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => void importNetscape(String(reader.result || ""), onDone);
    reader.readAsText(file);
  });
  input.click();
}

export async function importNetscape(
  html: string,
  onDone?: (count: number) => void,
): Promise<void> {
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const topDl = doc.querySelector("dl");
    if (!topDl) return;
    const folders: { name: string; items: BookmarkItem[] }[] = [];
    const standalone: BookmarkItem[] = [];
    const walk = (dl: Element, folderName: string | null) => {
      let pending = folderName;
      for (const node of Array.from(dl.children)) {
        const tag = node.tagName.toLowerCase();
        if (tag === "h3") {
          pending = (node.textContent || "").trim();
        } else if (tag === "a") {
          const url = node.getAttribute("href") || "";
          if (!/^https?:/i.test(url)) continue;
          const item: BookmarkItem = {
            id: "",
            url,
            title: (node.textContent || "").trim().slice(0, 120) || url,
            folder_id: null,
            icon: node.getAttribute("icon"),
            ts: Number(node.getAttribute("add_date")) || 0,
          };
          if (pending) {
            let bucket = folders.find((f) => f.name === pending);
            if (!bucket) {
              bucket = { name: pending, items: [] };
              folders.push(bucket);
            }
            bucket.items.push(item);
          } else {
            standalone.push(item);
          }
        } else if (tag === "dl") {
          const name = pending || "导入文件夹";
          pending = null;
          walk(node, name);
        }
      }
    };
    walk(topDl, null);
    const { api } = await import("./api");
    const count = await api.browserBookmarkImport(folders, standalone).catch(() => 0);
    onDone?.(count);
  } catch (error) {
    console.error("导入失败", error);
  }
}

export async function exportBookmarksHtml(): Promise<void> {
  const { api } = await import("./api");
  const html = await api.browserBookmarkExport().catch(() => "");
  if (!html) return;
  const blob = new Blob([html], { type: "text/html" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `favorites_${new Date().toISOString().slice(0, 10).replace(/-/g, "_")}.html`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 200);
}
