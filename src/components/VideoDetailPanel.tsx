/**
 * 影匣视频详情面板。
 *
 * 1.4.11 起：内置播放器（vstream:// 支持 Range）、单击延迟 240ms 开详情、
 * 双击直接进沉浸播放。
 *
 * 1.5.24（主人 2026-12-08 五条反馈）：
 * 1. **双击播放仍卡** → 拆成三段：
 *    a. 列表 hover 就把详情查好（`prefetchVideoDetail`）；
 *    b. 打开瞬间用列表里已有的字段当 seed 先画（海报立刻在，不再转圈）；
 *    c. `<video>` 等面板入场动画跑完两帧再挂，首帧解码不抢转场帧；
 *       海报垫在视频下面，`loadeddata` 才淡出 —— 不再「黑一下」。
 *    同时去掉整屏 `backdrop-filter`（WebView2 上这是最贵的一笔）。
 * 2. **文字介绍重叠** → 元信息从「一格一格的网格」改成
 *    「标签 —— 引导线 —— 值拉到右端」，长值换行不再压在一起。
 * 3. **评分反馈差** → 大号星级 + 悬停预览 + 点击弹跳/粒子/数字滚动，
 *    乐观更新；收藏改心形大按钮带脉冲。
 * 4. **评分/收藏展示不完整** → 详情顶部独立「交互区」+ 统计条，
 *    不再埋在 dl 列表里。
 * 5. **观看统计没导入** → 内置播放器把进度/次数/最近观看/历史回写 vault.db
 *    （`video_record_watch`，会话去重，与影匣同一套语义）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { dragRegionProps } from "../window-drag";
import { api, vcoverUrl, vhumbUrl, vstreamUrl } from "../api";
import { notifyModalClose, notifyModalOpen } from "../modalBus";
import { motionIsOff, prefersReducedMotion } from "../motion";
import { CloseIcon, FilmIcon, HeartIcon, PlayIcon, RevealIcon, StarIcon } from "./Icons";
import VideoPlayerControls from "./VideoPlayerControls";
import {
  WHEEL_RESET_MS,
  WheelAccumulator,
  isWheelThresholdOff,
  readVideoThreshold,
  readWheelHintEnabled,
  readWheelOpacity,
} from "../wheel-threshold";
import { bindVideoToGlobalMute } from "../global-mute";

export interface VideoDetailData {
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
  cover: string;
  addedAt: number;
  container: string;
  codecVideo: string;
  codecAudio: string;
  lastWatchedAt: number;
  watchCount: number;
  sourceUrl: string;
  sourceAuthor: string;
  sourceSite: string;
  collections: string[];
  /** 1.4.28：所属合集 id，编辑收藏夹用。 */
  collectionIds: number[];
  playable: boolean;
  /** 1.5.24：影匣整理编号（所在编号夹 / 夹内序号）。 */
  folderNo: number;
  slotNo: number;
  /** 1.5.24：文件 mtime（秒）。 */
  mtime: number;
}

/** 1.5.24：列表卡片已有的字段，先拿来把详情画出来（详情 IPC 随后替换）。 */
export interface VideoSeed {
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
  cover: string;
  addedAt: number;
}

/** 1.5.24：卡片在屏幕上的位置（面板从这里展开，不再整屏快照）。 */
export interface OriginRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const WEB_PLAYABLE = new Set(["mp4", "m4v", "webm", "ogv", "ogg"]);

function seedToDetail(seed: VideoSeed): VideoDetailData {
  const ext = seed.path.split(".").pop()?.toLowerCase() ?? "";
  return {
    id: seed.id,
    path: seed.path,
    name: seed.name,
    duration: seed.duration,
    width: seed.width,
    height: seed.height,
    bytes: seed.bytes,
    rating: seed.rating,
    progress: seed.progress,
    completed: seed.completed,
    favorite: seed.favorite,
    note: seed.note,
    tags: seed.tags,
    thumb: seed.thumb,
    cover: seed.cover,
    addedAt: seed.addedAt,
    container: ext,
    codecVideo: "",
    codecAudio: "",
    lastWatchedAt: 0,
    watchCount: 0,
    sourceUrl: "",
    sourceAuthor: "",
    sourceSite: "",
    collections: [],
    collectionIds: [],
    playable: WEB_PLAYABLE.has(ext),
    folderNo: 0,
    slotNo: 0,
    mtime: 0,
  };
}

function humanBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "—";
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
 * 1.4.12：详情内存缓存。
 *
 * 反复点开同一个视频时不再重复走 IPC（那要开库 + 查 25 列 + 排抽帧任务）。
 * 30 秒内命中就直接用；只留最近 8 条，不会无限涨。
 *
 * 1.5.24：列表 hover 时也往这里预热（`prefetchVideoDetail`），
 * 双击播放真正打开时 99% 已经在缓存里。
 */
const DETAIL_CACHE_TTL_MS = 30_000;
const DETAIL_CACHE_LIMIT = 8;
const DETAIL_CACHE = new Map<number, { data: VideoDetailData; at: number }>();

function rememberDetail(id: number, data: VideoDetailData): void {
  DETAIL_CACHE.set(id, { data, at: Date.now() });
  if (DETAIL_CACHE.size > DETAIL_CACHE_LIMIT) {
    // Map 保持插入顺序，删最旧的那条。
    const oldest = DETAIL_CACHE.keys().next().value;
    if (oldest !== undefined) DETAIL_CACHE.delete(oldest);
  }
}

/** 1.5.24：hover 预热。还没缓存就悄悄查一次，失败不吭声。 */
export function prefetchVideoDetail(id: number): void {
  const cached = DETAIL_CACHE.get(id);
  if (cached && Date.now() - cached.at < DETAIL_CACHE_TTL_MS) return;
  void api
    .videoDetail(id)
    .then((data) => rememberDetail(id, data))
    .catch(() => {});
}

/**
 * 影匣库里的时间戳是**秒**（`added_at` / `last_watched_at` / `mtime` 都是
 * Unix 秒，实测 1795075662 = 2026 年）。这里统一按秒处理，
 * 顺手兼容一下万一哪天变成毫秒的情况。
 */
function humanTime(stamp: number): string {
  if (!stamp || stamp <= 0) return "—";
  const ms = stamp > 1e12 ? stamp : stamp * 1000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

/** 相对时间：比「2026-12-08 17:41」更适合「最近观看」这种一眼扫的字段。 */
function humanAgo(stamp: number): string {
  if (!stamp || stamp <= 0) return "";
  const ms = stamp > 1e12 ? stamp : stamp * 1000;
  const delta = Date.now() - ms;
  if (delta < 0) return "";
  const minutes = Math.floor(delta / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.floor(months / 12)} 年前`;
}

function ratingWord(rating: number): string {
  if (rating <= 0) return "还没打分";
  if (rating <= 2) return "一般";
  if (rating <= 4) return "还行";
  if (rating <= 6) return "不错";
  if (rating <= 8) return "很好";
  return "神作";
}

/**
 * 1.5.24：评分星级。
 *
 * - 悬停到第 N 颗就预览 1..N 全亮，数字同步变成 N×2 —— 点之前就知道会打几分；
 * - 点同一颗清零（和画匣卡片同一套「再点一次取消」）；
 * - 每次落分弹一下 + 三颗粒子，0.4 秒内能看出「这下手感有反馈」；
 * - 键盘 ←/→ 一次 ±2，Home/End 到 0/10。
 */
function RatingStars({
  value,
  busy,
  onPick,
}: {
  value: number;
  busy: boolean;
  onPick: (next: number) => void;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [burst, setBurst] = useState<{ key: number; star: number } | null>(null);
  const burstKey = useRef(0);
  const shown = hover ?? value;

  const pick = (next: number) => {
    burstKey.current += 1;
    setBurst({ key: burstKey.current, star: Math.max(1, Math.ceil(next / 2)) });
    onPick(next);
  };

  return (
    <div
      className={`vd-stars${busy ? " is-busy" : ""}`}
      role="slider"
      tabIndex={0}
      aria-label="影片评分（0 到 10 分）"
      aria-valuemin={0}
      aria-valuemax={10}
      aria-valuenow={value}
      aria-valuetext={`${value} 分，${ratingWord(value)}`}
      onMouseLeave={() => setHover(null)}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight" || event.key === "ArrowUp") {
          event.preventDefault();
          pick(Math.min(10, value + 2));
        } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
          event.preventDefault();
          pick(Math.max(0, value - 2));
        } else if (event.key === "Home") {
          event.preventDefault();
          pick(0);
        } else if (event.key === "End") {
          event.preventDefault();
          pick(10);
        }
      }}
    >
      {[1, 2, 3, 4, 5].map((star) => {
        const on = shown >= star * 2;
        return (
          <button
            key={star}
            type="button"
            className={`vd-star${on ? " is-on" : ""}${
              burst?.star === star ? " is-bursting" : ""
            }`}
            aria-label={`评 ${star * 2} 分`}
            title={`评 ${star * 2} 分（再点一次清零）`}
            onMouseEnter={() => setHover(star * 2)}
            onFocus={() => setHover(star * 2)}
            onBlur={() => setHover(null)}
            disabled={busy}
            onClick={() => pick(value === star * 2 ? 0 : star * 2)}
          >
            <StarIcon width={19} height={19} />
            {burst?.star === star ? <RatingBurst key={burst.key} /> : null}
          </button>
        );
      })}
      <span className={`vd-rating-num${hover !== null ? " is-preview" : ""}`}>
        {shown}
        <em>/10</em>
      </span>
      <span className="vd-rating-word">{ratingWord(shown)}</span>
      {burst ? (
        <span
          key={`end-${burst.key}`}
          className="vd-burst-sink"
          onAnimationEnd={() => setBurst(null)}
          aria-hidden="true"
        />
      ) : null}
    </div>
  );
}

function RatingBurst() {
  return (
    <span className="vd-rating-burst" aria-hidden="true">
      <span style={{ ["--sx" as string]: "-7px", ["--sy" as string]: "-8px" }} />
      <span style={{ ["--sx" as string]: "0px", ["--sy" as string]: "-11px" }} />
      <span style={{ ["--sx" as string]: "7px", ["--sy" as string]: "-8px" }} />
    </span>
  );
}

/** 收藏按钮的粒子（心形炸开）。 */
function FavBurst() {
  return (
    <span className="vd-fav-burst" aria-hidden="true">
      <span style={{ ["--sx" as string]: "-8px", ["--sy" as string]: "-7px" }} />
      <span style={{ ["--sx" as string]: "0px", ["--sy" as string]: "-11px" }} />
      <span style={{ ["--sx" as string]: "8px", ["--sy" as string]: "-7px" }} />
    </span>
  );
}

export default function VideoDetailPanel({
  id,
  seed,
  originRect,
  onClose,
  onNotify,
  /** 打开时直接进沉浸播放（双击进来的路径）。 */
  autoPlay = false,
  queuePosition = null,
  onQueueNext,
  onQueuePrev,
  onChanged,
  onTrashed,
  playMode = "queue",
  onPlayModeChange,
}: {
  id: number;
  /** 1.5.24：列表字段，先画出来再等 IPC。 */
  seed?: VideoSeed | null;
  /** 1.5.24：卡片矩形，面板从这里展开。 */
  originRect?: OriginRect | null;
  onClose: () => void;
  onNotify?: (message: string, kind?: "info" | "success" | "error") => void;
  autoPlay?: boolean;
  /**
   * 1.4.20：队列播放位置（第几个 / 共几个）。null = 不在队列里。
   */
  queuePosition?: { index: number; total: number } | null;
  /** 播完当前这个后切下一个（队列末尾时为 undefined）。 */
  onQueueNext?: () => void;
  /** 1.4.21：切到队列里的上一个（队列开头时为 undefined）。 */
  onQueuePrev?: () => void;
  /** 1.5.21：播放模式（队列 / 循环 / 随机）。 */
  playMode?: "queue" | "loop" | "shuffle";
  onPlayModeChange?: (mode: "queue" | "loop" | "shuffle") => void;
  /** 1.4.28：评分/收藏夹/回收站改动后通知列表刷新。 */
  onChanged?: () => void;
  /**
   * 1.5.24：移入回收站后单独通知（主人：「移入回收站后会自动翻页到最顶，
   * 不方便继续修改」）。列表收到这条只把这几张卡就地摘掉，不重载、不跳页。
   */
  onTrashed?: (id: number) => void;
}) {
  const initial = seed ? seedToDetail(seed) : DETAIL_CACHE.get(id)?.data ?? null;
  const [detail, setDetail] = useState<VideoDetailData | null>(initial);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(!initial);
  /** 沉浸播放：铺满面板，只留视频和一条退出按钮。 */
  const [immersive, setImmersive] = useState(autoPlay);
  /** 1.5.24：视频元素延后挂载（等入场动画走完），粒子/首帧都不抢帧。 */
  const [playerMounted, setPlayerMounted] = useState(false);
  /** 1.5.24：首帧就绪后海报淡出，避免纯黑一秒。 */
  const [frameReady, setFrameReady] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const detailRef = useRef<VideoDetailData | null>(initial);
  useEffect(() => {
    detailRef.current = detail;
  }, [detail]);

  /**
   * 1.4.21：沉浸播放时的滚轮里程条。
   */
  const [wheelHint, setWheelHint] = useState<{
    progress: number;
    position: number;
    direction: -1 | 0 | 1;
  } | null>(null);
  const wheelAccRef = useRef(new WheelAccumulator());
  const wheelResetRef = useRef(0);

  /* ===== 1.4.28：详情内编辑（评分 / 收藏 / 收藏夹 / 回收站）===== */
  const [ratingBusy, setRatingBusy] = useState(false);
  const [favBusy, setFavBusy] = useState(false);
  const [favBurstKey, setFavBurstKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [allCollections, setAllCollections] = useState<
    { id: number; name: string; group: string }[]
  >([]);
  /** 正在编辑的收藏夹（打开选择器时用 detail.collectionIds 初始化）。 */
  const [picked, setPicked] = useState<number[]>([]);

  const applyLocal = (patch: Partial<VideoDetailData>) => {
    setDetail((prev) => (prev ? { ...prev, ...patch } : prev));
    // 详情缓存也要同步，否则 30 秒内重开还是旧值。
    const cached = DETAIL_CACHE.get(id);
    if (cached) {
      DETAIL_CACHE.set(id, { at: Date.now(), data: { ...cached.data, ...patch } });
    }
  };

  const changeRating = async (rating: number) => {
    if (!detail || ratingBusy) return;
    const previous = detail.rating;
    setRatingBusy(true);
    // 乐观更新：星星立刻跟上，不等磁盘。
    applyLocal({ rating });
    try {
      await api.videoSetRating(id, rating);
      onChanged?.();
    } catch (e) {
      applyLocal({ rating: previous });
      setError(String(e));
    } finally {
      setRatingBusy(false);
    }
  };

  const toggleFavorite = async () => {
    if (!detail || favBusy) return;
    const previous = detail.favorite;
    setFavBusy(true);
    setFavBurstKey((value) => value + 1);
    applyLocal({ favorite: !previous });
    try {
      await api.videoSetFavorite(id, !previous);
      onChanged?.();
    } catch (e) {
      applyLocal({ favorite: previous });
      setError(String(e));
    } finally {
      setFavBusy(false);
    }
  };

  const openCollectionPicker = async () => {
    setPicked(detail?.collectionIds ?? []);
    setPickerOpen(true);
    if (!allCollections.length) {
      try {
        const data = await api.videoCollections();
        setAllCollections(data.items);
      } catch (e) {
        setError(String(e));
      }
    }
  };

  const saveCollections = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.videoSetCollections(id, picked);
      const names = allCollections
        .filter((entry) => picked.includes(entry.id))
        .map((entry) => entry.name);
      applyLocal({ collectionIds: picked, collections: names });
      setPickerOpen(false);
      onChanged?.();
      onNotify?.("收藏夹已更新", "success");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const moveToTrash = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.videoSetTrashed([id], true);
      onNotify?.("已移入影匣回收站", "success");
      // 1.5.24：只让列表摘掉这一张，不整页重载（否则会跳回第一页）。
      onTrashed?.(id);
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    notifyModalOpen();
    return () => notifyModalClose();
  }, []);

  /**
   * 1.4.13：沉浸态给 body 打标记（窗口三键穿透层靠这个 class 切换形态）。
   */
  useEffect(() => {
    if (immersive) {
      document.body.classList.add("is-video-immersive");
    } else {
      document.body.classList.remove("is-video-immersive");
    }
    return () => document.body.classList.remove("is-video-immersive");
  }, [immersive]);

  /**
   * 1.5.24：入场动画 —— 从卡片矩形的位置展开。
   *
   * 只动 transform / opacity：不拍整页快照，所以不会把还没解码的
   * `<video>` 拍成黑块（那正是 1.5.21 之前「卡一下 + 闪黑」的根因）。
   */
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    if (motionIsOff() || prefersReducedMotion()) return;
    if (autoPlay || immersive) {
      el.classList.add("is-entering-immersive");
    } else if (originRect && originRect.width > 0 && originRect.height > 0) {
      const to = el.getBoundingClientRect();
      if (to.width > 0 && to.height > 0) {
        const dx =
          originRect.left + originRect.width / 2 - (to.left + to.width / 2);
        const dy = originRect.top + originRect.height / 2 - (to.top + to.height / 2);
        const scale = Math.max(0.42, Math.min(1, originRect.width / to.width));
        el.style.setProperty("--vd-dx", `${dx}px`);
        el.style.setProperty("--vd-dy", `${dy}px`);
        el.style.setProperty("--vd-scale", `${scale}`);
        el.classList.add("is-entering");
      }
    }
    const done = () => {
      el.classList.remove("is-entering", "is-entering-immersive");
      el.style.removeProperty("--vd-dx");
      el.style.removeProperty("--vd-dy");
      el.style.removeProperty("--vd-scale");
    };
    el.addEventListener("animationend", done, { once: true });
    const timer = window.setTimeout(done, 420);
    return () => {
      window.clearTimeout(timer);
      el.removeEventListener("animationend", done);
    };
    // 只在挂载时跑一次：切换沉浸态不该重播入场动画。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 收藏粒子 600ms 后收掉，别一直挂在 DOM 里。 */
  useEffect(() => {
    if (!favBurstKey) return;
    const timer = window.setTimeout(() => setFavBurstKey(0), 600);
    return () => window.clearTimeout(timer);
  }, [favBurstKey]);

  useEffect(() => {
    let cancelled = false;
    const cached = DETAIL_CACHE.get(id);
    const fresh = cached && Date.now() - cached.at < DETAIL_CACHE_TTL_MS;
    if (fresh && cached) {
      setDetail(cached.data);
      detailRef.current = cached.data;
      setLoading(false);
      return;
    }
    if (!initial) setLoading(true);
    setError("");
    void api
      .videoDetail(id)
      .then((data) => {
        if (cancelled || closedRef.current) return;
        setDetail(data);
        detailRef.current = data;
        rememberDetail(id, data);
      })
      .catch((e) => {
        if (cancelled || closedRef.current) return;
        // 有 seed 就别把整块面板换成红字：播放在等，报错缩成一行。
        setError(String(e));
      })
      .finally(() => {
        if (!cancelled && !closedRef.current) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // initial 只作为首帧种子，不参与依赖（否则每次 setDetail 都会重查）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (immersive) setImmersive(false);
        else closeNow();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [immersive, onClose]);

  /**
   * 1.4.13：鼠标侧键返回。
   *
   * 1.5.26（主人：「双击播放直接强制加载，侧键返回无法立刻返回，需等待加载完成。
   * 为流畅，需要侧键可以强退出，视频弱等待加载」）：
   *
   * 以前侧键在沉浸态只 `setImmersive(false)`，回详情还要再等一轮渲染与
   * 视频元素卸载；加载中按侧键干脆没反应。现在侧键 = **强退出**：
   * 不看待加载状态、不等视频元素，直接 `closeNow()` 关面板。
   */
  useEffect(() => {
    let lastHandled = 0;
    const handleSide = (event: MouseEvent) => {
      if (event.button !== 3 && event.button !== 4) return;
      const now = performance.now();
      if (now - lastHandled < 250) return;
      lastHandled = now;
      event.preventDefault();
      event.stopPropagation();
      closeNow();
    };
    window.addEventListener("auxclick", handleSide, true);
    window.addEventListener("mouseup", handleSide, true);
    return () => {
      window.removeEventListener("auxclick", handleSide, true);
      window.removeEventListener("mouseup", handleSide, true);
    };
  }, [immersive, onClose]);

  /**
   * 1.4.21：沉浸播放的滚轮翻队列。
   */
  useEffect(() => {
    if (!immersive) return;
    const acc = wheelAccRef.current;
    if (!onQueueNext && !onQueuePrev) return;

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return;
      const delta = event.deltaY;
      if (delta === 0) return;
      event.preventDefault();

      const threshold = readVideoThreshold();

      if (isWheelThresholdOff(threshold)) {
        setWheelHint(null);
        if (wheelResetRef.current) window.clearTimeout(wheelResetRef.current);
        acc.reset();
        if (delta > 0) onQueueNext?.();
        else onQueuePrev?.();
        return;
      }

      const direction = acc.push(delta, threshold, performance.now());
      if (direction === 0) {
        if (!readWheelHintEnabled()) {
          setWheelHint(null);
          return;
        }
        const progress = acc.progress(threshold);
        setWheelHint(
          progress > 0.02
            ? {
                progress,
                position: acc.position(threshold),
                direction: acc.direction(),
              }
            : null,
        );
        if (wheelResetRef.current) window.clearTimeout(wheelResetRef.current);
        wheelResetRef.current = window.setTimeout(() => {
          acc.reset();
          setWheelHint(null);
        }, WHEEL_RESET_MS);
        return;
      }

      if (wheelResetRef.current) window.clearTimeout(wheelResetRef.current);
      setWheelHint(null);
      if (direction > 0) onQueueNext?.();
      else onQueuePrev?.();
    };

    window.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.removeEventListener("wheel", onWheel);
      if (wheelResetRef.current) window.clearTimeout(wheelResetRef.current);
      acc.reset();
      setWheelHint(null);
    };
  }, [immersive, onQueueNext, onQueuePrev]);

  useEffect(() => {
    if (!immersive) return;
    const video = videoRef.current;
    if (!video) return;
    return bindVideoToGlobalMute(video);
  }, [immersive, detail?.path, playerMounted]);

  /**
   * 1.4.21：顶栏显隐由 JS 按鼠标 Y 判定（穿透层不挡）。
   */
  const [headVisible, setHeadVisible] = useState(false);

  useEffect(() => {
    if (!immersive) {
      setHeadVisible(false);
      return;
    }
    const onMove = (event: MouseEvent) => {
      const nearTop = event.clientY <= 72;
      const overHead = Boolean(
        (event.target as HTMLElement | null)?.closest(".video-detail-head"),
      );
      setHeadVisible(nearTop || overHead);
    };
    window.addEventListener("mousemove", onMove, true);
    return () => window.removeEventListener("mousemove", onMove, true);
  }, [immersive]);

  /* ===== 1.5.24：视频元素延后挂载 ===== */
  useEffect(() => {
    setFrameReady(false);
    if (!immersive || !detail?.playable) {
      setPlayerMounted(false);
      return;
    }
    if (motionIsOff() || prefersReducedMotion()) {
      setPlayerMounted(true);
      return;
    }
    // 等入场动画的前两帧过去，再让解码器起来 —— 首帧解码很吃 CPU，
    // 和 transform 动画抢同一帧就是主人看到的「卡一下」。
    let raf1 = 0;
    let raf2 = 0;
    let timer = 0;
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        timer = window.setTimeout(() => setPlayerMounted(true), 120);
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
      window.clearTimeout(timer);
    };
  }, [immersive, detail?.playable, detail?.path]);

  useEffect(() => {
    if (!playerMounted) return;
    const video = videoRef.current;
    if (!video) return;
    void video.play().catch(() => {
      // 自动播放被拦是正常的，控件还在，用户点一下就行。
    });
  }, [playerMounted]);

  /**
   * 1.5.24：观看记录回写。
   *
   * 只在真正播了才写（>1 秒），25 秒节流一次，暂停/播完/关闭各补一次。
   * 次数去重交给后端（与影匣 `record_watch` 同一套判定），前端只管报进度。
   */
  const watchSentRef = useRef(false);
  /** 关闭路径已经报过一次进度，卸载清理别再报（否则同一次观看写两条历史）。 */
  const watchClosedRef = useRef(false);
  useEffect(() => {
    watchSentRef.current = false;
    watchClosedRef.current = false;
  }, [id]);

  const sendWatch = useCallback(
    (completed: boolean) => {
      const video = videoRef.current;
      const current = detailRef.current;
      if (!video || !current) return;
      const progress = Number.isFinite(video.currentTime) ? video.currentTime : 0;
      const duration =
        current.duration > 0
          ? current.duration
          : Number.isFinite(video.duration)
            ? video.duration
            : 0;
      if (progress < 1 && !completed) return;
      void api
        .videoRecordWatch(current.id, progress, duration, completed)
        .then(() => {
          const finished =
            completed || (duration > 0 && progress >= duration * 0.95);
          const first = !watchSentRef.current;
          watchSentRef.current = true;
          setDetail((prev) => {
            if (!prev) return prev;
            const next: VideoDetailData = {
              ...prev,
              progress,
              completed: prev.completed || finished,
              lastWatchedAt: Math.floor(Date.now() / 1000),
              watchCount: prev.watchCount + (first ? 1 : 0),
            };
            rememberDetail(next.id, next);
            return next;
          });
        })
        .catch(() => {});
    },
    [],
  );

  useEffect(() => {
    if (!playerMounted) return;
    const video = videoRef.current;
    if (!video) return;
    let kickTimer = 0;
    let heartbeat = 0;
    const kick = () => {
      if (kickTimer) return;
      kickTimer = window.setTimeout(() => sendWatch(false), 4000);
      heartbeat = window.setInterval(() => {
        if (!video.paused && !video.ended) sendWatch(false);
      }, 25_000);
    };
    const onPlay = () => kick();
    const onPause = () => {
      if (!video.ended && video.currentTime > 1) sendWatch(false);
    };
    const onEnded = () => {
      window.clearTimeout(kickTimer);
      window.clearInterval(heartbeat);
      sendWatch(true);
      onQueueNext?.();
    };
    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("ended", onEnded);
    return () => {
      window.clearTimeout(kickTimer);
      window.clearInterval(heartbeat);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("ended", onEnded);
      if (!watchClosedRef.current && video.currentTime > 1 && !video.ended) {
        sendWatch(false);
      }
    };
  }, [playerMounted, sendWatch, onQueueNext]);

  const poster = useMemo(() => {
    if (!detail) return "";
    if (detail.cover) return vcoverUrl(detail.cover);
    if (detail.thumb) return vhumbUrl(detail.thumb);
    return "";
  }, [detail]);

  /** 内置播放：能播就播，不能播就退回系统播放器并说明原因。 */
  const play = useCallback(() => {
    if (!detail) return;
    if (!detail.playable) {
      void api.videoOpen(detail.path).catch((e) => setError(String(e)));
      onNotify?.(`${detail.container || "该格式"} 浏览器内核解不了，已交给系统播放器`, "info");
      return;
    }
    setImmersive(true);
  }, [detail, onNotify]);

  /**
   * 1.4.20：关闭时立刻释放播放器，不等 React 卸载。
   */
  const closedRef = useRef(false);
  const closeNow = useCallback(() => {
    closedRef.current = true;
    const video = videoRef.current;
    if (video) {
      // 关闭前把进度记一笔，下次「最近观看 / 看到几分」才是准的。
      // 先报再 pause：pause/清 src 会把 currentTime 打回 0。
      watchClosedRef.current = true;
      sendWatch(false);
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch {
        // 已经卸载/异常：忽略
      }
    }
    onClose();
  }, [onClose, sendWatch]);

  const reveal = () => {
    if (!detail) return;
    void api.videoReveal(detail.path).catch(() => {});
  };

  const openExternal = () => {
    if (!detail) return;
    void api.videoOpen(detail.path).catch((e) => setError(String(e)));
  };

  const progressPct =
    detail && detail.duration > 0
      ? Math.min(100, Math.round((detail.progress / detail.duration) * 100))
      : 0;

  return (
    <div
      className={`modal-backdrop is-video-backdrop${
        immersive ? " is-immersive-backdrop" : ""
      }`}
      onClick={closeNow}
    >
      <div
        ref={rootRef}
        className={`video-detail${immersive ? " is-immersive" : ""}`}
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-label="视频详情"
      >
        <header
          className={`video-detail-head${immersive && headVisible ? " is-shown" : ""}`}
          {...dragRegionProps()}
        >
          <div className="video-detail-title">
            <FilmIcon width={16} height={16} />
            <strong title={detail?.name ?? ""}>{detail?.name ?? "读取中…"}</strong>
            {queuePosition ? (
              <span className="video-detail-queue">
                队列 {queuePosition.index} / {queuePosition.total}
              </span>
            ) : null}
          </div>
          <div className="video-detail-actions">
            {detail ? (
              <>
                <button
                  type="button"
                  className="btn btn-primary btn-compact"
                  onClick={play}
                  title={
                    detail.playable
                      ? "用内置播放器播放（双击卡片也是这个）"
                      : "这个容器浏览器解不了，交给系统播放器"
                  }
                >
                  <PlayIcon width={13} height={13} />
                  {detail.playable ? "内置播放" : "系统播放"}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-compact"
                  onClick={openExternal}
                  title="用系统默认播放器打开（VLC 等）"
                >
                  外部播放
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-compact"
                  onClick={reveal}
                  title="在资源管理器中定位"
                >
                  <RevealIcon width={13} height={13} />
                  定位
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-compact is-danger"
                  onClick={() => void moveToTrash()}
                  disabled={busy}
                  title="移入影匣回收站（软删，可在回收站还原）"
                >
                  移入回收站
                </button>
              </>
            ) : null}
            <button type="button" className="icon-button" onClick={closeNow} aria-label="关闭">
              <CloseIcon width={16} height={16} />
            </button>
          </div>
        </header>

        {error ? <p className="vl-error video-detail-error">{error}</p> : null}

        {loading && !detail ? (
          <div className="vl-wait">
            <div className="vl-wait-ring" aria-hidden="true" />
            <p className="vl-wait-title">正在读取视频信息…</p>
          </div>
        ) : null}

        {detail ? (
          <div className="video-detail-body">
            <div className="video-detail-stage">
              {immersive && detail.playable ? (
                <div className="video-detail-player-wrap">
                  {/* 1.5.24：海报垫底。视频首帧没出来之前看到的是它，不是黑块。 */}
                  {poster && !frameReady ? (
                    <img className="video-detail-stage-poster" src={poster} alt="" />
                  ) : null}
                  {playerMounted ? (
                    <video
                      ref={videoRef}
                      className={`video-detail-player${frameReady ? " is-frame-ready" : ""}`}
                      src={vstreamUrl(detail.path)}
                      poster={poster || undefined}
                      autoPlay
                      playsInline
                      /* 1.5.26：弱等待 —— 只拿元数据就开播，别把整段先读进内存。 */
                      preload="metadata"
                      onLoadedData={() => setFrameReady(true)}
                      onPlaying={() => setFrameReady(true)}
                      onDoubleClick={() => setImmersive(false)}
                      onEnded={() => {
                        if (onQueueNext) onQueueNext();
                      }}
                      onError={() => {
                        setError("内置播放器打不开这个文件，试试「外部播放」");
                        setImmersive(false);
                      }}
                    />
                  ) : (
                    <div className="video-detail-preparing" aria-hidden="true">
                      <span className="video-detail-preparing-ring" />
                    </div>
                  )}
                  {playerMounted ? (
                    <VideoPlayerControls
                      videoRef={videoRef}
                      videoId={detail.id}
                      onCoverChanged={onChanged}
                      onNext={onQueueNext}
                      onPrev={onQueuePrev}
                      onNotify={onNotify}
                      playMode={playMode}
                      onPlayModeChange={onPlayModeChange}
                    />
                  ) : null}
                  {wheelHint ? (
                    <div
                      className="reader-wheel-hint"
                      style={{ opacity: readWheelOpacity() / 100 }}
                      aria-hidden="true"
                    >
                      <span className="reader-wheel-hint-track" />
                      <span
                        className="reader-wheel-hint-dot"
                        style={{ top: `${Math.round(wheelHint.position * 100)}%` }}
                      />
                    </div>
                  ) : null}
                </div>
              ) : (
                <button
                  type="button"
                  className="video-detail-poster"
                  onClick={play}
                  title="点一下播放"
                >
                  {poster ? <img src={poster} alt="" /> : <FilmIcon width={40} height={40} />}
                  <span className="video-detail-play">
                    <PlayIcon width={22} height={22} />
                  </span>
                  <span className="video-detail-duration">{humanDuration(detail.duration)}</span>
                </button>
              )}
            </div>

            {/* 1.5.24：交互区 —— 评分 / 收藏 / 收藏夹，从 dl 里搬出来单独成块。 */}
            <div className="vd-hero">
              <div className="vd-hero-rating">
                <span className="vd-hero-label">我的评分</span>
                <RatingStars
                  value={detail.rating}
                  busy={ratingBusy}
                  onPick={(next) => void changeRating(next)}
                />
              </div>
              <div className="vd-hero-actions">
                <button
                  type="button"
                  className={`vd-fav${detail.favorite ? " is-on" : ""}`}
                  aria-pressed={detail.favorite}
                  disabled={favBusy}
                  onClick={() => void toggleFavorite()}
                >
                  <HeartIcon width={15} height={15} />
                  {detail.favorite ? "已收藏" : "收藏"}
                  {favBurstKey > 0 ? <FavBurst key={favBurstKey} /> : null}
                </button>
                <button
                  type="button"
                  className="vd-collections"
                  onClick={() => void openCollectionPicker()}
                  disabled={busy}
                  title="编辑所属收藏夹"
                >
                  {detail.collections.length > 0
                    ? detail.collections.join(" · ")
                    : "未加入收藏夹"}
                  <em>{detail.collections.length > 0 ? "编辑" : "加入"}</em>
                </button>
              </div>
            </div>

            {/* 1.5.24：观看统计条 —— 次数 / 最近观看 / 进度 / 入库。 */}
            <div className="vd-stats">
              <div className="vd-stat">
                <span className="vd-stat-label">观看次数</span>
                <strong className={detail.watchCount > 0 ? "" : "is-empty"}>
                  {detail.watchCount > 0 ? `${detail.watchCount} 次` : "未记录"}
                </strong>
                <em>{detail.watchCount > 0 ? "含影匣与画匣播放" : "在画匣里播一次就会记上"}</em>
              </div>
              <div className="vd-stat">
                <span className="vd-stat-label">最近观看</span>
                <strong className={detail.lastWatchedAt > 0 ? "" : "is-empty"}>
                  {detail.lastWatchedAt > 0 ? humanAgo(detail.lastWatchedAt) : "还没看过"}
                </strong>
                <em>{detail.lastWatchedAt > 0 ? humanTime(detail.lastWatchedAt) : "—"}</em>
              </div>
              <div className="vd-stat">
                <span className="vd-stat-label">观看进度</span>
                <strong>
                  {detail.completed
                    ? "已看完"
                    : detail.progress > 0
                      ? humanDuration(detail.progress)
                      : "0:00"}
                </strong>
                <span className="vd-stat-bar" aria-hidden="true">
                  <span style={{ width: `${detail.completed ? 100 : progressPct}%` }} />
                </span>
              </div>
              <div className="vd-stat">
                <span className="vd-stat-label">入库时间</span>
                <strong>{humanTime(detail.addedAt)}</strong>
                <em>时长 {humanDuration(detail.duration)}</em>
              </div>
            </div>

            {/* 1.5.24：标签 —— 引导线 —— 值拉到右端（两列，窄窗口单列）。 */}
            <dl className="video-detail-meta">
              <div className="vd-row">
                <dt>分辨率</dt>
                <span className="vd-leader" aria-hidden="true" />
                <dd>{detail.width > 0 ? `${detail.width}×${detail.height}` : "未知"}</dd>
              </div>
              <div className="vd-row">
                <dt>体积</dt>
                <span className="vd-leader" aria-hidden="true" />
                <dd>{humanBytes(detail.bytes)}</dd>
              </div>
              <div className="vd-row">
                <dt>容器 / 编码</dt>
                <span className="vd-leader" aria-hidden="true" />
                <dd>
                  {[detail.container || "未知", detail.codecVideo, detail.codecAudio]
                    .filter(Boolean)
                    .join(" · ")}
                </dd>
              </div>
              <div className="vd-row">
                <dt>整理编号</dt>
                <span className="vd-leader" aria-hidden="true" />
                <dd>
                  {detail.folderNo > 0
                    ? `${detail.folderNo} 号夹 / 第 ${detail.slotNo} 位`
                    : "—"}
                </dd>
              </div>
              <div className="vd-row">
                <dt>文件修改</dt>
                <span className="vd-leader" aria-hidden="true" />
                <dd>{humanTime(detail.mtime)}</dd>
              </div>
              <div className="vd-row">
                <dt>来源站点</dt>
                <span className="vd-leader" aria-hidden="true" />
                <dd>{detail.sourceSite || "—"}</dd>
              </div>
              {detail.sourceAuthor ? (
                <div className="vd-row">
                  <dt>作者</dt>
                  <span className="vd-leader" aria-hidden="true" />
                  <dd>{detail.sourceAuthor}</dd>
                </div>
              ) : null}
              <div className="vd-row">
                <dt>播放器</dt>
                <span className="vd-leader" aria-hidden="true" />
                <dd>{detail.playable ? "内置（WebView2）" : "系统播放器"}</dd>
              </div>
              <div className="vd-row is-wide">
                <dt>文件路径</dt>
                <span className="vd-leader" aria-hidden="true" />
                <dd className="is-path" title={detail.path}>
                  {detail.path}
                </dd>
              </div>
            </dl>

            {detail.tags.length > 0 ? (
              <div className="video-detail-tags">
                {detail.tags.map((tag) => (
                  <span className="vl-tag" key={tag}>
                    {tag}
                  </span>
                ))}
              </div>
            ) : (
              <p className="vl-sub is-dim">没有 tag</p>
            )}

            {detail.note ? <p className="video-detail-note">{detail.note}</p> : null}

            {detail.sourceUrl ? (
              <p className="vl-sub video-detail-source" title={detail.sourceUrl}>
                来源：{detail.sourceUrl}
              </p>
            ) : null}
          </div>
        ) : null}

        {/* 1.4.28：收藏夹编辑（影匣合集，多选）。 */}
        {pickerOpen ? (
          <div className="video-collection-picker">
            <header>
              <strong>选择收藏夹</strong>
              <button
                type="button"
                className="icon-button"
                aria-label="关闭"
                onClick={() => setPickerOpen(false)}
              >
                <CloseIcon width={14} height={14} />
              </button>
            </header>
            {allCollections.length === 0 ? (
              <p className="vl-sub is-dim">影匣里还没有收藏夹</p>
            ) : (
              <div className="video-collection-list">
                {allCollections.map((entry) => (
                  <label key={entry.id} className="video-collection-row">
                    <input
                      type="checkbox"
                      checked={picked.includes(entry.id)}
                      onChange={(event) =>
                        setPicked((prev) =>
                          event.target.checked
                            ? [...prev, entry.id]
                            : prev.filter((value) => value !== entry.id),
                        )
                      }
                    />
                    <span>
                      {entry.group ? `${entry.group} / ` : ""}
                      {entry.name}
                    </span>
                  </label>
                ))}
              </div>
            )}
            <footer>
              <button type="button" className="btn btn-quiet" onClick={() => setPickerOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void saveCollections()}
              >
                保存
              </button>
            </footer>
          </div>
        ) : null}
      </div>
    </div>
  );
}
