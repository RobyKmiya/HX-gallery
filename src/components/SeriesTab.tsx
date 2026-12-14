import { seriesWheel } from "./CardWheel";
/**
 * 1.4.20：合集标签页（管理员点名第 14 项）。
 *
 * 原话：「合集缺失卡片展示，并入合集的画廊卡片很少有展示的机会，大改合集详情模式，
 * 双击合集直接开新页，展示合集内画廊卡片封面，合集内拖拽改变画廊排序，
 * 排序对应话数」。
 *
 * 以前合集只能开一个浮层抽屉：卡片小、挡着主界面、并入合集的画集几乎看不到。
 * 现在双击合集开一个**独立标签页**，整页都是合集内的画廊卡片封面墙，
 * 拖拽卡片就能改顺序——顺序就是话数，直接落库（series_reorder）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { dragRegionProps } from "../window-drag";
import { api, assetUrl } from "../api";
import {
  CARD_SIZE_EVENT,
  clampCardWidth,
  readCardSize,
} from "../card-size";
import { formatBytes } from "../format";
import type { SeriesItem, SeriesSummary } from "../types";
import { BookIcon, ChevronLeftIcon, CloseIcon } from "./Icons";
import { readEpisodes, writeEpisodes } from "../series-episodes";
import ContextMenu, { SEP } from "./ContextMenu";

interface SeriesTabProps {
  seriesId: number;
  onClose: () => void;
  onReadArchive: (archiveId: number) => void;
  onNotify: (message: string, kind?: "info" | "success" | "error") => void;
}

export default function SeriesTab({
  seriesId,
  onClose,
  onReadArchive,
  onNotify,
}: SeriesTabProps) {
  const [series, setSeries] = useState<SeriesSummary | null>(null);
  const [items, setItems] = useState<SeriesItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  /** 1.6.25：封面墙卡片右键（独立标签页以前零右键）。 */
  const [itemMenu, setItemMenu] = useState<{
    item: SeriesItem;
    index: number;
    x: number;
    y: number;
  } | null>(null);
  /** 正在拖的卡片 id（用于画虚线框与落点高亮）。 */
  const [draggingId, setDraggingId] = useState<number | null>(null);
  const [overId, setOverId] = useState<number | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  /**
   * 1.5.29：封面墙的卡宽用绝对像素（和主页合集条共用 series 作用域），
   * 窗口变宽只多排几列，卡片不会跟着变形。
   */
  const [cardWidth, setCardWidth] = useState(() => readCardSize("series"));
  /** 1.5.29：拖完的那一下 click 不能落到卡片上，否则会顺手打开阅读器。 */
  const suppressClick = useRef(false);

  useEffect(() => {
    const sync = (event: Event) => {
      const detail = (event as CustomEvent<{ scope: string; value: number }>).detail;
      if (!detail || detail.scope !== "series") return;
      if (typeof detail.value === "number") {
        setCardWidth(clampCardWidth(detail.value, "series"));
      }
    };
    window.addEventListener(CARD_SIZE_EVENT, sync);
    return () => window.removeEventListener(CARD_SIZE_EVENT, sync);
  }, []);

  /** 1.5.31（主人：合集详情改不了集数设定，无法自定义）：集数允许手动设。 */
  const [episodeOverride, setEpisodeOverride] = useState<number | null>(() => readEpisodes(seriesId));
  const [episodeDraft, setEpisodeDraft] = useState<string>(() => {
    const current = readEpisodes(seriesId);
    return current ? String(current) : "";
  });
  const commitEpisodes = useCallback(() => {
    const parsed = Number(episodeDraft);
    if (!episodeDraft.trim() || !Number.isFinite(parsed) || parsed <= 0) {
      writeEpisodes(seriesId, null);
      setEpisodeOverride(null);
      setEpisodeDraft("");
      return;
    }
    const next = Math.round(parsed);
    writeEpisodes(seriesId, next);
    setEpisodeOverride(next);
    setEpisodeDraft(String(next));
  }, [episodeDraft, seriesId]);
  const shownEpisodes = episodeOverride ?? items.length;
  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const list = await api.listSeries();
      const found = list.find((entry) => entry.id === seriesId) ?? null;
      setSeries(found);
      setItems(found?.items ?? []);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [seriesId]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * 拖拽排序：把 from 挪到 to 的位置，立刻落库。
   *
   * 用 pointer 事件自己实现（不用 HTML5 draggable）——Tauri 在 Windows 上
   * 开了窗口级 dragDropEnabled 接文件拖入，会把 HTML5 拖拽整层吞掉。
   */
  const startDrag = useCallback(
    (archiveId: number, event: React.PointerEvent) => {
      if (event.button !== 0) return;
      const startX = event.clientX;
      const startY = event.clientY;
      let began = false;
      let overId: number | null = null;

      const onMove = (moveEvent: PointerEvent) => {
        if (!began) {
          // 8px 才起拖：小于这个距离当点击，用来打开阅读器。
          if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 8) {
            return;
          }
          began = true;
          setDraggingId(archiveId);
        }
        const under = document
          .elementFromPoint(moveEvent.clientX, moveEvent.clientY)
          ?.closest<HTMLElement>("[data-series-card]");
        const id = Number(under?.dataset.seriesCard ?? "");
        const next = Number.isFinite(id) && id !== archiveId ? id : null;
        if (next !== overId) {
          overId = next;
          setOverId(next);
        }
      };

      const finish = (upEvent: PointerEvent) => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", finish, true);
        window.removeEventListener("pointercancel", finish, true);
        setDraggingId(null);
        setOverId(null);
        if (!began) return;
        // 松手后 260ms 内发生的 click 一律吞掉（拖拽不该等于「打开」）。
        suppressClick.current = true;
        window.setTimeout(() => {
          suppressClick.current = false;
        }, 260);

        const cards = [
          ...(gridRef.current?.querySelectorAll<HTMLElement>("[data-series-card]") ?? []),
        ];
        if (cards.length === 0) return;

        /*
         * 落点算法（1.5.29 修）：
         * 以前是「拖到哪张就顶掉那张的序号」，往右拖永远差一位。现在按光标落在
         * 哪张卡中线的左/右（同排）或哪一排的上方/下方，算出**插入位**——
         * 也就是「插到这张之前 / 之后」，和鼠标看到的位置对齐。
         */
        let insertAt = cards.length;
        for (let i = 0; i < cards.length; i += 1) {
          const rect = cards[i].getBoundingClientRect();
          if (upEvent.clientY < rect.top) {
            insertAt = i;
            break;
          }
          if (upEvent.clientY <= rect.bottom) {
            if (upEvent.clientX < rect.left + rect.width / 2) {
              insertAt = i;
              break;
            }
            insertAt = i + 1;
          }
        }

        const order = items.map((entry) => entry.archiveId);
        const from = order.indexOf(archiveId);
        if (from < 0) return;
        const rest = order.filter((id) => id !== archiveId);
        const to = Math.max(
          0,
          Math.min(rest.length, insertAt > from ? insertAt - 1 : insertAt),
        );
        if (to === from) return;
        const next = [...rest];
        next.splice(to, 0, archiveId);

        // 先本地生效（手感即时），再落库；失败回滚。
        setItems((previous) => {
          const byId = new Map(previous.map((entry) => [entry.archiveId, entry]));
          return next.map((id) => byId.get(id)).filter(Boolean) as SeriesItem[];
        });
        void api
          .seriesReorder(seriesId, next)
          .then(() => onNotify(`顺序已保存：第 ${to + 1} 话`, "success"))
          .catch((e) => {
            onNotify(`保存顺序失败：${String(e)}`, "error");
            void load();
          });
      };

      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", finish, true);
      window.addEventListener("pointercancel", finish, true);
    },
    [items, seriesId, onNotify, load],
  );

  /** 1.5.29：没有封面的成员用第一页补一张（只在用户点按钮时发生）。 */
  const fixCover = useCallback(
    async (archiveId: number) => {
      try {
        await api.setArchiveCover(archiveId, 0);
        onNotify("封面已用第 1 页重建", "success");
        void load();
      } catch (e) {
        onNotify(`补封面失败：${String(e)}`, "error");
      }
    },
    [load, onNotify],
  );

  const totalPages = useMemo(
    () => items.reduce((sum, item) => sum + item.pageCount, 0),
    [items],
  );

  return (
    <div className="series-tab">
      <header className="series-tab-head" {...dragRegionProps()}>
        <button
          type="button"
          className="icon-button"
          onClick={onClose}
          title="返回主页"
          aria-label="返回主页"
        >
          <ChevronLeftIcon width={16} height={16} />
        </button>
        <div className="series-tab-title">
          <h2>{series?.name ?? "合集"}</h2>
          <span className="vl-sub">
            {shownEpisodes} 话 · 共 {totalPages} 页 · 拖拽卡片可改顺序（顺序即话数）
          </span>
        </div>
        <button
          type="button"
          className="icon-button"
          onClick={onClose}
          title="关闭"
          aria-label="关闭"
        >
          <CloseIcon width={16} height={16} />
        </button>
      </header>
      <div className="series-episodes-bar">
        <span className="series-episodes-label">集数</span>
        <input
          type="number"
          min={1}
          max={9999}
          className="series-episodes-input"
          value={episodeDraft}
          placeholder={String(items.length)}
          onChange={(event) => setEpisodeDraft(event.target.value)}
          onBlur={commitEpisodes}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
          title="自定义这个合集显示多少话；留空按成员数自动算"
        />
        <span className="series-episodes-hint">
          {episodeOverride ? `已自定义 ${episodeOverride} 话（自动 ${items.length} 话）` : `自动：${items.length} 话`}
        </span>
        {episodeOverride ? (
          <button
            type="button"
            className="series-episodes-reset"
            onClick={() => {
              writeEpisodes(seriesId, null);
              setEpisodeOverride(null);
              setEpisodeDraft("");
            }}
          >
            恢复自动
          </button>
        ) : null}
      </div>

      {error ? <p className="vl-error">{error}</p> : null}

      {loading && items.length === 0 ? (
        <div className="vl-wait">
          <div className="vl-wait-ring" aria-hidden="true" />
          <p className="vl-wait-title">正在读取合集…</p>
        </div>
      ) : null}

      {!loading && items.length === 0 ? (
        <div className="vl-empty">
          <p>这个合集是空的。</p>
          <p className="vl-sub">把画集拖到合集卡上就能加进来。</p>
        </div>
      ) : null}

      <div
        className="series-tab-grid"
        ref={gridRef}
        style={{
                          // 1.6.12：卡宽当下限，剩下的宽度让同排卡片均分，窄窗自动减列
                          gridTemplateColumns: `repeat(auto-fill, minmax(${cardWidth}px, 1fr))`,
                        }}
      >
        {items.map((item, index) => (
          <article
            key={item.archiveId}
            data-series-card={item.archiveId}
            className={`series-tab-card${
              draggingId === item.archiveId ? " is-dragging" : ""
            }${overId === item.archiveId ? " is-drop-hover" : ""}`}
            onPointerDown={event => event.button === 2 ? seriesWheel(event, item.archiveId,
              () => onReadArchive(item.archiveId), async () => { await api.seriesSetCover(seriesId, item.archiveId); await load(); }, onNotify, load)
              : startDrag(item.archiveId, event)}
            onClick={() => {
              if (suppressClick.current) return;
              onReadArchive(item.archiveId);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setItemMenu({ item, index, x: event.clientX, y: event.clientY });
            }}
            title={`第 ${index + 1} 话 · ${item.title}\n点击阅读 · 拖拽改顺序`}
          >
            <span className="series-tab-index">{index + 1}</span>
            <div className="series-tab-cover">
              {item.coverPath ? (
                <img src={assetUrl(item.coverPath)} alt="" loading="lazy" draggable={false} />
              ) : (
                <div className="cover-placeholder">
                  <BookIcon width={24} height={24} />
                  <span>{item.title.slice(0, 1).toUpperCase()}</span>
                </div>
              )}
              {item.label ? <span className="series-tab-label">{item.label}</span> : null}
              {/*
                1.5.29：没有封面的成员以前只显示首字母，看起来像「卡面坏了」。
                这里给一个明确的「补封面」按钮，点一下用第 1 页重建（不自动改库）。
              */}
              {!item.coverPath ? (
                <button
                  type="button"
                  className="series-tab-fixcover"
                  title="用这个画集的第 1 页重建封面"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    void fixCover(item.archiveId);
                  }}
                >
                  补封面
                </button>
              ) : null}
            </div>
            <div className="series-tab-meta">
              <strong title={item.title}>{item.title}</strong>
              {/*
                1.4.16（管理员点名「逐话详情再多展示一点详细信息，普通画廊一样」）：
                合集标签页的卡片也带上评分、格式、大小、阅读进度，
                和单画廊卡片的信息量对齐。
              */}
              <span className="vl-sub">
                {item.pageCount} 页
                {item.ext ? ` · ${item.ext.toUpperCase()}` : ""}
                {item.fileSize > 0 ? ` · ${formatBytes(item.fileSize)}` : ""}
              </span>
              <span className="vl-sub">
                {item.rating > 0 ? `★ ${item.rating} · ` : ""}
                {item.lastPage > 0
                  ? item.lastPage >= item.pageCount
                    ? "已读完"
                    : `读到 ${item.lastPage}/${item.pageCount}`
                  : "未开始"}
                {item.missing ? " · 文件缺失" : ""}
              </span>
            </div>
          </article>
        ))}
      </div>

      {itemMenu && (
        <ContextMenu
          x={itemMenu.x}
          y={itemMenu.y}
          width={212}
          onClose={() => setItemMenu(null)}
          entries={[
            {
              label: `第 ${itemMenu.index + 1} 话 · ${itemMenu.item.label || itemMenu.item.title}`,
              heading: true,
            },
            {
              label: "阅读这一话",
              onClick: () => onReadArchive(itemMenu.item.archiveId),
            },
            {
              label: itemMenu.item.coverPath ? "用第 1 页重建封面" : "补封面（第 1 页）",
              onClick: () => void fixCover(itemMenu.item.archiveId),
            },
            SEP,
            {
              label: "复制标题",
              onClick: () => {
                void navigator.clipboard
                  ?.writeText(itemMenu.item.title)
                  .catch(() => {});
              },
            },
            {
              label: "移出合集",
              hint: "回到画廊",
              danger: true,
              disabled: !series,
              onClick: () => {
                if (!series) return;
                void api
                  .seriesRemoveArchive(series.id, itemMenu.item.archiveId)
                  .then(() => {
                    onNotify("已移出合集，回到画廊", "success");
                    void load();
                  })
                  .catch((e) => onNotify(`移出失败：${String(e)}`, "error"));
              },
            },
          ]}
        />
      )}
    </div>
  );
}
