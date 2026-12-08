/**
 * 1.4.11：影匣视频详情面板。
 *
 * 管理员两条要求：
 * 4. 影匣视频双击还是默认外部 VLC 播放，之前做的万能播放器没应用；
 * 5. 影匣内视频详情套用画匣的方式——给双击展开沉浸阅读留时间，
 *    单击展开浏览器给一定时延等待双击，视频详情该展示的都要展示。
 *
 * 所以这里做三件事：
 * 1. **内置播放器**：`<video>` 走 `vstream://`（后端支持 Range），
 *    双击直接在这里播，不再甩给系统播放器。WebView2 解不了的容器
 *    （mkv/avi/wmv…）才退回系统播放器，并在按钮上写明原因。
 * 2. **单击/双击分离**：单击延迟 240ms 才开详情（和画匣卡片同一套节奏），
 *    双击立刻取消那个定时器、直接进沉浸播放——不会「双击先弹详情再播」。
 * 3. **该展示的都展示**：时长/分辨率/体积/编码/入库时间/最近观看/观看次数/
 *    评分/进度/来源站点与作者/所属合集/全部 tag/备注。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { dragRegionProps } from "../window-drag";
import { api, vcoverUrl, vhumbUrl, vstreamUrl } from "../api";
import { notifyModalClose, notifyModalOpen } from "../modalBus";
import { CloseIcon, FilmIcon, PlayIcon, RevealIcon, StarIcon } from "./Icons";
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

export interface VideoDetailData {  id: number;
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
}

function humanBytes(bytes: number): string {  if (!bytes || bytes <= 0) return "—";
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

export default function VideoDetailPanel({
  id,
  onClose,
  onNotify,
  /** 打开时直接进沉浸播放（双击进来的路径）。 */
  autoPlay = false,
  queuePosition = null,
  onQueueNext,
  onQueuePrev,
  onChanged,
  playMode = "queue",
  onPlayModeChange,
}: {
  id: number;
  onClose: () => void;
  onNotify?: (message: string, kind?: "info" | "success" | "error") => void;
  autoPlay?: boolean;
  /**
   * 1.4.20：队列播放位置（第几个 / 共几个）。null = 不在队列里。
   *
   * 管理员点名「影匣的框选播放没有排序队列，无法按需开始播放多个视频，
   * 只能一个一个放」——现在框选后点「队列播放」，按选中顺序连续播，
   * 播完一个自动接下一个。
   */
  queuePosition?: { index: number; total: number } | null;
  /** 播完当前这个后切下一个（队列末尾时为 undefined）。 */
  onQueueNext?: () => void;
  /** 1.4.21：切到队列里的上一个（队列开头时为 undefined）。 */
  onQueuePrev?: () => void;
  /** 1.4.28：评分/收藏夹/回收站改动后通知列表刷新。 */
  /** 1.5.21：播放模式（队列 / 循环 / 随机）。 */
  playMode?: "queue" | "loop" | "shuffle";
  onPlayModeChange?: (mode: "queue" | "loop" | "shuffle") => void;
  onChanged?: () => void;
}) {
  const [detail, setDetail] = useState<VideoDetailData | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  /** 沉浸播放：铺满面板，只留视频和一条退出按钮。 */
  const [immersive, setImmersive] = useState(autoPlay);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  /**
   * 1.4.21：沉浸播放时的滚轮里程条。
   *
   * 攒够里程翻到队列里的下一个视频，位移点从中点出发，滚轮停 1 秒复位。
   * 阈值沿用设置里那份「影像翻页里程」，0 = 关闭（滚一下就翻）。
   */
  const [wheelHint, setWheelHint] = useState<{
    progress: number;
    position: number;
    direction: -1 | 0 | 1;
  } | null>(null);
  const wheelAccRef = useRef(new WheelAccumulator());
  const wheelResetRef = useRef(0);

  /* ===== 1.4.28：详情内编辑（评分 / 收藏 / 收藏夹 / 回收站）===== */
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
    if (!detail || busy) return;
    setBusy(true);
    try {
      await api.videoSetRating(id, rating);
      applyLocal({ rating });
      onChanged?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleFavorite = async () => {
    if (!detail || busy) return;
    setBusy(true);
    try {
      await api.videoSetFavorite(id, !detail.favorite);
      applyLocal({ favorite: !detail.favorite });
      onChanged?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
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
      onChanged?.();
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
   * 1.4.13：沉浸态给 body 打标记。
   *
   * 窗口三键穿透层（WindowControlsPassthrough）靠这个 class 判断
   * 「现在是沉浸模式」，从而切成完全透明、鼠标靠近才显形的形态。
   */
  useEffect(() => {
    if (immersive) {
      document.body.classList.add("is-video-immersive");
    } else {
      document.body.classList.remove("is-video-immersive");
    }
    return () => document.body.classList.remove("is-video-immersive");
  }, [immersive]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    /*
      1.4.12（管理员点名「影匣详情点开视频依旧会卡顿，多点几下白屏闪退」）：

      以前每次打开详情都重新 invoke 一次 video_detail——那要开库（外接盘
      休眠时退避重试最多 3.7 秒）、查 25 列、还要 spawn 抽帧任务。
      反复点开同一个视频就是反复开库，几秒内能把主线程和磁盘一起拖死。

      现在先查内存缓存：同一个 id 在 30 秒内打开过就直接用，不再走 IPC。
      缓存只存最近 8 条，不会无限涨。
    */
    const cached = DETAIL_CACHE.get(id);
    if (cached && Date.now() - cached.at < DETAIL_CACHE_TTL_MS) {
      setDetail(cached.data);
      setLoading(false);
      return;
    }
    void api
      .videoDetail(id)
      .then((data) => {
        if (cancelled) return;
        setDetail(data);
        rememberDetail(id, data);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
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
   * 1.4.13（管理员点名「影匣主页面双击视频直接全屏沉浸式播放，
   * 侧键返回详情页」）：
   *
   * 鼠标侧键在 WebView 里是 `mouseup` 的 button 3（后退）/ 4（前进）。
   * 沉浸播放时按侧键 = 退出沉浸、回到详情页；详情页按侧键 = 关掉详情。
   * 用 `auxclick` 更准（Chrome/WebView2 对侧键派发 auxclick），
   * 同时兜底监听 mouseup，两个都判一次不会重复触发（用时间戳去抖）。
   */
  useEffect(() => {
    let lastHandled = 0;
    const handleSide = (event: MouseEvent) => {
      // button 3 = 后退键，4 = 前进键。
      if (event.button !== 3 && event.button !== 4) return;
      const now = performance.now();
      if (now - lastHandled < 300) return;
      lastHandled = now;
      event.preventDefault();
      event.stopPropagation();
      if (immersive) {
        setImmersive(false);
      } else {
        closeNow();
      }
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
   *
   * 只在沉浸态挂载。滚轮攒里程，攒够翻到队列里的下一个/上一个；
   * 阈值 0 或关掉里程条时退化成「滚一下就翻」。
   * 队列只有一个视频时什么都不做（没有下一个可翻）。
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

  /**
   * 1.4.21：把播放器挂到全局静音上（中键一按，所有播放器一起静音）。
   * 沉浸态是条件渲染，video 挂上/卸下都要重新绑。
   */
  useEffect(() => {
    if (!immersive) return;
    const video = videoRef.current;
    if (!video) return;
    return bindVideoToGlobalMute(video);
  }, [immersive, detail?.path]);

  /**
   * 1.4.21（管理员点名「视频播放上端工具栏右上角三键被指到时直接退出工具栏，
   * 部分重叠的按钮永远按不到，调整位置」）：
   *
   * 根因两条：
   * 1. 窗口三键穿透层 z-index 9999 盖在顶栏之上，鼠标移到右上角时
   *    顶栏收不到 hover，CSS 的 `:hover` 判定失效 → 顶栏当场收回去，
   *    按钮永远按不到；
   * 2. 顶栏按钮和穿透层三键位置重叠，就算显示出来也是叠在一起的。
   *
   * 修法：
   * - 顶栏显隐改由 JS 按鼠标 Y 坐标判定（顶部 72px 内显示），
   *   不再依赖 CSS hover，穿透层挡不挡都不影响；
   * - 顶栏右侧留出三键的位置（CSS 里加 padding-right），按钮不再重叠。
   */
  const [headVisible, setHeadVisible] = useState(false);

  useEffect(() => {
    if (!immersive) {
      setHeadVisible(false);
      return;
    }
    const onMove = (event: MouseEvent) => {
      // 顶部 72px 内浮出；鼠标进到顶栏本身也保持显示。
      const nearTop = event.clientY <= 72;
      const overHead = Boolean(
        (event.target as HTMLElement | null)?.closest(".video-detail-head"),
      );
      setHeadVisible(nearTop || overHead);
    };
    window.addEventListener("mousemove", onMove, true);
    return () => window.removeEventListener("mousemove", onMove, true);
  }, [immersive]);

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
    // 等 <video> 挂上再播（沉浸态是条件渲染）。
    window.setTimeout(() => {
      void videoRef.current?.play().catch(() => {
        // 自动播放被拦是正常的，控件还在，用户点一下就行。
      });
    }, 60);
  }, [detail, onNotify]);

  /**
   * 1.4.20：关闭时立刻释放播放器，不等 React 卸载。
   *
   * <video> 卸载时浏览器要回收解码器，几十毫秒到几百毫秒不等；
   * 先 pause + 清 src 能让它立刻松手，关闭手感就顺了。
   */
  const closeNow = useCallback(() => {
    const video = videoRef.current;
    if (video) {
      try {
        video.pause();
        video.removeAttribute("src");
        video.load();
      } catch {
        // 已经卸载/异常：忽略
      }
    }
    onClose();
  }, [onClose]);

  const reveal = () => {
    if (!detail) return;
    void api.videoReveal(detail.path).catch(() => {});
  };

  const openExternal = () => {
    if (!detail) return;
    void api.videoOpen(detail.path).catch((e) => setError(String(e)));
  };

  return (
    <div
      className={`modal-backdrop${immersive ? " is-immersive-backdrop" : ""}`}
      onClick={closeNow}
    >
      <div
        className={`video-detail${immersive ? " is-immersive" : ""}`}
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-label="视频详情"
      >
        {/*
          1.4.13：沉浸播放时顶栏自动收起，鼠标靠上边缘才浮出来。
          这样「双击直接全屏沉浸」是真的全屏——不是带一条工具栏的伪全屏。
        */}
        <header
          className={`video-detail-head${
            immersive && headVisible ? " is-shown" : ""
          }`}
          {...dragRegionProps()}
        >
          <div className="video-detail-title">
            <FilmIcon width={16} height={16} />
            <strong title={detail?.name ?? ""}>{detail?.name ?? "读取中…"}</strong>
            {/* 1.4.20：队列位置提示。 */}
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
                /* 1.4.20：video + 自定义控制条要包一层（JSX 只能有一个父元素）。 */
                <div className="video-detail-player-wrap">
                <video
                  ref={videoRef}
                  className="video-detail-player"
                  src={vstreamUrl(detail.path)}
                  poster={poster || undefined}
                  /* 1.4.20：不用原生 controls——原生那套在深色主题里是白底，
                     和画匣风格不搭，也没法加「下一集」「截图」这些按钮。
                     改用 VideoPlayerControls（画匣风格紧凑控制条）。 */
                  autoPlay
                  playsInline
                  preload="metadata"
                  onDoubleClick={() => setImmersive(false)}
                  /* 1.4.20：队列播放——播完自动接下一个。 */
                  onEnded={() => {
                    if (onQueueNext) onQueueNext();
                  }}
                  onError={() => {
                    setError("内置播放器打不开这个文件，试试「外部播放」");
                    setImmersive(false);
                  }}
                />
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
                {/*
                  1.4.21（管理员点名「视频播放，里程条未应用，反而给画廊应用了，
                  取消所有图片的里程条，为视频适配里程条滚轮翻阅队列的功能」）：

                  里程条真正该在的地方是这里——沉浸播放时滚轮攒里程，
                  攒够翻到队列里的下一个视频。图片页那边已经彻底不走里程条了。
                */}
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

            <dl className="video-detail-meta">
              <div>
                <dt>时长</dt>
                <dd>{humanDuration(detail.duration)}</dd>
              </div>
              <div>
                <dt>分辨率</dt>
                <dd>{detail.width > 0 ? `${detail.width}×${detail.height}` : "未知"}</dd>
              </div>
              <div>
                <dt>体积</dt>
                <dd>{humanBytes(detail.bytes)}</dd>
              </div>
              <div>
                <dt>容器</dt>
                <dd>{detail.container || "未知"}</dd>
              </div>
              <div>
                <dt>视频编码</dt>
                <dd>{detail.codecVideo || "未知"}</dd>
              </div>
              <div>
                <dt>音频编码</dt>
                <dd>{detail.codecAudio || "未知"}</dd>
              </div>
              <div>
                <dt>评分</dt>
                <dd className="video-rating">
                  {[1, 2, 3, 4, 5].map((star) => {
                    const active = detail.rating >= star * 2;
                    return (
                      <button
                        key={star}
                        type="button"
                        className={`video-star${active ? " is-on" : ""}`}
                        disabled={busy}
                        aria-label={`评 ${star * 2} 分`}
                        title={`评 ${star * 2} 分`}
                        onClick={() => void changeRating(detail.rating === star * 2 ? 0 : star * 2)}
                      >
                        <StarIcon width={12} height={12} />
                      </button>
                    );
                  })}
                  <span className="video-rating-value">{detail.rating}</span>
                </dd>
              </div>
              <div>
                <dt>进度</dt>
                <dd>
                  {detail.completed
                    ? "已看完"
                    : detail.progress > 0
                      ? `看到 ${humanDuration(detail.progress)}`
                      : "没看过"}
                </dd>
              </div>
              <div>
                <dt>入库</dt>
                <dd>{humanTime(detail.addedAt)}</dd>
              </div>
              <div>
                <dt>最近观看</dt>
                <dd>{humanTime(detail.lastWatchedAt)}</dd>
              </div>
              <div>
                <dt>观看次数</dt>
                <dd>{detail.watchCount > 0 ? `${detail.watchCount} 次` : "—"}</dd>
              </div>
              <div>
                <dt>收藏</dt>
                <dd>
                  <button
                    type="button"
                    className={`video-fav-toggle${detail.favorite ? " is-on" : ""}`}
                    disabled={busy}
                    onClick={() => void toggleFavorite()}
                  >
                    {detail.favorite ? "★ 已收藏" : "☆ 收藏"}
                  </button>
                </dd>
              </div>
              {detail.sourceSite ? (
                <div>
                  <dt>来源站点</dt>
                  <dd>{detail.sourceSite}</dd>
                </div>
              ) : null}
              {detail.sourceAuthor ? (
                <div>
                  <dt>作者</dt>
                  <dd>{detail.sourceAuthor}</dd>
                </div>
              ) : null}
              <div className="is-wide">
                <dt>所属合集</dt>
                <dd className="video-collections">
                  {detail.collections.length > 0 ? (
                    detail.collections.map((name) => (
                      <span className="vl-tag" key={name}>
                        {name}
                      </span>
                    ))
                  ) : (
                    <span className="vl-sub is-dim">未加入收藏夹</span>
                  )}
                  <button
                    type="button"
                    className="btn btn-quiet btn-compact"
                    onClick={() => void openCollectionPicker()}
                    disabled={busy}
                  >
                    编辑
                  </button>
                </dd>
              </div>
              <div className="is-wide">
                <dt>文件路径</dt>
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
