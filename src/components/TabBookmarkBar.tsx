/**
 * 新页标签上的收藏夹栏（M6②的 React 侧）。
 *
 * 为什么 React 也要一份：书签栏默认「只在新页展示」，而新页是 React 组件，
 * **没有引擎 webview**——1.2.23 把书签栏做在引擎工具栏 webview 里，新页上
 * 根本不存在那条工具栏，所以永远看不到（管理员 2026-11-29 反馈）。
 * 现在分工明确：
 * · 新页（React）→ 这条 React 书签栏
 * · 网页（引擎）→ 引擎工具栏里的书签栏（仅常驻模式，bar_visible_of 判定）
 * 两边数据同源：Rust config/browser-bookmarks.json v2（folders + items + favicon）。
 * 1.3.1：右键统一用 BookmarkMenu（Edge 式全功能菜单，与引擎书签栏同一份）。
 */
import { useEffect, useState } from "react";
import BookmarkManager from "./BookmarkManager";
import BookmarkMenu, { type BookmarkMenuCtx } from "./BookmarkMenu";
import { api } from "../api";
import {
  bookmarkIcon,
  loadBookmarkStore,
  type BookmarkFolder,
  type BookmarkItem,
  type BookmarkStore,
} from "../bookmarks";

interface TabBookmarkBarProps {
  /** 在当前新页标签里打开收藏的网址（宿主 setTabUrl）。 */
  onBrowse: (url: string) => void;
  /** 1.3.1：开一个真正的网页标签（「打开全部 / 在新标签打开」落点）。 */
  onOpenTab?: (url: string) => void;
}

export default function TabBookmarkBar({ onBrowse, onOpenTab }: TabBookmarkBarProps) {
  const [store, setStore] = useState<BookmarkStore>({ version: 2, folders: [], items: [] });
  const [barVisible, setBarVisible] = useState(false);
  /** 左键点文件夹 → 展开条目下拉（右键才是全功能菜单）。 */
  const [drop, setDrop] = useState<{ folder: BookmarkFolder; x: number; y: number } | null>(null);
  const [menu, setMenu] = useState<BookmarkMenuCtx | null>(null);
  const [manager, setManager] = useState(false);

  const reload = () => {
    void loadBookmarkStore().then(setStore).catch(() => {});
  };

  useEffect(reload, []);
  useEffect(() => {
    void api.browserSettingsGet().then((settings) => {
      setBarVisible(settings.bookmarkBarAlways === true);
    }).catch(() => {});
  }, [menu]);
  // 点空白收菜单
  useEffect(() => {
    if (!menu && !drop) return;
    const close = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".tbb-pop")) return;
      setMenu(null);
      setDrop(null);
    };
    window.addEventListener("mousedown", close, true);
    return () => window.removeEventListener("mousedown", close, true);
  }, [menu, drop]);

  const open = (item: BookmarkItem) => {
    onBrowse(item.url);
  };

  const openTab = (url: string) => {
    if (onOpenTab) onOpenTab(url);
    else onBrowse(url);
  };

  const folders = [...(store.folders || [])].sort((a, b) => a.order - b.order);
  const rootItems = (store.items || []).filter((item) => !item.folder_id);

  const folderDrop = drop
    ? (() => {
        const items = (store.items || []).filter((it) => it.folder_id === drop.folder.id);
        return (
          <div
            className="tbb-pop"
            style={{
              position: "fixed",
              left: Math.min(drop.x, window.innerWidth - 280),
              top: drop.y,
              zIndex: 90,
              minWidth: 240,
              maxWidth: 360,
              maxHeight: "55vh",
              overflowY: "auto",
              padding: 5,
              borderRadius: 10,
              border: "1px solid var(--border, #2c2c34)",
              background: "var(--panel-raised, #191c22)",
              boxShadow: "0 12px 32px rgba(0,0,0,.55)",
              fontSize: 12,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {items.length === 0 ? (
              <div style={{ padding: 12, color: "var(--text-dim,#9a9aa4)", textAlign: "center" }}>
                这个文件夹还没有收藏
              </div>
            ) : (
              items.map((item) => (
                <div
                  key={item.id}
                  style={{ display: "flex", alignItems: "center", gap: 7, padding: "6px 9px", borderRadius: 6, cursor: "pointer", whiteSpace: "nowrap" }}
                  onClick={() => { setDrop(null); open(item); }}
                >
                  <img src={bookmarkIcon(item.icon, item.url)} alt="" style={{ width: 15, height: 15, borderRadius: 3, flex: "0 0 auto" }} />
                  <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>{item.title || item.url}</span>
                </div>
              ))
            )}
          </div>
        );
      })()
    : null;

  return (
    <div
      className="tab-bookmark-bar"
      onContextMenu={(event) => {
        const target = event.target as HTMLElement;
        if (target.closest(".tbb-chip")) return;
        event.preventDefault();
        setMenu({ kind: "bar", x: event.clientX, y: event.clientY });
      }}
    >
      {folders.map((folder) => (
        <button
          key={folder.id}
          type="button"
          className="tbb-chip is-folder"
          title={`${folder.name}（点击展开，右键更多操作）`}
          onClick={(event) => {
            event.stopPropagation();
            const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
            setDrop({ folder, x: rect.left, y: rect.bottom + 4 });
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setMenu({ kind: "folder", folder, x: event.clientX, y: event.clientY });
          }}
        >
          <span>📁</span>
          <span className="tbb-chip-t">{folder.name}</span>
        </button>
      ))}
      {rootItems.map((item) => (
        <button
          key={item.id}
          type="button"
          className="tbb-chip"
          title={item.url}
          onClick={() => open(item)}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setMenu({ kind: "item", item, x: event.clientX, y: event.clientY });
          }}
        >
          <img className="tbb-chip-ico" src={bookmarkIcon(item.icon, item.url)} alt="" />
          <span className="tbb-chip-t">{item.title || item.url}</span>
        </button>
      ))}
      {folders.length === 0 && rootItems.length === 0 && (
        <span style={{ color: "var(--text-dim,#9a9aa4)", fontSize: 11, padding: "0 6px" }}>
          收藏夹还是空的——右键这里新建文件夹 / 导入 Edge 收藏
        </span>
      )}
      {folderDrop}
      {menu ? (
        <BookmarkMenu
          ctx={menu}
          barVisible={barVisible}
          onOpenTab={openTab}
          onOpenCurrent={onBrowse}
          onManage={() => setManager(true)}
          onClose={() => setMenu(null)}
        />
      ) : null}
      {manager && (
        <BookmarkManager
          onClose={() => setManager(false)}
          onOpen={onBrowse}
        />
      )}
    </div>
  );
}
