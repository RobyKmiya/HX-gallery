import { cardWheel, chooseFolder } from "./CardWheel";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { dragRegionProps } from "../window-drag";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { api } from "../api";
import type { LooseImage, LooseImageCollection } from "../types";
import {
  CloseIcon,
  FolderIcon,
  PlusIcon,
  RefreshIcon,
  StarIcon,
  TrashIcon,
} from "./Icons";
import ContextMenu, { SEP } from "./ContextMenu";
import LooseViewer, { imageName } from "./LooseViewer";
import { dragLooseCard } from "../card-drag";
import { formatBytes } from "../format";
import "../design/loose.css";

interface LoosePanelProps {
  /** 弹层形态的关闭回调；整页形态（variant="page"）不需要传。 */
  onClose?: () => void;
  onNotify: (message: string, kind?: "info" | "success" | "error") => void;
  /**
   * modal = 盖在画廊上的弹层（旧形态，保留兼容）；
   * page = 作为主导航的主内容区整页渲染（侧栏「散图收藏夹」点进来就是这个）。
   */
  variant?: "modal" | "page";
  /** 1.6.16：主页「图集」点开某个文件夹时直接定位过去。 */
  initialCollectionId?: number | null;
}

const sorts = { added: "添加时间", name: "文件名", rating: "评分", size: "文件大小", favorite: "收藏优先", source: "来源", manual: "手动顺序" };
type Sort = keyof typeof sorts;
const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

/**
 * 散图收藏夹面板。
 *
 * 区 = 磁盘上的一个真实文件夹；记录只引用路径/画廊源页，不迁移文件。
 * 两种记录：file（复制粘贴进文件夹，扫进入库）、archive_page（从画廊收藏的源页）。
 */
export default function LoosePanel({
  onClose,
  onNotify,
  variant = "modal",
  initialCollectionId,
}: LoosePanelProps) {
  const isPage = variant === "page";
  const [collections, setCollections] = useState<LooseImageCollection[]>([]);
  const [activeId, setActiveId] = useState<number | null>(initialCollectionId ?? null);
  const [records, setImages] = useState<LooseImage[]>([]);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [createDraft, setCreateDraft] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState<number | null>(null);
  const [viewId, setViewId] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [favorites, setFavorites] = useState(false);
  const [sort, setSort] = useState<Sort>("added");
  const [reverse, setReverse] = useState(false);
  const [order, setOrder] = useState<number[]>([]);
  const [size, setSize] = useState(() => {
    try { const n = Number(localStorage.getItem("hx.loose.size")); return n >= 128 && n <= 320 ? n : 186; }
    catch { return 186; }
  });
  const imageSeq = useRef(0);
  const listSeq = useRef(0);
  const writes = useRef(new Set<string>());
  const stopDrag = useRef<(() => void) | undefined>(undefined);
  const ignoreUntil = useRef(0);
  const panel = useRef<HTMLDivElement>(null);
  const activeIdRef = useRef(activeId);
  const active = collections.find(c => c.id === activeId) ?? null;
  const storageKey = active ? `hx.loose.v1:${active.folder}:${active.id}` : "";
  useEffect(() => {
    if (!storageKey) return;
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || "{}") ?? {};
      setOrder(Array.isArray(saved.order) ? saved.order.filter(Number.isSafeInteger) : []);
      setSort(Object.hasOwnProperty.call(sorts, saved.sort) ? saved.sort : "added");
      setReverse(saved.reverse === true);
    } catch { setOrder([]); setSort("added"); setReverse(false); }
  }, [storageKey]);
  function changeSort(by: Sort, reversed = false, ids = order) {
    setSort(by); setReverse(reversed); setOrder(ids);
    try { localStorage.setItem(storageKey, JSON.stringify({ sort: by, reverse: reversed, order: ids })); }
    catch { onNotify("本次顺序已调整，本机未能保存", "info"); }
  }
  const sorted = useMemo(() => {
    const rank = new Map(order.map((id, i) => [id, i]));
    const compare = (a: LooseImage, b: LooseImage) => {
      switch (sort) {
        case "rating": return b.rating - a.rating;
        case "favorite": return Number(b.favorite) - Number(a.favorite);
        case "name": return collator.compare(imageName(a), imageName(b));
        case "size": return (b.fileSize ?? -1) - (a.fileSize ?? -1);
        case "source": return a.kind.localeCompare(b.kind) || collator.compare(a.archiveTitle ?? "", b.archiveTitle ?? "");
        case "manual": return (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity);
        default: return b.addedAt - a.addedAt;
      }
    };
    return [...records].sort((a,b) => (compare(a,b) || b.addedAt - a.addedAt || b.id - a.id) * (reverse ? -1 : 1));
  }, [records, order, sort, reverse]);
  const images = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    return sorted.filter(i => (!favorites || i.favorite) && (!q || imageName(i).toLocaleLowerCase().includes(q)));
  }, [sorted, favorites, query]);
  const viewIndex = images.findIndex(item => item.id === viewId);
  const viewing = images[viewIndex];
  useEffect(() => { if (!viewing) setViewId(null); }, [viewing]);
  useEffect(() => () => { stopDrag.current?.(); imageSeq.current++; listSeq.current++; }, []);
  const [dropping, setDropping] = useState(false);
  const [importing, setImporting] = useState(false);
  /**
   * 1.6.25：散图面板右键（面板本体以前零右键，右键落到外壳菜单）。
   * 缩略图上右键 → 收藏 / 评分 / 定位文件 / 移除记录，不用再挪到角上的 ×。
   */
  const [imageMenu, setImageMenu] = useState<{
    image: LooseImage;
    index: number;
    x: number;
    y: number;
  } | null>(null);

  const loadCollections = useCallback(async () => {
    const seq = ++listSeq.current;
    const list = await api.looseListCollections();
    if (seq === listSeq.current) setCollections(list);
    return list;
  }, []);

  const loadImages = useCallback(async (collectionId: number) => {
    if (activeIdRef.current !== collectionId) return;
    const seq = ++imageSeq.current;
    const list = await api.looseListImages(collectionId);
    if (seq === imageSeq.current && collectionId === activeIdRef.current) setImages(list);
  }, []);

  const selectCollection = useCallback(
    async (id: number) => {
      if (activeIdRef.current !== id) {
        setImages([]); setQuery(""); setFavorites(false); setViewId(null); setImageMenu(null);
      }
      activeIdRef.current = id;
      setActiveId(id);
      setLoading(true);
      try {
        await loadImages(id);
      } catch (error) {
        onNotify(`读取散图失败：${String(error)}`, "error");
      } finally {
        if (activeIdRef.current === id) setLoading(false);
      }
    },
    [loadImages, onNotify],
  );

  const refreshAll = useCallback(async () => {
    const list = await loadCollections();
    const target = list.find((collection) => collection.id === activeId) ?? list[0];
    if (target) {
      await selectCollection(target.id);
    } else {
      setActiveId(null);
      setImages([]);
    }
  }, [activeId, loadCollections, loadImages, selectCollection]);

  useEffect(() => {
    let live = true;
    void loadCollections().then(async list => {
      if (!live) return;
      const target = list.find(c => c.id === initialCollectionId) ?? list[0];
      if (target) await selectCollection(target.id);
      else setLoading(false);
    }).catch(error => {
      if (live) { setLoading(false); onNotify(`读取散图区失败：${String(error)}`, "error"); }
    });
    return () => { live = false; };
  }, [initialCollectionId, loadCollections, selectCollection, onNotify]);

  async function createCollection() {
    const name = createDraft.trim();
    if (!name) {
      onNotify("先给散图区起个名字", "error");
      return;
    }
    if (createBusy) return;
    setCreateBusy(true);
    try {
      const created = await api.looseCreateCollection(name);
      setCreateDraft("");
      onNotify(
        `已创建「${created.name}」——把图片丢进文件夹后点「重新扫描」`,
        "success",
      );
      await loadCollections();
      await selectCollection(created.id);
    } catch (error) {
      onNotify(`创建失败：${String(error)}`, "error");
    } finally {
      setCreateBusy(false);
    }
  }

  async function scan() {
    if (!activeId || scanning) return;
    setScanning(true);
    try {
      const [added, missing, total] = await api.looseScanCollection(activeId);
      await loadImages(activeId);
      await loadCollections();
      onNotify(
        `扫描完成：新增 ${added}，缺失 ${missing}，现有 ${total} 张`,
        added > 0 ? "success" : "info",
      );
    } catch (error) {
      onNotify(`扫描失败：${String(error)}`, "error");
    } finally {
      setScanning(false);
    }
  }

  async function openFolder() {
    const active = collections.find((collection) => collection.id === activeId);
    if (!active) {
      onNotify("先选择一个散图区", "error");
      return;
    }
    try {
      await api.looseOpenFolder(active.folder);
    } catch (error) {
      onNotify(`打开文件夹失败：${String(error)}`, "error");
    }
  }

  async function removeCollection(collection: LooseImageCollection) {
    if (confirmingDelete !== collection.id) {
      setConfirmingDelete(collection.id);
      window.setTimeout(
        () => setConfirmingDelete((current) => (current === collection.id ? null : current)),
        3200,
      );
      return;
    }
    setConfirmingDelete(null);
    try {
      await api.looseDeleteCollection(collection.id);
      onNotify(
        `已删除「${collection.name}」的记录——磁盘文件夹与图片原样保留`,
        "success",
      );
      const rest = await loadCollections();
      if (activeIdRef.current !== collection.id) return;
      if (rest.length) await selectCollection(rest[0].id);
      else { activeIdRef.current = null; setActiveId(null); setImages([]); }
    } catch (error) {
      onNotify(`删除失败：${String(error)}`, "error");
    }
  }

  async function removeImage(image: LooseImage) {
    try {
      // 只移除记录，不动磁盘文件（文件可能是管理员自己放的）
      await api.looseChangeTrash(image.id, "trash");
      window.dispatchEvent(new Event("huaxia:trash-changed"));
      setImages((previous) => previous.filter((item) => item.id !== image.id));
      setCollections(prev => prev.map(c => c.id === image.collectionId ? { ...c, count: Math.max(0,c.count - 1), favorites: Math.max(0,c.favorites - Number(image.favorite)) } : c));
      onNotify("已移入回收站，可恢复 · 原图未动", "success");
    } catch (error) {
      onNotify(`移除失败：${String(error)}`, "error");
    }
  }

  async function updateImage(image: LooseImage, field: "favorite" | "rating", next: boolean | number) {
    const key = `${image.id}-${field}`;
    if (writes.current.has(key)) return;
    writes.current.add(key);
    try {
      if (field === "favorite") await api.looseSetFavorite(image.id, Boolean(next));
      else await api.looseSetRating(image.id, Number(next));
      setImages(prev => prev.map(i => i.id === image.id ? { ...i, [field]: next } : i));
      if (field === "favorite") {
        setCollections(prev => prev.map(c => c.id === image.collectionId ? { ...c, favorites: Math.max(0, c.favorites + (next ? 1 : -1)) } : c));
        if (favorites && !next && viewId === image.id) setViewId(images[viewIndex + 1]?.id ?? images[viewIndex - 1]?.id ?? null);
      }
    } catch (error) { onNotify(`保存失败：${String(error)}`, "error"); }
    finally { writes.current.delete(key); }
  }
  const setFavorite = (image: LooseImage) => updateImage(image, "favorite", !image.favorite);
  const setRating = (image: LooseImage, rating: number) => updateImage(image, "rating", Math.min(100, Math.max(0, rating)));

  async function drop(image: LooseImage, kind: string, id: number, after: boolean) {
    if (kind === "trash") { await removeImage(image); return; }
    if (kind === "favorite") { if (!image.favorite) await setFavorite(image); return; }
    if (kind === "order") {
      const ids = sorted.map(i => i.id).filter(n => n !== image.id);
      const at = ids.indexOf(id);
      if (at < 0) return;
      ids.splice(at + Number(after), 0, image.id);
      changeSort("manual", false, ids);
      return;
    }
    const target = collections.find(c => c.id === id);
    if (kind !== "copy" || !target || id === activeId || importing) return;
    setImporting(true);
    try {
      if (image.kind === "archive_page" && image.archiveId != null && image.pageIndex != null) {
        await api.looseCollectPage(id, image.archiveId, image.pageIndex);
      } else if (image.path && !image.missing) {
        const [added] = await api.looseImportFiles(id, [image.path]);
        if (!added) throw new Error("没有导入新图片，请检查文件");
      } else throw new Error("原图不可用");
      await loadCollections();
      onNotify(`已加入「${target.name}」，原图仍保留`, "success");
    } catch (error) { onNotify(`加入失败：${String(error)}`, "error"); }
    finally { setImporting(false); }
  }

  useEffect(() => {
    if (!isPage) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (disposed || !panel.current?.checkVisibility({ visibilityProperty: true }) || viewing || importing) return;
        const payload = event.payload;
        if (payload.type === "enter") {
          setDropping(true);
          return;
        }
        if (payload.type === "leave") {
          setDropping(false);
          return;
        }
        if (payload.type !== "drop") return;
        setDropping(false);

        const target = activeIdRef.current;
        const paths = payload.paths.filter((path) =>
          /\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(path),
        );
        if (!target) {
          onNotify("先在左侧选一个散图区，再往里拖图片", "error");
          return;
        }
        if (paths.length === 0) {
          onNotify("只支持拖入图片文件（jpg / png / webp / gif / avif / bmp）", "error");
          return;
        }
        void (async () => {
          setImporting(true);
          try {
            const [added, missing, total] = await api.looseImportFiles(target, paths);
            await loadImages(target);
            await loadCollections();
            onNotify(
              `已导入 ${paths.length} 个文件：新增 ${added}，缺失 ${missing}，现有 ${total} 张`,
              "success",
            );
          } catch (error) {
            onNotify(`导入失败：${String(error)}`, "error");
          } finally {
            setImporting(false);
          }
        })();
      })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [isPage, loadCollections, loadImages, onNotify, viewing, importing]);

  const inner = (
    <div
      ref={panel}
      className={isPage ? "loose-page" : "queue-panel loose-panel"}
      role={isPage ? undefined : "dialog"}
      aria-modal={isPage ? undefined : true}
      aria-label="散图收藏夹"
      onClick={isPage ? undefined : (event) => event.stopPropagation()}
    >
        <header className="queue-panel-head" {...dragRegionProps()}>
          <div>
            <p className="eyebrow">图像库 · {records.length} 张</p>
            <h2>散图收藏夹</h2>
          </div>
          <div className="queue-panel-head-actions">
            <button
              type="button"
              className="icon-button"
              onClick={() => void refreshAll().catch(e => onNotify(String(e), "error"))}
              aria-label="刷新"
              title="刷新"
            >
              <RefreshIcon width={16} height={16} />
            </button>
            {onClose && (
              <button type="button" className="icon-button" onClick={onClose} aria-label="关闭">
                <CloseIcon width={16} height={16} />
              </button>
            )}
          </div>
        </header>

        <div className={isPage ? "loose-page-body" : "queue-panel-body"}>
          <section className="queue-generate">
            <details className="hx-create" open={!collections.length || undefined}>
              <summary>＋ 新建散图区</summary>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  value={createDraft}
                  onChange={(event) => setCreateDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void createCollection();
                  }}
                  placeholder="区名…"
                  aria-label="散图区名字"
                  style={{
                    width: 150,
                    padding: "7px 10px",
                    borderRadius: 6,
                    border: "1px solid var(--border-strong)",
                    background: "var(--panel-raised)",
                    color: "var(--text)",
                  }}
                />
                <button
                  type="button"
                  className="btn btn-quiet btn-compact"
                  onClick={() => void createCollection()}
                  disabled={createBusy || !createDraft.trim()}
                >
                  <PlusIcon width={14} height={14} />
                  {createBusy ? "创建中…" : "新建"}
                </button>
              </div>
            </details>
            <div className="queue-generate-row hx-folders" style={{ flexWrap: "wrap", gap: 6 }}>
              {(collections.length > 0
                ? collections
                : []
              ).map((collection) => (
                <button
                  key={collection.id}
                  data-loose-drop={collection.id !== activeId && !importing ? "copy" : undefined}
                  data-id={collection.id}
                  data-hint={`松开加入「${collection.name}」 · 保留原图`}
                  type="button"
                  className={`queue-tag-pick${collection.id === activeId ? " is-active" : ""}`}
                  onClick={() => void selectCollection(collection.id)}
                  title={`${collection.folder}（${collection.count} 张 / 收藏 ${collection.favorites}）`}
                >
                  {collection.name}
                  <span className="queue-tag-count">{collection.count}</span>
                </button>
              ))}
              {collections.length === 0 && !loading && (
                <span className="queue-hint">还没有散图区——上面建一个</span>
              )}
            </div>
            {active && (
              <div className="queue-generate-row" style={{ flexWrap: "wrap", gap: 6 }}>
                <button
                  type="button"
                  className="btn btn-quiet btn-compact"
                  onClick={() => void scan()}
                  disabled={scanning}
                  title="登记文件夹里新增的图片，检测缺失"
                >
                  <RefreshIcon width={14} height={14} />
                  {scanning ? "扫描中…" : "重新扫描"}
                </button>
                <button
                  type="button"
                  className="btn btn-quiet btn-compact"
                  onClick={() => void openFolder()}
                  title="在资源管理器打开这个区的文件夹（复制粘贴图片用）"
                >
                  <FolderIcon width={14} height={14} />
                  打开文件夹
                </button>
                <button
                  type="button"
                  className={`btn btn-compact${
                    confirmingDelete === active.id ? " btn-danger" : " btn-quiet"
                  }`}
                  onClick={() => void removeCollection(active)}
                  title="只删除记录；磁盘文件夹与图片原样保留"
                >
                  <TrashIcon width={14} height={14} />
                  {confirmingDelete === active.id ? "确认删除" : "删除此区"}
                </button>
                <span className="queue-hint hx-folder-path" title={active.folder}>
                  {active.folder}
                  {importing ? " · 导入中…" : ""}
                </span>
              </div>
            )}
          </section>

          {active && <div className="hx-loose-tools">
            <input aria-label="搜索散图" placeholder="搜索文件名或画集" value={query} onChange={e => setQuery(e.target.value)} />
            <button data-loose-drop="favorite" data-hint="松开收藏这张图" aria-pressed={favorites} onClick={() => setFavorites(v => !v)}>{favorites ? "♥" : "♡"} 只看收藏 · {active.favorites}</button>
            <select aria-label="散图排序" value={sort} onChange={e => changeSort(e.target.value as Sort)}>
              {Object.entries(sorts).map(([key,label]) => <option value={key} key={key}>{label}</option>)}
            </select>
            <button aria-label="反转排序" title="反转排序" onClick={() => changeSort(sort, !reverse)}>{reverse ? "↑" : "↓"}</button>
            <input type="range" title="卡片大小" aria-label="卡片大小" min="128" max="320" step="2" value={size} onChange={e => { setSize(+e.target.value); try { localStorage.setItem("hx.loose.size", e.target.value); } catch { /* 仍在本次会话生效 */ } }} />
            <span>{images.length} 张</span>
          </div>}
          <section className="loose-grid-wrap">
            {loading && <p className="queue-hint">读取中…</p>}
            {!loading && images.length === 0 && records.length > 0 && <button className="btn btn-quiet" onClick={() => {setQuery("");setFavorites(false);}}>没有匹配的散图 · 清空筛选</button>}
            {!loading && records.length === 0 && (
              <p className="queue-hint">
                这个区还是空的——点「打开文件夹」把图片复制进去，回来「重新扫描」。
                从画廊收藏的页也会出现在这里。
              </p>
            )}
            {images.length > 0 && (
              <div className="loose-grid hx-cards" style={{ gridTemplateColumns: `repeat(auto-fill,minmax(min(100%,${size}px),1fr))` }}>
                {images.map((image, index) => (
                  <div
                    className="loose-card hx-loose-card"
                    data-loose-drop="order" data-id={image.id} data-name={imageName(image)}
                    onPointerDown={e => {
                      if (e.button === 2) return cardWheel(e, {
                        heart: () => setFavorite(image),
                        collect: () => chooseFolder(collections.filter(c => c.id !== activeId), id => drop(image, "copy", id, false), onNotify),
                        open: () => setViewId(image.id),
                        extra: () => setRating(image, image.rating === 100 ? 0 : 100),
                        trash: () => removeImage(image),
                      }, { heart: image.favorite ? "取消心仪" : "心仪", open: "看大图", extra: image.rating === 100 ? "清除评分" : "评满分" }, onNotify);
                      if (!(e.target as HTMLElement).closest(".loose-thumb")) return;
                      stopDrag.current?.();
                      stopDrag.current = dragLooseCard(e, image.id, (kind, id, after) => void drop(image, kind, id, after), () => { ignoreUntil.current = performance.now() + 300; });
                    }}
                    key={image.id}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      setImageMenu({
                        image,
                        index,
                        x: event.clientX,
                        y: event.clientY,
                      });
                    }}
                  >
                    <button
                      type="button"
                      className="loose-thumb"
                      aria-label={`查看 ${imageName(image)}`}
                      onClick={() => { if (performance.now() >= ignoreUntil.current) setViewId(image.id); }}
                      title={image.path ?? `源自画集 P${(image.pageIndex ?? 0) + 1}`}
                    >
                      {image.missing ? (
                        <span className="loose-missing">文件缺失</span>
                      ) : (
                        <img
                          src={api.looseImageUrl("thumb", image.id)}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          draggable={false}
                        />
                      )}
                      {image.kind === "archive_page" && (
                        <span className="loose-src-badge">
                          源自：{image.archiveTitle ?? "画集"}
                        </span>
                      )}

                      {image.rating > 0 && (
                        <span className="loose-rating">
                          <StarIcon width={10} height={10} />
                          {image.rating}
                        </span>
                      )}
                    </button>
                    <div className="hx-card-caption"><div><strong title={imageName(image)}>{imageName(image)}</strong>
                      <small>{image.fileSize != null ? formatBytes(image.fileSize) : "画集源页"}</small></div>
                      <button className="hx-fav" aria-pressed={image.favorite} title={image.favorite ? "取消收藏" : "收藏这张"} onClick={() => void setFavorite(image)}>{image.favorite ? "♥" : "♡"}</button>
                    </div>
                    <button
                      type="button"
                      className="loose-remove"
                      title="移入回收站（保留原图）"
                      aria-label="移入回收站"
                      onClick={() => void removeImage(image)}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        {imageMenu && (
          <ContextMenu
            x={imageMenu.x}
            y={imageMenu.y}
            width={208}
            onClose={() => setImageMenu(null)}
            entries={[
              {
                label:
                  imageMenu.image.kind === "archive_page"
                    ? `源自 ${imageMenu.image.archiveTitle ?? "画集"} · P${(imageMenu.image.pageIndex ?? 0) + 1}`
                    : (imageMenu.image.path?.split(/[\\/]/).pop() ?? "散图"),
                heading: true,
              },
              {
                label: "打开大图",
                onClick: () => setViewId(imageMenu.image.id),
              },
              {
                label: imageMenu.image.favorite ? "取消收藏" : "收藏这张",
                checked: imageMenu.image.favorite,
                onClick: () => void setFavorite(imageMenu.image),
              },
              {
                label: "评分",
                custom: (
                  <div className="ctx-rating">
                    <span className="ctx-rating-label">评分</span>
                    <div className="ctx-rating-stars">
                      {[20, 40, 60, 80, 100].map((score) => (
                        <button
                          key={score}
                          type="button"
                          className={`ctx-star${imageMenu.image.rating >= score ? " is-on" : ""}`}
                          title={`评分 ${score}`}
                          onClick={() => {
                            void setRating(imageMenu.image, score);
                            setImageMenu(null);
                          }}
                        >
                          ★
                        </button>
                      ))}
                      <button
                        type="button"
                        className="ctx-star is-clear"
                        title="清除评分"
                        onClick={() => {
                          void setRating(imageMenu.image, 0);
                          setImageMenu(null);
                        }}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                ),
              },
              SEP,
              {
                label: "在资源管理器中显示",
                disabled: !imageMenu.image.path,
                onClick: () => {
                  const filePath = imageMenu.image.path;
                  if (!filePath) return;
                  void api
                    .revealInExplorer(filePath)
                    .catch((error) => onNotify(`定位失败：${String(error)}`, "error"));
                },
              },
              SEP,
              {
                label: "移入回收站",
                hint: "不动磁盘文件",
                danger: true,
                onClick: () => void removeImage(imageMenu.image),
              },
            ]}
          />
        )}

        {viewing && <LooseViewer images={images} index={viewIndex} onGo={setViewId}
          onClose={() => setViewId(null)} onFavorite={setFavorite} onRating={setRating} />}
        {isPage && dropping && (
          <div className="loose-drop" aria-hidden="true">
            <strong>松开即导入到「{active?.name ?? "当前散图区"}」</strong>
            <span>会复制进该区的文件夹并登记；原文件留在原处不动</span>
          </div>
        )}
    </div>
  );

  // 整页形态直接铺进主内容区；弹层形态再套一层遮罩（旧入口兼容）。
  if (isPage) return inner;
  return (
    <div className="modal-backdrop" role="presentation" onClick={() => onClose?.()}>
      {inner}
    </div>
  );
}
