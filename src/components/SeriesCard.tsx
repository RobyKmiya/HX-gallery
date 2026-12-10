import { memo, useEffect, useState } from "react";
import { assetUrl } from "../api";
import type { SeriesSummary } from "../types";
import { BookIcon } from "./Icons";
import { holoActiveFor, readHoloStrength } from "./PersonalizeSettings";
import { motionIsOff } from "../motion";
import { EPISODES_EVENT, readEpisodes } from "../series-episodes";

interface SeriesCardProps {
  series: SeriesSummary;
  onOpen: (series: SeriesSummary) => void;
  /**
   * 1.4.20：双击开独立标签页（管理员点名「双击合集直接开新页，
   * 展示合集内画廊卡片封面」）。不传就退回 onOpen。
   */
  onOpenInTab?: (series: SeriesSummary) => void;
  /** 1.6.25：合集卡右键（不传就退回外层空白区菜单）。 */
  onContextMenu?: (series: SeriesSummary, x: number, y: number) => void;
}

/**
 * 合集卡：主网格里代表一整条连载。
 *
 * 封面按成员轮换（默认 2.6 秒一换，鼠标悬停暂停）——所有封面都预挂载、
 * 用透明度交叉淡入，切的时候不会闪白，也不会重复请求图片。
 */
function SeriesCard({ series, onOpen, onOpenInTab, onContextMenu }: SeriesCardProps) {
  const items = series.items;
  const withCover = items.filter((item) => item.coverPath);
  // 指定的封面排最前，其余按集数顺序跟后面轮换。
  const ordered = series.coverArchiveId
    ? [
        ...withCover.filter((item) => item.archiveId === series.coverArchiveId),
        ...withCover.filter((item) => item.archiveId !== series.coverArchiveId),
      ]
    : withCover;
  const covers = ordered.map((item) => assetUrl(item.coverPath as string));

  const [index, setIndex] = useState(0);
  /** 1.5.31：集数可手动设定（默认用成员数）。 */
  const [episodeOverride, setEpisodeOverride] = useState<number | null>(() => readEpisodes(series.id));
  const shownEpisodes = episodeOverride ?? series.itemCount;
  useEffect(() => {
    const sync = (event: Event) => {
      const detail = (event as CustomEvent<{ id: number }>).detail;
      if (!detail || detail.id === series.id) setEpisodeOverride(readEpisodes(series.id));
    };
    window.addEventListener(EPISODES_EVENT, sync);
    return () => window.removeEventListener(EPISODES_EVENT, sync);
  }, [series.id]);
  /** 1.5.29：只有指针停在卡上才轮换封面（以前是不悬停就自动换）。 */
  const [hovered, setHovered] = useState(false);
  /** 1.4.6：镭射反光（挂载时读一次）。 */
  const [holoOn] = useState(() => holoActiveFor("series"));
  const [holoStrength] = useState(readHoloStrength);

  useEffect(() => {
    setIndex(0);
  }, [series.id]);

  /**
   * 1.5.29（管理员：「合集卡面全部模糊了，看不清楚，一团乱麻」）：
   *
   * 以前是**不悬停**就每 2.6 秒自动换一张，而淡入淡出要 0.55 秒——12 张合集卡
   * 各自在这 0.55 秒里同时挂着两张半透明的封面，屏幕上永远有几张是「双图叠加」。
   * 现在改成悬停才轮换、移开就回到第一张：静止时每张卡只有一张封面，干净清晰；
   * 想看这一合集里其它几本的封面，把鼠标放上去就会自己翻。
   */
  useEffect(() => {
    // 1.6.20（主人：「画匣主页闪烁抽搐」）：这里原来的条件写反了——写成 `|| hovered`
    // ，意思是「只要鼠标没悬停就一直每 2.6 秒换一张」，于是主页上十几张合集卡
    // 永远在各自交叉淡入淡出（0.55s 过渡 + 模糊层每步换背景图），整页一直在闪。
    // 1.5.29 的注释写的是「只有指针停在卡上才轮换」，代码却没跟着改。
    // 现在：静止时一张封面也不换，只有鼠标悬停才轮换；关掉动效时也不轮换。
    if (covers.length < 2 || !hovered) return;
    if (motionIsOff()) return;
    const timer = window.setInterval(() => {
      setIndex((current) => (current + 1) % covers.length);
    }, 1200);
    return () => window.clearInterval(timer);
  }, [covers.length, hovered]);

  const totalPages = items.reduce((sum, item) => sum + item.pageCount, 0);

  return (
    <article
      className={`archive-card is-series${holoOn ? " holo-host" : ""}`}
      style={
        holoOn
          ? ({ ["--holo-strength" as string]: holoStrength / 100 } as React.CSSProperties)
          : undefined
      }
      onPointerMove={
        holoOn
          ? (event) => {
              // 1.4.6：镭射跟随指针，直接写 CSS 变量不 setState。
              const rect = event.currentTarget.getBoundingClientRect();
              const x = ((event.clientX - rect.left) / rect.width) * 100;
              const y = ((event.clientY - rect.top) / rect.height) * 100;
              event.currentTarget.style.setProperty("--holo-x", `${x}%`);
              event.currentTarget.style.setProperty("--holo-y", `${y}%`);
            }
          : undefined
      }
      role="button"
      tabIndex={0}
      aria-label={`打开合集 ${series.name}`}
      onClick={() => onOpen(series)}
      onContextMenu={(event) => {
        // 1.6.25（主人：「各个功能没兼容的地方还是太多了」）：
        // 主页合集卡以前完全没有右键，右键会穿透到画廊空白区弹「导入压缩包/刷新视图」，
        // 语义完全不对。现在自带右键，菜单由 LibraryView 统一提供。
        if (!onContextMenu) return;
        event.preventDefault();
        event.stopPropagation();
        onContextMenu(series, event.clientX, event.clientY);
      }}
      onDoubleClick={(event) => {
        // 1.4.20：双击开独立标签页（封面墙 + 拖拽排序）。
        if (!onOpenInTab) return;
        event.preventDefault();
        event.stopPropagation();
        onOpenInTab(series);
      }}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => {
        setHovered(false);
        setIndex(0);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen(series);
        }
      }}
    >
      {holoOn && <span className="holo-layer" aria-hidden="true" />}
      <div className="archive-cover series-cover">
        {covers.length > 0 ? (
          <span
            className="series-cover-blur"
            aria-hidden="true"
            style={{ backgroundImage: `url("${covers[index % covers.length]}")` }}
          />
        ) : null}
        {covers.length > 0 ? (
          covers.map((src, position) => (
            <img
              key={src}
              src={src}
              alt=""
              loading="lazy"
              decoding="async"
              draggable={false}
              className={position === index % covers.length ? "is-active" : ""}
            />
          ))
        ) : (
          <div className="cover-placeholder">
            <BookIcon width={26} height={26} />
            <span>{series.name.slice(0, 1)}</span>
          </div>
        )}

        <span className="format-badge is-series">合集</span>
        {totalPages > 0 && (<span className="page-count-badge">{totalPages} 页</span>)}
              <span className="series-count-badge">
          <BookIcon width={11} height={11} />
          {shownEpisodes} 话
        </span>

        {covers.length > 1 && (
          <span className="series-dots" aria-hidden="true">
            {covers.map((src, position) => (
              <i
                key={src}
                className={position === index % covers.length ? "is-on" : ""}
              />
            ))}
          </span>
        )}
      </div>

      <div className="archive-body">
        <h3 title={series.note ?? series.name}>{series.name}</h3>
        <div className="archive-meta">
          <span>{shownEpisodes} 话</span>
          <span className="meta-dot" />
          <span>{totalPages} 页</span>
          <span className="meta-dot" />
          <span>合集</span>
        </div>
        {series.note && <p className="archive-note">{series.note}</p>}
      </div>
    </article>
  );
}

SeriesCard.displayName = "SeriesCard";

export default memo(SeriesCard);
