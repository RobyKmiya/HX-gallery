/**
 * 1.4.1：滚轮翻页的「里程」阈值。
 *
 * 管理员原话：「默认不是有滚动就立马翻到下一个，容易误触」。
 * 所以滚轮不再一滚就翻页，而是先攒行程，攒够阈值才翻一次。
 *
 * 三条设计：
 * 1. **图与影分开配**。图片翻页和视频翻页是两种手感——图片可以轻一点，
 *    视频（尤其长视频）要重一点，免得看着看着被误触跳走。
 * 2. **阈值可拖**。设置里给一条可视化里程条，拖到哪就是哪，不写死数字。
 * 3. **进度可见**。攒行程时给一条虚影提示，实时跟进滚轮进度，
 *    用户能看见「还差多少就翻」。
 *
 * 单位说明：滚轮 deltaY 在不同设备/系统上量纲不同（鼠标一格常见 100，
 * 触控板是连续小值）。这里统一按「像素当量」累加，阈值也按同一量纲给，
 * 所以换设备手感不会差太多。
 */

/** 图片翻页阈值（像素当量）。默认 120：约一格半鼠标滚轮。 */
export const DEFAULT_IMAGE_WHEEL_THRESHOLD = 120;
/** 视频翻页阈值。默认 420：明显比图片重，防误触。 */
export const DEFAULT_VIDEO_WHEEL_THRESHOLD = 420;

export const IMAGE_WHEEL_KEY = "huaxia.reader.wheelImage";
export const VIDEO_WHEEL_KEY = "huaxia.reader.wheelVideo";
/** 滚轮动作绑定：flip = 翻页（默认），volume = 音量。 */
export const WHEEL_ACTION_KEY = "huaxia.reader.wheelAction";

/** 阈值可调范围（设置里的里程条两端）。 */
export const WHEEL_THRESHOLD_MIN = 40;
export const WHEEL_THRESHOLD_MAX = 1200;

export type WheelAction = "flip" | "volume";

function readNumber(key: string, fallback: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(WHEEL_THRESHOLD_MAX, Math.max(WHEEL_THRESHOLD_MIN, parsed));
  } catch {
    return fallback;
  }
}

export function readImageThreshold(): number {
  return readNumber(IMAGE_WHEEL_KEY, DEFAULT_IMAGE_WHEEL_THRESHOLD);
}

export function readVideoThreshold(): number {
  return readNumber(VIDEO_WHEEL_KEY, DEFAULT_VIDEO_WHEEL_THRESHOLD);
}

export function writeThreshold(key: string, value: number): void {
  try {
    const clamped = Math.min(
      WHEEL_THRESHOLD_MAX,
      Math.max(WHEEL_THRESHOLD_MIN, Math.round(value)),
    );
    window.localStorage.setItem(key, String(clamped));
  } catch {
    // 存不了就只在本次生效
  }
}

export function readWheelAction(): WheelAction {
  try {
    return window.localStorage.getItem(WHEEL_ACTION_KEY) === "volume" ? "volume" : "flip";
  } catch {
    return "flip";
  }
}

export function writeWheelAction(action: WheelAction): void {
  try {
    window.localStorage.setItem(WHEEL_ACTION_KEY, action);
  } catch {
    // 同上
  }
}

/**
 * 滚轮行程累加器。
 *
 * 为什么不用「时间窗 + 固定阈值」的老写法：老写法在触控板上会漏——
 * 触控板一次滑动是几十个小 delta，时间窗一过就清零，永远攒不够。
 * 这里改成「方向一致就累加，方向反了立刻清零」，攒够阈值才触发一次，
 * 触发后清零并进入冷却，避免一次长滑连翻好几页。
 */
export class WheelAccumulator {
  private total = 0;
  private lastAt = 0;
  private cooldownUntil = 0;

  /**
   * 喂一个 delta，返回是否该翻页（1 = 下一页，-1 = 上一页，0 = 还没到）。
   *
   * @param delta 本次滚轮行程（已换算成像素当量）
   * @param threshold 当前阈值
   * @param now performance.now()
   * @param cooldownMs 触发后的冷却，默认 420ms
   */
  push(
    delta: number,
    threshold: number,
    now: number,
    cooldownMs = 420,
  ): -1 | 0 | 1 {
    if (delta === 0) return 0;
    if (now < this.cooldownUntil) return 0;

    // 方向反了：立刻清零重来，避免「上滚一半再下滚」把行程抵消成怪值。
    if (this.total !== 0 && Math.sign(delta) !== Math.sign(this.total)) {
      this.total = 0;
    }
    // 停顿太久（>600ms）也清零：新的一次滑动不该继承上一次的余量。
    if (now - this.lastAt > 600) this.total = 0;
    this.lastAt = now;

    this.total += delta;
    if (Math.abs(this.total) < threshold) return 0;

    const direction = this.total > 0 ? 1 : -1;
    this.total = 0;
    this.cooldownUntil = now + cooldownMs;
    return direction;
  }

  /** 当前进度 0~1，给虚影提示用。 */
  progress(threshold: number): number {
    if (threshold <= 0) return 0;
    return Math.min(1, Math.abs(this.total) / threshold);
  }

  /** 当前方向（给虚影提示决定往上还是往下画）。 */
  direction(): -1 | 0 | 1 {
    if (this.total === 0) return 0;
    return this.total > 0 ? 1 : -1;
  }

  reset(): void {
    this.total = 0;
    this.lastAt = 0;
  }
}
