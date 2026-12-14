import { cardWheel, chooseFolder } from "./CardWheel";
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
import { useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { assetUrl, api, vcoverUrl, vhumbUrl } from "../api";
import { motionIsOff, startViewTransition } from "../motion";
import { startHoverPreview, stopHoverPreview } from "./VideoHoverPreview";
import { showDropHint, hideDropHint, createCardGhost, findCardAt, findDropHostAt, followCardGhost } from "../card-drag";
import { dragRegionProps } from "../window-drag";
import ContextMenu, { SEP, item as menuItem } from "./ContextMenu";
import { holoActiveFor, readHoloStrength } from "./PersonalizeSettings";
import VideoDetailPanel, {
  prefetchVideoDetail,
  type OriginRect,
  type VideoSeed,
} from "./VideoDetailPanel";
import { CloseIcon, DownloadIcon, SearchIcon } from "./Icons";

/**
 * 1.4.20：影匣列表的 stale-while-revalidate 缓存（模块级）。
 *
 * 管理员点名「退出画匣一段时间后进入影匣还是要加载，能不能保存状态，
 * 后台懒检测更新，当预览到对应界面时还是用之前保存的数据，
 * 但是发送了数据更新请求后台加载，等数据都加载好了再瞬间替换」。
 *
 * 做法：切走再切回来时先用缓存**瞬间渲染**（不白屏、不转圈），
 * 同时后台发一次查询，回来再替换——用户看到的是「立刻有内容」。
 *
 * 放模块级（不是组件 state）：组件卸载重挂也能命中，
 * 这正是「退出画匣一段时间后进入影匣还是要加载」要解决的。
 * 上限 8 个查询条件，够覆盖常用组合，又不会无限涨。
 */
interface VideoListCacheEntry {
  items: unknown[];
  total: number;
  root: string;
  tagged: number;
  withThumb: number;
  at: number;
}
const VIDEO_LIST_CACHE = new Map<string, VideoListCacheEntry>();
const VIDEO_LIST_CACHE_LIMIT = 8;

function rememberVideoList(key: string, entry: VideoListCacheEntry): void {
  VIDEO_LIST_CACHE.set(key, entry);
  if (VIDEO_LIST_CACHE.size > VIDEO_LIST_CACHE_LIMIT) {
    const oldest = VIDEO_LIST_CACHE.keys().next().value;
    if (oldest !== undefined) VIDEO_LIST_CACHE.delete(oldest);
  }
}
import {
  CARD_SIZE_EVENT,
  clampCardWidth,
  gridTemplateFor,
  readCardSize,
  stepFromWheel,
  writeCardSize,
} from "../card-size";
import {
  MARQUEE_MIN_PX,
  cardsInRect,
  mergeSelection,
  rectFromPoints,
} from "../marquee";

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

/**
 * 1.4.28：下一页预取缓存。
 *
 * 「视频加载速度有待优化」的主因是滚动到底才开始查——外接盘 + IPC 一轮
 * 几百毫秒，用户看到的就是空白等图。这里在空闲时把下一页先查好放内存，
 * 真滚到时立刻出，不再转圈。
 */
const PAGE_CACHE = new Map<string, { at: number; data: VideoPageData }>();
const PAGE_CACHE_TTL_MS = 60_000;

interface VideoPageData {
  total: number;
  root: string;
  tagged: number;
  with_thumb: number;
  items: VideoItem[];
}

function pageKey(search: string, sort: string, collection: number, favoriteOnly: boolean, page: number) {
  return `${search}|${sort}|${collection}|${favoriteOnly}|${page}`;
}

/** 卡片封面：优先中间帧，其次影匣接触表，都没有就首字母占位。 */
/**
 * 1.5.21（主人 2026-12-08 点名「影匣的视频卡面有很多不会自动加载」）：
 *
 * 根因两条：
 * 1. 封面是后台 ffmpeg 抽帧，列表返回时多半还没抽好（cover 为空），
 *    以前页面只在首次渲染时取一次，抽好后没人通知 → 永远显示占位。
 * 2. `<img loading="lazy">` 在内容区里经常压根不触发加载。
 *
 * 修法：没有封面时轮询 `video_cover_file`（1.2s / 3.5s / 8s / 15s），
 * 抽好就自动换上；加载失败也重试三次；并且去掉 lazy。
 */
function CoverImage({ item }: { item: VideoItem }) {
  const [src, setSrc] = useState(() => coverSrc(item));
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    setSrc(coverSrc(item));
    setRetry(0);
  }, [item.cover, item.thumb]);
  useEffect(() => {
    if (src) return;
    let cancelled = false;
    const timers = [1200, 3500, 8000, 15000, 22000].map((ms) =>
      window.setTimeout(() => {
        void api
          .videoCoverFile(item.id)
          .then((name) => {
            if (cancelled) return;
            if (name) {
              setSrc(vcoverUrl(name));
              return;
            }
            // 1.5.22（主人：「影匣部分视频卡片壁纸不会加载」）：
            // 22 秒还没抽出来，说明后台抽帧没成功（时长探不到 / 首帧黑）。
            // 这里主动要求按 10% 位置重抽一次，抽完再问一次结果。
            if (ms < 22000 || !(item.duration > 0)) return;
            void api
              .videoCaptureCover(item.id, Math.min(30, Math.max(1, item.duration * 0.1)))
              .then(() => {
                window.setTimeout(() => {
                  void api
                    .videoCoverFile(item.id)
                    .then((again) => {
                      if (!cancelled && again) setSrc(vcoverUrl(again));
                    })
                    .catch(() => {});
                }, 2500);
              })
              .catch(() => {});
          })
          .catch(() => {});
      }, ms),
    );
    return () => {
      cancelled = true;
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [src, item.id]);
  if (!src) {
    return (
      <div className="vl-thumb-fallback">
        <span>{item.name.slice(0, 1).toUpperCase()}</span>
      </div>
    );
  }
  return (
    <img
      src={retry ? `${src}?r=${retry}` : src}
      alt=""
      decoding="async"
      onError={() => {
        if (retry < 3) window.setTimeout(() => setRetry((n) => n + 1), 1000);
      }}
    />
  );
}

function coverSrc(item: VideoItem): string {
  if (item.cover) return vcoverUrl(item.cover);
  if (item.thumb) return vhumbUrl(item.thumb);
  return "";
}

/**
 * 1.5.24：悬停 200ms 就先把详情查进缓存。
 *
 * 主人在列表上「看一眼 → 双击」，从悬停到双击一般 400ms 以上，
 * 这段时间足够把 open DB + 25 列查完。真正打开时命中缓存，
 * 双击的那一帧只做「画面板」，不再等磁盘 —— 这是去卡顿的第一段。
 */
let preloadTimer = 0;
function schedulePrefetch(id: number): void {
  window.clearTimeout(preloadTimer);
  preloadTimer = window.setTimeout(() => prefetchVideoDetail(id), 200);
}

export default function VideoLibraryView({
  active,
  initialCollection = 0,
  collection: collectionProp,
  onCollectionChange,
  refreshToken = 0,
  onOpenDownload,
  onNotify,
  activeFolderPath,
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
  /** 1.4.16：当前选中的「文件管理」物理目录（显示真实路径用）。 */
  activeFolderPath?: string;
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
  /**
   * 1.4.21：一行几个视频卡片（Ctrl+滚轮调，2~18）。
   *
   * 管理员点名「影匣画匣的卡面独立大小还未成功应用，两边要能够单独配置」——
   * 以前和画匣共用同一个 key，调一边另一边跟着变。现在各存各的（scope=video）。
   */
  const [cardsPerRow, setCardsPerRow] = useState(() => readCardSize("video"));
  /**
   * 1.4.19：视频卡片是否显示详情（分辨率/体积/评分/tag/备注）。
   * 默认关——一屏看下来全是字，封面反而被挤小。设置里可开。
   */
  const [showCardInfo, setShowCardInfo] = useState(() => {
    try {
      return window.localStorage.getItem("huaxia.video.cardInfo") === "1";
    } catch {
      return false;
    }
  });
  /**
   * 1.4.14：影匣多选（管理员点名「框选动作补全，本质多选，可搭配 ctrl 选和
   * shift 选，影画匣同步更新」）。
   *
   * 以前影匣一张都选不了——只能一个个点开。现在：
   * - Ctrl/Shift+点击 = 加选/减选；
   * - 空白处拖框 = 框选（Ctrl 拖为追加）；
   * - 选中后底部出现操作条（复制路径 / 定位 / 加入待看）。
   */
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [anchorId, setAnchorId] = useState<number | null>(null);
  const marqueeRef = useRef<HTMLDivElement | null>(null);
  const [marqueeActive, setMarqueeActive] = useState(false);
  /** 1.3.6 M7-B3：按影匣收藏夹筛选（0 = 全部）。1.4.1 起可由侧栏受控。 */
  const [collectionState, setCollectionState] = useState(initialCollection);
  const collection = collectionProp ?? collectionState;
  const setCollection = (id: number) => {
    setCollectionState(id);
    onCollectionChange?.(id);
  };
  /**
   * 1.5.24：离开收藏夹后「整理顺序」自动退回最近入库——
   * 全部视频没有稳定的手工位次，留着这个选项只会查出一个奇怪的顺序。
   */
  useEffect(() => {
    if (collection === 0 && sort === "manual") setSort("added");
  }, [collection, sort]);
  const [collections, setCollections] = useState<
    { id: number; name: string; group: string; count: number }[]
  >([]);
  const [page, setPage] = useState(1);
  /** 1.5.24：已加载到第几页（回调里要读，state 会滞后一拍）。 */
  const pageRef = useRef(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [ctx, setCtx] = useState<{ x: number; y: number; item: VideoItem } | null>(null);
  /** 1.4.11：详情面板目标（autoPlay = 双击进来的，直接进沉浸播放）。 */
  const [detailTarget, setDetailTarget] = useState<{
    id: number;
    autoPlay: boolean;
    /** 1.5.24：列表字段 + 卡片矩形，用来秒开与展开动画。 */
    seed?: VideoSeed | null;
    originRect?: OriginRect | null;
  } | null>(null);
  /**
   * 1.4.20（管理员点名「影匣的框选播放没有排序队列，无法按需开始播放多个视频，
   * 只能一个一个放」）：
   *
   * 框选一批视频后，按**选中顺序**组成播放队列，从第一个开始连续播；
   * 播完一个自动接下一个，不用一个个点。
   *
   * 队列存在 state 里，详情面板通过 props 拿到「当前是第几个 / 共几个」，
   * 播完自动切下一个（见 VideoDetailPanel 的 onEnded）。
   */
  const [playQueue, setPlayQueue] = useState<number[]>([]);
  const [queueIndex, setQueueIndex] = useState(0);
  /** 1.5.21：播放模式（队列 / 循环 / 随机），记忆在 localStorage。 */
  const [playMode, setPlayMode] = useState<"queue" | "loop" | "shuffle">(() => {
    try {
      const saved = window.localStorage.getItem("huaxia.video.playMode");
      if (saved === "loop" || saved === "shuffle") return saved;
    } catch { /* 读不到就用默认 */ }
    return "queue";
  });
  const changePlayMode = useCallback((mode: "queue" | "loop" | "shuffle") => {
    setPlayMode(mode);
    try { window.localStorage.setItem("huaxia.video.playMode", mode); } catch { /* 写不了就算了 */ }
  }, []);
  /** 1.4.0：首次加载（含外接盘唤醒）与「加载更多」分开显示，文案不一样。 */
  const [firstLoad, setFirstLoad] = useState(true);
  const pageSize = 48;

  /** 防重入：哨兵和滚动事件可能同时触发。 */
  const loadingRef = useRef(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  /** 1.5.24：最外层滚动容器（刷新后要把滚动位置还原，不许跳回顶部）。 */
  const wrapRef = useRef<HTMLDivElement | null>(null);
  /** 当前查询条件（切条件时重置分页，避免旧结果拼进新结果）。 */
  const queryKeyRef = useRef("");


  /**
   * 1.4.20：切回来时先用缓存瞬间渲染（stale-while-revalidate 的 stale 半段）。
   *
   * 只在「条件没变、手上没数据」时灌缓存——有数据就不覆盖，
   * 免得把用户正在看的新结果顶回旧的。
   */
  useEffect(() => {
    if (!active) return;
    if (items.length > 0) return;
    const key = `${search}|${sort}|${collection}|${favoriteOnly}`;
    const hit = VIDEO_LIST_CACHE.get(key);
    if (!hit) return;
    setItems(hit.items as typeof items);
    setTotal(hit.total);
    setRoot(hit.root);
    setTagged(hit.tagged);
    setWithThumb(hit.withThumb);
    setFirstLoad(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const load = useCallback(
    async (nextPage: number, replace: boolean, overrideSearch?: string) => {
      if (loadingRef.current) return;
      loadingRef.current = true;
      setLoading(true);
      setError("");
      try {
        const key = pageKey(overrideSearch ?? search, sort, collection, favoriteOnly, nextPage);
        const cachedPage = PAGE_CACHE.get(key);
        const useCache =
          !replace && cachedPage && Date.now() - cachedPage.at < PAGE_CACHE_TTL_MS;
        const data = useCache
          ? cachedPage.data
          : await api.videoLibraryPage({
              search: overrideSearch ?? search,
              sort,
              collection,
              favorite_only: favoriteOnly,
              page: nextPage,
              pageSize,
            });
        if (!useCache) {
          PAGE_CACHE.set(key, { at: Date.now(), data });
          if (PAGE_CACHE.size > 24) {
            const oldest = [...PAGE_CACHE.entries()].sort((a, b) => a[1].at - b[1].at)[0];
            if (oldest) PAGE_CACHE.delete(oldest[0]);
          }
        }
        setTotal(data.total);
        setRoot(data.root);
        setTagged(data.tagged);
        setWithThumb(data.with_thumb);
        setItems((prev) => {
          if (replace) return data.items;
          /*
            1.5.24：续载时去重。
            回收站是「就地摘掉」，被删的条目从列表里消失后，后端每页的 OFFSET
            会整体前移一格，下一页的开头会把人已经看过的条目再带回来一次。
            这里按 id 去重，滚动续载不会出现重影。
          */
          const seen = new Set(prev.map((entry) => entry.id));
          return [...prev, ...data.items.filter((entry) => !seen.has(entry.id))];
        });
        setPage(nextPage);
        pageRef.current = nextPage;
        // 1.4.20：第一页写进缓存，下次切回来先用它瞬间渲染。
        if (replace && nextPage === 1) {
          rememberVideoList(
            `${overrideSearch ?? search}|${sort}|${collection}|${favoriteOnly}`,
            {
              items: data.items,
              total: data.total,
              root: data.root,
              tagged: data.tagged,
              withThumb: data.with_thumb,
              at: Date.now(),
            },
          );
        }
        // 1.4.28：还有下一屏就趁空闲预取，滚到底直接出图。
        const loadedCount = nextPage * pageSize;
        if (loadedCount < data.total) {
          const prefetch = () => {
            const key = pageKey(overrideSearch ?? search, sort, collection, favoriteOnly, nextPage + 1);
            if (PAGE_CACHE.has(key)) return;
            void api
              .videoLibraryPage({
                search: overrideSearch ?? search,
                sort,
                collection,
                favorite_only: favoriteOnly,
                page: nextPage + 1,
                pageSize,
              })
              .then((next) => PAGE_CACHE.set(key, { at: Date.now(), data: next }))
              .catch(() => {});
          };
          const idle = window as unknown as {
            requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void;
          };
          if (idle.requestIdleCallback) {
            idle.requestIdleCallback(prefetch, { timeout: 1500 });
          } else {
            window.setTimeout(prefetch, 400);
          }
        }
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

  /** 当前查询条件的前缀（PAGE_CACHE 的 key 由它 + 页码组成）。 */
  const cachePrefix = `${search}|${sort}|${collection}|${favoriteOnly}|`;

  /**
   * 1.5.24（主人 2026-12-08「移入回收站后会自动翻页到最顶了，不方便继续修改」）：
   *
   * 以前移入回收站、改评分、加收藏之后统一走 `load(1, true)`——
   * items 被换成第 1 页那 48 条，已加载的 2~3 屏全丢，滚动条被夹回顶部，
   * 连着整理一排视频时每点一次就得重新滚回来。
   *
   * 现在分两条路：
   * - `dropFromList`：软删/移出之后**就地摘掉**这几张卡，页数与滚动位置都不动；
   * - `refreshWindow`：其它改动（评分/收藏/收藏夹）重新拉**已加载的那几页**，
   *   拉完把滚动位置还原（列表高度基本不变，不会跳）。
   */
  const dropFromList = useCallback((ids: number[]) => {
    if (ids.length === 0) return;
    const gone = new Set(ids);
    setItems((prev) => prev.filter((entry) => !gone.has(entry.id)));
    setTotal((prev) => Math.max(0, prev - ids.length));
    setSelectedIds((prev) => prev.filter((id) => !gone.has(id)));
    // 缓存里也摘掉，否则「加载更多」会把已经删掉的条目再拼回来。
    for (const key of [...PAGE_CACHE.keys()]) {
      if (!key.startsWith(cachePrefix)) continue;
      const hit = PAGE_CACHE.get(key);
      if (!hit) continue;
      PAGE_CACHE.set(key, {
        at: hit.at,
        data: {
          ...hit.data,
          total: Math.max(0, hit.data.total - ids.length),
          items: hit.data.items.filter((entry) => !gone.has(entry.id)),
        },
      });
    }
  }, [cachePrefix]);

  const refreshWindow = useCallback(async () => {
    const pageCount = Math.max(1, pageRef.current);
    const scroller = wrapRef.current;
    const top = scroller?.scrollTop ?? 0;
    loadingRef.current = true;
    try {
      const pages: VideoPageData[] = [];
      for (let index = 1; index <= pageCount; index += 1) {
        const data = await api.videoLibraryPage({
          search,
          sort,
          collection,
          favorite_only: favoriteOnly,
          page: index,
          pageSize,
        });
        pages.push(data);
        PAGE_CACHE.set(pageKey(search, sort, collection, favoriteOnly, index), {
          at: Date.now(),
          data,
        });
      }
      const first = pages[0];
      if (!first) return;
      const seen = new Set<number>();
      const merged = pages
        .flatMap((entry) => entry.items)
        .filter((entry) => {
          if (seen.has(entry.id)) return false;
          seen.add(entry.id);
          return true;
        });
      setTotal(first.total);
      setRoot(first.root);
      setTagged(first.tagged);
      setWithThumb(first.with_thumb);
      setItems(merged);
      setPage(pageCount);
      pageRef.current = pageCount;
      rememberVideoList(`${search}|${sort}|${collection}|${favoriteOnly}`, {
        items: first.items,
        total: first.total,
        root: first.root,
        tagged: first.tagged,
        withThumb: first.with_thumb,
        at: Date.now(),
      });
      // 位置还原放到下一帧：刚换完 items 时高度还没算出来。
      window.requestAnimationFrame(() => {
        if (scroller) scroller.scrollTop = top;
      });
    } catch {
      // 刷新失败不动现状：列表还是原来那份，不把用户的位置弄丢。
    } finally {
      loadingRef.current = false;
    }
  }, [collection, favoriteOnly, search, sort]);

  /**
   * 1.5.24：详情里连点几颗星会连发几次刷新——合并成一次（350ms 内多次只跑一遍），
   * 免得列表被反复重排、封面闪。
   */
  const changeTimerRef = useRef(0);
  const scheduleWindowRefresh = useCallback(() => {
    window.clearTimeout(changeTimerRef.current);
    changeTimerRef.current = window.setTimeout(() => {
      void refreshWindow();
    }, 350);
  }, [refreshWindow]);
  useEffect(() => () => window.clearTimeout(changeTimerRef.current), []);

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
   * 1.4.14：Ctrl+滚轮调卡片大小（与画匣同一套逻辑、同一份设置）。
   *
   * 只在影匣可见时接管；累计 delta 到 80 才动一格，触控板小步长也能用。
   */
  useEffect(() => {
    if (!active) return;
    let accumulated = 0;
    let resetTimer = 0;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      if (
        (event.target as HTMLElement | null)?.closest(
          "[role='dialog'], .modal-backdrop",
        )
      ) {
        return;
      }
      event.preventDefault();
      accumulated += event.deltaY;
      window.clearTimeout(resetTimer);
      resetTimer = window.setTimeout(() => {
        accumulated = 0;
      }, 220);
      if (Math.abs(accumulated) < 80) return;
      const delta = accumulated;
      accumulated = 0;
      setCardsPerRow((current) =>
        writeCardSize(stepFromWheel(current, delta, "video"), "video"),
      );
    };
    window.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => {
      window.removeEventListener("wheel", onWheel, true);
      window.clearTimeout(resetTimer);
    };
  }, [active]);

  // 1.4.19：设置页改了「视频卡片显示详情」，这里跟着同步。
  useEffect(() => {
    const sync = () => {
      try {
        setShowCardInfo(window.localStorage.getItem("huaxia.video.cardInfo") === "1");
      } catch {
        // 读不到就保持现状
      }
    };
    window.addEventListener("huaxia:video-card-info", sync);
    return () => window.removeEventListener("huaxia:video-card-info", sync);
  }, []);

  // 设置页改了影匣卡片大小，这里跟着同步；画匣那份不关我事。
  useEffect(() => {
    const sync = (event: Event) => {
      const detail = (event as CustomEvent<{ scope: string; value: number }>)
        .detail;
      if (!detail || detail.scope !== "video") return;
      if (typeof detail.value === "number") {
        setCardsPerRow(clampCardWidth(detail.value, "video"));
      }
    };
    window.addEventListener(CARD_SIZE_EVENT, sync);
    return () => window.removeEventListener(CARD_SIZE_EVENT, sync);
  }, []);

  /**
   * 1.4.21（管理员点名「拖了，框住了，没选中，多选状态之间没了，
   * 和拖画集未成功应用状态一样，这样的框选根本没起作用」）：
   *
   * 影匣这边比画匣更糟——框选松手后浏览器补发的 click 落在卡片上，
   * 直接走 handleCardClick 把详情打开了，选区看着像「没了」。
   *
   * 修法：框选/拖拽结束时记时间戳，卡片 click 在 300ms 内忽略。
   */
  const suppressCardClickRef = useRef(0);

  /**
   * 1.4.14：影匣框选（与画匣同一套 marquee 工具）。
   *
   * 空白处按下拖动画框，框到的视频实时选中；Ctrl 拖为追加。
   */
  /** 1.5.21：一键合并选中的视频（按列表顺序）。 */
  const [merging, setMerging] = useState(false);
  const mergeSelected = useCallback(async () => {
    const ordered = items.filter((entry) => selectedIds.includes(entry.id));
    if (ordered.length < 2 || merging) return;
    setMerging(true);
    try {
      const out = await api.videoMerge(ordered.map((entry) => entry.path));
      onNotify?.(`已合并 ${ordered.length} 个视频：${out}`, "success");
      setSelectedIds([]);
      void load(1, true);
    } catch (e) {
      onNotify?.(`合并失败：${String(e)}`, "error");
    } finally {
      setMerging(false);
    }
  }, [items, selectedIds, merging, onNotify]);

  const startMarquee = useCallback(
    (event: React.PointerEvent) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement;
      if (
        target.closest(
          "[data-card-id], button, input, select, textarea, a, [role='dialog'], .modal-backdrop",
        )
      ) {
        return;
      }
      const startX = event.clientX;
      const startY = event.clientY;
      const additive = event.ctrlKey || event.metaKey || event.shiftKey;
      const baseSelection = additive ? [...selectedIds] : [];
      let started = false;
      const box = marqueeRef.current;
      const grid = gridRef.current;

      /*
        1.4.20（管理员点名「影匣框选还会选中一堆文本」）：

        根因：框选是 pointer 事件自己实现的，浏览器不知道我们在拖框，
        于是按默认行为做**文本选择**——拖过卡片标题、tag、文件名时全被选蓝。

        修法两条一起上：
        1. pointerdown 立刻 preventDefault（阻止默认的文本选择起点）；
        2. 拖框期间给 body 加 is-marquee-dragging（CSS 里 user-select:none），
           松手摘掉。只靠 CSS 不够——选择起点在 pointerdown 那一刻就定了。
      */
      event.preventDefault();
      document.body.classList.add("is-marquee-dragging");
      // 清掉可能已经存在的选区（上一次拖框残留）。
      window.getSelection()?.removeAllRanges();

      const onMove = (moveEvent: PointerEvent) => {
        const rect = rectFromPoints(startX, startY, moveEvent.clientX, moveEvent.clientY);
        if (!started) {
          if (rect.width < MARQUEE_MIN_PX && rect.height < MARQUEE_MIN_PX) return;
          started = true;
          setMarqueeActive(true);
        }
        if (box) {
          box.style.display = "block";
          box.style.left = `${rect.left}px`;
          box.style.top = `${rect.top}px`;
          box.style.width = `${rect.width}px`;
          box.style.height = `${rect.height}px`;
        }
        setSelectedIds(mergeSelection(baseSelection, cardsInRect(grid, rect), additive));
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", finish, true);
        if (box) box.style.display = "none";
        setMarqueeActive(false);
        document.body.classList.remove("is-marquee-dragging");
        // 1.4.21：屏蔽松手后浏览器补发的 click，否则卡片详情当场弹出来。
        if (started) suppressCardClickRef.current = performance.now();
      };

      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", finish, true);
    },
    [selectedIds],
  );

  /** 1.4.14：Ctrl/Shift+点击加选；普通点击走原来的「单击看详情」。 */
  const toggleSelect = useCallback(
    (id: number, event: React.MouseEvent) => {
      if (event.ctrlKey || event.metaKey) {
        setSelectedIds((previous) =>
          previous.includes(id)
            ? previous.filter((entry) => entry !== id)
            : [...previous, id],
        );
        setAnchorId(id);
        return;
      }
      if (event.shiftKey && anchorId !== null) {
        // Shift：按当前列表顺序取区间（对齐资源管理器）。
        const order = items.map((entry) => entry.id);
        const from = order.indexOf(anchorId);
        const to = order.indexOf(id);
        if (from >= 0 && to >= 0) {
          const [lo, hi] = from <= to ? [from, to] : [to, from];
          setSelectedIds(order.slice(lo, hi + 1));
          return;
        }
      }
      setSelectedIds([id]);
      setAnchorId(id);
    },
    [anchorId, items],
  );

  /**
   * 1.5.26（主人 2026-12-08 第四轮）：
   * 「影匣卡片拖拽不实时，画匣那边也是这样，我要的是卡片封面直接跟着鼠标走，
   *   原地空着留虚线框」+「拖拽后对应功能无法实现（新标签 / 管理标签 / 回收站）」。
   *
   * 两条根因：
   * 1. 幽灵只有一个写着标题的小标签 —— 封面不跟手，看起来就不像在拖卡片；
   * 2. 落点判定用 `elementFromPoint`（只取最上面一层），任何浮层（幽灵、
   *    插入线、提示条）都会把真落点挡掉；再加上插入线的 `insertAnchor`
   *    分支建立在 `!host` 之上，落点找不到时拖到哪儿都没反应。
   *
   * 现在：
   * - 幽灵 = 卡片**克隆**（封面/标题/角标都在），1:1 跟手，不插值；
   * - 原地原卡片只留流动虚线框（内容隐藏）；
   * - 落点用 `elementsFromPoint` 整摞扫，跳过幽灵，显式落点优先；
   * - 找到落点就点亮它，松手按 `data-drop-action` 分发；找不到再考虑卡间排序。
   */
  const startVideoDrag = useCallback(
    (item: VideoItem, event: React.PointerEvent) => {
      if (event.button !== 0) return;
      if ((event.target as HTMLElement).closest("button, input, select, textarea, a")) return;
      const startX = event.clientX;
      const startY = event.clientY;
      const startedAt = performance.now();
      const originEl = event.currentTarget as HTMLElement;
      const dragIds = selectedIds.includes(item.id) ? [...selectedIds] : [item.id];
      const manualSort = sort === "manual" && collection > 0;

      let moved = false;
      let ghost: HTMLElement | null = null;
      let badge: HTMLSpanElement | null = null;
      let lastHost: HTMLElement | null = null;
      let insertAnchor: { id: number; before: boolean } | null = null;

      const line = document.createElement("div");
      line.className = "vl-insert-line";
      line.style.display = "none";
      document.body.appendChild(line);

      const cleanup = () => {
        line.remove();
        hideDropHint();
        window.removeEventListener("blur", cancel);
        originEl.classList.remove("is-drag-origin");
        document.body.classList.remove("is-card-dragging");
      };

      const highlight = (host: HTMLElement | null) => {
        if (lastHost === host) return;
        lastHost?.classList.remove("is-drop-hover");
        host?.classList.add("is-drop-hover");
        lastHost = host;
      };

      const onMove = (moveEvent: PointerEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        if (!moved) {
          if (Math.hypot(dx, dy) < 12) return;
          if (performance.now() - startedAt < 120) return;
          moved = true;
          originEl.classList.add("is-drag-origin");
          document.body.classList.add("is-card-dragging");
          const made = createCardGhost(
            originEl,
            dragIds.length > 1 ? `拖 ${dragIds.length} 个` : "",
          );
          ghost = made.el;
          badge = made.badge;
          window.dispatchEvent(new CustomEvent("huaxia:cancel-card-click"));
        }
        if (ghost) followCardGhost(ghost, dx, dy);

        const host = findDropHostAt(moveEvent.clientX, moveEvent.clientY, ghost);
        highlight(host);

        insertAnchor = null;
        if (manualSort && !host) {
          const cardEl = findCardAt(moveEvent.clientX, moveEvent.clientY, ghost);
          const anchorId = Number(cardEl?.dataset.cardId ?? 0);
          if (anchorId > 0 && !dragIds.includes(anchorId)) {
            const rect = (cardEl as HTMLElement).getBoundingClientRect();
            const before = moveEvent.clientX < rect.left + rect.width / 2;
            insertAnchor = { id: anchorId, before };
            line.style.display = "block";
            line.style.left = `${before ? rect.left - 4 : rect.right + 2}px`;
            line.style.top = `${rect.top}px`;
            line.style.height = `${rect.height}px`;
          }
        }
        if (!insertAnchor) line.style.display = "none";
        const action = host?.dataset.dropAction;
        const label = host?.dataset.dropLabel?.replace(/^加入「(.+)」$/, "$1");
        const prefix = dragIds.length > 1 ? `${dragIds.length} 个视频 · ` : "";
        const text = action === "trash" ? `${prefix}松开移入影匣回收站 · 可恢复` :
          action === "collection" ? `${prefix}松开加入「${label}」` :
          action === "newtab" || action === "taganalyze" ? "松开播放此视频" :
          insertAnchor ? `${prefix}松开插入标记位置` : "拖到收藏夹或回收站 · Esc 取消";
        showDropHint(moveEvent.clientX, moveEvent.clientY, text, action === "trash");
        if (badge) {
          badge.textContent = host?.dataset.dropLabel ?? (insertAnchor ? "调整顺序" : "");
          badge.classList.toggle("is-hidden", !badge.textContent);
        }
      };

      const finish = (upEvent: PointerEvent) => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", finish, true);
        window.removeEventListener("pointercancel", finish, true);
        window.removeEventListener("keydown", onKey, true);
        ghost?.remove();
        cleanup();
        highlight(null);
        if (moved) suppressCardClickRef.current = performance.now();
        if (!moved || upEvent.type === "pointercancel" || !originEl.isConnected) return;

        if (
          upEvent.clientX < 0 ||
          upEvent.clientY < 0 ||
          upEvent.clientX > window.innerWidth ||
          upEvent.clientY > window.innerHeight
        ) {
          void api.videoOpen(item.path).catch((e) => setError(String(e)));
          return;
        }

        // 先认显式落点：事件目标优先（最准），再用整摞扫描兜底。
        const fromTarget = (upEvent.target as HTMLElement | null)?.closest?.(
          "[data-drop-action]",
        ) as HTMLElement | null;
        const host =
          fromTarget ?? findDropHostAt(upEvent.clientX, upEvent.clientY, null);
        const action = host?.dataset.dropAction;

        if (action === "trash") {
          void api
            .videoSetTrashed(dragIds, true)
            .then(() => {
              onNotify?.(
                dragIds.length > 1
                  ? `已把 ${dragIds.length} 个视频移入回收站`
                  : "已移入影匣回收站",
                "success",
              );
              dropFromList(dragIds);
              void api
                .videoCollections()
                .then((data) => setCollections(data.items))
                .catch(() => {});
            })
            .catch((e) => setError(String(e)));
          return;
        }

        if (action === "collection") {
          const collectionId = Number(host?.dataset.dropId ?? 0);
          if (collectionId > 0) {
            void Promise.all(
              dragIds.map((id) => api.videoAddToCollection(id, collectionId)),
            )
              .then(() => {
                onNotify?.(
                  dragIds.length > 1
                    ? `已把 ${dragIds.length} 个视频加入「${host?.dataset.dropLabel ?? "收藏夹"}」`
                    : `已加入「${host?.dataset.dropLabel ?? "收藏夹"}」`,
                  "success",
                );
                void api
                  .videoCollections()
                  .then((data) => setCollections(data.items))
                  .catch(() => {});
              })
              .catch((e) => setError(String(e)));
          }
          return;
        }

        if (action === "newtab" || action === "taganalyze") {
          openDetail(item, true);
          return;
        }

        if (manualSort && insertAnchor) {
          const anchor = insertAnchor as { id: number; before: boolean };
          const list = items;
          const moving = list.filter((entry) => dragIds.includes(entry.id));
          const rest = list.filter((entry) => !dragIds.includes(entry.id));
          const anchorAt = rest.findIndex((entry) => entry.id === anchor.id);
          if (anchorAt >= 0 && moving.length > 0) {
            const at = anchor.before ? anchorAt : anchorAt + 1;
            const next = [...rest.slice(0, at), ...moving, ...rest.slice(at)];
            setItems(next);
            for (const key of [...PAGE_CACHE.keys()]) {
              if (key.startsWith(cachePrefix)) PAGE_CACHE.delete(key);
            }
            void api
              .videoReorderCollection(
                collection,
                next.map((entry) => entry.id),
              )
              .catch((e) => setError(String(e)));
            onNotify?.("整理顺序已保存", "success");
          }
          return;
        }
      };

      const cancel = () => finish(new PointerEvent("pointercancel"));
      window.addEventListener("blur", cancel);
      const onKey = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key !== "Escape") return;
        keyEvent.stopImmediatePropagation();
        keyEvent.preventDefault();
        moved = false;
        ghost?.remove();
        cleanup();
        highlight(null);
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", finish, true);
        window.removeEventListener("pointercancel", finish, true);
        window.removeEventListener("keydown", onKey, true);
      };

      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", finish, true);
      window.addEventListener("pointercancel", finish, true);
      window.addEventListener("keydown", onKey, true);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onNotify, selectedIds, sort, collection, items, dropFromList, cachePrefix],
  );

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

  const openDetail = useCallback(
    (item: VideoItem, autoPlay: boolean, source?: HTMLElement | null) => {
      // M8.6：卡面 → 详情头部大图的共享元素转场（与图片详情同一套空间逻辑）。
      const thumb = source?.querySelector<HTMLElement>(".vl-thumb") ?? null;
      // 1.5.24：列表字段先当种子，面板第一帧就能画出海报/标题（不再转圈）。
      const seed: VideoSeed = {
        id: item.id,
        path: item.path,
        name: item.name,
        duration: item.duration,
        width: item.width,
        height: item.height,
        bytes: item.bytes,
        rating: item.rating,
        progress: item.progress,
        completed: item.completed,
        favorite: item.favorite,
        note: item.note,
        tags: item.tags,
        thumb: item.thumb,
        cover: item.cover,
        addedAt: item.added_at,
      };
      const rect = thumb?.getBoundingClientRect() ?? null;
      const originRect: OriginRect | null = rect
        ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
        : null;
      const clear = () => {
        if (thumb) thumb.style.viewTransitionName = "";
      };
      if (thumb && !motionIsOff()) thumb.style.viewTransitionName = "hx-video-cover";
      const open = () => {
        clear();
        setDetailTarget({ id: item.id, autoPlay, seed, originRect });
      };
      if (!thumb) {
        open();
        return;
      }
      // 1.5.21：双击直接播放时不做文档级转场 —— 整页快照会把还没解出首帧的 <video>
      // 拍成黑块，两张快照叠着 morph 就是「卡一下 + 闪黑」。直接打开。
      if (autoPlay) {
        open();
        return;
      }
      void startViewTransition(open).then(clear, clear);
    },
    [],
  );
  useLayoutEffect(() => {
    if (!detailTarget) return;
    const stage = document.querySelector<HTMLElement>(".video-detail-stage video");
    if (!stage) return;
    stage.style.viewTransitionName = "hx-video-cover";
    return () => {
      stage.style.viewTransitionName = "";
    };
  }, [detailTarget]);

  const handleCardClick = (item: VideoItem, source?: HTMLElement | null) => {
    clearClickTimer();
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;
      openDetail(item, false, source);
    }, 240);
  };

  const handleCardDoubleClick = (item: VideoItem, source?: HTMLElement | null) => {
    clearClickTimer();
    openDetail(item, true, source);
  };

  const cards = useMemo(
    () =>
      items.map((item) => {
        return (
          <div
            className={`vl-card${holoOn ? " holo-host" : ""}${
              selectedIds.includes(item.id) ? " is-selected" : ""
            }`}
            key={item.id}
            data-card-id={item.id}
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
            onPointerDown={(event) => {
              if (event.button !== 2) return startVideoDrag(item, event);
              clearClickTimer();
              stopHoverPreview();
              cardWheel(event, {
                heart: async () => { await api.videoSetFavorite(item.id, !item.favorite); scheduleWindowRefresh(); },
                collect: () => chooseFolder(collections, async id => {
                  await api.videoAddToCollection(item.id, id);
                  scheduleWindowRefresh(); onNotify?.("已加入收藏夹", "success");
                }, onNotify),
                open: () => openDetail(item, true), extra: () => openDetail(item, false),
                trash: async () => {
                  await api.videoSetTrashed([item.id], true);
                  dropFromList([item.id]); onNotify?.("已移入回收站", "success");
                },
              }, { heart: item.favorite ? "取消心仪" : "心仪", open: "播放", extra: "详情" }, onNotify);
            }}
            onPointerEnter={() => schedulePrefetch(item.id)}
            onClick={(event) => {
              // 1.4.21：刚框选/刚拖拽完，浏览器补发的 click 不算「点卡片」。
              if (performance.now() - suppressCardClickRef.current < 300) return;
              // 1.4.14：Ctrl/Shift+点击 = 多选，不打开详情。
              if (event.ctrlKey || event.metaKey || event.shiftKey) {
                event.preventDefault();
                toggleSelect(item.id, event);
                return;
              }
              handleCardClick(item, event.currentTarget);
            }}
            onDoubleClick={(event) => {
              if (performance.now() - suppressCardClickRef.current < 300) return;
              handleCardDoubleClick(item, event.currentTarget);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              clearClickTimer();
              stopHoverPreview();
              setCtx({ x: event.clientX, y: event.clientY, item });
            }}
            title={`${item.name}\n单击看详情 · 双击直接播 · 右键更多`}
          >
            {holoOn && <span className="holo-layer" aria-hidden="true" />}
            <div className="vl-thumb" onPointerEnter={(event) => startHoverPreview(event.currentTarget, assetUrl(item.path))} onPointerLeave={stopHoverPreview}>
              <CoverImage item={item} />
              <span className="vl-duration">{humanDuration(item.duration)}</span>
              {item.completed ? <span className="vl-badge is-done">已看完</span> : null}
              {item.favorite ? <span className="vl-badge is-fav">★</span> : null}
            </div>
            <div className="vl-meta">
              <strong className="vl-name">{item.name}</strong>
              {/*
                1.4.19（管理员点名「影匣主界面每个视频卡片都展现了详情信息。
                默认关掉，设置里给接口，可以自行开启」）：

                以前每张卡都铺满分辨率/体积/评分/tag/备注，一屏看下来全是字，
                封面反而被挤小了。现在默认只留文件名，想看详情在
                设置→通用→「视频卡片显示详情」里打开。
              */}
              {showCardInfo ? (
                <>
                  <span className="vl-sub">
                    {item.width > 0 ? `${item.width}×${item.height}` : "分辨率未知"} ·{" "}
                    {humanBytes(item.bytes)}
                    {item.rating > 0 ? ` · 评分 ${item.rating}` : ""}
                  </span>
                  {item.tags.length > 0 ? (
                    <div className="vl-tags">
                      {item.tags.slice(0, 7).map((tag) => (
                        <span className="vl-tag" key={tag}>
                          {tag}
                        </span>
                      ))}
                      {item.tags.length > 7 ? (
                        <span className="vl-tag">+{item.tags.length - 7}</span>
                      ) : null}
                    </div>
                  ) : (
                    <span className="vl-sub is-dim">没有 tag</span>
                  )}
                  {item.note ? <span className="vl-note">{item.note}</span> : null}
                </>
              ) : null}
            </div>
          </div>
        );
      }),
    /*
      1.5.24：这里以前只依赖 [items, showCardInfo]。
      于是 setSelectedIds 之后卡片用的是**旧闭包**：选中高亮不刷新、
      onPointerDown 里的 startVideoDrag 还拿着旧的 selectedIds（多选拖拽只拖得动一张）。
      把用到的 state 与回调全列上，别再让 memo 挡住更新。
    */
    [
      items,
      showCardInfo,
      selectedIds,
      holoOn,
      holoStrength,
      startVideoDrag, collections, onNotify, scheduleWindowRefresh, dropFromList,
      handleCardClick,
      handleCardDoubleClick,
    ],
  );

  return (
    <div className="vl-wrap" ref={wrapRef}>
      {/* 1.4.14：框选矩形（与画匣同一套，拖动中只改 style）。 */}
      <div
        ref={marqueeRef}
        className={`marquee-box${marqueeActive ? " is-active" : ""}`}
        aria-hidden="true"
      />
      {/*
        1.4.19（管理员点名「视频库、全部画集的上方导航形式不一样，高度不一样，
        样式未对齐，搜索的样式也不一样，两边的搜索导航框风格应该对齐，
        使用同一工具」）：

        以前视频库用自己的一套 `vl-head` / `vl-tools`（h2 大标题 + 裸 input），
        画匣用 `topbar is-dense`（单行标题 + 26px 紧凑控件 + 统一搜索框）。
        两套高度、字号、间距全不一样，切形态时顶栏会跳。

        现在视频库直接复用画匣那套 `topbar is-dense` 结构：
        同一个标题区、同一个 `.search-field` 搜索框、同一套 `.btn-compact`
        与 `.select-field` 尺寸。两边顶栏高度恒定一致，切形态不跳。
      */}
      <header className="topbar is-dense" {...dragRegionProps()}>
        <div className="topbar-title">
          <h1>{activeFolderPath ? "文件管理" : "视频库"}</h1>
          <span className="title-meta" title={activeFolderPath || root}>
            {activeFolderPath ? (
              <>
                {activeFolderPath} · {total} 个视频
              </>
            ) : (
              <>
                {total} 个视频 · {tagged} 个有 tag · {withThumb} 个有缩略图
              </>
            )}
          </span>
        </div>
        <div className="topbar-tools">
          {/* 与画匣同一个搜索框组件（.search-field），样式完全一致。 */}
          <div className="search-field">
            <SearchIcon width={14} height={14} />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") runSearch();
              }}
              placeholder="搜索文件名 / tag / 备注"
              aria-label="搜索视频"
              spellCheck={false}
            />
            {search ? (
              <button
                type="button"
                className="search-clear"
                onClick={() => {
                  setSearch("");
                  setFirstLoad(true);
                  setItems([]);
                  setPage(1);
                  void load(1, true, "");
                }}
                aria-label="清空搜索"
              >
                <CloseIcon width={12} height={12} />
              </button>
            ) : null}
          </div>
          <label className="select-field is-bare" title="只看影匣的某个收藏夹（同源只读）">
            <select
              value={collection}
              onChange={(e) => setCollection(Number(e.target.value))}
            >
              <option value={0}>全部收藏夹</option>
              {collections.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.group ? `${entry.group} / ` : ""}
                  {entry.name}（{entry.count}）
                </option>
              ))}
            </select>
          </label>
          <label className="select-field is-bare" title="排序方式">
            <select value={sort} onChange={(e) => setSort(e.target.value)}>
              <option value="added">最近入库</option>
              <option value="duration">时长</option>
              <option value="rating">评分</option>
              <option value="name">文件名</option>
              {/* 1.5.24：只有选了收藏夹才有稳定的手工位次，拖动排序才存得住。 */}
              {collection > 0 ? <option value="manual">整理顺序（可拖动）</option> : null}
            </select>
          </label>
          {/* 1.4.5：只看收藏——同步影匣的 favorite 字段。 */}
          <button
            type="button"
            className={`btn btn-ghost btn-compact${favoriteOnly ? " is-filtering" : ""}`}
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

      {/*
        1.5.24：拖拽落点行——收藏夹 + 回收站都放成 chip。
        以前回收站只有侧栏那一行能接（工作台标签形态根本没有侧栏），
        拖到手边没地方落，看起来就是「拖拽没实现」。
      */}
      {(
        <div className="vl-drop-chips" aria-label="拖拽落点">
          <span className="vl-drop-hint">拖卡片到这里：</span>
          {collections.slice(0, 14).map((entry) => (
            <span
              key={entry.id}
              className="vl-drop-chip"
              data-drop-action="collection"
              data-drop-id={entry.id}
              data-drop-label={`加入「${entry.name}」`}
              title={`拖视频到这里 → 加入「${entry.name}」`}
            >
              {entry.group ? `${entry.group} / ` : ""}
              {entry.name}
              <em>{entry.count}</em>
            </span>
          ))}
          <span
            className="vl-drop-chip is-trash"
            data-drop-action="trash"
            data-drop-label="移入回收站"
            title="拖视频到这里 → 移入影匣回收站（软删，可在回收站还原）"
          >
            回收站
          </span>
          {sort === "manual" && collection > 0 ? (
            <span className="vl-drop-hint is-sort">拖到另一张卡片上可调整顺序</span>
          ) : null}
        </div>
      )}

      <div
        className={`vl-grid${selectedIds.length > 0 ? " has-selection" : ""}`}
        ref={gridRef}
        style={{ gridTemplateColumns: gridTemplateFor(cardsPerRow) }}
        onPointerDown={startMarquee}
      >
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

      {/*
        1.4.14：影匣多选操作条（框选 / Ctrl+点击 / Shift+点击 之后出现）。
        以前影匣一张都选不了，只能一个个点开；现在能批量复制路径、定位、
        加入待看。
      */}
      {selectedIds.length > 0 ? (
        <div className="vl-selection-bar">
          <span className="vl-selection-count">已选 {selectedIds.length} 个</span>
          {/* 1.4.20：按选中顺序组成播放队列，连续播。 */}
          <button
            type="button"
            className="btn btn-primary btn-compact"
            onClick={() => {
              // 按 items 的展示顺序取选中项，保证队列顺序 = 用户看到的顺序。
              const ordered = items
                .filter((entry) => selectedIds.includes(entry.id))
                .map((entry) => entry.id);
              if (ordered.length === 0) return;
              setPlayQueue(ordered);
              setQueueIndex(0);
              setDetailTarget({ id: ordered[0], autoPlay: true });
            }}
            title="按选中顺序连续播放这些视频"
          >
            ▶ 队列播放
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-compact"
            disabled={selectedIds.length < 2 || merging}
            onClick={() => void mergeSelected()}
            title="把选中的视频按顺序合成一个视频（ffmpeg 流拷贝，不转码），输出在第一个视频同目录"
          >
            {merging ? "合并中…" : "合并视频"}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-compact"
            onClick={() => {
              const paths = items
                .filter((entry) => selectedIds.includes(entry.id))
                .map((entry) => entry.path)
                .join("\n");
              void navigator.clipboard?.writeText(paths).catch(() => {});
            }}
          >
            复制路径
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-compact"
            onClick={() => {
              for (const entry of items) {
                if (selectedIds.includes(entry.id)) void api.videoReveal(entry.path).catch(() => {});
              }
            }}
          >
            逐个定位
          </button>
          <button
            type="button"
            className="btn btn-quiet btn-compact"
            onClick={() => setSelectedIds([])}
          >
            取消选择
          </button>
        </div>
      ) : null}

      {ctx ? (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          entries={[
            { label: ctx.item.name, heading: true },
            menuItem("内置播放", () => openDetail(ctx.item, true)),
            menuItem("查看详情", () => openDetail(ctx.item, false)),
            menuItem("用系统播放器打开", () => play(ctx.item)),
            menuItem("在资源管理器中定位", () => reveal(ctx.item)),
            SEP,
            menuItem(selectedIds.includes(ctx.item.id) ? "取消选择此视频" : "加入多选", () => {
              const id = ctx.item.id;
              setSelectedIds((prev) => prev.includes(id) ? prev.filter((v) => v !== id) : [...prev, id]);
              setAnchorId(id);
            }),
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
              ctx.item.tags.length ? `筛选标签：${ctx.item.tags[0]}` : "没有可筛选的标签",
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
          seed={detailTarget.seed}
          originRect={detailTarget.originRect}
          onClose={() => {
            setDetailTarget(null);
            setPlayQueue([]);
            setQueueIndex(0);
          }}
          onNotify={onNotify}
          /* 1.5.24：改评分/收藏/收藏夹只重拉已加载的那几页并还原滚动位置；
             移入回收站只摘掉这一张卡，两者都不许把列表打回第一页。 */
          onChanged={scheduleWindowRefresh}
          onTrashed={(trashedId) => {
            dropFromList([trashedId]);
            void api
              .videoCollections()
              .then((data) => setCollections(data.items))
              .catch(() => {});
          }}
          /* 1.4.20：队列播放——播完自动接下一个。 */
          queuePosition={
            playQueue.length > 1
              ? { index: queueIndex + 1, total: playQueue.length }
              : null
          }
          /* 1.5.21：下一个按播放模式算 —— 队列到头就停；循环回到开头；随机挑一个。 */
          onQueueNext={
            playQueue.length === 0
              ? undefined
              : playMode === "shuffle" && playQueue.length > 1
                ? () => {
                    let next = queueIndex;
                    while (next === queueIndex) {
                      next = Math.floor(Math.random() * playQueue.length);
                    }
                    setQueueIndex(next);
                    setDetailTarget({ id: playQueue[next], autoPlay: true });
                  }
                : playMode === "loop"
                  ? () => {
                      const next = (queueIndex + 1) % playQueue.length;
                      setQueueIndex(next);
                      setDetailTarget({ id: playQueue[next], autoPlay: true });
                    }
                  : queueIndex + 1 < playQueue.length
                    ? () => {
                        const next = queueIndex + 1;
                        setQueueIndex(next);
                        setDetailTarget({ id: playQueue[next], autoPlay: true });
                      }
                    : undefined
          }
          /* 1.4.21：队列里的上一个（循环模式下从头绕回末尾）。 */
          onQueuePrev={
            playQueue.length > 1 && (queueIndex > 0 || playMode === "loop")
              ? () => {
                  const prev =
                    queueIndex > 0 ? queueIndex - 1 : playQueue.length - 1;
                  setQueueIndex(prev);
                  setDetailTarget({ id: playQueue[prev], autoPlay: true });
                }
              : undefined
          }
          playMode={playMode}
          onPlayModeChange={changePlayMode}
        />
      ) : null}
    </div>
  );
}
