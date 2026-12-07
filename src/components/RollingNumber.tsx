/**
 * M9.2：数字的滚动变化（@property --n 整数插值）。
 * 只对变化量 ≤ 1000 的数字使用，大数字滚动会很晕。
 */
import type { CSSProperties } from "react";

export default function RollingNumber({
  value,
  className,
}: {
  value: number;
  className?: string;
}) {
  const safe = Number.isFinite(value) ? Math.round(value) : 0;
  return (
    <span
      className={`hx-count${className ? ` ${className}` : ""}`}
      style={{ ["--n" as string]: safe } as CSSProperties}
    />
  );
}