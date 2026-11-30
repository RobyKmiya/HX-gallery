/**
 * 1.4.1：播放排序与队列推进。
 *
 * 管理员要「队列循环、单个、随机循环」，且「图和影杂糅的包与画廊都要兼容」。
 *
 * 三种模式：
 * - loop（队列循环，默认）：播完/翻完自动下一个，到末尾回到开头。
 * - single（单个）：停在当前，不自动走。
 * - shuffle（随机循环）：随机挑下一个，且**不重复刚看过的**（避免连抽同一个）。
 *
 * 纯函数，不碰 DOM、不碰 React——这样能直接单测，也方便以后换实现。
 */

export type PlayOrder = "loop" | "single" | "shuffle";

export const PLAY_ORDER_KEY = "huaxia.reader.playOrder";

export function readPlayOrder(): PlayOrder {
  try {
    const raw = window.localStorage.getItem(PLAY_ORDER_KEY);
    if (raw === "single" || raw === "shuffle") return raw;
    return "loop";
  } catch {
    return "loop";
  }
}

export function writePlayOrder(order: PlayOrder): void {
  try {
    window.localStorage.setItem(PLAY_ORDER_KEY, order);
  } catch {
    // 存不了就只在本次生效
  }
}

/**
 * 算下一个要播/翻的索引。
 *
 * @param current 当前索引
 * @param total 总数
 * @param order 排序模式
 * @param direction 1 = 往后，-1 = 往前（用户手动翻页时用）
 * @param random 注入随机源，方便测试
 * @returns 下一个索引；-1 表示「不该动」（single 模式，或只有一个）
 */
export function nextIndex(
  current: number,
  total: number,
  order: PlayOrder,
  direction: 1 | -1 = 1,
  random: () => number = Math.random,
): number {
  if (total <= 0) return -1;
  if (total === 1) return -1;

  if (order === "single") {
    // 单个模式：自动推进时不动；但用户手动翻页仍然要能翻，
    // 所以这里只在「自动」调用方传 direction=1 且明确要自动时返回 -1。
    // 简化处理：single 下自动推进不动，手动翻页由调用方直接算。
    return -1;
  }

  if (order === "shuffle") {
    // 随机但不重复当前：在 [0, total) 里挑一个不等于 current 的。
    // total=2 时只有另一个可选，直接返回。
    if (total === 2) return current === 0 ? 1 : 0;
    let pick = current;
    // 最多试 8 次，避免 random 被 mock 成常量时死循环。
    for (let attempt = 0; attempt < 8 && pick === current; attempt++) {
      pick = Math.floor(random() * total);
    }
    // 兜底：还是同一个就顺序挪一格。
    if (pick === current) pick = (current + 1) % total;
    return pick;
  }

  // loop：顺序走，到头回绕。
  const next = current + direction;
  if (next < 0) return total - 1;
  if (next >= total) return 0;
  return next;
}

/**
 * 手动翻页（用户滚轮/点区域）用的索引。
 *
 * 与 nextIndex 的区别：**手动翻页永远按顺序走**，不受 shuffle 影响——
 * 用户明确要「下一个」，随机跳会让人找不到北。single 模式下手动也能翻。
 */
export function manualIndex(
  current: number,
  total: number,
  direction: 1 | -1,
): number {
  if (total <= 0) return -1;
  const next = current + direction;
  if (next < 0) return total - 1;
  if (next >= total) return 0;
  return next;
}
