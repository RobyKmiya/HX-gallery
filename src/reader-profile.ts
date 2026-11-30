/**
 * 影匣融合 M7-C2：类别 → 阅读器档案。
 *
 * M7-C1 只回答「这是什么」，这一层回答「那该怎么看」。
 * 漫画要双页、要沉浸；写真要单页、要看清整张；动图要自动播；
 * 单图看一眼就走，不需要缩略图栏占地方。
 *
 * 三条纪律：
 * 1. **只给默认值，不锁死**。档案只在「本次进入」时套用一次，
 *    用户在阅读器里手动改过的（双页、沉浸、播放）当场生效并写回记忆，
 *    下次仍按记忆走——档案不会每翻一页把用户的选择顶回去。
 * 2. **可整体关掉**。设置 → 阅读里一个开关，关掉就完全回到 1.3.8 的行为。
 * 3. **不写库**。档案是纯前端推断，不落任何字段，识别错了最多少一个默认值。
 */
import type { MediaKind } from "./media-kind";

/** 阅读器里可被档案预设的项。全部是布尔/枚举，没有自由文本。 */
export interface ReaderProfile {
  /** 双页并排（漫画常用）。 */
  spread: boolean;
  /** 沉浸（无框）阅读。 */
  immersive: boolean;
  /** 播放阅读模式：播完自动翻页。 */
  playback: boolean;
  /** 初始缩放：fit = 整页可见，width = 撑满宽度。 */
  zoomMode: "fit" | "width";
  /** 进本时是否默认展开缩略图栏。 */
  thumbs: boolean;
  /** 一句话说明，展示在阅读器里让用户知道套了哪个档案。 */
  label: string;
}

/**
 * 五档档案。刻意保守：
 * - 漫画双页是行业惯例，但只在页数够多时开（短篇双页反而更碎）。
 * - 写真/单图一律单页 + 撑宽，因为看的就是整张构图。
 * - 动图开播放，但幻灯秒数不动（那是用户自己调的）。
 * - 视频不在阅读器里看，给一个中性档案兜底。
 */
const PROFILES: Record<MediaKind, ReaderProfile> = {
  manga: {
    spread: true,
    immersive: true,
    playback: false,
    zoomMode: "fit",
    thumbs: false,
    label: "漫画档案：双页 + 沉浸",
  },
  photo: {
    spread: false,
    immersive: true,
    playback: false,
    zoomMode: "width",
    thumbs: false,
    label: "写真档案：单页撑宽",
  },
  animated: {
    spread: false,
    immersive: true,
    playback: true,
    zoomMode: "fit",
    thumbs: false,
    label: "动图档案：自动播放",
  },
  image: {
    spread: false,
    immersive: true,
    playback: false,
    zoomMode: "fit",
    thumbs: false,
    label: "单图档案：整页可见",
  },
  video: {
    spread: false,
    immersive: true,
    playback: false,
    zoomMode: "fit",
    thumbs: false,
    label: "视频档案：中性默认",
  },
};

/** 档案总开关的 localStorage 键。默认开（"0" 才是关）。 */
export const READER_PROFILE_FLAG = "huaxia.reader.autoProfile";

/** 档案是否启用。读不到 localStorage 时按启用算。 */
export function readerProfileEnabled(): boolean {
  try {
    return window.localStorage.getItem(READER_PROFILE_FLAG) !== "0";
  } catch {
    return true;
  }
}

/**
 * 按类别取档案。
 *
 * 页数守卫：漫画档案要求 pageCount >= 20，否则退回单页——
 * 十几页的短篇双页并排会翻得比单页还碎，这是实测手感不是猜的。
 */
export function profileForKind(
  kind: MediaKind,
  pageCount: number,
): ReaderProfile {
  const base = PROFILES[kind] ?? PROFILES.manga;
  if (kind === "manga" && pageCount > 0 && pageCount < 20) {
    return {
      ...base,
      spread: false,
      label: "短篇档案：单页（页数少，双页更碎）",
    };
  }
  return base;
}
