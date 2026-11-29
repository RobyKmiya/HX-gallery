/**
 * 收藏管理面板（Edge 图5）——从 TabBookmarkBar 抽出的独立组件。
 *
 * 两个使用方：
 * · React 新页的书签栏（TabBookmarkBar 右键「管理收藏…」）——React 层直接弹
 * · **引擎书签栏右键**（huaxia://bm-manage 事件）——弹出前必须先 `d2EmbedShow(label,false)`
 *   把引擎 webview 隐藏（原生子 webview 永远画在 React 之上，不隐藏就看不见面板；
 *   引擎工具栏 webview 只有 38/66px，弹层在里面全被窗口边界裁掉，2026-11-29 反馈），
 *   关闭时再 `d2EmbedShow(label,true)` 恢复。
 */
import { useEffect, useState } from "react";
import ContextMenu, { SEP, item as menuItem } from "./ContextMenu";
import {
  bookmarkIcon,
  loadBookmarkStore,
  removeBookmarkById,
  type BookmarkFolder,
  type BookmarkItem,
  type BookmarkStore,
} from "../bookmarks";

interface BookmarkManagerProps {
  /** 高亮/滚动到该文件夹（引擎侧点击文件夹 chip 打开时传入）。 */
  focusFolderId?: string | null;
  /** 行内「打开」回调：宿主决定往哪个标签导航（引擎侧 = setTabUrl）。 */
  onOpen?: (url: string) => void;
  onClose: () => void;
}

export default function BookmarkManager({ focusFolderId, onOpen, onClose }: BookmarkManagerProps) {
  const [store, setStore] = useState<BookmarkStore>({ version: 2, folders: [], items: [] });
  const [query, setQuery] = useState("");
  const [edit, setEdit] = useState<BookmarkItem | null>(null);
  /** 1.3.2：行右键菜单。 */
  const [ctx, setCtx] = useState<{ x: number; y: number; item: BookmarkItem } | null>(null);

  const reload = () => {
    void loadBookmarkStore().then(setStore).catch(() => {});
  };

  useEffect(reload, []);

  const folders: BookmarkFolder[] = [...(store.folders || [])].sort(
    (a, b) => a.order - b.order,
  );
  const items = store.items || [];

  const pickImport = () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".html,.htm,text/html";
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => void importNetscape(String(reader.result || ""));
      reader.readAsText(file);
    });
    input.click();
  };

  const importNetscape = async (html: string) => {
    try {
      const doc = new DOMParser().parseFromString(html, "text/html");
      const topDl = doc.querySelector("dl");
      if (!topDl) return;
      const foldersIn: { name: string; items: BookmarkItem[] }[] = [];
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
              let bucket = foldersIn.find((f) => f.name === pending);
              if (!bucket) {
                bucket = { name: pending, items: [] };
                foldersIn.push(bucket);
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
      const { api } = await import("../api");
      const count = await api.browserBookmarkImport(foldersIn, standalone).catch(() => 0);
      reload();
      if (count > 0) console.log(`导入完成：${count} 条`);
    } catch (error) {
      console.error("导入失败", error);
    }
  };

  const exportHtml = () => {
    void (async () => {
      const { api } = await import("../api");
      const html = await api.browserBookmarkExport().catch(() => "");
      if (!html) return;
      const blob = new Blob([html], { type: "text/html" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `favorites_${new Date().toISOString().slice(0, 10).replace(/-/g, "_")}.html`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => a.remove(), 200);
    })();
  };

  const groups: { key: string; name: string; items: BookmarkItem[] }[] = [
    { key: "", name: "收藏夹栏（根）", items: [] },
    ...folders.map((f) => ({ key: f.id, name: f.name, items: [] })),
  ];
  const q = query.trim().toLowerCase();
  for (const item of items) {
    const group = groups.find((g) => g.key === (item.folder_id || ""));
    if (!group) continue;
    if (
      q &&
      !item.title.toLowerCase().includes(q) &&
      !item.url.toLowerCase().includes(q)
    ) {
      continue;
    }
    group.items.push(item);
  }
  // 按 URL 找重复（同 URL 只留最新一条）
  const dupIds = new Set<string>();
  const seen = new Map<string, string>();
  for (const item of [...items].sort((a, b) => b.ts - a.ts)) {
    if (seen.has(item.url)) dupIds.add(item.id);
    else seen.set(item.url, item.id);
  }

  const rowStyle: React.CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: 8,
    padding: "6px 10px",
    borderRadius: 7,
    cursor: "default",
  };
  const actBtn: React.CSSProperties = {
    flex: "0 0 auto",
    width: 24,
    height: 24,
    borderRadius: 6,
    border: "1px solid var(--border, #2c2c34)",
    background: "transparent",
    color: "var(--text-dim, #9a9aa4)",
    cursor: "pointer",
    fontSize: 12,
  };
  const editInput: React.CSSProperties = {
    width: "100%",
    height: 30,
    padding: "0 9px",
    borderRadius: 7,
    border: "1px solid var(--border, #2c2c34)",
    background: "var(--bg, #14141a)",
    color: "var(--text, #e8e8ee)",
    outline: "none",
    boxSizing: "border-box",
    fontSize: 12.5,
  };

  const saveEdit = () => {
    void (async () => {
      const { api } = await import("../api");
      const name = (document.getElementById("bm-edit-name") as HTMLInputElement)?.value.trim() || "";
      const url = (document.getElementById("bm-edit-url") as HTMLInputElement)?.value.trim() || "";
      const folderId = (document.getElementById("bm-edit-folder") as HTMLSelectElement)?.value || null;
      if (name && url && edit) {
        await api.browserBookmarkUpdate(edit.id, name, url, folderId).catch(() => {});
        reload();
      }
      setEdit(null);
    })();
  };

  return (
    <div
      style={{ position: "fixed", inset: 0, zIndex: 90, background: "rgba(0,0,0,.55)" }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          position: "absolute",
          left: "50%",
          top: "50%",
          transform: "translate(-50%,-50%)",
          width: "min(720px, 92vw)",
          maxHeight: "84vh",
          display: "flex",
          flexDirection: "column",
          borderRadius: 14,
          border: "1px solid var(--border, #2c2c34)",
          background: "var(--bg-elev, #1c1c22)",
          boxShadow: "0 24px 60px rgba(0,0,0,.65)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 16px 8px" }}>
          <strong style={{ fontSize: 14, color: "var(--text,#e8e8ee)" }}>管理收藏</strong>
          <span style={{ color: "var(--text-dim,#9a9aa4)", fontSize: 11.5 }}>
            共 {items.length} 条 · {folders.length} 个文件夹
          </span>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索标题或网址…"
            style={{ ...editInput, flex: 1, marginLeft: "auto" }}
          />
          {dupIds.size > 0 && (
            <button
              type="button"
              title={`按网址去重：保留每组最新一条，删除其余 ${dupIds.size} 条`}
              onClick={() => {
                void (async () => {
                  const { api } = await import("../api");
                  for (const id of dupIds) {
                    await api.browserBookmarkRemove(id).catch(() => {});
                  }
                  reload();
                })();
              }}
              style={actBtn}
            >
              清{dupIds.size}
            </button>
          )}
          <button type="button" onClick={pickImport} style={actBtn} title="导入 Edge 收藏 HTML">⤓</button>
          <button type="button" onClick={exportHtml} style={actBtn} title="导出 Edge 兼容 HTML">⤒</button>
          <button
            type="button"
            onClick={() => {
              void (async () => {
                const { api } = await import("../api");
                const name = window.prompt("文件夹名称：");
                if (name && name.trim()) {
                  await api.browserBookmarkAddFolder(name.trim()).catch(() => {});
                  reload();
                }
              })();
            }}
            style={actBtn}
            title="新建文件夹"
          >
            ＋
          </button>
          <button type="button" onClick={onClose} style={{ ...actBtn, width: 28 }} title="关闭">
            ✕
          </button>
        </div>
        <div style={{ flex: 1, overflowY: "auto", padding: "4px 12px 14px" }}>
          {groups.map((group) => (
            <div
              key={group.key || "__root"}
              data-folder={group.key || "__root"}
              style={
                focusFolderId && group.key === focusFolderId
                  ? { borderRadius: 8, outline: "1px solid var(--accent, #7c93ff)", outlineOffset: 4 }
                  : undefined
              }
            >
              <div
                style={{
                  margin: "12px 0 4px",
                  color: "var(--text-dim,#9a9aa4)",
                  fontSize: 11.5,
                  fontWeight: 600,
                }}
              >
                📁 {group.name} · {group.items.length} 条
              </div>
              {group.items.length === 0 ? (
                <div style={{ padding: "4px 10px", color: "var(--text-dim,#9a9aa4)", fontSize: 11.5 }}>（空）</div>
              ) : (
                group.items.map((item) => (
                  <div
                    key={item.id}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setCtx({ x: event.clientX, y: event.clientY, item });
                    }}
                    style={{
                      ...rowStyle,
                      background: dupIds.has(item.id) ? "rgba(255,107,107,.08)" : "transparent",
                    }}
                  >
                    <img
                      src={bookmarkIcon(item.icon, item.url)}
                      alt=""
                      style={{ width: 16, height: 16, borderRadius: 3, flex: "0 0 auto" }}
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div
                        style={{
                          color: "var(--text,#e8e8ee)",
                          fontSize: 12.5,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {item.title || item.url}
                      </div>
                      <div
                        style={{
                          color: "var(--text-dim,#9a9aa4)",
                          fontSize: 10.5,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {item.url}
                      </div>
                    </div>
                    <button
                      type="button"
                      style={actBtn}
                      title="打开"
                      onClick={() => {
                        if (onOpen) onOpen(item.url);
                        onClose();
                      }}
                    >
                      ↗
                    </button>
                    <button type="button" style={actBtn} title="编辑" onClick={() => setEdit(item)}>✎</button>
                    <button
                      type="button"
                      style={actBtn}
                      title="删除"
                      onClick={() => {
                        void removeBookmarkById(item.id).then(reload);
                      }}
                    >
                      🗑
                    </button>
                  </div>
                ))
              )}
            </div>
          ))}
          {items.length === 0 && (
            <div style={{ padding: 24, color: "var(--text-dim,#9a9aa4)", textAlign: "center" }}>
              还没有任何收藏
            </div>
          )}
        </div>
      </div>
      {edit && (
        <div
          style={{ position: "fixed", inset: 0, zIndex: 95, background: "rgba(0,0,0,.45)" }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setEdit(null);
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
              background: "var(--bg-elev, #1c1c22)",
              boxShadow: "0 18px 44px rgba(0,0,0,.6)",
            }}
          >
            <h3 style={{ margin: "0 0 12px", fontSize: 13.5, color: "var(--text,#e8e8ee)" }}>编辑收藏</h3>
            <label style={{ display: "block", margin: "10px 0 4px", color: "var(--text-dim,#9a9aa4)", fontSize: 11 }}>名称</label>
            <input id="bm-edit-name" defaultValue={edit.title} style={editInput} />
            <label style={{ display: "block", margin: "10px 0 4px", color: "var(--text-dim,#9a9aa4)", fontSize: 11 }}>URL</label>
            <input id="bm-edit-url" defaultValue={edit.url} spellCheck={false} style={editInput} />
            <label style={{ display: "block", margin: "10px 0 4px", color: "var(--text-dim,#9a9aa4)", fontSize: 11 }}>文件夹</label>
            <select id="bm-edit-folder" defaultValue={edit.folder_id || ""} style={editInput}>
              <option value="">收藏夹栏（根）</option>
              {folders.map((f) => (
                <option key={f.id} value={f.id}>{f.name}</option>
              ))}
            </select>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
              <button type="button" onClick={() => setEdit(null)} style={actBtn}>取消</button>
              <button
                type="button"
                onClick={saveEdit}
                style={{ ...actBtn, width: 52, background: "var(--accent,#7c93ff)", borderColor: "var(--accent,#7c93ff)", color: "#fff" }}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
      {ctx ? (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          entries={[
            menuItem("打开", () => {
              if (onOpen) onOpen(ctx.item.url);
              onClose();
            }, { disabled: !onOpen }),
            menuItem("复制链接地址", () => {
              void navigator.clipboard?.writeText(ctx.item.url).catch(() => {});
            }),
            SEP,
            menuItem("编辑…", () => setEdit(ctx.item)),
            menuItem("删除", () => {
              void removeBookmarkById(ctx.item.id).then(reload);
            }, { danger: true }),
          ]}
          onClose={() => setCtx(null)}
        />
      ) : null}
    </div>
  );
}
