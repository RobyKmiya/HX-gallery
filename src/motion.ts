/**
 * Motion 2.0 · 动效底座（M0.3 / M0.4 / M0.5）
 *
 * 三件事放在一起，因为它们共用同一套「动效档位」语义：
 *  - 0.3 共享元素转场封装（View Transitions + flushSync）
 *  - 0.4 三档降级（full / reduced / off）
 *  - 0.5 动画性能守卫（长帧采样 + applog.warn）
 *
 * 硬纪律（任务书 3.2）：
 *  - 只动 transform / opacity / filter；
 *  - 不在行内 style 写 duration（会绕过媒体查询与 data-motion 降级）；
 *  - 交互反馈不得阻塞输入 —— 所以优先用**作用域级** element.startViewTransition()。
 */
import { flushSync } from "react-dom";
import { warn } from "./applog";

/* ------------------------------------------------------------------ */
/* 0.4 三档降级                                                        */
/* ------------------------------------------------------------------ */

export type MotionLevel = "full" | "reduced" | "off";

const MOTION_KEY = "huaxia.motion";

export function getMotionLevel(): MotionLevel {
  try {
    const raw = window.localStorage.getItem(MOTION_KEY);
    if (raw === "reduced" || raw === "off" || raw === "full") return raw;
  } catch {
    /* localStorage 不可用（隐私模式等）时按默认档 */
  }
  return "full";
}

export function applyMotionLevel(level: MotionLevel = getMotionLevel()): void {
  const root = document.documentElement;
  root.dataset.motion = level;
  root.classList.toggle("hx-motion-reduced", level === "reduced");
  root.classList.toggle("hx-motion-off", level === "off");
}

export function setMotionLevel(level: MotionLevel): void {
  try {
    window.localStorage.setItem(MOTION_KEY, level);
  } catch {
    /* 写不进去也要让本次会话生效 */
  }
  applyMotionLevel(level);
}

/** 系统级「减少动态效果」时，无论用户档位如何都至少降到 reduced。 */
export function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** off 档直接短路：调用方据此跳过所有转场与编排。 */
export function motionIsOff(): boolean {
  return getMotionLevel() === "off" || document.documentElement.dataset.motion === "off";
}

/* ------------------------------------------------------------------ */
/* 0.3 共享元素转场                                                    */
/* ------------------------------------------------------------------ */

interface ViewTransitionLike {
  finished: Promise<void>;
  ready: Promise<void>;
  updateCallbackDone: Promise<void>;
  skipTransition(): void;
}

type StartViewTransition = (cb: () => void | Promise<void>) => ViewTransitionLike;

interface ViewTransitionElement extends HTMLElement {
  startViewTransition?: StartViewTransition;
}

function docStartViewTransition(): StartViewTransition | undefined {
  const d = document as Document & { startViewTransition?: StartViewTransition };
  return typeof d.startViewTransition === "function" ? d.startViewTransition.bind(d) : undefined;
}

/**
 * 作用域级优先：文档级会在 :root 挂 ::view-transition 覆盖层，
 * 期间整页指针事件被挡、且遮住 fixed 的标签栏与 Toast。
 */
function scopedStartViewTransition(scope?: HTMLElement | null): StartViewTransition | undefined {
  if (!scope) return undefined;
  const el = scope as ViewTransitionElement;
  return typeof el.startViewTransition === "function" ? el.startViewTransition.bind(el) : undefined;
}

export interface TransitionOptions {
  /** 转场作用域；不给则退回文档级，再不给则直接同步执行。 */
  scope?: HTMLElement | null;
  /** 本次转场要参与 morph 的元素与名字（同一时刻一个名字只能有一个持有者）。 */
  /** 只有主题色切换才允许整页「潮汐」；其余转场整页必须零动画，否则会闪一下/像缩放。 */
  tide?: boolean;
  names?: Array<{ el: HTMLElement; name: string }>;
}

/**
 * 统一的转场入口。
 *
 * 回调里必须 flushSync：React 19 的异步批处理会让 DOM 更新晚于快照，
 * 前后快照相同 → 过渡退化成两张一样的图交叉淡入（本条最常见的翻车点）。
 */
export function startViewTransition(fn: () => void, opts: TransitionOptions = {}): Promise<void> {
  if (motionIsOff() || prefersReducedMotion()) {
    fn();
    return Promise.resolve();
  }

  const start = scopedStartViewTransition(opts.scope) ?? docStartViewTransition();
  if (!start) {
    fn();
    return Promise.resolve();
  }

  const named = opts.names ?? [];
  // 文档级转场会给整页拍快照：默认把 root 的动画关掉（只让具名元素 morph），
  // 否则每次开抽屉/关阅读器都会整页闪一下，主人反馈「像缩放、闪烁」。
  const root = document.documentElement;
  const docLevel = !opts.scope;
  root.classList.toggle("hx-vt-root", docLevel);
  root.classList.toggle("hx-theme-tide", docLevel && opts.tide === true);
  for (const { el, name } of named) {
    el.style.viewTransitionName = name;
  }

  let transition: ViewTransitionLike;
  try {
    transition = start(() => {
      flushSync(() => {
        fn();
      });
    });
  } catch (err) {
    for (const { el } of named) el.style.viewTransitionName = "";
    fn();
    warn("motion", `startViewTransition 失败，已退回同步执行：${String(err)}`);
    return Promise.resolve();
  }

  // ready 会在「起转场之后窗口尺寸变化 / 又起了新转场」时拒掉：
  // InvalidStateError: Transition was aborted because of invalid state. Viewport size changed
  // 不接住它就会变成 unhandledrejection，在控制台里刷一片红（1.5.18 日志实证）。
  transition.ready.catch(() => {});

  const cleanup = () => {
    root.classList.remove("hx-vt-root", "hx-theme-tide");
    for (const { el } of named) el.style.viewTransitionName = "";
  };

  return transition.finished.then(cleanup, cleanup);
}

/* ------------------------------------------------------------------ */
/* 0.5 动画性能守卫                                                    */
/* ------------------------------------------------------------------ */

export interface LongFrameReport {
  label: string;
  frames: number;
  longFrames: number;
  worstMs: number;
}

/**
 * 采样 durationMs 内的帧间隔，单帧 > 24ms 记为长帧。
 * 只在 P0 转场里挂（启动、共享元素、列表重排），不要全站开。
 */
export function watchLongFrames(label: string, durationMs: number): Promise<LongFrameReport> {
  const report: LongFrameReport = { label, frames: 0, longFrames: 0, worstMs: 0 };
  if (typeof requestAnimationFrame !== "function") return Promise.resolve(report);

  return new Promise((resolve) => {
    let last = performance.now();
    const t0 = last;
    const tick = (now: number) => {
      const delta = now - last;
      last = now;
      report.frames += 1;
      if (delta > 24) {
        report.longFrames += 1;
        if (delta > report.worstMs) report.worstMs = delta;
      }
      if (now - t0 >= durationMs) {
        if (report.longFrames > 0) {
          warn(
            "motion",
            `[${label}] 长帧 ${report.longFrames}/${report.frames}，最差 ${report.worstMs.toFixed(1)}ms`,
          );
        }
        resolve(report);
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}
/* ------------------------------------------------------------------ */
/* M9.1 全局写操作的「回执波」                                          */
/* ------------------------------------------------------------------ */

/**
 * 给被改的那个元素闪一圈主题色波纹（320ms），表示「我收到了」。
 * 比 Toast 更即时；元素上已有动画也不冲突（波纹走 box-shadow）。
 */
export function ack(el: Element | null | undefined): void {
  if (!el || !(el instanceof HTMLElement)) return;
  if (motionIsOff() || prefersReducedMotion()) return;
  el.classList.remove("hx-ack");
  // 强制重排，保证连续两次 ack 也能重播。
  void el.offsetWidth;
  el.classList.add("hx-ack");
  const done = () => {
    el.classList.remove("hx-ack");
    el.removeEventListener("animationend", done);
  };
  el.addEventListener("animationend", done);
}