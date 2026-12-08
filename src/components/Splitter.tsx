import { useRef } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

interface SplitterProps {
  /** 当前尺寸（px），只用于 aria 播报与键盘步进。 */
  value: number;
  min: number;
  max: number;
  onChange: (next: number) => void;
  /** 双击 / 回车复位到默认宽度。 */
  onReset: () => void;
  /** 有的话，双击与回车改成「收起 / 展开」（侧栏用这个手势更顺手）。 */
  onToggle?: () => void;
  toggleTitle?: string;
  /**
   * 拖动方向：1 = 往右拖变大（左侧面板）；-1 = 往右拖变小（右侧抽屉）。
   */
  direction?: 1 | -1;
  /**
   * 1.5.26：拖动过程中的「预览」回调。
   *
   * 侧栏宽度以前每 move 一次就 setState，LibraryView 整棵树（侧栏 + 几百张卡）
   * 跟着重渲染，拖起来一卡一卡的。现在拖动只调 onPreview（调用方写 CSS 变量），
   * 真正的 setState 只在松手时发生一次。
   */
  onPreview?: (next: number) => void;
  label: string;
}

/**
 * 面板之间的可拖动分界线。
 *
 * 除了拖动，还支持键盘（←/→ 步进 8px、回车复位）与双击复位——
 * 分界线是纯装饰的话，键盘用户就没法调整布局了。
 */
export default function Splitter({
  value,
  min,
  max,
  onChange,
  onReset,
  onToggle,
  toggleTitle,
  direction = 1,
  label,
  onPreview,
}: SplitterProps) {
  const dragRef = useRef<{ startX: number; startValue: number } | null>(null);
  const clamp = (next: number) => Math.min(max, Math.max(min, Math.round(next)));

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { startX: event.clientX, startValue: value };
    document.body.classList.add("is-splitting");
  };

  /** rAF 合并：一帧最多一次预览，move 事件多快都不怕。 */
  const rafRef = useRef(0);
  const pendingRef = useRef<number>(Number.NaN);

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!state) return;
    const delta = (event.clientX - state.startX) * direction;
    const next = clamp(state.startValue + delta);
    pendingRef.current = next;
    if (rafRef.current) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = 0;
      const want = pendingRef.current;
      if (!Number.isFinite(want)) return;
      if (onPreview) onPreview(want);
      else if (want !== value) onChange(want);
    });
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (rafRef.current) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    const committed = pendingRef.current;
    pendingRef.current = Number.NaN;
    if (Number.isFinite(committed) && committed !== value) onChange(committed);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    document.body.classList.remove("is-splitting");
  };

  return (
    <div
      className="splitter splitter-v"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title={toggleTitle ?? `拖动调整${label}宽度，双击复位`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={onToggle ?? onReset}
      onKeyDown={(event) => {
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          onChange(clamp(value - 8 * direction));
        } else if (event.key === "ArrowRight") {
          event.preventDefault();
          onChange(clamp(value + 8 * direction));
        } else if (event.key === "Enter") {
          event.preventDefault();
          if (event.shiftKey) onReset();
          else (onToggle ?? onReset)();
        }
      }}
    />
  );
}
