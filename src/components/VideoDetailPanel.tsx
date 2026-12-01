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
import { api, vcoverUrl, vhumbUrl, vstreamUrl } from "../api";
import { notifyModalClose, notifyModalOpen } from "../modalBus";
import { CloseIcon, FilmIcon, PlayIcon, RevealIcon, StarIcon } from "./Icons";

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
  playable: boolean;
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
}: {
  id: number;
  onClose: () => void;
  onNotify?: (message: string, kind?: "info" | "success" | "error") => void;
  autoPlay?: boolean;
}) {
  const [detail, setDetail] = useState<VideoDetailData | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  /** 沉浸播放：铺满面板，只留视频和一条退出按钮。 */
  const [immersive, setImmersive] = useState(autoPlay);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    notifyModalOpen();
    return () => notifyModalClose();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    void api
      .videoDetail(id)
      .then((data) => {
        if (cancelled) return;
        setDetail(data);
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
        else onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [immersive, onClose]);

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

  const reveal = () => {
    if (!detail) return;
    void api.videoReveal(detail.path).catch(() => {});
  };

  const openExternal = () => {
    if (!detail) return;
    void api.videoOpen(detail.path).catch((e) => setError(String(e)));
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className={`video-detail${immersive ? " is-immersive" : ""}`}
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-label="视频详情"
      >
        <header className="video-detail-head">
          <div className="video-detail-title">
            <FilmIcon width={16} height={16} />
            <strong title={detail?.name ?? ""}>{detail?.name ?? "读取中…"}</strong>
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
              </>
            ) : null}
            <button type="button" className="icon-button" onClick={onClose} aria-label="关闭">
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
                <video
                  ref={videoRef}
                  className="video-detail-player"
                  src={vstreamUrl(detail.path)}
                  poster={poster || undefined}
                  controls
                  autoPlay
                  playsInline
                  preload="metadata"
                  onDoubleClick={() => setImmersive(false)}
                  onError={() => {
                    setError("内置播放器打不开这个文件，试试「外部播放」");
                    setImmersive(false);
                  }}
                />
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
                <dd>
                  <StarIcon width={11} height={11} /> {detail.rating}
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
                <dd>{detail.favorite ? "已收藏" : "未收藏"}</dd>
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
              {detail.collections.length > 0 ? (
                <div className="is-wide">
                  <dt>所属合集</dt>
                  <dd>{detail.collections.join(" · ")}</dd>
                </div>
              ) : null}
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
      </div>
    </div>
  );
}
