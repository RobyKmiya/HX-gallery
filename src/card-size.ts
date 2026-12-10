/**
 * 卡片大小（Ctrl+滚轮）与布局记忆 —— 1.5.29 改为**绝对像素**。
 *
 * 管理员点名（2026-12-09）：「画廊和影匣的卡面大小都是相对窗口的，我不要，
 * 我要绝对大小，且两个大小独立，有记忆」。
 *
 * 以前存的是「一行几个」（`repeat(N, minmax(0,1fr))`），窗口一变宽，卡片自己
 * 就长大了——用户按 1280 宽调好的观感，在全屏下完全变样。现在只存一个数：
 * **卡片宽度（CSS px）**，网格用 `repeat(auto-fill, Npx)`，窗口变宽就多排几列，
 * 卡片本身的宽度一寸不动。
 *
 * 三个作用域各自独立（画匣主网格 / 影匣视频网格 / 合集封面墙），各存各的 key：
 * - `gallery` → 画匣主网格
 * - `video`   → 影匣视频网格
 * - `series`  → 合集卡与合集封面墙
 *
 * 旧 key 保留作迁移源：第一次读某个作用域时，若自己没有值，就按
 * `1000 / 旧行数` 折算成像素（旧默认 6 个/行 → 167px，和 1.5.28 的观感一致），
 * 写进新 key 后不再读旧 key。
 */

export type CardSizeScope = "gallery" | "video" | "series";

/** 三个作用域的默认卡宽（px）——都取 1.5.28 在 1280 宽窗口下的实测值。 */
export const CARD_WIDTH_DEFAULT: Record<CardSizeScope, number> = {
  gallery: 168,
  video: 224,
  series: 176,
};

/** 卡宽下限（再小缩略图就认不出内容了）。 */
export const CARD_WIDTH_MIN: Record<CardSizeScope, number> = {
  gallery: 96,
  video: 140,
  series: 128,
};

/** 卡宽上限（再大一屏就一张卡，失去浏览效率）。 */
export const CARD_WIDTH_MAX: Record<CardSizeScope, number> = {
  gallery: 420,
  video: 520,
  series: 420,
};

/** Ctrl+滚轮一格走多少像素。 */
export const CARD_WIDTH_STEP = 16;

const SCOPE_KEYS: Record<CardSizeScope, string> = {
  gallery: "huaxia.layout.cardWidth.gallery",
  video: "huaxia.layout.cardWidth.video",
  series: "huaxia.layout.cardWidth.series",
};

/** 1.5.28 及以前的「一行几个」——只用来迁移。 */
const SCOPE_ROW_KEYS: Record<CardSizeScope, string> = {
  gallery: "huaxia.layout.cardsPerRow.gallery",
  video: "huaxia.layout.cardsPerRow.video",
  series: "huaxia.layout.cardsPerRow.series",
};
const LEGACY_ROW_KEY = "huaxia.layout.cardsPerRow";

/** 布局变更事件：detail 带 { scope, value }（value = 卡宽 px）。 */
export const CARD_SIZE_EVENT = "huaxia:card-size";

/** 把卡宽夹到该作用域的合法范围并取整。 */
/** 1.6.21（主人：散集/图集/合集用同一大小区间，仍与影匣视频独立）：
 * 合集作用域并进画匣——读/写都落到 `gallery`，只留影匣 `video` 独立。 */
function resolveScope(scope: CardSizeScope): CardSizeScope {
  return scope === "series" ? "gallery" : scope;
}

export function clampCardWidth(
  value: number,
  scope: CardSizeScope = "gallery",
): number {
  const min = CARD_WIDTH_MIN[scope];
  const max = CARD_WIDTH_MAX[scope];
  if (!Number.isFinite(value)) return CARD_WIDTH_DEFAULT[scope];
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * 迁移基准：1280 宽窗口下主内容区的宽度，以及各网格的列间距。
 *
 * 不能简单用 `1000 / 行数`——那样 4 个/行会折成 250px，在同样宽的窗口里只能排
 * 下 3 列，主人一升级就发现「卡片变大了、一屏少了一列」。
 * 这里按「保持现状观感」反解：让折算出的宽度在 944px 内容宽里正好还是 N 列。
 */
const REF_CONTENT_WIDTH = 944;
const SCOPE_COL_GAP: Record<CardSizeScope, number> = {
  gallery: 20,
  video: 12,
  series: 16,
};

/** 旧「一行几个」折算成卡宽：反解 `N*px + (N-1)*gap = 944`。 */
function widthFromRows(rows: number, scope: CardSizeScope): number {
  const count = Number.isFinite(rows) && rows > 0 ? rows : 6;
  const gap = SCOPE_COL_GAP[scope];
  const width = (REF_CONTENT_WIDTH - (count - 1) * gap) / count;
  return clampCardWidth(width, scope);
}

/** 读某个作用域的卡宽（px）。读不到就迁移旧值，再读不到用默认。 */
export function readCardSize(scope: CardSizeScope = "gallery"): number {
  scope = resolveScope(scope);
  try {
    const own = window.localStorage.getItem(SCOPE_KEYS[scope]);
    if (own !== null) {
      const value = Number(own);
      if (Number.isFinite(value) && value > 0) {
        // 1.6.8：合集卡曾被旧行数换算停在 104px（当时的下限），看着像「调不动」。
        // 读到一个正好卡在旧地板的存量值时抬到当前下限，不干扰主人自己拖出来的值。
        if (scope === "series" && value === 104) {
          const bumped = clampCardWidth(value, scope);
          window.localStorage.setItem(SCOPE_KEYS[scope], String(bumped));
          return bumped;
        }
        return clampCardWidth(value, scope);
      }
    }
    // 迁移：先看分作用域的旧行数，再看更早那个两边共用的 key。
    // 2026-12-09（1.5.30）：合集封面墙在 1.5.28 及以前并没有读过旧的行数——
    // CSS 写死了 minmax(168px, 1fr)。那个存量值可能是 8 之类的残留，拿它迁移会把
    // 合集卡从 176px 缩到 104px。所以合集只认新 key，没有就用默认 176。
    if (scope === "series") return CARD_WIDTH_DEFAULT["series"];
    const oldRows =
      window.localStorage.getItem(SCOPE_ROW_KEYS[scope]) ??
      window.localStorage.getItem(LEGACY_ROW_KEY);
    if (oldRows !== null) {
      const value = widthFromRows(Number(oldRows), scope);
      window.localStorage.setItem(SCOPE_KEYS[scope], String(value));
      return value;
    }
    return CARD_WIDTH_DEFAULT[scope];
  } catch {
    return CARD_WIDTH_DEFAULT[scope];
  }
}

/** 写某个作用域的卡宽并广播（只有同作用域的视图跟着变）。 */
export function writeCardSize(
  value: number,
  scope: CardSizeScope = "gallery",
): number {
  scope = resolveScope(scope);
  const next = clampCardWidth(value, scope);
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

/** 复位某个作用域到默认卡宽。 */
export function resetCardSize(scope: CardSizeScope = "gallery"): number {
  return writeCardSize(CARD_WIDTH_DEFAULT[scope], scope);
}

/**
 * 卡宽 → CSS grid 列定义。
 *
 * `repeat(auto-fill, <px>)`：列宽固定、列数跟着容器走。绝不用 `1fr`
 * ——那会让卡片随窗口拉伸，又回到「相对大小」。
 * 行里剩下的零头由 `justify-content: start` 吃掉（见 App.css）。
 */
export function gridTemplateFor(cardWidth: number): string {
  return `repeat(auto-fill, ${Math.round(cardWidth)}px)`;
}

/**
 * Ctrl+滚轮步进：向上滚 = 卡片变大。
 *
 * 用「累计 delta」而不是「每次事件 ±1」——触控板一次滑动会发几十个
 * wheel 事件，直接按事件走会从最小瞬间冲到最大。
 */
export function stepFromWheel(
  current: number,
  deltaY: number,
  scope: CardSizeScope = "gallery",
): number {
  const step = deltaY > 0 ? -CARD_WIDTH_STEP : CARD_WIDTH_STEP;
  return clampCardWidth(current + step, scope);
}
