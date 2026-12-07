import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { startViewTransition } from "../motion";
import type { Collection, NavIntent, WallpaperLockConfig } from "../types";
import { wallpaperPreviewUrl } from "../wallpapers";
import TabBookmarkBar from "./TabBookmarkBar";
import { notifyModalClose, notifyModalOpen } from "../modalBus";
import {
  bookmarkIcon,
  loadBookmarkStore,
  removeBookmarkById,
  toggleBookmark,
  type BookmarkItem,
} from "../bookmarks";

/**
 * 浏览器「新页」。
 *
 * 刻意做成 React 组件而不是子 webview 里的静态页：新页要能导航到画匣任意内容，
 * 而子 webview 拿不到主窗 IPC；放在 WorkspaceTabs 里就天然能切标签 / 带筛选。
 * 背景复用壁纸锁配置（多张轮换），统一走预览小图，避免解压原图卡顿。
 *
 * 顶部自带一条工具栏（38px，与 webview 内 D2 工具栏同高），新页/网页切换时视觉连续。
 */
interface NewTabProps {
  libraryName?: string;
  onNavigate: (intent: NavIntent) => void;
  onOpenTab: (kind: string) => void;
  onBrowse: (url: string) => void;
  /** 1.3.1：开一个真正的网页标签（收藏夹「打开全部 / 在新标签打开」）。 */
  onOpenUrl?: (url: string) => void;
}

/** 把输入归一成可访问 URL：全 URL 原样、看起来像域名补 https、其余走 Bing 搜索。 */
function normalizeAddress(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.includes(".") && !trimmed.includes(" ")) return `https://${trimmed}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(trimmed)}`;
}

function NewTabToolbar({
  onBrowse,
  onSettings,
}: {
  onBrowse: (url: string) => void;
  onSettings: () => void;
}) {
  const [address, setAddress] = useState("");

  const submit = () => {
    const url = normalizeAddress(address);
    if (!url) return;
    onBrowse(url);
    setAddress("");
  };

  return (
    <div className="new-tab-toolbar">
      {/* 新页没有历史，不放灰着的 ← → ⟳（看着像坏了）；进网页后由内置工具栏接管。 */}
      <button type="button" className="is-active" title="画匣新页">
        ⌂
      </button>
      <form
        className="new-tab-toolbar-addr"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <input
          value={address}
          onChange={(event) => setAddress(event.target.value)}
          placeholder="输入网址，或搜索后回车"
          spellCheck={false}
        />
      </form>
      {/* 1.3.0：新页也要有设置入口，和网页工具栏 ⚙ 对齐（同一份 settings.json）。 */}
      <button type="button" className="new-tab-settings-btn" title="浏览器设置" onClick={onSettings}>
        ⚙
      </button>
    </div>
  );
}

/** 新页的浏览器设置面板：与 ⚙ 浮层共用 settings.json，橙色主题档案见 docs/UI-THEME.md。 */
function NewTabSettings({ onClose }: { onClose: () => void }) {
  const [form, setForm] = useState<Record<string, unknown> | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    notifyModalOpen();
    void api.browserSettingsGet().then(setForm).catch(() => setForm({}));
    return () => notifyModalClose();
  }, []);

  const bool = (key: string, fallback: boolean) =>
    form?.[key] === undefined ? fallback : form[key] === true;
  const set = (key: string, value: unknown) =>
    setForm((old) => ({ ...(old ?? {}), [key]: value }));

  const save = async () => {
    if (!form || saving) return;
    setSaving(true);
    try {
      await api.browserSettingsSet(form);
      const color = form.themeAccent;
      if (typeof color === "string" && /^#[\da-fA-F]{3,8}$/.test(color)) {
        void startViewTransition(
          () => {
            document.documentElement.style.setProperty("--accent", color);
          },
          { tide: true },
        );
      }
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal new-tab-settings" onClick={(event) => event.stopPropagation()}>
        <header className="modal-title-row">
          <h2>浏览器设置</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </header>
        <div className="new-tab-settings-body">
          <label>
            <input
              type="checkbox"
              checked={bool("loginKeepalive", true)}
              onChange={(event) => set("loginKeepalive", event.target.checked)}
            />
            隐藏标签维持登录态（后台保活，减少掉线重登）
          </label>
          <label className="new-tab-settings-text">
            保活站点域名（逗号分隔）
            <input
              value={
                Array.isArray(form?.loginKeepaliveHosts)
                  ? (form.loginKeepaliveHosts as string[]).join(", ")
                  : "18comic.vip"
              }
              onChange={(event) =>
                set(
                  "loginKeepaliveHosts",
                  event.target.value.split(/[,，]/).map((h) => h.trim()).filter(Boolean),
                )
              }
              spellCheck={false}
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={bool("downloadPreview", true)}
              onChange={(event) => set("downloadPreview", event.target.checked)}
            />
            下载项显示第一张缩略图预览
          </label>
          <label>
            <input
              type="checkbox"
              checked={bool("bookmarkBarAlways", false)}
              onChange={(event) => set("bookmarkBarAlways", event.target.checked)}
            />
            收藏夹栏常驻展示
          </label>
          <label>
            <input
              type="checkbox"
              checked={bool("quickDownloadBtn", true)}
              onChange={(event) => set("quickDownloadBtn", event.target.checked)}
            />
            一键下载悬浮按钮
          </label>
          <label>
            <input
              type="checkbox"
              checked={bool("adblock", true)}
              onChange={(event) => set("adblock", event.target.checked)}
            />
            广告拦截
          </label>
          <label className="new-tab-settings-text">
            主题强调色
            <input
              type="color"
              value={typeof form?.themeAccent === "string" ? form.themeAccent : "#e8a35c"}
              onChange={(event) => set("themeAccent", event.target.value)}
            />
          </label>
        </div>
        <footer className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn btn-primary" disabled={!form || saving} onClick={() => void save()}>
            {saving ? "保存中…" : "保存"}
          </button>
        </footer>
      </div>
    </div>
  );
}

export default function NewTab({ libraryName, onNavigate, onOpenTab, onBrowse, onOpenUrl }: NewTabProps) {
  const [collections, setCollections] = useState<Collection[]>([]);
  const [lock, setLock] = useState<WallpaperLockConfig | null>(null);
  const [urls, setUrls] = useState<string[]>([]);
  const [index, setIndex] = useState(0);

  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [draftUrl, setDraftUrl] = useState("");

  useEffect(() => {
    void api.listCollections().then(setCollections).catch(() => {});
  }, []);

  // M6：网络收藏统一走 Rust 数据层（新页卡片 / 引擎书签栏同一份）。
  // 首次加载会把 1.2.22 前的 localStorage 旧书签自动迁进去。
  useEffect(() => {
    let cancelled = false;
    void loadBookmarkStore().then((store) => {
      if (!cancelled) setBookmarks(store.items);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // 背景：读壁纸锁配置，逐张取预览小图（画廊走缩略图，不会卡）。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const config = await api.getWallpaperLock().catch(() => null);
      if (!config || cancelled) return;
      const list = (
        await Promise.all(config.walls.map((wall) => wallpaperPreviewUrl(wall).catch(() => null)))
      ).filter((url): url is string => Boolean(url));
      if (cancelled) return;
      setLock(config);
      setUrls(list);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (urls.length <= 1 || !lock || lock.intervalSecs <= 0) return;
    const timer = window.setInterval(
      () => setIndex((current) => (current + 1) % urls.length),
      lock.intervalSecs * 1000,
    );
    return () => window.clearInterval(timer);
  }, [urls.length, lock]);

  const current = useMemo(
    () => (urls.length > 0 ? urls[index % urls.length] : null),
    [urls, index],
  );

  const addBookmark = () => {
    const url = normalizeAddress(draftUrl);
    if (!url) return;
    void toggleBookmark(url, draftName.trim() || "", null)
      .then(() => loadBookmarkStore())
      .then((store) => {
        setBookmarks(store.items);
        setDraftName("");
        setDraftUrl("");
        setAdding(false);
      })
      .catch(() => {});
  };

  const removeBookmark = (id: string) => {
    void removeBookmarkById(id)
      .then(() => loadBookmarkStore())
      .then((store) => setBookmarks(store.items))
      .catch(() => {});
  };

  return (
    <div className="new-tab-wrap">
      <NewTabToolbar onBrowse={onBrowse} onSettings={() => setSettingsOpen(true)} />
      {settingsOpen ? <NewTabSettings onClose={() => setSettingsOpen(false)} /> : null}
      {/* M6：收藏夹栏统一到「导航在上、收藏在下」（与引擎侧一致，管理员 2026-11-29）。
          放 NewTabToolbar 之后而不是外层标签条下面，就是为了让两边顺序完全相同。 */}
      <TabBookmarkBar onBrowse={onBrowse} onOpenTab={onOpenUrl} />
      <div className="new-tab">
        {/* 壁纸单独一层、不跟着滚动：以前 background-image 挂在这个 overflow 容器上，
            滚动时每帧都要重绘整张放大图，新页滑动明显掉帧（管理员 2026-11-27）。 */}
        <div
          className="new-tab-bg"
          aria-hidden="true"
          style={current ? { backgroundImage: `url("${current}")` } : undefined}
        />
        <div className="new-tab-shade" aria-hidden="true" />
        <div className="new-tab-scroll">
        <div className="new-tab-body">
          <p className="new-tab-brand">{libraryName ? `画匣 · ${libraryName}` : "画匣"}</p>

          <div className="new-tab-grid">
            <button type="button" onClick={() => onNavigate({ kind: "home" })}>
              <span className="new-tab-glyph">🏠</span>
              <span>全部画集</span>
            </button>
            <button type="button" onClick={() => onNavigate({ kind: "recent" })}>
              <span className="new-tab-glyph">🕘</span>
              <span>最近阅读</span>
            </button>
            <button type="button" onClick={() => onNavigate({ kind: "loose" })}>
              <span className="new-tab-glyph">🖼</span>
              <span>散图收藏夹</span>
            </button>
            <button type="button" onClick={() => onOpenTab("tags")}>
              <span className="new-tab-glyph">#</span>
              <span>标签中心</span>
            </button>
            <button type="button" onClick={() => onOpenTab("video")}>
              <span className="new-tab-glyph">▶</span>
              <span>视频库</span>
            </button>
            <button type="button" onClick={() => onOpenTab("net")}>
              <span className="new-tab-glyph">↓</span>
              <span>链接下载</span>
            </button>
          </div>

          {collections.length > 0 && (
            <div className="new-tab-collections">
              {collections.slice(0, 8).map((collection) => (
                <button
                  key={collection.id}
                  type="button"
                  onClick={() => onNavigate({ kind: "collection", id: collection.id })}
                  title={collection.name}
                >
                  {collection.name}
                </button>
              ))}
            </div>
          )}

          {bookmarks.length > 0 && (
            <div className="new-tab-bookmarks">
              {bookmarks.map((bookmark) => (
                <div className="new-tab-bookmark" key={bookmark.id}>
                  <button
                    type="button"
                    className="new-tab-bookmark-main"
                    onClick={() => onBrowse(bookmark.url)}
                    title={bookmark.url}
                  >
                    <img
                      className="new-tab-bookmark-glyph"
                      src={bookmarkIcon(bookmark.icon, bookmark.url)}
                      alt=""
                    />
                    <span className="new-tab-bookmark-name">
                      {bookmark.title || bookmark.url}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="new-tab-bookmark-remove"
                    onClick={() => removeBookmark(bookmark.id)}
                    title="删除收藏"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="new-tab-add">
            {adding ? (
              <>
                <input
                  value={draftName}
                  onChange={(event) => setDraftName(event.target.value)}
                  placeholder="名称（可空）"
                />
                <input
                  value={draftUrl}
                  onChange={(event) => setDraftUrl(event.target.value)}
                  placeholder="网址，如 e-hentai.org"
                  onKeyDown={(event) => {
                    if (event.key === "Enter") addBookmark();
                  }}
                />
                <button type="button" onClick={addBookmark}>
                  保存
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAdding(false);
                    setDraftName("");
                    setDraftUrl("");
                  }}
                >
                  取消
                </button>
              </>
            ) : (
              <button type="button" className="new-tab-add-btn" onClick={() => setAdding(true)}>
                ＋ 添加网站书签
              </button>
            )}
          </div>
        </div>
        </div>
      </div>
    </div>
  );
}
