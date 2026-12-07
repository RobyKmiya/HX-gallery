/**
 * Motion 2.0 · FLIP 重排工具（M3.2 / M3.4 / M3.13）
 *
 * 用法：每次 commit 之后把当前 rect 存下来（captureRects），
 * 下一次 commit 之后用 playFlip 把「上一次的位置」和「这一次的位置」之间的差
 * 用 transform 反向补回去再归零。只动 transform，不动布局属性。
 */
import { motionIsOff, prefersReducedMotion } from "./motion";

export type RectMap = Map<string, DOMRect>;

const CARD_SELECTOR = "[data-card-id]";

export function captureRects(root: HTMLElement | null): RectMap {
  const map: RectMap = new Map();
  if (!root) return map;
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(CARD_SELECTOR))) {
    const id = el.dataset.cardId;
    if (id) map.set(id, el.getBoundingClientRect());
  }
  return map;
}

export interface FlipOptions {
  /** 同一批卡片换位置（排序）用 160ms；换一批（筛选）用 200ms。 */
  durationMs?: number;
  /** 位移小于这个值就不播，避免无意义抖动。 */
  threshold?: number;
}

export function playFlip(
  root: HTMLElement | null,
  prev: RectMap,
  opts: FlipOptions = {},
): number {
  if (!root || prev.size === 0) return 0;
  if (motionIsOff() || prefersReducedMotion()) return 0;

  const duration = opts.durationMs ?? 200;
  const threshold = opts.threshold ?? 1;
  const moving: Array<{ el: HTMLElement; dx: number; dy: number }> = [];

  for (const el of Array.from(root.querySelectorAll<HTMLElement>(CARD_SELECTOR))) {
    const id = el.dataset.cardId;
    if (!id) continue;
    const before = prev.get(id);
    if (!before) continue;
    const now = el.getBoundingClientRect();
    const dx = before.left - now.left;
    const dy = before.top - now.top;
    if (Math.abs(dx) + Math.abs(dy) < threshold) continue;
    moving.push({ el, dx, dy });
  }

  if (moving.length === 0) return 0;

  for (const { el, dx, dy } of moving) {
    el.style.transition = "none";
    el.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
  }
  // 强制一次 reflow，让上面的 transform 落地，再开始过渡。
  void root.offsetHeight;
  for (const { el } of moving) {
    el.style.transition = `transform ${duration}ms var(--ease-out)`;
    el.style.transform = "";
  }
  window.setTimeout(() => {
    for (const { el } of moving) {
      if (el.style.transform === "") el.style.transition = "";
    }
  }, duration + 60);
  return moving.length;
}

/** 两次 rect 集合的卡片 id 是否完全一致（= 同一批卡片换位置）。 */
export function sameIdSet(a: RectMap, b: RectMap): boolean {
  if (a.size !== b.size) return false;
  for (const id of a.keys()) if (!b.has(id)) return false;
  return true;
}