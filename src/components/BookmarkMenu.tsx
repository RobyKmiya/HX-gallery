/**
 * 1.3.1 收藏夹右键菜单（Edge 式全功能，空白/文件夹/条目三种上下文）。
 *
 * 为什么要做在 React 宿主而不是引擎工具栏 webview：工具栏只有 38/66px 高，
 * 任何弹层都会被窗口边界裁掉（1.2.27 的教训）；而且工具栏页不拦 contextmenu
 * 时 WebView2 原生菜单会漏出来，里面的「打印」误触后打印预览模态直接把
 * 主线程堵死——1.3.0「右键卡死」的根因（管理员 2026-11-29）。
 *
 * 两边共用：
 * · 引擎书签栏（bm-context 事件，WorkspaceTabs 隐藏引擎后弹出）
 * · 新页 React 书签栏（TabBookmarkBar 本地弹出）
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { api } from "../api";
import {
  addBookmarkTo,
  bookmarkIcon,
  duplicateBookmarkTo,
  exportBookmarksHtml,
  getBookmarkClipboard,
  loadBookmarkStore,
  moveBookmarkTo,
  pickAndImportNetscape,
  refreshEngineBookmarks,
  removeBookmarkById,
  setBookmarkClipboard,
  type BookmarkFolder,
  type BookmarkItem,
  type BookmarkStore,
} from "../bookmarks";

export interface BookmarkMenuCtx {
  kind: "bar" | "folder" | "item";
  x: number;
  y: number;
  /** 引擎路径：按 id 从 store 里解析对象。 */
  folderId?: string | null;
  itemId?: string | null;
  /** 新页路径：直接传对象。 */
  folder?: BookmarkFolder | null;
  item?: BookmarkItem | null;
  /** 引擎书签栏才传：用于「收藏此页」取激活标签 URL。 */
  engineLabel?: string | null;
}

interface BookmarkMenuProps {
  ctx: BookmarkMenuCtx;
  /** 新页书签栏的落点（当前标签打开）。 */
  onOpenCurrent?: (url: string) => void;
  /** 新标签打开（shell openUrlTab）。 */
  onOpenTab: (url: string) => void;
  barVisible: boolean;
  onManage: () => void;
  onClose: () => void;
}

const itemStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "7px 12px",
  borderRadius: 7,
  cursor: "pointer",
  color: "var(--text, #e8e8ee)",
  whiteSpace: "nowrap",
  fontSize: 12.5,
};

const sepStyle: CSSProperties = {
  height: 1,
  margin: "4px 8px",
  background: "var(--border, #2c2c34)",
};

export default function BookmarkMenu({
  ctx,
  onOpenCurrent,
  onOpenTab,
  barVisible,
  onManage,
  onClose,
}: BookmarkMenuProps) {
  const [store, setStore] = useState<BookmarkStore>({ version: 2, folders: [], items: [] });
  const [pageUrl, setPageUrl] = useState<string>("");
  const [modal, setModal] = useState<
    | { kind: "newFolder" }
    | { kind: "renameFolder"; folder: BookmarkFolder }
    | { kind: "editItem"; item: BookmarkItem }
    | null
  >(null);

  useEffect(() => {
    void loadBookmarkStore().then(setStore).catch(() => {});
    if (ctx.kind === "bar" && ctx.engineLabel) {
      void api.browserActiveUrl(ctx.engineLabel).then((url) => {
        if (url) setPageUrl(url);
      }).catch(() => {});
    }
  }, [ctx]);

  const folder = useMemo(() => {
    if (ctx.folder) return ctx.folder;
    if (ctx.folderId) return store.folders.find((f) => f.id === ctx.folderId) ?? null;
    return null;
  }, [ctx, store]);

  const item = useMemo(() => {
    if (ctx.item) return ctx.item;
    if (ctx.itemId) return store.items.find((it) => it.id === ctx.itemId) ?? null;
    return null;
  }, [ctx, store]);

  /** 执行动作：成功后刷新引擎工具栏书签栏并收菜单。 */
  const act = async (fn: () => Promise<void>) => {
    try {
      await fn();
      await refreshEngineBookmarks();
    } catch (error) {
      console.error("收藏操作失败", error);
    }
    onClose();
  };

  const clip = getBookmarkClipboard();
  const pasteTarget =
    ctx.kind === "folder"
      ? folder?.id ?? null
      : ctx.kind === "item"
        ? item?.folder_id ?? null
        : null;

  const paste = () => {
    if (!clip) return;
    void act(async () => {
      if (clip.kind === "item") {
        if (clip.op === "copy") {
          await duplicateBookmarkTo(clip.item, pasteTarget);
        } else {
          await moveBookmarkTo(clip.item, pasteTarget);
        }
      } else if (clip.op === "copy") {
        const { api } = await import("../api");
        const newId = await api.browserBookmarkAddFolder(`${clip.folder.name} 副本`);
        for (const row of clip.items) {
          await duplicateBookmarkTo(row, newId);
        }
      } else {
        // 剪切文件夹 = 条目整体搬进目标层，原文件夹删除。
        const { api } = await import("../api");
        for (const row of clip.items) {
          await moveBookmarkTo(row, pasteTarget);
        }
        await api.browserBookmarkRemoveFolder(clip.folder.id);
      }
      if (clip.op === "cut") setBookmarkClipboard(null);
    });
  };

  const row = (
    label: string,
    onClick: () => void,
    options?: { disabled?: boolean; icon?: string; hint?: string },
  ) => (
    <div
      key={label}
      style={{
        ...itemStyle,
        opacity: options?.disabled ? 0.4 : 1,
        cursor: options?.disabled ? "default" : "pointer",
      }}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (options?.disabled) return;
        onClick();
      }}
      onMouseEnter={(event) => {
        if (!options?.disabled) event.currentTarget.style.background = "rgba(255,255,255,.08)";
      }}
      onMouseLeave={(event) => {
        event.currentTarget.style.background = "transparent";
      }}
    >
      {options?.icon ? <span style={{ width: 16, textAlign: "center" }}>{options.icon}</span> : null}
      <span style={{ flex: 1 }}>{label}</span>
      {options?.hint ? (
        <span style={{ color: "var(--muted,#8b8a86)", fontSize: 11 }}>{options.hint}</span>
      ) : null}
    </div>
  );

  const sep = () => <div key={`sep${Math.random()}`} style={sepStyle} />;

  const copyLink = (url: string) => {
    void navigator.clipboard?.writeText(url).catch(() => {});
    onClose();
  };

  const rows: React.ReactNode[] = [];
  if (ctx.kind === "bar") {
    rows.push(
      row("新建文件夹…", () => setModal({ kind: "newFolder" }), { icon: "📁" }),
      row(
        pageUrl ? "收藏此页" : "收藏此页（当前没有网页标签）",
        () => {
          void act(async () => {
            if (!pageUrl) return;
            await addBookmarkTo(pageUrl, "", null);
          });
        },
        { icon: "★", disabled: !pageUrl },
      ),
      row(clip ? "粘贴" : "粘贴（剪贴板为空）", paste, { icon: "📋", disabled: !clip }),
      sep(),
      row("导入收藏（Edge HTML）…", () => {
        pickAndImportNetscape(() => void refreshEngineBookmarks());
        onClose();
      }, { icon: "⤓" }),
      row("导出收藏（HTML）", () => {
        void exportBookmarksHtml();
        onClose();
      }, { icon: "⤒" }),
      row(barVisible ? "隐藏收藏夹栏" : "显示收藏夹栏", () => {
        void api.browserSettingsSet({ bookmarkBarAlways: !barVisible }).catch(() => {});
        onClose();
      }, { icon: "👁" }),
      row("管理收藏…", () => {
        onManage();
        onClose();
      }, { icon: "✎" }),
    );
  } else if (ctx.kind === "folder" && folder) {
    const items = (store.items || []).filter((it) => it.folder_id === folder.id);
    rows.push(
      <div key="head" style={{ ...itemStyle, color: "var(--muted,#8b8a86)", fontSize: 11, cursor: "default" }}>
        📁 {folder.name}
      </div>,
      row(
        items.length > 0 ? `打开（全部 ${items.length} 项）` : "打开（文件夹是空的）",
        () => {
          items.forEach((row_) => onOpenTab(row_.url));
          onClose();
        },
        { icon: "📂", disabled: items.length === 0 },
      ),
      row(
        items.length > 0 ? "在新窗口中打开" : "在新窗口中打开（文件夹是空的）",
        () => {
          void api.d2OpenWindow(items[0].url).catch(() => {});
          onClose();
        },
        { icon: "🗔", disabled: items.length === 0 },
      ),
      sep(),
      row("重命名…", () => setModal({ kind: "renameFolder", folder }), { icon: "✎" }),
      row("剪切", () => {
        setBookmarkClipboard({ op: "cut", kind: "folder", folder, items });
        onClose();
      }, { icon: "✂" }),
      row("复制", () => {
        setBookmarkClipboard({ op: "copy", kind: "folder", folder, items });
        onClose();
      }, { icon: "⧉" }),
      row(clip ? "粘贴" : "粘贴（剪贴板为空）", paste, { icon: "📋", disabled: !clip }),
      row("删除", () => {
        void act(async () => {
          const { api } = await import("../api");
          await api.browserBookmarkRemoveFolder(folder.id);
        });
      }, { icon: "🗑" }),
      sep(),
      row("新建文件夹…", () => setModal({ kind: "newFolder" }), { icon: "📁" }),
      row("管理收藏…", () => {
        onManage();
        onClose();
      }, { icon: "✎" }),
    );
  } else if (ctx.kind === "item" && item) {
    rows.push(
      row("在新标签打开", () => {
        onOpenTab(item.url);
        onClose();
      }, { icon: "🗗" }),
      ...(onOpenCurrent
        ? [
            row("在当前标签打开", () => {
              onOpenCurrent(item.url);
              onClose();
            }, { icon: "↔" }),
          ]
        : []),
      row("在新窗口中打开", () => {
        void api.d2OpenWindow(item.url).catch(() => {});
        onClose();
      }, { icon: "🗔" }),
      row("复制链接地址", () => copyLink(item.url), { icon: "🔗" }),
      sep(),
      row("编辑…", () => setModal({ kind: "editItem", item }), { icon: "✎" }),
      row("剪切", () => {
        setBookmarkClipboard({ op: "cut", kind: "item", item });
        onClose();
      }, { icon: "✂" }),
      row("复制", () => {
        setBookmarkClipboard({ op: "copy", kind: "item", item });
        onClose();
      }, { icon: "⧉" }),
      row(clip ? "粘贴" : "粘贴（剪贴板为空）", paste, { icon: "📋", disabled: !clip }),
      row("删除", () => {
        void act(async () => {
          await removeBookmarkById(item.id);
        });
      }, { icon: "🗑" }),
      sep(),
      row("管理收藏…", () => {
        onManage();
        onClose();
      }, { icon: "✎" }),
    );
  } else {
    rows.push(row("管理收藏…", () => {
      onManage();
      onClose();
    }));
  }

  const left = Math.max(4, Math.min(ctx.x, window.innerWidth - 280));
  const top = Math.min(ctx.y, window.innerHeight - 360);

  return (
    <>
      <div
        style={{ position: "fixed", inset: 0, zIndex: 998 }}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          onClose();
        }}
      />
      <div
        className="tbb-pop"
        style={{
          position: "fixed",
          left,
          top,
          zIndex: 999,
          minWidth: 240,
          maxWidth: 340,
          maxHeight: "62vh",
          overflowY: "auto",
          padding: 6,
          borderRadius: 10,
          border: "1px solid var(--border, #2c2c34)",
          background: "var(--panel-raised, #191c22)",
          boxShadow: "0 14px 38px rgba(0,0,0,.55)",
        }}
        onMouseDown={(event) => event.stopPropagation()}
        onContextMenu={(event) => event.preventDefault()}
      >
        {rows}
      </div>
      {modal ? (
        <MenuModal
          modal={modal}
          store={store}
          onClose={() => setModal(null)}
          onSaved={() => {
            void loadBookmarkStore().then(setStore).catch(() => {});
            void refreshEngineBookmarks();
            setModal(null);
            onClose();
          }}
        />
      ) : null}
    </>
  );
}

/** 新建文件夹 / 重命名 / 编辑收藏 的小模态（window.prompt 在 Tauri 里拿不到值）。 */
function MenuModal({
  modal,
  store,
  onClose,
  onSaved,
}: {
  modal:
    | { kind: "newFolder" }
    | { kind: "renameFolder"; folder: BookmarkFolder }
    | { kind: "editItem"; item: BookmarkItem };
  store: BookmarkStore;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(() =>
    modal.kind === "newFolder" ? "" : modal.kind === "renameFolder" ? modal.folder.name : modal.item.title,
  );
  const [url, setUrl] = useState(() => (modal.kind === "editItem" ? modal.item.url : ""));
  const [folderId, setFolderId] = useState(() =>
    modal.kind === "editItem" ? modal.item.folder_id ?? "" : "",
  );
  const folders = [...(store.folders || [])].sort((a, b) => a.order - b.order);

  const save = async () => {
    const { api } = await import("../api");
    if (modal.kind === "newFolder") {
      if (name.trim()) await api.browserBookmarkAddFolder(name.trim()).catch(() => {});
    } else if (modal.kind === "renameFolder") {
      if (name.trim()) {
        await api.browserBookmarkRenameFolder(modal.folder.id, name.trim()).catch(() => {});
      }
    } else if (url.trim() && name.trim()) {
      await api
        .browserBookmarkUpdate(modal.item.id, name.trim(), url.trim(), folderId || null)
        .catch(() => {});
    }
    onSaved();
  };

  return (
    <div
      style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,.45)" }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: "42%",
          transform: "translate(-50%,-50%)",
          width: 340,
          padding: 16,
          borderRadius: 12,
          border: "1px solid var(--border, #2c2c34)",
          background: "var(--panel, #14161b)",
          boxShadow: "0 18px 44px rgba(0,0,0,.6)",
        }}
      >
        <h3 style={{ margin: "0 0 12px", fontSize: 13.5, color: "var(--text,#e8e8ee)" }}>
          {modal.kind === "newFolder"
            ? "新建文件夹"
            : modal.kind === "renameFolder"
              ? "重命名文件夹"
              : "编辑收藏"}
        </h3>
        <label style={modalLabel}>
          {modal.kind === "editItem" ? "名称" : "文件夹名称"}
          <input value={name} onChange={(e) => setName(e.target.value)} spellCheck={false} style={modalInput} />
        </label>
        {modal.kind === "editItem" ? (
          <>
            <label style={modalLabel}>
              URL
              <input value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false} style={modalInput} />
            </label>
            <label style={modalLabel}>
              文件夹
              <select value={folderId} onChange={(e) => setFolderId(e.target.value)} style={modalInput}>
                <option value="">收藏夹栏（根）</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>
            {modal.item.url ? (
              <div style={{ display: "flex", alignItems: "center", gap: 7, margin: "8px 0" }}>
                <img src={bookmarkIcon(modal.item.icon, modal.item.url)} alt="" style={{ width: 15, height: 15, borderRadius: 3 }} />
                <span style={{ color: "var(--muted,#8b8a86)", fontSize: 11, overflow: "hidden", textOverflow: "ellipsis" }}>
                  {modal.item.url}
                </span>
              </div>
            ) : null}
          </>
        ) : null}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
          <button type="button" onClick={onClose} style={modalBtn}>
            取消
          </button>
          <button
            type="button"
            onClick={() => void save()}
            style={{ ...modalBtn, background: "var(--accent,#e8a35c)", borderColor: "var(--accent,#e8a35c)", color: "#201509", fontWeight: 600 }}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

const modalLabel: CSSProperties = {
  display: "grid",
  gap: 5,
  margin: "10px 0 4px",
  color: "var(--text-soft,#c3c0ba)",
  fontSize: 11.5,
};

const modalInput: CSSProperties = {
  width: "100%",
  height: 30,
  padding: "0 9px",
  borderRadius: 7,
  border: "1px solid var(--border, #2c2c34)",
  background: "var(--bg-soft, #101216)",
  color: "var(--text, #e8e8ee)",
  outline: "none",
  boxSizing: "border-box",
  fontSize: 12.5,
  font: "inherit",
};

const modalBtn: CSSProperties = {
  height: 28,
  padding: "0 14px",
  borderRadius: 7,
  border: "1px solid var(--border, #2c2c34)",
  background: "var(--bg-raised, #1d2027)",
  color: "var(--text, #e8e8ee)",
  cursor: "pointer",
  font: "inherit",
};
