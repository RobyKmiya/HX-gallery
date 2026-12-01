/**
 * 1.4.3：滚轮里程条（重做）。
 *
 * 管理员 1.4.3 的六条要求，逐条落在这里：
 *
 * 3. **图片格式任何情况下不呼出里程条**——图片翻页要「呼出即翻页」，
 *    不展示任何提示（会遮挡画面）。所以里程条只对视频页生效。
 * 4. **有位移标识点，长度缩短，放边角，透明度 0~100% 可调**。
 * 5. **位移点起点在里程条中点**；滚轮停 1 秒且没到尽头就复位；
 *    滚轮输入窗口立刻接入控制；**视频阈值 3 下**（滚 3 下就翻）。
 * 6. **里程条有宽度、不填充颜色；位移点是纯色填充、依赖主题色**；
 *    显示与否可配；不启用里程条时默认「翻一页视频换一个」。
 *
 * 设计取舍：
 * - 位移点从中点出发，向上/向下各走一半——这样「还没决定方向」时
 *   点就在中间，视觉上不偏袒任何一边。
 * - 复位用 1 秒定时器，但**滚轮一进来立刻取消定时器**（「输入窗口立刻接入」），
 *   否则用户刚停下又滚，点会先跳回中点再走，手感很怪。
 */

export type WheelAction = "flip" | "volume";

/** 视频翻页阈值：滚 3 下。一格鼠标滚轮常见 100，所以 3 下 ≈ 300。 */
export const DEFAULT_VIDEO_WHEEL_THRESHOLD = 300;
/** 图片翻页阈值：图片不显示里程条，但仍要攒行程防误触。默认 1 下多一点。 */
export const DEFAULT_IMAGE_WHEEL_THRESHOLD = 120;

export const IMAGE_WHEEL_KEY = "huaxia.reader.wheelImage";
export const VIDEO_WHEEL_KEY = "huaxia.reader.wheelVideo";
export const WHEEL_ACTION_KEY = "huaxia.reader.wheelAction";
/** 1.4.3：里程条显示开关（关掉 = 视频也「翻一页换一个」，不显示提示）。 */
export const WHEEL_HINT_KEY = "huaxia.reader.wheelHint";
/** 1.4.3：里程条透明度 0~100。 */
export const WHEEL_OPACITY_KEY = "huaxia.reader.wheelOpacity";

export const WHEEL_THRESHOLD_MIN = 40;
export const WHEEL_THRESHOLD_MAX = 1200;
/** 滚轮停多久复位（毫秒）。管理员要求 1 秒。 */
export const WHEEL_RESET_MS = 1000;

/**
 * 1.4.16（管理员点名「图片翻阅时里程条设置为 0 值模式，效果要和没启用过
 * 里程条一样」）：
 *
 * 阈值 0 是一个**特殊值**，不是「夹到最小值 40」。
 * 语义是「不攒行程、不显示里程条、滚一下就翻页」——也就是完全回到
 * 没启用里程条之前的行为。
 *
 * 以前 `readNumber` 会把 0 夹成 40，于是「设成 0」变成了「阈值 40」，
 * 里程条照样冒出来，跟用户要的完全相反。
 */
export const WHEEL_THRESHOLD_OFF = 0;

function readNumber(key: string, fallback: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return fallback;
    // 0 = 关闭（不夹到最小值）。
    if (parsed === WHEEL_THRESHOLD_OFF) return WHEEL_THRESHOLD_OFF;
    return Math.min(WHEEL_THRESHOLD_MAX, Math.max(WHEEL_THRESHOLD_MIN, parsed));
  } catch {
    return fallback;
  }
}

/** 阈值是否处于「关闭」状态（0 = 关闭，等同没启用里程条）。 */
export function isWheelThresholdOff(threshold: number): boolean {
  return threshold <= WHEEL_THRESHOLD_OFF;
}

export function readImageThreshold(): number {
  return readNumber(IMAGE_WHEEL_KEY, DEFAULT_IMAGE_WHEEL_THRESHOLD);
}

export function readVideoThreshold(): number {
  return readNumber(VIDEO_WHEEL_KEY, DEFAULT_VIDEO_WHEEL_THRESHOLD);
}

export function writeThreshold(key: string, value: number): void {
  try {
    // 1.4.16：0 是合法的「关闭」值，不夹到最小值。
    const rounded = Math.round(value);
    const clamped =
      rounded <= WHEEL_THRESHOLD_OFF
        ? WHEEL_THRESHOLD_OFF
        : Math.min(WHEEL_THRESHOLD_MAX, Math.max(WHEEL_THRESHOLD_MIN, rounded));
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

/** 里程条是否显示。默认显示（"0" 才是关）。 */
export function readWheelHintEnabled(): boolean {
  try {
    return window.localStorage.getItem(WHEEL_HINT_KEY) !== "0";
  } catch {
    return true;
  }
}

export function writeWheelHintEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(WHEEL_HINT_KEY, enabled ? "1" : "0");
  } catch {
    // 同上
  }
}

/** 里程条透明度 0~100，默认 70。 */
export function readWheelOpacity(): number {
  try {
    const raw = window.localStorage.getItem(WHEEL_OPACITY_KEY);
    if (raw === null) return 70;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return 70;
    return Math.min(100, Math.max(0, Math.round(parsed)));
  } catch {
    return 70;
  }
}

export function writeWheelOpacity(value: number): void {
  try {
    const clamped = Math.min(100, Math.max(0, Math.round(value)));
    window.localStorage.setItem(WHEEL_OPACITY_KEY, String(clamped));
  } catch {
    // 同上
  }
}

/**
 * 滚轮行程累加器（1.4.3 重做）。
 *
 * 与 1.4.1 的区别：
 * - 进度以**中点为零点**表达：progress 0.5 = 在中点，1 = 走到尽头。
 *   这样位移点天然从中点出发，往上往下各一半。
 * - 提供 `idleMs` 判断是否该复位（调用方用 1 秒定时器）。
 */
export class WheelAccumulator {
  private total = 0;
  private lastAt = 0;
  private cooldownUntil = 0;

  push(
    delta: number,
    threshold: number,
    now: number,
    cooldownMs = 420,
  ): -1 | 0 | 1 {
    if (delta === 0) return 0;
    if (now < this.cooldownUntil) return 0;

    if (this.total !== 0 && Math.sign(delta) !== Math.sign(this.total)) {
      this.total = 0;
    }
    if (now - this.lastAt > 600) this.total = 0;
    this.lastAt = now;

    this.total += delta;
    if (Math.abs(this.total) < threshold) return 0;

    const direction = this.total > 0 ? 1 : -1;
    this.total = 0;
    this.cooldownUntil = now + cooldownMs;
    return direction;
  }

  /**
   * 位移点位置：0~1，**0.5 = 中点**。
   *
   * 没攒行程时返回 0.5（点在中点）；往下滚往 1 走，往上滚往 0 走。
   */
  position(threshold: number): number {
    if (threshold <= 0) return 0.5;
    const ratio = Math.min(1, Math.abs(this.total) / threshold);
    return this.total >= 0 ? 0.5 + ratio * 0.5 : 0.5 - ratio * 0.5;
  }

  /** 攒到阈值的比例 0~1（给「还差多少」用）。 */
  progress(threshold: number): number {
    if (threshold <= 0) return 0;
    return Math.min(1, Math.abs(this.total) / threshold);
  }

  direction(): -1 | 0 | 1 {
    if (this.total === 0) return 0;
    return this.total > 0 ? 1 : -1;
  }

  /** 距上次输入过了多久（毫秒），调用方据此判断是否复位。 */
  idleMs(now: number): number {
    return this.lastAt === 0 ? Number.POSITIVE_INFINITY : now - this.lastAt;
  }

  reset(): void {
    this.total = 0;
    this.lastAt = 0;
  }
}
