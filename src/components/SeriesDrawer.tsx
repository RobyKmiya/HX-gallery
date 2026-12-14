import { seriesWheel } from "./CardWheel";
import { useEffect, useRef, useState } from "react";
import { dragRegionProps } from "../window-drag";
import CopyTitleButton from "./CopyTitleButton";
import { api, assetUrl } from "../api";
import { formatBytes, formatDate, formatDateTime } from "../format";
import type { SeriesItem, SeriesSummary } from "../types";
import {
  AlertIcon,
  BookIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  StarIcon,
  TrashIcon,
} from "./Icons";
import ContextMenu, { SEP } from "./ContextMenu";

interface SeriesDrawerProps {
  series: SeriesSummary;
  onClose: () => void;
  /** 有改动后让宿主重新拉数据（网格与合集卡都要跟着变）。 */
  onChanged: () => void;
  /** 直接读某一话。 */
  onReadArchive: (archiveId: number) => void;
  onNotify: (message: string, kind?: "info" | "success" | "error") => void;
}

/**
 * 合集详情：改名字、看全部封面、调顺序、改集数、指定封面、移出成员、拆散。
 *
 * 顺序与集数的修改都立刻落库（没有「保存」按钮）——这类微调边改边看才顺手，
 * 攒着等保存反而容易忘。
 */
export default function SeriesDrawer({
  series,
  onClose,
  onChanged,
  onReadArchive,
  onNotify,
}: SeriesDrawerProps) {
  const [items, setItems] = useState<SeriesItem[]>(series.items);
  const [name, setName] = useState(series.name);
  const [note, setNote] = useState(series.note ?? "");
  const [busy, setBusy] = useState(false);
  /**
   * 1.6.25：合集详情里每一话的右键（以前合集详情零右键，右键落到画廊空白区）。
   * 阅读 / 设封面 / 调序 / 移出，全都能在这一处点完，不必横移到右侧小图标。
   */
  const [itemMenu, setItemMenu] = useState<{
    item: SeriesItem;
    index: number;
    x: number;
    y: number;
  } | null>(null);
  /**
   * 1.4.16（管理员点名「合集打开默认打开封面墙」）：
   * 默认视图从 detail 改成 grid——打开合集第一眼就该看到里面有哪些画集，
   * 而不是先看一堆可编辑的元信息。
   */
  const [view, setView] = useState<"detail" | "grid" | "pager">("grid");
  /**
   * 1.4.4（管理员点名「合集的详情有多页，按集数排列」）：
   * pager 视图下当前停在第几话（0-based）。翻页就是换这一话的详情。
   */
  const [pagerIndex, setPagerIndex] = useState(0);
  /**
   * 1.4.4：封面墙卡片宽度（拖条控制）。
   * 存本机，下次打开还是这个大小。
   */
  const [coverSize, setCoverSize] = useState(() => {
    try {
      const raw = window.localStorage.getItem("huaxia.series.coverSize");
      const parsed = raw === null ? Number.NaN : Number(raw);
      return Number.isFinite(parsed) ? Math.min(320, Math.max(110, parsed)) : 160;
    } catch {
      return 160;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem("huaxia.series.coverSize", String(coverSize));
    } catch {
      // 存不了就只在本次生效
    }
  }, [coverSize]);

  /**
   * 1.4.20：Ctrl+滚轮调封面大小（替代原来的拖条）。
   *
   * 步进 20px，夹在 110~320（和原拖条同一范围）。累计 delta 到 80 才动一格，
   * 触控板小步长也能用；只在封面墙视图里生效。
   */
  const seriesGridRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (view !== "grid") return;
    let accumulated = 0;
    let resetTimer = 0;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      accumulated += event.deltaY;
      window.clearTimeout(resetTimer);
      resetTimer = window.setTimeout(() => {
        accumulated = 0;
      }, 220);
      if (Math.abs(accumulated) < 80) return;
      const step = accumulated > 0 ? 20 : -20;
      accumulated = 0;
      setCoverSize((current) => Math.min(320, Math.max(110, current + step)));
    };
    window.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => {
      window.removeEventListener("wheel", onWheel, true);
      window.clearTimeout(resetTimer);
    };
  }, [view]);
  /** 排序只是视图层面：只有「集数顺序」是真实存储顺序，其他排序下隐藏调序按钮。 */
  const [sortBy, setSortBy] = useState<"position" | "title" | "pages">(
    "position",
  );
  const sortedItems =
    sortBy === "position"
      ? items
      : [...items].sort((a, b) =>
          sortBy === "title"
            ? a.title.localeCompare(b.title, "zh-Hans-CN")
            : b.pageCount - a.pageCount,
        );

  /** 1.4.4：逐话详情的当前项（夹在合法范围内，避免越界）。 */
  const pagerSafeIndex = Math.min(
    Math.max(pagerIndex, 0),
    Math.max(sortedItems.length - 1, 0),
  );
  const pagerItem = sortedItems[pagerSafeIndex];
  const pagerRealIndex = pagerItem
    ? items.findIndex((entry) => entry.archiveId === pagerItem.archiveId)
    : 0;

  useEffect(() => {
    setItems(series.items);
    setName(series.name);
    setNote(series.note ?? "");
  }, [series]);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onClose]);

  const move = async (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= items.length) return;
    const next = [...items];
    [next[index], next[target]] = [next[target], next[index]];
    setItems(next);
    try {
      await api.seriesReorder(series.id, next.map((item) => item.archiveId));
      onChanged();
    } catch (error) {
      onNotify(`调序失败：${String(error)}`, "error");
      setItems(series.items);
    }
  };

  const commitLabel = async (archiveId: number, label: string) => {
    try {
      await api.seriesSetLabel(series.id, archiveId, label.trim() || null);
      onChanged();
    } catch (error) {
      onNotify(`改集数失败：${String(error)}`, "error");
    }
  };

  const setCover = async (archiveId: number) => {
    try {
      await api.seriesSetCover(series.id, archiveId);
      onNotify("已设为合集封面", "success");
      onChanged();
    } catch (error) {
      onNotify(`设置封面失败：${String(error)}`, "error");
    }
  };

  const removeItem = async (archiveId: number) => {
    setBusy(true);
    try {
      await api.seriesRemoveArchive(series.id, archiveId);
      onNotify("已移出合集（少于 2 话会自动拆散）", "success");
      onChanged();
    } catch (error) {
      onNotify(`移出失败：${String(error)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const saveName = async () => {
    const trimmed = name.trim();
    if (!trimmed || trimmed === series.name) return;
    try {
      await api.updateSeries(series.id, trimmed, note.trim() || null);
      onNotify("合集已更新", "success");
      onChanged();
    } catch (error) {
      onNotify(`保存失败：${String(error)}`, "error");
    }
  };

  const dissolve = async () => {
    setBusy(true);
    try {
      await api.dissolveSeries(series.id);
      onNotify("合集已拆散，各话回到画廊", "success");
      onChanged();
      onClose();
    } catch (error) {
      onNotify(`拆散失败：${String(error)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="series-drawer" aria-label={`合集 ${series.name}`}>
      <header className="series-drawer-head" {...dragRegionProps()}>
        <div>
          <p className="eyebrow">SERIES</p>
          <input
            className="series-name-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            onBlur={() => void saveName()}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }}
            aria-label="合集名字"
          />
        </div>
        <div className="series-head-tools">
          <CopyTitleButton text={name} />
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label="关闭合集详情"
            title="关闭 (Esc)"
          >
            <CloseIcon width={14} height={14} />
          </button>
        </div>
      </header>

      <input
        className="series-note-input"
        value={note}
        placeholder="简介（可留空）"
        onChange={(event) => setNote(event.target.value)}
        onBlur={() => void saveName()}
      />

      <div className="series-toolbar">
        <div className="series-toolbar-group" role="tablist" aria-label="查看方式">
          {/*
            1.4.16（管理员点名「合集，逐话详情替换详情」）：
            原来的「详情」是一屏可编辑的元信息（名字/简介/成员列表），
            和「逐话详情」功能重叠。现在合并成一个「详情」= 逐话详情，
            一话一页可翻，信息更全；封面墙仍是默认视图。
          */}
          <button
            type="button"
            className={`filter-chip${view === "grid" ? " is-active" : ""}`}
            onClick={() => setView("grid")}
          >
            封面墙
          </button>
          <button
            type="button"
            className={`filter-chip${view === "pager" ? " is-active" : ""}`}
            onClick={() => setView("pager")}
          >
            详情
          </button>
        </div>
        <select
          value={sortBy}
          aria-label="排序方式"
          onChange={(event) =>
            setSortBy(event.target.value as "position" | "title" | "pages")
          }
        >
          <option value="position">按集数顺序</option>
          <option value="title">按标题</option>
          <option value="pages">按页数</option>
        </select>
      </div>

      {view === "grid" ? (
        <>
          {/*
            1.4.20（管理员点名「取消合集封面大小拖条，统一由 ctrl+滚轮快捷控制」）：
            拖条去掉了，改成 Ctrl+滚轮——和主画廊的卡片大小是同一套手势，
            不用再记「这里有个拖条、那里有个滚轮」。
            大小仍存本机（huaxia.series.coverSize），下次打开还是这个尺寸。
          */}
          <div
            className="series-grid"
            ref={seriesGridRef}
            style={{
              gridTemplateColumns: `repeat(auto-fill, minmax(${coverSize}px, 1fr))`,
            }}
          >
            {sortedItems.map((item) => {
              const realIndex = items.findIndex(
                (entry) => entry.archiveId === item.archiveId,
              );
              return (
                <button
                  key={item.archiveId}
            onPointerDown={e => seriesWheel(e, item.archiveId, () => onReadArchive(item.archiveId), () => setCover(item.archiveId), onNotify, onChanged)}
                  type="button"
                  className="series-grid-card"
                  onClick={() => onReadArchive(item.archiveId)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setItemMenu({
                      item,
                      index: realIndex,
                      x: event.clientX,
                      y: event.clientY,
                    });
                  }}
                  title={`阅读 ${item.title}`}
                  aria-label={`阅读 ${item.title}`}
                >
                  <span className="series-grid-cover">
                    {item.coverPath ? (
                      <img src={assetUrl(item.coverPath)} alt="" loading="lazy" />
                    ) : (
                      <BookIcon width={26} height={26} />
                    )}
                    {item.archiveId === series.coverArchiveId && (
                      <span className="series-grid-cover-badge">封面</span>
                    )}
                    {item.missing && (
                      <span className="series-grid-cover-badge is-missing">缺失</span>
                    )}
                  </span>
                  <span className="series-grid-label">
                    {item.label ?? `第 ${realIndex + 1} 话`}
                  </span>
                  <span className="series-grid-title" title={item.title}>
                    {item.title}
                  </span>
                  <span className="series-grid-meta">{item.pageCount} 页</span>
                </button>
              );
            })}
          </div>
        </>
      ) : view === "pager" ? (
        /*
          1.4.4：逐话详情。
          像单画廊的详情那样一话一页，左右翻；每页展示这一话的封面、标题、
          页数、集数标签、缺失状态，以及「阅读这一话」入口。
        */
        <div className="series-pager">
          <div className="series-pager-nav">
            <button
              type="button"
              className="btn btn-quiet btn-compact"
              disabled={pagerSafeIndex <= 0}
              onClick={() => setPagerIndex(pagerSafeIndex - 1)}
              title="上一话"
            >
              ← 上一话
            </button>
            <span className="series-pager-count">
              第 {pagerSafeIndex + 1} / {sortedItems.length} 话
            </span>
            <button
              type="button"
              className="btn btn-quiet btn-compact"
              disabled={pagerSafeIndex >= sortedItems.length - 1}
              onClick={() => setPagerIndex(pagerSafeIndex + 1)}
              title="下一话"
            >
              下一话 →
            </button>
          </div>

          {pagerItem ? (
            <div className="series-pager-body">
              <div className="series-pager-cover">
                {pagerItem.coverPath ? (
                  <img src={assetUrl(pagerItem.coverPath)} alt="" loading="lazy" />
                ) : (
                  <BookIcon width={40} height={40} />
                )}
              </div>
              <div className="series-pager-info">
                <h3 title={pagerItem.title}>{pagerItem.title}</h3>
                {/*
                  1.4.16（管理员点名「逐话详情替换详情，再多展示一点详细信息，
                  普通画廊一样」）：把单画廊详情里那些字段都带出来——
                  评分、格式、文件大小、入库时间、最近阅读、读到第几页、
                  阅读进度、缺失状态、是否封面话。
                */}
                <dl>
                  <div>
                    <dt>集数</dt>
                    <dd>{pagerItem.label ?? `第 ${pagerRealIndex + 1} 话`}</dd>
                  </div>
                  <div>
                    <dt>页数</dt>
                    <dd>{pagerItem.pageCount} 页</dd>
                  </div>
                  <div>
                    <dt>格式</dt>
                    <dd>{(pagerItem.ext || "").toUpperCase() || "—"}</dd>
                  </div>
                  <div>
                    <dt>文件大小</dt>
                    <dd>{formatBytes(pagerItem.fileSize)}</dd>
                  </div>
                  <div>
                    <dt>评分</dt>
                    <dd>
                      <StarIcon width={11} height={11} /> {pagerItem.rating}
                    </dd>
                  </div>
                  <div>
                    <dt>入库时间</dt>
                    <dd>{formatDate(pagerItem.addedAt)}</dd>
                  </div>
                  <div>
                    <dt>最近阅读</dt>
                    <dd>
                      {pagerItem.lastReadAt
                        ? formatDateTime(pagerItem.lastReadAt)
                        : "还没读过"}
                    </dd>
                  </div>
                  <div>
                    <dt>阅读进度</dt>
                    <dd>
                      {pagerItem.lastPage > 0
                        ? pagerItem.lastPage >= pagerItem.pageCount
                          ? "已读完"
                          : `读到第 ${pagerItem.lastPage} / ${pagerItem.pageCount} 页`
                        : "未开始"}
                    </dd>
                  </div>
                  <div>
                    <dt>状态</dt>
                    <dd>
                      {pagerItem.missing ? (
                        <em className="series-missing">
                          <AlertIcon width={10} height={10} /> 文件缺失
                        </em>
                      ) : (
                        "正常"
                      )}
                    </dd>
                  </div>
                  {pagerItem.archiveId === series.coverArchiveId && (
                    <div>
                      <dt>封面</dt>
                      <dd>这是合集的封面话</dd>
                    </div>
                  )}
                </dl>
                <button
                  type="button"
                  className="btn btn-primary btn-compact"
                  onClick={() => onReadArchive(pagerItem.archiveId)}
                >
                  阅读这一话
                </button>
              </div>
            </div>
          ) : (
            <p className="series-empty">这个合集还没有内容。</p>
          )}
        </div>
      ) : (
      <div className="series-items">
        {sortedItems.map((item) => {
          const index = items.findIndex(
            (entry) => entry.archiveId === item.archiveId,
          );
          return (
          <div
            className={`series-item${item.archiveId === series.coverArchiveId ? " is-cover" : ""}`}
            key={item.archiveId}
            onPointerDown={e => seriesWheel(e, item.archiveId, () => onReadArchive(item.archiveId), () => setCover(item.archiveId), onNotify, onChanged)}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setItemMenu({
                item,
                index,
                x: event.clientX,
                y: event.clientY,
              });
            }}
          >
            <span className="series-item-index">{index + 1}</span>

            <button
              type="button"
              className="series-item-thumb"
              onClick={() => onReadArchive(item.archiveId)}
              title="阅读这一话"
              aria-label={`阅读 ${item.title}`}
            >
              {item.coverPath ? (
                <img src={assetUrl(item.coverPath)} alt="" loading="lazy" />
              ) : (
                <BookIcon width={16} height={16} />
              )}
            </button>

            <div className="series-item-main">
              <input
                className="series-label-input"
                defaultValue={item.label ?? ""}
                placeholder={`第 ${index + 1} 话`}
                onBlur={(event) => void commitLabel(item.archiveId, event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.currentTarget.blur();
                  }
                }}
                aria-label="这一话的名字"
              />
              <p className="series-item-title" title={item.title}>
                {item.title}
              </p>
              <span className="series-item-meta">
                {item.pageCount} 页
                {item.missing && (
                  <em className="series-missing">
                    <AlertIcon width={10} height={10} /> 文件缺失
                  </em>
                )}
              </span>
            </div>

            <div className="series-item-actions">
              <button
                type="button"
                className="icon-button"
                onClick={() => void move(index, -1)}
                disabled={sortBy !== "position" || index === 0}
                title={sortBy === "position" ? "上移" : "切回「按集数顺序」才能调序"}
                aria-label="上移"
              >
                <ChevronUpIcon width={13} height={13} />
              </button>
              <button
                type="button"
                className="icon-button"
                onClick={() => void move(index, 1)}
                disabled={sortBy !== "position" || index === items.length - 1}
                title={sortBy === "position" ? "下移" : "切回「按集数顺序」才能调序"}
                aria-label="下移"
              >
                <ChevronDownIcon width={13} height={13} />
              </button>
              <button
                type="button"
                className={`icon-button${item.archiveId === series.coverArchiveId ? " is-active" : ""}`}
                onClick={() => void setCover(item.archiveId)}
                title="设为合集封面"
                aria-label="设为合集封面"
              >
                <StarIcon width={13} height={13} />
              </button>
              <button
                type="button"
                className="icon-button"
                onClick={() => void removeItem(item.archiveId)}
                disabled={busy}
                title="移出合集（回到画廊）"
                aria-label="移出合集"
              >
                <TrashIcon width={13} height={13} />
              </button>
            </div>
          </div>
          );
        })}
      </div>
      )}

      <footer className="series-drawer-foot">
        <span>{items.length} 话 · 封面轮换</span>
        <button
          type="button"
          className="btn btn-ghost btn-compact"
          onClick={() => void dissolve()}
          disabled={busy}
        >
          拆散合集
        </button>
      </footer>

      {itemMenu && (
        <ContextMenu
          x={itemMenu.x}
          y={itemMenu.y}
          width={212}
          onClose={() => setItemMenu(null)}
          entries={[
            {
              label: `${itemMenu.index + 1}. ${itemMenu.item.label || itemMenu.item.title}`,
              heading: true,
            },
            {
              label: "阅读这一话",
              onClick: () => onReadArchive(itemMenu.item.archiveId),
            },
            {
              label:
                itemMenu.item.archiveId === series.coverArchiveId
                  ? "已是合集封面"
                  : "设为合集封面",
              checked: itemMenu.item.archiveId === series.coverArchiveId,
              disabled: itemMenu.item.archiveId === series.coverArchiveId,
              onClick: () => void setCover(itemMenu.item.archiveId),
            },
            SEP,
            {
              label: "上移一位",
              disabled: sortBy !== "position" || itemMenu.index === 0,
              onClick: () => void move(itemMenu.index, -1),
            },
            {
              label: "下移一位",
              disabled: sortBy !== "position" || itemMenu.index === items.length - 1,
              onClick: () => void move(itemMenu.index, 1),
            },
            SEP,
            {
              label: "移出合集",
              hint: "回到画廊",
              danger: true,
              onClick: () => void removeItem(itemMenu.item.archiveId),
            },
          ]}
        />
      )}
    </aside>
  );
}
