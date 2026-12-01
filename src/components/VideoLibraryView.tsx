/**
 * 1.4.0：影匣视频库（同源只读）——影匣形态的主视图。
 *
 * 铁律不变：视频仍在影匣库原位（F:\...\Supervideo），这里只读同一份 vault.db，
 * 不复制、不转码、不另建库。条目信息管理继续由影匣负责。
 *
 * 1.4.0 三件改造：
 * 1. **无限滚动**：划到底自动续载，不再点「加载更多」。哨兵进视口下方 800px
 *    就触发；loading 期间拆掉观察器防重入，载完重挂；列表不满一屏会连发补齐。
 * 2. **中间帧封面**：后端抽视频中间帧存到 C 盘缓存，这里用 vcover:// 读。
 *    外接盘休眠时已缓存的封面照样秒开——这正是「本地懒加载加快启动」。
 * 3. **等待窗口与重试**：外接盘没醒时后端会退避重试 5 次（约 3.7 秒），
 *    这期间显示「正在唤醒外接盘」的等待动画，绝不白屏；失败给重试按钮。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, vcoverUrl, vhumbUrl } from "../api";
import ContextMenu, { SEP, item as menuItem } from "./ContextMenu";
import { holoActiveFor, readHoloStrength } from "./PersonalizeSettings";
import VideoDetailPanel from "./VideoDetailPanel";
import { DownloadIcon } from "./Icons";

interface VideoItem {
  id: number;
  path: string;
  name: string;
  duration: number;
  width: number;
  height: number;
  bytes: number;
  rating: number;
  progress: number;
  completed: boolean;
  favorite: boolean;
  note: string;
  tags: string[];
  thumb: string;
  /** 1.4.0：中间帧封面（本地缓存路径）。空 = 抽不出来，退回 thumb 或占位。 */
  cover: string;
  added_at: number;
}

function humanBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

function humanDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return "—";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

/** 卡片封面：优先中间帧，其次影匣接触表，都没有就首字母占位。 */
function coverSrc(item: VideoItem): string {
  if (item.cover) return vcoverUrl(item.cover);
  if (item.thumb) return vhumbUrl(item.thumb);
  return "";
}

export default function VideoLibraryView({
  active,
  initialCollection = 0,
  collection: collectionProp,
  onCollectionChange,
  refreshToken = 0,
  onOpenDownload,
  onNotify,
}: {
  active: boolean;
  /** 1.3.6 M7-B3：从库概览带进来的影匣收藏夹 id（0 = 全部）。 */
  initialCollection?: number;
  /**
   * 1.4.1：受控收藏夹筛选。侧栏（影匣形态的独立导航）点哪个收藏夹，
   * 这里就跟着筛哪个——以前筛选只能在下拉里点，侧栏点了没反应。
   */
  collection?: number;
  onCollectionChange?: (id: number) => void;
  /** 1.4.1：侧栏「刷新」按钮递增这个值，触发重新拉取。 */
  refreshToken?: number;
  /** 1.4.11：链接下载（与画匣同源，打开同一个下载页）。 */
  onOpenDownload?: () => void;
  /** 1.4.11：详情面板里的提示（播放器退回系统播放器等）。 */
  onNotify?: (message: string, kind?: "info" | "success" | "error") => void;
}) {
  const [items, setItems] = useState<VideoItem[]>([]);
  const [total, setTotal] = useState(0);
  const [root, setRoot] = useState("");
  const [tagged, setTagged] = useState(0);
  const [withThumb, setWithThumb] = useState(0);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("added");
  /** 1.4.5：只看收藏（同步影匣的 favorite 字段）。 */
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  /** 1.4.6：镭射反光（挂载时读一次，避免每张卡都同步读 localStorage）。 */
  const [holoOn] = useState(() => holoActiveFor("video"));
  const [holoStrength] = useState(readHoloStrength);
  /** 1.3.6 M7-B3：按影匣收藏夹筛选（0 = 全部）。1.4.1 起可由侧栏受控。 */
  const [collectionState, setCollectionState] = useState(initialCollection);
  const collection = collectionProp ?? collectionState;
  const setCollection = (id: number) => {
    setCollectionState(id);
    onCollectionChange?.(id);
  };
  const [collections, setCollections] = useState<
    { id: number; name: string; group: string; count: number }[]
  >([]);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [ctx, setCtx] = useState<{ x: number; y: number; item: VideoItem } | null>(null);
  /** 1.4.11：详情面板目标（autoPlay = 双击进来的，直接进沉浸播放）。 */
  const [detailTarget, setDetailTarget] = useState<{ id: number; autoPlay: boolean } | null>(null);
  /** 1.4.0：首次加载（含外接盘唤醒）与「加载更多」分开显示，文案不一样。 */
  const [firstLoad, setFirstLoad] = useState(true);
  const pageSize = 48;

  /** 防重入：哨兵和滚动事件可能同时触发。 */
  const loadingRef = useRef(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  /** 当前查询条件（切条件时重置分页，避免旧结果拼进新结果）。 */
  const queryKeyRef = useRef("");

  const load = useCallback(
    async (nextPage: number, replace: boolean, overrideSearch?: string) => {
      if (loadingRef.current) return;
      loadingRef.current = true;
      setLoading(true);
      setError("");
      try {
        const data = await api.videoLibraryPage({
          search: overrideSearch ?? search,
          sort,
          collection,
          favorite_only: favoriteOnly,
          page: nextPage,
          pageSize,
        });
        setTotal(data.total);
        setRoot(data.root);
        setTagged(data.tagged);
        setWithThumb(data.with_thumb);
        setItems((prev) => (replace ? data.items : [...prev, ...data.items]));
        setPage(nextPage);
      } catch (e) {
        setError(String(e));
        if (replace) setItems([]);
      } finally {
        loadingRef.current = false;
        setLoading(false);
        setFirstLoad(false);
      }
    },
    [search, sort, collection, favoriteOnly],
  );

  useEffect(() => {
    if (!active) return;
    // 收藏夹只读列表：掉盘时返回 error，筛选里就只剩「全部」。
    void api
      .videoCollections()
      .then((data) => setCollections(data.items))
      .catch(() => setCollections([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  /**
   * 1.4.11（管理员点名「画匣切换影匣还是会卡，分离前端和后端数据读取，
   * 不允许白屏出现」）：
   *
   * 以前这个 effect 只要 `active` 变 true 就无条件 `load(1, true)`，
   * 而 `replace=true` 会先把 items 清空——切回来那一下列表整块消失，
   * 等后端查完才重新出现，看起来就是白屏闪一下。
   *
   * 现在分两种情况：
   * - 查询条件没变、手上已经有数据：**不重新拉**，切回来直接是热的；
   * - 条件变了（换排序/收藏夹/只看收藏/手动刷新）：才清空重拉。
   */
  useEffect(() => {
    if (!active) return;
    const key = `${sort}|${collection}|${favoriteOnly}`;
    const changed = queryKeyRef.current !== key;
    if (changed) {
      queryKeyRef.current = key;
      setFirstLoad(true);
      setItems([]);
      setPage(1);
      void load(1, true);
      return;
    }
    // 条件没变：只有手上真的没数据（首次进入 / 上次失败）才去拉。
    if (items.length === 0 && !loadingRef.current) {
      void load(1, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, sort, collection, favoriteOnly, refreshToken]);

  const runSearch = () => {
    setFirstLoad(true);
    setItems([]);
    setPage(1);
    void load(1, true);
  };

  /**
   * 1.4.0 无限滚动：哨兵进视口下方 800px 就续载。
   *
   * 三条防呆（影匣 0.1.13 踩过的坑）：
   * - loading 期间拆掉观察器，避免一次滚动连发好几页；
   * - 载完重挂，且列表不满一屏时会立刻再次触发，自动补齐；
   * - 已经到底（items.length >= total）就不再挂。
   */
  useEffect(() => {
    if (!active) return;
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    if (items.length >= total || total === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        if (loadingRef.current) return;
        observer.disconnect();
        void load(page + 1, false);
      },
      { rootMargin: "0px 0px 800px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [active, items.length, total, page, load]);

  const play = (item: VideoItem) => void api.videoOpen(item.path).catch((e) => setError(String(e)));
  const reveal = (item: VideoItem) => void api.videoReveal(item.path).catch(() => {});

  /**
   * 1.4.11：单击开详情、双击进沉浸播放——和画匣卡片同一套节奏。
   *
   * 管理员点名「影匣内视频详情套用画匣的方式，给双击展开沉浸阅读留时间，
   * 单击展开浏览器给一定时延等待双击」。所以：
   * - 单击先挂一个 240ms 定时器，到点才开详情；
   * - 双击立刻清掉定时器、直接开详情并进沉浸播放（autoPlay）。
   * 以前是 `onDoubleClick` 直接 `video_open` 甩给 VLC，单击什么都不做。
   */
  const clickTimerRef = useRef<number | null>(null);
  const clearClickTimer = () => {
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
  };
  useEffect(() => clearClickTimer, []);

  const openDetail = useCallback((item: VideoItem, autoPlay: boolean) => {
    setDetailTarget({ id: item.id, autoPlay });
  }, []);

  const handleCardClick = (item: VideoItem) => {
    clearClickTimer();
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;
      openDetail(item, false);
    }, 240);
  };

  const handleCardDoubleClick = (item: VideoItem) => {
    clearClickTimer();
    openDetail(item, true);
  };

  const cards = useMemo(
    () =>
      items.map((item) => {
        const src = coverSrc(item);
        return (
          <div
            className={`vl-card${holoOn ? " holo-host" : ""}`}
            key={item.id}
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
            onClick={() => handleCardClick(item)}
            onDoubleClick={() => handleCardDoubleClick(item)}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setCtx({ x: event.clientX, y: event.clientY, item });
            }}
            title={`${item.name}\n单击看详情 · 双击直接播 · 右键更多`}
          >
            {holoOn && <span className="holo-layer" aria-hidden="true" />}
            <div className="vl-thumb">
              {src ? (
                <img src={src} alt="" loading="lazy" />
              ) : (
                <div className="vl-thumb-fallback">
                  <span>{item.name.slice(0, 1).toUpperCase()}</span>
                </div>
              )}
              <span className="vl-duration">{humanDuration(item.duration)}</span>
              {item.completed ? <span className="vl-badge is-done">已看完</span> : null}
              {item.favorite ? <span className="vl-badge is-fav">★</span> : null}
            </div>
            <div className="vl-meta">
              <strong className="vl-name">{item.name}</strong>
              <span className="vl-sub">
                {item.width > 0 ? `${item.width}×${item.height}` : "分辨率未知"} · {humanBytes(item.bytes)}
                {item.rating > 0 ? ` · 评分 ${item.rating}` : ""}
              </span>
              {item.tags.length > 0 ? (
                <div className="vl-tags">
                  {item.tags.slice(0, 7).map((tag) => (
                    <span className="vl-tag" key={tag}>
                      {tag}
                    </span>
                  ))}
                  {item.tags.length > 7 ? <span className="vl-tag">+{item.tags.length - 7}</span> : null}
                </div>
              ) : (
                <span className="vl-sub is-dim">没有 tag</span>
              )}
              {item.note ? <span className="vl-note">{item.note}</span> : null}
            </div>
          </div>
        );
      }),
    [items],
  );

  return (
    <div className="vl-wrap">
      <header className="vl-head">
        <div>
          <h2>视频库</h2>
          <p className="vl-root" title={root}>
            同源只读：{root || "影匣库"} · 共 {total} 个视频 · {tagged} 个有 tag · {withThumb} 个有缩略图
          </p>
        </div>
        <div className="vl-tools">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") runSearch();
            }}
            placeholder="搜索文件名 / tag / 备注，回车"
            spellCheck={false}
          />
          <select
            value={collection}
            onChange={(e) => setCollection(Number(e.target.value))}
            title="只看影匣的某个收藏夹（同源只读）"
          >
            <option value={0}>全部收藏夹</option>
            {collections.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.group ? `${entry.group} / ` : ""}
                {entry.name}（{entry.count}）
              </option>
            ))}
          </select>
          <select value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="added">最近入库</option>
            <option value="duration">时长</option>
            <option value="rating">评分</option>
            <option value="name">文件名</option>
          </select>
          {/* 1.4.5：只看收藏——同步影匣的 favorite 字段。 */}
          <button
            type="button"
            className={`btn btn-compact${favoriteOnly ? " btn-primary" : ""}`}
            onClick={() => setFavoriteOnly((v) => !v)}
            title="只看影匣里标了收藏的视频"
          >
            ★ 只看收藏
          </button>
          <button type="button" className="btn btn-primary btn-compact" onClick={runSearch}>
            搜索
          </button>
          {/* 1.4.11：链接下载（与画匣同源）——影匣以前没有这个入口，
              管理员点名要补。点开的是同一个下载页，下完按分类进影匣。 */}
          {onOpenDownload ? (
            <button
              type="button"
              className="btn btn-ghost btn-compact"
              onClick={onOpenDownload}
              title="贴作品页链接，下载整本并入库（与画匣同一个下载器）"
            >
              <DownloadIcon width={13} height={13} />
              链接下载
            </button>
          ) : null}
        </div>
      </header>

      {/* 1.4.0：外接盘唤醒等待窗口。绝不白屏——先给动画和说明，再给重试。 */}
      {firstLoad && loading ? (
        <div className="vl-wait">
          <div className="vl-wait-ring" aria-hidden="true" />
          <p className="vl-wait-title">正在读取影匣库…</p>
          <p className="vl-sub">
            视频库在外接盘上，机械盘休眠时唤醒要几秒。已经在自动重试，不用管它。
          </p>
        </div>
      ) : null}

      {error ? (
        <div className="vl-error-box">
          <p className="vl-error">{error}</p>
          <button
            type="button"
            className="btn btn-primary btn-compact"
            onClick={() => {
              setFirstLoad(true);
              setItems([]);
              setPage(1);
              void load(1, true);
            }}
          >
            重试
          </button>
        </div>
      ) : null}

      {!loading && !error && items.length === 0 ? (
        <div className="vl-empty">
          <p>没有查到视频。</p>
          <p className="vl-sub">先在影匣里下载/入库视频，这里读的是同一个库，不会复制文件。</p>
        </div>
      ) : null}

      <div className="vl-grid" ref={gridRef}>
        {cards}
      </div>

      {/* 无限滚动哨兵：进视口下方 800px 自动续载，不再需要「加载更多」按钮。 */}
      {items.length < total ? (
        <div className="vl-sentinel" ref={sentinelRef}>
          {loading ? (
            <>
              <span className="vl-dot" aria-hidden="true" />
              <span className="vl-sub">正在加载…（{items.length}/{total}）</span>
            </>
          ) : null}
        </div>
      ) : items.length > 0 ? (
        <p className="vl-end">已经到底了 · 共 {total} 个</p>
      ) : null}

      {ctx ? (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          entries={[
            menuItem("看详情", () => openDetail(ctx.item, false)),
            menuItem("内置播放", () => openDetail(ctx.item, true)),
            menuItem("用系统播放器打开", () => play(ctx.item)),
            menuItem("在资源管理器中定位", () => reveal(ctx.item)),
            SEP,
            menuItem("复制文件路径", () => {
              void navigator.clipboard?.writeText(ctx.item.path).catch(() => {});
            }),
            menuItem(
              "复制全部 tag",
              () => {
                void navigator.clipboard?.writeText(ctx.item.tags.join(", ")).catch(() => {});
              },
              { disabled: ctx.item.tags.length === 0 },
            ),
            menuItem(
              "只筛这个 tag",
              () => {
                const tag = ctx.item.tags[0] ?? "";
                setSearch(tag);
                setFirstLoad(true);
                setItems([]);
                setPage(1);
                void load(1, true, tag);
              },
              { disabled: ctx.item.tags.length === 0 },
            ),
          ]}
          onClose={() => setCtx(null)}
        />
      ) : null}

      {/* 1.4.11：视频详情面板（单击延迟打开 / 双击直接进沉浸播放）。 */}
      {detailTarget ? (
        <VideoDetailPanel
          id={detailTarget.id}
          autoPlay={detailTarget.autoPlay}
          onClose={() => setDetailTarget(null)}
          onNotify={onNotify}
        />
      ) : null}
    </div>
  );
}
