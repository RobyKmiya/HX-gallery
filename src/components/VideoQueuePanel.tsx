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
 *
 * M8.5（队列拖拽排序）：条目可拖动换位，中间条目走 FLIP 平滑让位，
 * 被拖条目抬升倾斜；reduced / off 档位下只保留「换位」这个结果，不播位移与缩放。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { api, vcoverUrl, vhumbUrl } from "../api";
import { notifyModalClose, notifyModalOpen } from "../modalBus";
import { captureRects, playFlip, type RectMap } from "../flip";
import { motionIsOff, prefersReducedMotion } from "../motion";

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
/** 指针移动超过这个距离才算拖拽，否则仍按「点击播放」处理。 */
const DRAG_THRESHOLD = 6;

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

interface DragState {
  id: number;
  el: HTMLButtonElement;
  /** 拖拽起点的指针坐标（换位后要跟着槽位一起修正）。 */
  startX: number;
  startY: number;
  /** 拖拽开始那一刻元素自身的 offsetTop / offsetLeft。 */
  slotTop: number;
  slotLeft: number;
  moved: boolean;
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
  const [dragId, setDragId] = useState<number | null>(null);

  const listRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const prevRects = useRef<RectMap | null>(null);
  const suppressClick = useRef(false);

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

  /* ---------------- M8.5 拖拽排序 ---------------- */

  // 换位提交之后立刻把「上一次的位置」反向补回去再归零（只动 transform）。
  useLayoutEffect(() => {
    const rects = prevRects.current;
    prevRects.current = null;
    if (!rects) return;
    playFlip(listRef.current, rects, { durationMs: 160 });
  }, [items]);

  const applyDragTransform = useCallback((clientX: number, clientY: number) => {
    const drag = dragRef.current;
    if (!drag || !drag.moved) return;
    const dx = clientX - drag.startX;
    const dy = clientY - drag.startY;
    const lift = motionIsOff() || prefersReducedMotion() ? "" : " scale(1.02) rotate(1.5deg)";
    drag.el.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)${lift}`;
  }, []);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>, id: number) => {
      if (event.button !== 0 || dragRef.current) return;
      const el = event.currentTarget;
      dragRef.current = {
        id,
        el,
        startX: event.clientX,
        startY: event.clientY,
        slotTop: el.offsetTop,
        slotLeft: el.offsetLeft,
        moved: false,
      };
    },
    [],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>) => {
      const drag = dragRef.current;
      if (!drag) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.moved) {
        if (Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD) return;
        drag.moved = true;
        suppressClick.current = true;
        // 拖拽期间它不参与 FLIP（自己跟着指针走），临时摘掉 data-card-id。
        drag.el.removeAttribute("data-card-id");
        try {
          drag.el.setPointerCapture(event.pointerId);
        } catch {
          /* 捕获失败不影响换位，只是指针移出按钮时收不到 move */
        }
        setDragId(drag.id);
      }

      applyDragTransform(event.clientX, event.clientY);

      const list = listRef.current;
      if (!list) return;
      const nodes = Array.from(list.querySelectorAll<HTMLElement>("[data-card-id]"));
      if (nodes.length === 0) return;
      let target = nodes.length; // 默认落到最后
      for (let i = 0; i < nodes.length; i++) {
        const rect = nodes[i].getBoundingClientRect();
        if (event.clientY < rect.top + rect.height / 2) {
          target = i;
          break;
        }
      }
      setItems((current) => {
        const from = current.findIndex((entry) => entry.id === drag.id);
        if (from < 0) return current;
        const to = Math.min(target, current.length - 1);
        if (from === to) return current;
        prevRects.current = captureRects(list);
        const next = [...current];
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
        saveQueue(next);
        // 槽位变了，起点跟着平移，拖拽元素才不会「跳一下」。
        window.requestAnimationFrame(() => {
          const d = dragRef.current;
          if (!d) return;
          d.startY += d.el.offsetTop - d.slotTop;
          d.startX += d.el.offsetLeft - d.slotLeft;
          d.slotTop = d.el.offsetTop;
          d.slotLeft = d.el.offsetLeft;
        });
        return next;
      });
    },
    [applyDragTransform],
  );

  const endDrag = useCallback((event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    if (!drag.moved) return;
    drag.el.style.transform = "";
    drag.el.setAttribute("data-card-id", String(drag.id));
    try {
      drag.el.releasePointerCapture(event.pointerId);
    } catch {
      /* 已经释放过 */
    }
    setDragId(null);
    // 这一次 pointerup 之后的 click 不该被当成「播放」。
    window.setTimeout(() => {
      suppressClick.current = false;
    }, 0);
  }, []);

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
          <div className="video-queue-list" ref={listRef}>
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
                  data-card-id={String(item.id)}
                  className={`video-queue-item${item.done ? " is-done" : ""}${
                    dragId === item.id ? " is-dragging" : ""
                  }`}
                  onPointerDown={(event) => onPointerDown(event, item.id)}
                  onPointerMove={onPointerMove}
                  onPointerUp={endDrag}
                  onPointerCancel={endDrag}
                  onClick={() => {
                    if (suppressClick.current) return;
                    play(item);
                  }}
                  title={`${item.name}\n点击播放 · 按住拖动可调整顺序`}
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
