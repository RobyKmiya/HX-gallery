/**
 * 1.4.3：影匣独立的待看目录。
 *
 * 与画匣的 QueuePanel 完全分开——影匣看视频、画匣看画集，两边队列不该混。
 *
 * 做法刻意轻量：
 * - 从影匣库随机挑一批（默认 12 条）视频排队；
 * - 点一条就用系统播放器打开，标记「已看」；
 * - 队列存在本机 localStorage，关掉面板再开还在；
 * - 不写 vault.db（铁律：画匣不写影匣库）。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, vcoverUrl, vhumbUrl } from "../api";
import { notifyModalClose, notifyModalOpen } from "../modalBus";

interface QueueItem {
  id: number;
  name: string;
  path: string;
  duration: number;
  cover: string;
  thumb: string;
  done: boolean;
}

const STORAGE_KEY = "huaxia.videoQueue";
const QUEUE_SIZE = 12;

function loadQueue(): QueueItem[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as QueueItem[]) : [];
  } catch {
    return [];
  }
}

function saveQueue(items: QueueItem[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // 存不了就只在本次生效
  }
}

function humanDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return "—";
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default function VideoQueuePanel({
  onClose,
  onNotify,
}: {
  onClose: () => void;
  onNotify: (message: string, kind?: "info" | "success" | "error") => void;
}) {
  const [items, setItems] = useState<QueueItem[]>(loadQueue);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    notifyModalOpen();
    return () => notifyModalClose();
  }, []);

  const persist = useCallback((next: QueueItem[]) => {
    setItems(next);
    saveQueue(next);
  }, []);

  /** 随机挑一批：从影匣库拉一页，打乱后取前 N 条。 */
  const refill = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const data = await api.videoLibraryPage({ page: 1, pageSize: 120 });
      const pool = data.items.filter((item) => !item.completed);
      const source = pool.length > 0 ? pool : data.items;
      // Fisher-Yates 洗牌，取前 QUEUE_SIZE 条。
      const shuffled = [...source];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      const next: QueueItem[] = shuffled.slice(0, QUEUE_SIZE).map((item) => ({
        id: item.id,
        name: item.name,
        path: item.path,
        duration: item.duration,
        cover: item.cover,
        thumb: item.thumb,
        done: false,
      }));
      persist(next);
      onNotify(`已随机挑 ${next.length} 个视频排队`, "success");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }, [persist, onNotify]);

  const play = useCallback(
    (item: QueueItem) => {
      void api.videoOpen(item.path).catch((e) => setError(String(e)));
      persist(items.map((entry) => (entry.id === item.id ? { ...entry, done: true } : entry)));
    },
    [items, persist],
  );

  const doneCount = useMemo(() => items.filter((item) => item.done).length, [items]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="video-queue-panel"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-label="影匣待看目录"
      >
        <header>
          <div>
            <h2>待看目录</h2>
            <p className="vl-sub">
              影匣独立队列 · {doneCount}/{items.length} 已看
            </p>
          </div>
          <div className="video-queue-actions">
            <button
              type="button"
              className="btn btn-primary btn-compact"
              disabled={busy}
              onClick={() => void refill()}
            >
              {busy ? "挑选中…" : items.length > 0 ? "换一批" : "随机挑一批"}
            </button>
            <button type="button" className="btn btn-quiet btn-compact" onClick={onClose}>
              关闭
            </button>
          </div>
        </header>

        {error ? <p className="vl-error">{error}</p> : null}

        {items.length === 0 ? (
          <div className="vl-empty">
            <p>队列是空的。</p>
            <p className="vl-sub">点「随机挑一批」从影匣库随机挑视频排队。</p>
          </div>
        ) : (
          <div className="video-queue-list">
            {items.map((item, index) => {
              const src = item.cover
                ? vcoverUrl(item.cover)
                : item.thumb
                  ? vhumbUrl(item.thumb)
                  : "";
              return (
                <button
                  type="button"
                  key={item.id}
                  className={`video-queue-item${item.done ? " is-done" : ""}`}
                  onClick={() => play(item)}
                  title={`${item.name}\n点击播放`}
                >
                  <span className="video-queue-index">{index + 1}</span>
                  <span className="video-queue-thumb">
                    {src ? <img src={src} alt="" loading="lazy" /> : null}
                  </span>
                  <span className="video-queue-name">{item.name}</span>
                  <span className="video-queue-duration">{humanDuration(item.duration)}</span>
                  {item.done ? <span className="video-queue-done">已看</span> : null}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
