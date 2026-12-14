import { useCallback, useEffect, useRef, useState } from "react";
import { api, assetUrl } from "../api";
import { useLibraryActions } from "../libraryActions";
import { formatBytes, formatDateTime } from "../format";
import { imageName } from "./LooseViewer";
import type { Collection, Tag, TrashedArchive, LooseImage } from "../types";
import { CheckIcon, CloseIcon, LogoIcon, TrashIcon } from "./Icons";
import ContextMenu, { SEP } from "./ContextMenu";

type TrashTab = "archives" | "collections" | "tags" | "loose";

interface TrashCenterProps {
  onClose: () => void;
  onChanged?: () => Promise<void>;
  onNotify?: (message: string, kind?: "info" | "success" | "error") => void;
  /** 嵌入标签：不画全屏遮罩、不显示自带关闭按钮。 */
  embedded?: boolean;
  /** 始终挂载的面板：非激活时忽略键盘事件。 */
  active?: boolean;
}

const TAB_LABELS: Record<TrashTab, string> = {
  archives: "画集",
  collections: "收藏夹",
  tags: "标签",
  loose: "散图",
};

export default function TrashCenter({
  onClose,
  onChanged: onChangedProp,
  onNotify: onNotifyProp,
  embedded = false,
  active = true,
}: TrashCenterProps) {
  const actions = useLibraryActions();
  const onNotify = onNotifyProp ?? actions.notify;
  const onChanged = onChangedProp ?? actions.refresh;
  const [tab, setTab] = useState<TrashTab>("archives");
  const [loose, setLoose] = useState<LooseImage[]>([]);
  const [archives, setArchives] = useState<TrashedArchive[]>([]);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [pendingPurgeKey, setPendingPurgeKey] = useState<string | null>(null);

  const [rowMenu, setRowMenu] = useState<{
    x: number;
    y: number;
    title: string;
    kind: TrashTab;
    restore: () => void;
    id: number;
  } | null>(null);
  type Target = { kind: TrashTab; id: number };
  const [plan, setPlan] = useState<{ title: string; targets: Target[] } | null>(null);
  const [progress, setProgress] = useState(0);
  const running = useRef(false);
  const loadSeq = useRef(0);
  const closeRowMenu = useCallback(() => setRowMenu(null), []);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [archiveItems, collectionItems, tagItems, looseItems] = await Promise.all([
        api.listDeletedArchives(),
        api.listDeletedCollections(),
        api.listDeletedTags(),
        api.looseListTrash(),
      ]);
      if (loadSeq.current !== seq) return;
      setArchives(archiveItems);
      setCollections(collectionItems);
      setTags(tagItems);
      setLoose(looseItems);
    } catch (error) {
      onNotify(`回收站加载失败：${String(error)}`, "error");
    } finally {
      if (loadSeq.current === seq) setLoading(false);
    }
  }, [onNotify]);
  async function purgePlan() {
    if (!plan || running.current || busyKey !== null) return;
    running.current = true;
    setBusyKey("batch"); setProgress(0); setPendingPurgeKey(null);
    let failed = 0;
    try {
      for (const [i, item] of plan.targets.entries()) {
        try {
          if (item.kind === "archives") await api.purgeArchive(item.id);
          else if (item.kind === "collections") await api.purgeCollection(item.id);
          else if (item.kind === "loose") await api.looseChangeTrash(item.id, "purge");
          else await api.purgeTag(item.id);
        } catch { failed++; }
        setProgress(i + 1);
      }
      await load();
      try { await onChanged(); } catch { onNotify("清理已结束，画廊刷新失败，请重试刷新", "error"); return; }
      onNotify(`已清理 ${plan.targets.length - failed} 项${failed ? `，${failed} 项失败，请检查剩余记录` : ""}`, failed ? "error" : "success");
    } finally {
      running.current = false; setBusyKey(null); setPlan(null);
    }
  }
  useEffect(() => {
    if (!active) { closeRowMenu(); if (!running.current) setPlan(null); }
  }, [active, closeRowMenu]);

  /**
   * 1.4.16（管理员点名「回收站被删除的文件没有即刻刷新，删除进入回收站的
   * 画廊在点回收站后不会马上显示，而是退出画廊后才能显示」）：
   *
   * 根因是这个面板**常驻挂载**（`<div hidden={activeKind !== "trash"}>`），
   * 上面的 `useEffect` 只在首次挂载时跑一次。之后删了画集再点回收站，
   * 组件没有重新挂载，也就不会重新拉数据——看到的是上次的旧列表。
   *
   * 现在盯住 `active`：每次切到回收站标签就重新拉一次。
   * 另外监听一个全局刷新事件，删除动作完成后立刻广播，面板即使已经打开
   * 也会跟着更新（不用退出再进）。
   */
  useEffect(() => {
    if (!active) return;
    void load();
  }, [active, load]);

  useEffect(() => {
    const refresh = () => {
      if (active) void load();
    };
    window.addEventListener("huaxia:trash-changed", refresh);
    return () => window.removeEventListener("huaxia:trash-changed", refresh);
  }, [active, load]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!active || event.key !== "Escape") return;
      if (plan) { event.preventDefault(); if (!running.current) setPlan(null); return; }
      onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [active, onClose, plan]);

  function confirmPurge(key: string): boolean {
    if (pendingPurgeKey !== key) {
      setPendingPurgeKey(key);
      window.setTimeout(() => {
        setPendingPurgeKey((current) => (current === key ? null : current));
      }, 3200);
      return false;
    }
    setPendingPurgeKey(null);
    return true;
  }

  async function restoreArchive(item: TrashedArchive) {
    if (busyKey !== null) return;
    setBusyKey(`archives-${item.id}`);
    try {
      await api.restoreArchive(item.id);
      await onChanged();
      await load();
      onNotify(
        item.missing
          ? `已恢复「${item.title}」，但文件当前缺失`
          : `已恢复画集「${item.title}」`,
        item.missing ? "info" : "success",
      );
    } catch (error) {
      onNotify(`恢复失败：${String(error)}`, "error");
    } finally {
      setBusyKey(null);
    }
  }

  async function purgeArchive(item: TrashedArchive) {
    if (busyKey !== null) return;
    setBusyKey(`archives-${item.id}`);
    try {
      await api.purgeArchive(item.id);
      await load();
      onNotify(`已从库中彻底移除「${item.title}」`, "success");
    } catch (error) {
      onNotify(`彻底删除失败：${String(error)}`, "error");
    } finally {
      setBusyKey(null);
    }
  }

  async function restoreCollection(collection: Collection) {
    if (busyKey !== null) return;
    setBusyKey(`collections-${collection.id}`);
    try {
      await api.restoreCollection(collection.id);
      await onChanged();
      await load();
      onNotify(`已恢复收藏夹「${collection.name}」`, "success");
    } catch (error) {
      onNotify(`恢复失败：${String(error)}`, "error");
    } finally {
      setBusyKey(null);
    }
  }

  async function purgeCollection(collection: Collection) {
    if (busyKey !== null) return;
    setBusyKey(`collections-${collection.id}`);
    try {
      await api.purgeCollection(collection.id);
      await load();
      onNotify(`已彻底删除收藏夹「${collection.name}」`, "success");
    } catch (error) {
      onNotify(`彻底删除失败：${String(error)}`, "error");
    } finally {
      setBusyKey(null);
    }
  }

  async function restoreTag(tag: Tag) {
    if (busyKey !== null) return;
    setBusyKey(`tags-${tag.id}`);
    try {
      await api.restoreTag(tag.id);
      await onChanged();
      await load();
      onNotify(`已恢复标签「${tag.translatedName || tag.name}」`, "success");
    } catch (error) {
      onNotify(`恢复失败：${String(error)}`, "error");
    } finally {
      setBusyKey(null);
    }
  }

  async function purgeTag(tag: Tag) {
    if (busyKey !== null) return;
    setBusyKey(`tags-${tag.id}`);
    try {
      await api.purgeTag(tag.id);
      await load();
      onNotify(`已彻底删除标签「${tag.translatedName || tag.name}」`, "success");
    } catch (error) {
      onNotify(`彻底删除失败：${String(error)}`, "error");
    } finally {
      setBusyKey(null);
    }
  }

  /**
   * 1.6.26：彻底删除改回「点两次」。
   * 之前是按住 0.6 秒的 HoldButton，而处理函数里又套了一层 3 秒二次确认——
   * 两层叠加意味着必须「按住→松手→再按住」才生效，第一下松手毫无反应，
   * 用起来就是「按钮坏了」。现在只保留一层：点一下变红「确认彻底删除」，
   * 3 秒内再点执行；超时自动退回。
   */
  function renderActions(key: string, onRestore: () => void, onPurge: () => void) {
    const confirming = pendingPurgeKey === key;
    const busy = busyKey === key;
    return (
      <div className="trash-row-actions">
        <button
          type="button"
          className="btn btn-ghost btn-compact"
          disabled={busyKey !== null}
          onClick={onRestore}
        >
          <CheckIcon width={12} height={12} />
          恢复
        </button>
        <button
          type="button"
          className={`btn btn-compact ${confirming ? "btn-danger" : "btn-quiet"}`}
          disabled={busyKey !== null}
          title={
            confirming
              ? "再点一次就彻底删除，无法恢复"
              : "从数据库彻底删除（需再点一次确认）"
          }
          onClick={() => {
            if (!confirmPurge(key)) return;
            onPurge();
          }}
        >
          {busy ? "处理中…" : confirming ? "确认彻底删除" : "彻底删除"}
        </button>
      </div>
    );
  }

  async function changeLoose(id: number, action: "restore" | "purge") {
    if (busyKey !== null) return;
    setBusyKey(`loose-${id}`);
    try {
      await api.looseChangeTrash(id, action);
      await load();
      onNotify(action === "restore" ? "已恢复到原散图区" : "散图记录已清理，原图保留", "success");
    } catch (error) { onNotify(`操作失败：${String(error)}`, "error"); }
    finally { setBusyKey(null); }
  }
  const total = archives.length + collections.length + tags.length + loose.length;
  const tabCounts: Record<TrashTab, number> = {
    archives: archives.length,
    collections: collections.length,
    tags: tags.length,
    loose: loose.length,
  };

  const hints: Record<TrashTab, string> = {
    archives:
      "移入回收站后可恢复。彻底删除会移除库记录，并尝试将画集文件移至库内 .gallery/trash。",
    collections:
      "删除的收藏夹会保留画集关联，恢复后原样回来；彻底删除不可撤销，但不会删除画集文件。",
    loose: "恢复会保留评分和收藏。彻底删除只清除记录，原图保留，重新扫描文件夹时可能再次登记。",
    tags: "删除标签会保留画集关联，恢复后重新生效；已合并的标签不能直接恢复。",
  };

  return (
    <div
      className={embedded ? "panel-embedded" : "modal-backdrop"}
      onClick={embedded ? undefined : onClose}
    >
      <div
        className={`collection-editor collection-trash trash-center${
          embedded ? " is-embedded" : ""
        }`}
        role={embedded ? "region" : "dialog"}
        aria-modal={embedded ? undefined : true}
        aria-label="回收站"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="collection-editor-head">
          <div className="collection-editor-info">
            <span className="collection-editor-cover">
              <TrashIcon width={22} height={22} />
            </span>
            <div>
              <p className="eyebrow">TRASH</p>
              <h2>回收站</h2>
              <p>
                {loading
                  ? "正在读取回收站…"
                  : total === 0
                    ? "回收站是空的"
                    : `${archives.length} 个画集 · ${collections.length} 个收藏夹 · ${tags.length} 个标签 · ${loose.length} 张散图`}
              </p>
            </div>
          </div>
          <button type="button" className="btn btn-quiet hx-empty-trash" disabled={!total || loading || busyKey !== null || !!plan}
            onClick={() => setPlan({ title: "清空画匣回收站", targets: [
              ...archives.map(({ id }): Target => ({ kind: "archives", id })),
              ...collections.map(({ id }): Target => ({ kind: "collections", id })),
              ...tags.map(({ id }): Target => ({ kind: "tags", id })),
              ...loose.map(({ id }): Target => ({ kind: "loose", id })),
            ] })}><TrashIcon width={15} height={15}/>清空回收站</button>
          {!embedded && (
            <button
              type="button"
              className="icon-button"
              onClick={onClose}
              aria-label="关闭回收站"
            >
              <CloseIcon width={16} height={16} />
            </button>
          )}
        </header>

        <div className="trash-tabs" role="tablist" aria-label="回收站分类">
          {(Object.keys(TAB_LABELS) as TrashTab[]).map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={`trash-tab${tab === key ? " is-active" : ""}`}
              onClick={() => setTab(key)}
            >
              {TAB_LABELS[key]}
              <span>{tabCounts[key]}</span>
            </button>
          ))}
        </div>

        <p className="trash-hint">{hints[tab]}</p>

        <div className="collection-editor-list trash-list">
          {loading ? (
            <div className="collection-editor-empty">
              <span className="spinner" />
            </div>
          ) : tab === "archives" ? (
            archives.length === 0 ? (
              <div className="collection-editor-empty">
                <TrashIcon width={20} height={20} />
                <p>没有已删除的画集。</p>
              </div>
            ) : (
              archives.map((item) => (
                <div
                  className="trash-row"
                  key={item.id}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setRowMenu({
                      x: event.clientX,
                      y: event.clientY,
                      title: item.title,
                      kind: "archives",
                      restore: () => void restoreArchive(item),
                      id: item.id,
                    });
                  }}
                >
                  <div className="trash-row-main trash-archive-main">
                    <span className="trash-cover">
                      {item.coverPath ? (
                        <img src={assetUrl(item.coverPath)} alt="" loading="lazy" />
                      ) : (
                        <LogoIcon width={18} height={18} />
                      )}
                    </span>
                    <div className="trash-archive-info">
                      <strong title={item.fileName}>{item.title}</strong>
                      <span>
                        {item.fileName} · {item.pageCount} 页 ·{" "}
                        {formatBytes(item.fileSize)}
                        {item.missing ? " · 文件缺失" : ""}
                      </span>
                      <span>删除于 {formatDateTime(item.deletedAt)}</span>
                    </div>
                  </div>
                  {renderActions(
                    `archives-${item.id}`,
                    () => void restoreArchive(item),
                    () => void purgeArchive(item),
                  )}
                </div>
              ))
            )
          ) : tab === "collections" ? (
            collections.length === 0 ? (
              <div className="collection-editor-empty">
                <TrashIcon width={20} height={20} />
                <p>没有已删除的收藏夹。</p>
              </div>
            ) : (
              collections.map((collection) => (
                <div
                  className="trash-row"
                  key={collection.id}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setRowMenu({
                      x: event.clientX,
                      y: event.clientY,
                      title: collection.name,
                      kind: "collections",
                      restore: () => void restoreCollection(collection),
                      id: collection.id,
                    });
                  }}
                >
                  <div className="trash-row-main">
                    <strong title={collection.name}>{collection.name}</strong>
                    <span>
                      {collection.count} 个画集 · 删除于{" "}
                      {formatDateTime(collection.deletedAt ?? 0)}
                    </span>
                  </div>
                  {renderActions(
                    `collections-${collection.id}`,
                    () => void restoreCollection(collection),
                    () => void purgeCollection(collection),
                  )}
                </div>
              ))
            )
          ) : tab === "loose" ? (
            loose.length === 0 ? <div className="collection-editor-empty">没有已删除的散图。</div> :
            loose.map(item => <div className="trash-row" key={item.id} onContextMenu={event => {
              event.preventDefault(); event.stopPropagation();
              setRowMenu({ x: event.clientX, y: event.clientY, title: imageName(item), kind: "loose", id: item.id,
                restore: () => void changeLoose(item.id, "restore") });
            }}>
              <div className="trash-row-main"><strong>{imageName(item)}</strong>
                <span>{item.kind === "file" ? "本地图片" : "画集源页"} · {item.favorite ? "已收藏 · " : ""}{item.rating} 分</span>
              </div>
              {renderActions(`loose-${item.id}`, () => void changeLoose(item.id, "restore"), () => void changeLoose(item.id, "purge"))}
            </div>)
          ) : tags.length === 0 ? (
            <div className="collection-editor-empty">
              <TrashIcon width={20} height={20} />
              <p>没有已删除的标签。</p>
            </div>
          ) : (
            tags.map((tag) => (
              <div
                className="trash-row"
                key={tag.id}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setRowMenu({
                    x: event.clientX,
                    y: event.clientY,
                    title: `#${tag.number} ${tag.translatedName || tag.name}`,
                    kind: "tags",
                    restore: () => void restoreTag(tag),
                    id: tag.id,
                  });
                }}
              >
                <div className="trash-row-main">
                  <strong title={tag.name}>
                    #{tag.number} {tag.translatedName || tag.name}
                  </strong>
                  <span>
                    {tag.count} 个画集 · 删除于{" "}
                    {formatDateTime(tag.deletedAt ?? 0)}
                  </span>
                </div>
                {renderActions(
                  `tags-${tag.id}`,
                  () => void restoreTag(tag),
                  () => void purgeTag(tag),
                )}
              </div>
            ))
          )}
        </div>

        <footer className="collection-editor-foot">
          <span>恢复后回到原来的位置；彻底删除不可撤销</span>
          <div>
            <button
              type="button"
              className="btn btn-primary btn-compact"
              onClick={onClose}
            >
              完成
            </button>
          </div>
        </footer>

        {plan && <div className="hx-purge-backdrop" onClick={e => e.stopPropagation()}>
          <section className="hx-purge" role="alertdialog" aria-modal="true" aria-labelledby="purge-title"
            onKeyDown={e => {
              if (e.key !== "Tab") return;
              e.preventDefault();
              const controls = e.currentTarget.querySelectorAll("button");
              controls[document.activeElement === controls[0] ? 1 : 0]?.focus();
            }}>
            <h3 id="purge-title">{plan.title}</h3>
            <p>{(Object.keys(TAB_LABELS) as TrashTab[]).map(k => `${TAB_LABELS[k]} ${plan.targets.filter(t => t.kind === k).length}`).join(" · ")}</p>
            <p>删除后无法从画匣恢复。散图原文件保留，画集文件将尝试移到库内 .gallery/trash。影匣不受影响。</p>
            <div><button autoFocus className="btn btn-quiet" disabled={!!busyKey} onClick={() => setPlan(null)}>取消</button>
            <button className="btn btn-danger" disabled={!!busyKey} onClick={() => void purgePlan()}>
            {busyKey ? `处理中 ${progress}/${plan.targets.length}` : `确认删除 ${plan.targets.length} 项`}</button></div>
          </section>
        </div>}
        {rowMenu && (
          <ContextMenu
            x={rowMenu.x}
            y={rowMenu.y}
            width={204}
            onClose={closeRowMenu}
            entries={[
              { label: `${TAB_LABELS[rowMenu.kind]} · ${rowMenu.title}`, heading: true },
              {
                label: "恢复",
                hint: "回到原位置",
                disabled: busyKey !== null,
                onClick: rowMenu.restore,
              },
              SEP,
              {
                label: "彻底删除…",
                danger: true,
                disabled: busyKey !== null,
                onClick: () => setPlan({ title: `彻底删除「${rowMenu.title}」`, targets: [{ kind: rowMenu.kind, id: rowMenu.id }] }),
              },
            ]}
          />
        )}
      </div>
    </div>
  );
}
