/**
 * 1.4.14：空白区拖拽框选（rubber-band / marquee selection）。
 *
 * 管理员点名「框选动作补全，本质多选，可搭配 ctrl 选和 shift 选，影画匣同步更新」。
 *
 * 之前只有 Ctrl+点击 / Shift+点击 两种多选，没有「按住空白拖一个框」——
 * 这是资源管理器里最常用的批量选择方式，缺了它选几十本要点几十下。
 *
 * 语义对齐 Windows 资源管理器：
 * - 空白处按下拖动 → 画框，框到的卡片全部选中（替换原选区）；
 * - 按住 Ctrl 拖 → 框到的**追加**到原选区（不取消已选的）；
 * - 按住 Shift 拖 → 框到的**追加**（资源管理器里 Shift 拖也是追加，
 *   真正的区间语义留给 Shift+点击）；
 * - 框选过程中实时更新，松手定稿。
 *
 * 性能纪律：拖动中只改一个绝对定位 div 的 style，不 setState 每帧；
 * 命中判定用 `getBoundingClientRect` 一次批量读（读在写之前，避免布局抖动）。
 */

export interface MarqueeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 由起点终点算出规范化矩形（支持往任意方向拖）。 */
export function rectFromPoints(
  startX: number,
  startY: number,
  currentX: number,
  currentY: number,
): MarqueeRect {
  const left = Math.min(startX, currentX);
  const top = Math.min(startY, currentY);
  return {
    left,
    top,
    width: Math.abs(currentX - startX),
    height: Math.abs(currentY - startY),
  };
}

/** 两个矩形是否相交（框到就算，不要求完全包含）。 */
export function intersects(a: MarqueeRect, b: MarqueeRect): boolean {
  return !(
    a.left + a.width < b.left ||
    b.left + b.width < a.left ||
    a.top + a.height < b.top ||
    b.top + b.height < a.top
  );
}

/**
 * 找出被框到的卡片 id。
 *
 * `container` 是卡片网格的容器；只查它下面带 `data-card-id` 的元素，
 * 不遍历整棵树。一次批量读 rect（读阶段），调用方再统一写状态。
 */
export function cardsInRect(
  container: HTMLElement | null,
  rect: MarqueeRect,
): number[] {
  if (!container) return [];
  const nodes = container.querySelectorAll<HTMLElement>("[data-card-id]");
  const hits: number[] = [];
  for (const node of nodes) {
    const box = node.getBoundingClientRect();
    const cardRect: MarqueeRect = {
      left: box.left,
      top: box.top,
      width: box.width,
      height: box.height,
    };
    if (!intersects(rect, cardRect)) continue;
    const id = Number(node.dataset.cardId ?? "");
    if (Number.isFinite(id) && id > 0) hits.push(id);
  }
  return hits;
}

/**
 * 合并选区：`additive` 为真时并进原选区，否则替换。
 *
 * 保持原选区顺序（用户先选的在前面），新框到的追加在后面——
 * 这样「加入待看目录」这类按顺序生效的操作结果可预期。
 */
export function mergeSelection(
  previous: readonly number[],
  hits: readonly number[],
  additive: boolean,
): number[] {
  if (!additive) return [...hits];
  const seen = new Set(previous);
  const merged = [...previous];
  for (const id of hits) {
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(id);
  }
  return merged;
}

/** 框选是否已经够大（太小当成误触，不进入框选态）。 */
export const MARQUEE_MIN_PX = 8;
