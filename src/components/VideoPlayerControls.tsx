/**
 * 1.4.20：内置播放器控制条（管理员点名「内置播放器优化，学习该项目
 * VideoLibrary_Share.zip，界面内视频播放的工具栏还需优化，风格借鉴画匣工具栏，
 * 必要的工具按钮还要加入」）。
 *
 * 参考项目用的是 mpv + uosc，工具栏是：
 *   暂停/下一集 | 弹性空白 | 画质 / 倍速 / 字幕 / 播放列表 / 画中画 / 更多 / 全屏
 *
 * 这里用原生 <video> 能做的部分，做成画匣风格的紧凑控制条：
 * - 播放/暂停、上一集/下一集（队列）
 * - 可拖进度条 + 时间显示（悬停显示目标时间）
 * - 音量（静音切换 + 滑条）
 * - 倍速（0.5 / 0.75 / 1 / 1.25 / 1.5 / 2 / 3）
 * - 逐帧（← →，暂停时精确 ±1/30 秒）
 * - 截图当前帧（canvas 导出 PNG）
 * - 画中画（浏览器原生 PiP）
 * - 全屏
 *
 * 不用原生 controls：原生那套在深色主题里是白底，和画匣风格不搭，
 * 而且没法加「下一集」「截图」这些按钮。
 */
import { api, assetUrl } from "../api";
import { useCallback, useEffect, useRef, useState } from "react";

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];

function fmt(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

export default function VideoPlayerControls({
  videoRef,
  onNext,
  onPrev,
  onNotify,
  videoId,
  onCoverChanged,
  playMode = "queue",
  onPlayModeChange,
}: {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  /** 1.4.28：视频 id —— 有它才显示「设为封面」。 */
  videoId?: number;
  /** 封面写好后通知外层（列表刷新用）。 */
  /** 1.5.21：播放模式 —— 队列 / 循环 / 随机。 */
  playMode?: "queue" | "loop" | "shuffle";
  onPlayModeChange?: (mode: "queue" | "loop" | "shuffle") => void;
  onCoverChanged?: () => void;
  /** 队列里还有下一个时传，显示「下一集」。 */
  onNext?: () => void;
  /** 1.4.21：队列里还有上一个时传，显示「上一集」。 */
  onPrev?: () => void;
  onNotify?: (message: string, kind?: "info" | "success" | "error") => void;
}) {
  const [playing, setPlaying] = useState(false);
  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  /** M8.3：进度条 hover 的预览帧。 */
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  const previewTimerRef = useRef(0);
  /** M8.7：首帧就绪前用模糊封面垫底，避免「纯黑一秒」。 */
  const [frameReady, setFrameReady] = useState(false);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.classList.toggle("is-frame-ready", frameReady);
  }, [frameReady, videoRef]);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const onReady = () => setFrameReady(true);
    video.addEventListener("playing", onReady);
    video.addEventListener("loadeddata", onReady);
    return () => {
      video.removeEventListener("playing", onReady);
      video.removeEventListener("loadeddata", onReady);
    };
  }, [videoRef]);
  const [muted, setMuted] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [hoverAt, setHoverAt] = useState<number | null>(null);
  /** 1.5.22（主人）：i 键开关 —— 所有按钮上方实时弹出文字说明，鼠标离开控制条回收。 */
  const [hints, setHints] = useState(false);
  const barRef = useRef<HTMLDivElement | null>(null);
  /** 1.4.28：把当前帧设为视频卡面。 */
  const [exporting, setExporting] = useState(false);
  async function wallpaper() {
    const video = videoRef.current;
    if (exporting || !videoId || !video) return;
    if (video.readyState < 2 || video.seeking) return onNotify?.("请等当前帧加载完成", "info");
    const seconds = video.currentTime;
    video.pause();
    if (!window.confirm("将当前画面设为 Windows 桌面壁纸？")) return;
    setExporting(true);
    try {
      await api.videoFrameWallpaper(videoId, seconds);
      onNotify?.("已将当前帧设为桌面壁纸", "success");
    } catch (error) { onNotify?.(String(error), "error"); }
    finally { setExporting(false); }
  }
  const captureCover = useCallback(async () => {
    const video = videoRef.current;
    if (!videoId || !video) return;
    const seconds = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    try {
      await api.videoCaptureCover(videoId, seconds);
      onNotify?.("已用当前帧更新卡面", "success");
      onCoverChanged?.();
    } catch (error) {
      onNotify?.(`设置封面失败：${String(error)}`, "error");
    }
  }, [onCoverChanged, onNotify, videoId, videoRef]);

  // 同步播放器状态（video 元素是唯一真源，这里只做镜像）。
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const sync = () => {
      setPlaying(!video.paused && !video.ended);
      setCurrent(video.currentTime);
      setDuration(video.duration || 0);
      setVolume(video.volume);
      setMuted(video.muted);
      setSpeed(video.playbackRate);
    };
    sync();
    const events = [
      "play",
      "pause",
      "timeupdate",
      "durationchange",
      "volumechange",
      "ratechange",
      "ended",
      "loadedmetadata",
    ];
    for (const name of events) video.addEventListener(name, sync);
    return () => {
      for (const name of events) video.removeEventListener(name, sync);
    };
  }, [videoRef]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => {});
    else video.pause();
  }, [videoRef]);

  /** 进度条：点哪跳哪（按比例算时间）。 */
  const seekTo = useCallback(
    (clientX: number) => {
      const video = videoRef.current;
      const bar = barRef.current;
      if (!video || !bar || !duration) return;
      const rect = bar.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      video.currentTime = ratio * duration;
    },
    [videoRef, duration],
  );

  /** 1.4.21：前进/后退 15 秒（管理员点名「上下级前后再加个前进后退15s」）。 */
  const seekBy = useCallback(
    (seconds: number) => {
      const video = videoRef.current;
      if (!video) return;
      const next = video.currentTime + seconds;
      video.currentTime = Math.max(0, Math.min(video.duration || next, next));
    },
    [videoRef],
  );

  /** 逐帧：暂停时精确 ±1/30 秒（mpv 的 Shift+←→ 同款）。 */
  const stepFrame = useCallback(
    (direction: -1 | 1) => {
      const video = videoRef.current;
      if (!video) return;
      video.pause();
      video.currentTime = Math.max(0, video.currentTime + direction / 30);
    },
    [videoRef],
  );

  const cycleSpeed = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const index = SPEEDS.indexOf(video.playbackRate);
    const next = SPEEDS[(index + 1) % SPEEDS.length];
    video.playbackRate = next;
    onNotify?.(`倍速 ${next}x`, "info");
  }, [videoRef, onNotify]);

  /** 截图当前帧：canvas 导出 PNG 存到剪贴板。 */
  const snapshot = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(video, 0, 0);
      canvas.toBlob((blob) => {
        if (!blob) return;
        void navigator.clipboard
          ?.write([new ClipboardItem({ "image/png": blob })])
          .then(() => onNotify?.("当前帧已复制到剪贴板", "success"))
          .catch(() => onNotify?.("截图失败：剪贴板不可用", "error"));
      }, "image/png");
    } catch {
      onNotify?.("截图失败（跨域或解码器限制）", "error");
    }
  }, [videoRef, onNotify]);

  const togglePip = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch {
      onNotify?.("画中画不可用", "info");
    }
  }, [videoRef, onNotify]);

  const toggleFullscreen = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await video.parentElement?.requestFullscreen();
    } catch {
      onNotify?.("全屏不可用", "info");
    }
  }, [videoRef, onNotify]);

  const progress = duration > 0 ? (current / duration) * 100 : 0;

  return (
    <>
    {/*
      1.5.27（主人：「影匣播放时有屏幕正中央的音量调控按钮，很突兀」）：
      这块 OSD 以前只要 volume 变化就浮在**画面正中央**，而挂载时同步一次
      播放器状态就会把它点亮 —— 于是每次打开视频都先糊一个「100」在屏幕中间。
      音量反馈改由右下角的滑杆自己承担（鼠标停在按钮上就能看到百分比），
      这里整块删掉，不再往画面中间塞东西。
    */}
      <div
        className={`vp-bar${hints ? " is-hints" : ""}`}
        onPointerLeave={() => setHints(false)}
        onClick={(event) => event.stopPropagation()}
      >
      {/* 进度条：点哪跳哪，悬停显示目标时间。 */}
      <div
        className="vp-progress"
        ref={barRef}
        onPointerDown={(event) => {
          seekTo(event.clientX);
          const move = (e: PointerEvent) => seekTo(e.clientX);
          const up = () => {
            window.removeEventListener("pointermove", move, true);
            window.removeEventListener("pointerup", up, true);
          };
          window.addEventListener("pointermove", move, true);
          window.addEventListener("pointerup", up, true);
        }}
        onPointerMove={(event) => {
          const bar = barRef.current;
          if (!bar || !duration) return;
          const rect = bar.getBoundingClientRect();
          const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
          setHoverAt(ratio * duration);
          // M8.3：节流 120ms 取一次预览帧（后端按 0.1 秒槽位缓存，不重复抽）。
          window.clearTimeout(previewTimerRef.current);
          previewTimerRef.current = window.setTimeout(() => {
            const video = videoRef.current;
            if (!video || typeof videoId !== "number") return;
            let source = "";
            try {
              source = decodeURIComponent(
                new URL(video.currentSrc).pathname.replace(/^\//, ""),
              );
            } catch {
              return;
            }
            if (!source) return;
            void api
              .videoPreviewFrame(videoId, source, ratio * duration)
              .then((file) => setPreviewSrc(assetUrl(file)))
              .catch(() => setPreviewSrc(null));
          }, 120);
        }}
        onPointerLeave={() => {
          window.clearTimeout(previewTimerRef.current);
          setHoverAt(null);
          setPreviewSrc(null);
        }}
      >
        <span className="vp-progress-fill" style={{ width: `${progress}%` }} />
        {hoverAt !== null ? (
          <span
            className="vp-progress-hover"
            style={{ left: `${duration > 0 ? (hoverAt / duration) * 100 : 0}%` }}
          >
            {previewSrc ? (
              <img className="vp-progress-preview" src={previewSrc} alt="" />
            ) : null}
            {fmt(hoverAt)}
          </span>
        ) : null}
      </div>

      {/* 1.5.21（主人 2026-12-08）：底栏改成三栏网格 —— 左时间 / 中传输键（播放键恒居中）/ 右工具。 */}
      <div className="vp-row">
        <div className="vp-left">
          <span className="vp-time">
            {fmt(current)} / {fmt(duration)}
          </span>
        </div>

        <div className="vp-center">
          <button type="button" className="vp-btn" data-hint="上一个（队列）" onClick={() => onPrev?.()} disabled={!onPrev}>
            ⏮
          </button>
          <button type="button" className="vp-btn" data-hint="后退 15 秒" onClick={() => seekBy(-15)}>
            ↺
          </button>
          <button type="button" className="vp-btn is-play" data-hint={playing ? "暂停（空格）" : "播放（空格）"} onClick={togglePlay}>
            {playing ? "❚❚" : "▶"}
          </button>
          <button type="button" className="vp-btn" data-hint="前进 15 秒" onClick={() => seekBy(15)}>
            ↻
          </button>
          <button type="button" className="vp-btn" data-hint="下一个（队列）" onClick={() => onNext?.()} disabled={!onNext}>
            ⏭
          </button>
        </div>

        <div className="vp-right">
          <div className="vp-modes" role="group" aria-label="播放模式">
            {([
              ["queue", "☰", "队列播放：按顺序播到最后一个就停"],
              ["loop", "⟳", "循环播放：播完回到第一个继续"],
              ["shuffle", "⇄", "随机播放：播完随机挑一个继续"],
            ] as const).map(([mode, icon, hint]) => (
              <button
                key={mode}
                type="button"
                className={`vp-btn vp-mode${playMode === mode ? " is-active" : ""}`}
                data-hint={hint}
                onClick={() => onPlayModeChange?.(mode)}
              >
                {icon}
              </button>
            ))}
          </div>

          {videoId && <button type="button" className="vp-btn" disabled={exporting}
            title="当前帧设为桌面壁纸" data-hint="当前帧设为桌面壁纸" onClick={() => void wallpaper()}>
            {exporting ? "…" : "壁纸"}
          </button>}
          {videoId ? (
            <button type="button" className="vp-btn" data-hint="用当前帧设为视频卡片封面" onClick={() => void captureCover()}>
              ▣
            </button>
          ) : null}

          <button type="button" className="vp-btn" data-hint="上一帧" onClick={() => stepFrame(-1)}>
            ◀|
          </button>
          <button type="button" className="vp-btn" data-hint="下一帧" onClick={() => stepFrame(1)}>
            |▶
          </button>
          <button type="button" className="vp-btn vp-speed" data-hint={`切换倍速（当前 ${speed}x）`} onClick={cycleSpeed}>
            {speed}x
          </button>
          <button
            type="button"
            className="vp-btn"
            data-hint={muted || volume === 0 ? "取消静音" : "静音"}
            onClick={() => {
              const video = videoRef.current;
              if (!video) return;
              video.muted = !video.muted;
            }}
          >
            {muted || volume === 0 ? "🔇" : "🔊"}
          </button>
          <input
            className="vp-volume"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            data-hint="音量"
            onChange={(event) => {
              const video = videoRef.current;
              if (!video) return;
              video.volume = Number(event.target.value);
              video.muted = Number(event.target.value) === 0;
            }}
          />
          <button type="button" className="vp-btn" data-hint="截图当前帧" onClick={snapshot}>
            ◫
          </button>
          <button type="button" className="vp-btn" data-hint="画中画" onClick={() => void togglePip()}>
            ⧉
          </button>
          <button type="button" className="vp-btn" data-hint="全屏" onClick={() => void toggleFullscreen()}>
            ⛶
          </button>
          <button
            type="button"
            className={`vp-btn vp-info${hints ? " is-active" : ""}`}
            data-hint="显示 / 隐藏按钮说明"
            onClick={() => setHints((value) => !value)}
          >
            i
          </button>
        </div>
      </div>
    </div>
    </>
  );
}