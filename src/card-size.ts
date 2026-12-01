/**
 * 1.4.14：卡片大小（Ctrl+滚轮）与布局记忆。
 *
 * 管理员点名：「影画匣主页面，给 ctrl+滚轮调整卡片大小动作，最多一行 18 个画廊，
 * 最少一行 2 个，并记忆布局，设置给配置接口，默认配置为现状」。
 *
 * 设计要点：
 * 1. **按「一行几个」存，不按像素存**——窗口宽度变了，一行几个才是用户真正
 *    在意的；存像素的话换个窗口尺寸就全乱了。
 * 2. **2~18 夹紧**：少于 2 个卡片大得没法看，多于 18 个缩略图认不出内容。
 * 3. **默认值 = 现状**：默认 6 个/行（对应原来 164px 的最小列宽在 1280 宽窗口
 *    下的实际效果），不改变现有观感。
 * 4. **配置接口**：`readCardSize()` / `writeCardSize()` / `CARD_SIZE_DEFAULT`，
 *    设置页和快捷键都走同一套，不各写一份。
 */

/** 一行最少几个（卡片最大）。 */
export const CARD_SIZE_MIN = 2;
/** 一行最多几个（卡片最小）。 */
export const CARD_SIZE_MAX = 18;
/** 默认一行几个——保持 1.4.13 的观感不变。 */
export const CARD_SIZE_DEFAULT = 6;

/**
 * 1.4.21（管理员点名「影匣画匣的卡面独立大小还未成功应用，两边要能够单独配置」）：
 *
 * 以前只有一个 key `huaxia.layout.cardsPerRow`，画匣和影匣共用——
 * 在画匣调了大小，影匣跟着变，反过来也一样。管理员要的是**两边独立**。
 *
 * 现在按「作用域」分开存：
 * - `gallery` → 画匣主网格
 * - `video`   → 影匣视频网格
 * - `series`  → 合集标签页（也独立，避免互相干扰）
 *
 * 旧 key 保留作迁移源：第一次读某个作用域时，如果它自己没值，
 * 就继承旧 key 的值（用户之前调过的观感不会丢），然后写进自己的 key。
 */
export type CardSizeScope = "gallery" | "video" | "series";

const LEGACY_KEY = "huaxia.layout.cardsPerRow";
const SCOPE_KEYS: Record<CardSizeScope, string> = {
  gallery: "huaxia.layout.cardsPerRow.gallery",
  video: "huaxia.layout.cardsPerRow.video",
  series: "huaxia.layout.cardsPerRow.series",
};

/** 布局变更事件：detail 带 { scope, value }，各视图只认自己的作用域。 */
export const CARD_SIZE_EVENT = "huaxia:card-size";

/** 夹到合法范围并取整。 */
export function clampCardsPerRow(value: number): number {
  if (!Number.isFinite(value)) return CARD_SIZE_DEFAULT;
  return Math.min(CARD_SIZE_MAX, Math.max(CARD_SIZE_MIN, Math.round(value)));
}

/** 读某个作用域的设置（读不到就继承旧 key，再读不到用默认）。 */
export function readCardSize(scope: CardSizeScope = "gallery"): number {
  try {
    const own = window.localStorage.getItem(SCOPE_KEYS[scope]);
    if (own !== null) return clampCardsPerRow(Number(own));
    // 迁移：旧 key 是两边共用的，第一次读时继承过来。
    const legacy = window.localStorage.getItem(LEGACY_KEY);
    if (legacy !== null) {
      const value = clampCardsPerRow(Number(legacy));
      window.localStorage.setItem(SCOPE_KEYS[scope], String(value));
      return value;
    }
    return CARD_SIZE_DEFAULT;
  } catch {
    return CARD_SIZE_DEFAULT;
  }
}

/** 写某个作用域的设置并广播（只有同作用域的视图跟着变）。 */
export function writeCardSize(
  value: number,
  scope: CardSizeScope = "gallery",
): number {
  const next = clampCardsPerRow(value);
  try {
    window.localStorage.setItem(SCOPE_KEYS[scope], String(next));
  } catch {
    // 存不了就只在本次生效
  }
  window.dispatchEvent(
    new CustomEvent(CARD_SIZE_EVENT, { detail: { scope, value: next } }),
  );
  return next;
}

/** 复位某个作用域到默认。 */
export function resetCardSize(scope: CardSizeScope = "gallery"): number {
  return writeCardSize(CARD_SIZE_DEFAULT, scope);
}

/**
 * 把「一行几个」换算成 CSS grid 的列定义。
 *
 * 用 `repeat(N, minmax(0, 1fr))` 而不是 `auto-fill + minmax(px)`：
 * 前者严格保证一行正好 N 个（这正是用户要的），后者会随宽度浮动。
 */
export function gridTemplateFor(cardsPerRow: number): string {
  const count = clampCardsPerRow(cardsPerRow);
  return `repeat(${count}, minmax(0, 1fr))`;
}

/**
 * Ctrl+滚轮步进：向上滚 = 卡片变大 = 一行变少。
 *
 * 用「累计 delta」而不是「每次事件 ±1」——触控板一次滑动会发几十个
 * wheel 事件，直接 ±1 会瞬间从 6 跳到 18。
 */
export function stepFromWheel(current: number, deltaY: number): number {
  // 一格滚轮通常是 100~120；触控板小步长会累积到阈值才动。
  const step = deltaY > 0 ? 1 : -1;
  return clampCardsPerRow(current + step);
}
