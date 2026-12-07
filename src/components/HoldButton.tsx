/**
 * M7.6：危险操作的「按住确认」。
 *
 * 按住 600ms 才生效，按住期间用 --p 驱动 conic-gradient 进度环；
 * 提前松手则抖两下（3px）表示「没按够」，不会触发动作。
 * 动效档位为 off 时退化为「点击即确认」，避免无法操作。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { motionIsOff } from "../motion";

const HOLD_MS = 600;

interface HoldButtonProps {
  onConfirm: () => void;
  className?: string;
  disabled?: boolean;
  title?: string;
  children: ReactNode;
}

export default function HoldButton({
  onConfirm,
  className = "",
  disabled,
  title,
  children,
}: HoldButtonProps) {
  const [progress, setProgress] = useState(0);
  const [shaking, setShaking] = useState(false);
  const rafRef = useRef(0);
  const startRef = useRef(0);
  const doneRef = useRef(false);

  const stop = (confirmed: boolean) => {
    window.cancelAnimationFrame(rafRef.current);
    rafRef.current = 0;
    setProgress(0);
    if (!confirmed && startRef.current > 0) {
      setShaking(true);
      window.setTimeout(() => setShaking(false), 260);
    }
    startRef.current = 0;
  };

  useEffect(
    () => () => {
      window.cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const begin = () => {
    if (disabled) return;
    if (motionIsOff()) {
      onConfirm();
      return;
    }
    doneRef.current = false;
    startRef.current = performance.now();
    const tick = (now: number) => {
      const p = Math.min(1, (now - startRef.current) / HOLD_MS);
      setProgress(p);
      if (p >= 1) {
        if (!doneRef.current) {
          doneRef.current = true;
          stop(true);
          onConfirm();
        }
        return;
      }
      rafRef.current = window.requestAnimationFrame(tick);
    };
    rafRef.current = window.requestAnimationFrame(tick);
  };

  return (
    <button
      type="button"
      className={`hx-hold${shaking ? " is-shake" : ""}${className ? ` ${className}` : ""}`}
      disabled={disabled}
      title={title}
      style={{ ["--p" as string]: progress } as React.CSSProperties}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        begin();
      }}
      onPointerUp={() => stop(doneRef.current)}
      onPointerCancel={() => stop(false)}
      onPointerLeave={() => {
        if (startRef.current > 0) stop(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onConfirm();
        }
      }}
    >
      <span className="hx-hold-ring" aria-hidden="true" />
      <span className="hx-hold-label">{children}</span>
    </button>
  );
}