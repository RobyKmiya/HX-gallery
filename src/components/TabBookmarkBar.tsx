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
 */
import { useEffect, useState } from "react";
import {
  bookmarkIcon,
  loadBookmarkStore,
  removeBookmarkById,
  type BookmarkFolder,
  type BookmarkItem,
  type BookmarkStore,
} from "../bookmarks";

interface TabBookmarkBarProps {
  /** 在当前新页标签里打开收藏的网址（宿主 setTabUrl）。 */
  onBrowse: (url: string) => void;
}

export default function TabBookmarkBar({ onBrowse }: TabBookmarkBarProps) {
  const [store, setStore] = useState<BookmarkStore>({ version: 2, folders: [], items: [] });
  const [menu, setMenu] = useState<
    | { kind: "folder"; folder: BookmarkFolder; x: number; y: number }
    | { kind: "item"; item: BookmarkItem; x: number; y: number }
    | { kind: "bar"; x: number; y: number }
    | null
  >(null);
  const [edit, setEdit] = useState<BookmarkItem | null>(null);
  /** M6 收官：管理面板（全列表分组管理）+ 其搜索词。 */
  const [manager, setManager] = useState(false);
  const [managerQuery, setManagerQuery] = useState("");

  const reload = () => {
    void loadBookmarkStore().then(setStore).catch(() => {});
  };

  useEffect(reload, []);
  // 点空白收菜单
  useEffect(() => {
    if (!menu) return;
    const close = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".tbb-pop")) return;
      setMenu(null);
    };
    window.addEventListener("mousedown", close, true);
    return () => window.removeEventListener("mousedown", close, true);
  }, [menu]);

  const open = (item: BookmarkItem) => {
    onBrowse(item.url);
  };

  // ---- Edge Netscape HTML 导入（前端解析后提交 Rust 去重入库） ----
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
      const folders: { name: string; items: BookmarkItem[] }[] = [];
      const standalone: BookmarkItem[] = [];
      const walk = (dl: Element, folderName: string | null) => {
        let pending: string | null = folderName;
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
      const { api } = await import("../api");
      const count = await api.browserBookmarkImport(folders, standalone).catch(() => 0);
      reload();
      if (count > 0) console.log(`导入完成：${count} 条`);
    } catch (error) {
      console.error("导入失败", error);
    }
  };

  // ---- 导出（Rust 拼 Netscape HTML，浏览器下载） ----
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

  const folders = [...(store.folders || [])].sort((a, b) => a.order - b.order);
  const rootItems = (store.items || []).filter((item) => !item.folder_id);

  const pop = menu
    ? (() => {
        const style: React.CSSProperties = {
          position: "fixed",
          left: Math.min(menu.x, window.innerWidth - 280),
          top: menu.y,
          zIndex: 90,
          minWidth: 240,
          maxWidth: 360,
          maxHeight: "55vh",
          overflowY: "auto",
          padding: 5,
          borderRadius: 10,
          border: "1px solid var(--border, #2c2c34)",
          background: "var(--bg-elev, #1c1c22)",
          boxShadow: "0 12px 32px rgba(0,0,0,.55)",
          fontSize: 12,
        };
        if (menu.kind === "item") {
          return (
            <div className="tbb-pop" style={style} onClick={(e) => e.stopPropagation()}>
              <MenuAct label="打开" onClick={() => { setMenu(null); open(menu.item); }} />
              <MenuAct label="编辑…" onClick={() => { setMenu(null); setEdit(menu.item); }} />
              <MenuAct
                label="删除"
                onClick={() => {
                  setMenu(null);
                  void removeBookmarkById(menu.item.id).then(reload);
                }}
              />
            </div>
          );
        }
        if (menu.kind === "folder") {
          const items = (store.items || []).filter((it) => it.folder_id === menu.folder.id);
          return (
            <div className="tbb-pop" style={style} onClick={(e) => e.stopPropagation()}>
              <div style={{ padding: "5px 9px", color: "var(--text-dim,#9a9aa4)", fontSize: 11 }}>
                📁 {menu.folder.name}
              </div>
              {items.length === 0 ? (
                <div style={{ padding: 12, color: "var(--text-dim,#9a9aa4)", textAlign: "center" }}>
                  这个文件夹还没有收藏
                </div>
              ) : (
                items.map((item) => (
                  <div
                    key={item.id}
                    style={{ display: "flex", alignItems: "center", gap: 7, padding: "6px 9px", borderRadius: 6, cursor: "pointer", whiteSpace: "nowrap" }}
                    onClick={() => { setMenu(null); open(item); }}
                  >
                    <img src={bookmarkIcon(item.icon, item.url)} alt="" style={{ width: 15, height: 15, borderRadius: 3, flex: "0 0 auto" }} />
                    <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}>{item.title || item.url}</span>
                  </div>
                ))
              )}
            </div>
          );
        }
        return (
          <div className="tbb-pop" style={style} onClick={(e) => e.stopPropagation()}>
            <MenuAct
              label="新建文件夹…"
              onClick={() => {
                setMenu(null);
                void (async () => {
                  const { api } = await import("../api");
                  const name = window.prompt("文件夹名称：");
                  if (name && name.trim()) {
                    await api.browserBookmarkAddFolder(name.trim()).catch(() => {});
                    reload();
                  }
                })();
              }}
            />
            <MenuAct label="管理收藏…" onClick={() => { setMenu(null); setManager(true); }} />
            <MenuAct label="导入收藏（Edge 导出的 HTML）…" onClick={() => { setMenu(null); pickImport(); }} />
            <MenuAct label="导出收藏（Edge 兼容 HTML）" onClick={() => { setMenu(null); exportHtml(); }} />
          </div>
        );
      })()
    : null;

  // ---- 收藏管理面板（Edge 图5）：全列表分组管理 / 搜索 / 清理重复 / 导入导出 ----
  const managerPanel = manager
    ? (() => {
        const groups: { key: string; name: string; items: BookmarkItem[] }[] = [
          { key: "", name: "收藏夹栏（根）", items: [] },
          ...folders.map((f) => ({ key: f.id, name: f.name, items: [] })),
        ];
        const query = managerQuery.trim().toLowerCase();
        for (const item of store.items || []) {
          const group = groups.find((g) => g.key === (item.folder_id || ""));
          if (!group) continue;
          if (
            query &&
            !item.title.toLowerCase().includes(query) &&
            !item.url.toLowerCase().includes(query)
          ) {
            continue;
          }
          group.items.push(item);
        }
        // 按 URL 找重复（同 URL 只留最新一条）
        const dupIds = new Set<string>();
        const seen = new Map<string, string>();
        for (const item of [...(store.items || [])].sort((a, b) => b.ts - a.ts)) {
          if (seen.has(item.url)) dupIds.add(item.id);
          else seen.set(item.url, item.id);
        }
        const rowStyle: React.CSSProperties = {
          display: "flex", alignItems: "center", gap: 8,
          padding: "6px 10px", borderRadius: 7, cursor: "default",
        };
        const actBtn: React.CSSProperties = {
          flex: "0 0 auto", width: 24, height: 24, borderRadius: 6,
          border: "1px solid var(--border, #2c2c34)", background: "transparent",
          color: "var(--text-dim, #9a9aa4)", cursor: "pointer", fontSize: 12,
        };
        return (
          <div
            style={{ position: "fixed", inset: 0, zIndex: 96, background: "rgba(0,0,0,.55)" }}
            onMouseDown={(e) => { if (e.target === e.currentTarget) setManager(false); }}
          >
            <div
              style={{
                position: "absolute", left: "50%", top: "50%", transform: "translate(-50%,-50%)",
                width: "min(720px, 92vw)", maxHeight: "84vh", display: "flex", flexDirection: "column",
                borderRadius: 14, border: "1px solid var(--border, #2c2c34)",
                background: "var(--bg-elev, #1c1c22)", boxShadow: "0 24px 60px rgba(0,0,0,.65)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 16px 8px" }}>
                <strong style={{ fontSize: 14, color: "var(--text,#e8e8ee)" }}>管理收藏</strong>
                <span style={{ color: "var(--text-dim,#9a9aa4)", fontSize: 11.5 }}>
                  共 {(store.items || []).length} 条 · {folders.length} 个文件夹
                </span>
                <input
                  value={managerQuery}
                  onChange={(e) => setManagerQuery(e.target.value)}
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
                <button type="button" onClick={() => setManager(false)} style={{ ...actBtn, width: 28 }} title="关闭">
                  ✕
                </button>
              </div>
              <div style={{ flex: 1, overflowY: "auto", padding: "4px 12px 14px" }}>
                {groups.map((group) => (
                  <div key={group.key || "__root"}>
                    <div style={{ margin: "12px 0 4px", color: "var(--text-dim,#9a9aa4)", fontSize: 11.5, fontWeight: 600 }}>
                      📁 {group.name} · {group.items.length} 条
                    </div>
                    {group.items.length === 0 ? (
                      <div style={{ padding: "4px 10px", color: "var(--text-dim,#9a9aa4)", fontSize: 11.5 }}>（空）</div>
                    ) : (
                      group.items.map((item) => (
                        <div key={item.id} style={{ ...rowStyle, background: dupIds.has(item.id) ? "rgba(255,107,107,.08)" : "transparent" }}>
                          <img src={bookmarkIcon(item.icon, item.url)} alt="" style={{ width: 16, height: 16, borderRadius: 3, flex: "0 0 auto" }} />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ color: "var(--text,#e8e8ee)", fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {item.title || item.url}
                            </div>
                            <div style={{ color: "var(--text-dim,#9a9aa4)", fontSize: 10.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {item.url}
                            </div>
                          </div>
                          <button type="button" style={actBtn} title="打开" onClick={() => { setManager(false); open(item); }}>↗</button>
                          <button type="button" style={actBtn} title="编辑" onClick={() => { setEdit(item); }}>✎</button>
                          <button type="button" style={actBtn} title="删除" onClick={() => { void removeBookmarkById(item.id).then(reload); }}>🗑</button>
                        </div>
                      ))
                    )}
                  </div>
                ))}
                {(store.items || []).length === 0 && (
                  <div style={{ padding: 24, color: "var(--text-dim,#9a9aa4)", textAlign: "center" }}>
                    还没有任何收藏
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()
    : null;

  const editPanel = edit
    ? (() => {
        const save = () => {
          void (async () => {
            const { api } = await import("../api");
            const name = (document.getElementById("tbb-edit-name") as HTMLInputElement)?.value.trim() || "";
            const url = (document.getElementById("tbb-edit-url") as HTMLInputElement)?.value.trim() || "";
            const folderId = (document.getElementById("tbb-edit-folder") as HTMLSelectElement)?.value || null;
            if (name && url) {
              await api.browserBookmarkUpdate(edit.id, name, url, folderId).catch(() => {});
              reload();
            }
            setEdit(null);
          })();
        };
        return (
          <div
            style={{ position: "fixed", inset: 0, zIndex: 100, background: "rgba(0,0,0,.45)" }}
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setEdit(null);
            }}
          >
            <div
              style={{
                position: "absolute", left: "50%", top: "42%", transform: "translate(-50%,-50%)",
                width: 340, padding: 16, borderRadius: 12,
                border: "1px solid var(--border, #2c2c34)",
                background: "var(--bg-elev, #1c1c22)", boxShadow: "0 18px 44px rgba(0,0,0,.6)",
              }}
            >
              <h3 style={{ margin: "0 0 12px", fontSize: 13.5, color: "var(--text,#e8e8ee)" }}>编辑收藏</h3>
              <label style={{ display: "block", margin: "10px 0 4px", color: "var(--text-dim,#9a9aa4)", fontSize: 11 }}>名称</label>
              <input id="tbb-edit-name" defaultValue={edit.title} style={editInput} />
              <label style={{ display: "block", margin: "10px 0 4px", color: "var(--text-dim,#9a9aa4)", fontSize: 11 }}>URL</label>
              <input id="tbb-edit-url" defaultValue={edit.url} spellCheck={false} style={editInput} />
              <label style={{ display: "block", margin: "10px 0 4px", color: "var(--text-dim,#9a9aa4)", fontSize: 11 }}>文件夹</label>
              <select id="tbb-edit-folder" defaultValue={edit.folder_id || ""} style={editInput}>
                <option value="">收藏夹栏（根）</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>{f.name}</option>
                ))}
              </select>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 14 }}>
                <button type="button" onClick={() => setEdit(null)} style={editBtn}>取消</button>
                <button type="button" onClick={save} style={{ ...editBtn, background: "var(--accent,#7c93ff)", borderColor: "var(--accent,#7c93ff)", color: "#fff" }}>
                  保存
                </button>
              </div>
            </div>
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
          title={`${folder.name}（点击展开）`}
          onClick={(event) => {
            event.stopPropagation();
            const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
            setMenu({ kind: "folder", folder, x: rect.left, y: rect.bottom + 4 });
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
          收藏夹还是空的——浏览网页时点 ☆ 收藏，或右键这里导入 Edge 收藏
        </span>
      )}
      {pop}
      {editPanel}
      {managerPanel}
    </div>
  );
}

function MenuAct({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <div
      style={{ padding: "6px 9px", borderRadius: 6, cursor: "pointer", color: "var(--text,#e8e8ee)", whiteSpace: "nowrap" }}
      onMouseDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      }}
    >
      {label}
    </div>
  );
}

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

const editBtn: React.CSSProperties = {
  height: 28,
  padding: "0 14px",
  borderRadius: 7,
  border: "1px solid var(--border, #2c2c34)",
  background: "var(--bg-raised, #1d2027)",
  color: "var(--text, #e8e8ee)",
  cursor: "pointer",
};
