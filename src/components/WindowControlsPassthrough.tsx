/**
 * 1.4.19：窗口三键穿透层（管理员点名第 12、13 项）。
 *
 * 原话：
 * 12. 「画匣影匣等详情页遮盖了最顶部的退出按钮，单独为三按钮在全局做穿透可选可见，
 *     且不与其他按钮有位置冲突，沉浸模式除外，设置单独配置沉浸模式的三按钮显示情况」
 * 13. 「沉浸模式三按钮给予透明可交互动作，盲选到位置时直接触发对应功能，方便操作，
 *     设置可以关闭」
 *
 * 问题：详情抽屉 / 模态遮罩的 z-index 比标签栏高，把右上角的最小化/最大化/关闭
 * 盖住了——想关窗口得先关掉详情，很别扭。
 *
 * 做法：在**所有浮层之上**再放一层只覆盖三键位置的透明热区。
 * - 平时（非沉浸）：热区透明但可点，点下去就是真的最小化/最大化/关闭；
 * - 沉浸模式：热区默认完全透明（看不见但能点），鼠标移上去才显形——
 *   这就是「盲选到位置时直接触发」；
 * - 设置里可以关掉（关掉后热区不渲染，回到原来的行为）。
 *
 * 位置：贴右上角，尺寸与标签栏里的三键完全一致（34×26，间距 1px），
 * 所以不会和别的按钮打架——它盖的就是那三个按钮本身的位置。
 */
import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

const STORAGE_KEY = "huaxia.layout.windowControlsPassthrough";
const IMMERSIVE_STORAGE_KEY = "huaxia.layout.windowControlsImmersive";

/** 读「详情页时三键穿透」开关（默认开）。 */
export function readPassthrough(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

/** 读「沉浸模式三键」开关（默认开）。 */
export function readImmersiveControls(): boolean {
  try {
    return window.localStorage.getItem(IMMERSIVE_STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

export function writePassthrough(value: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, value ? "1" : "0");
  } catch {
    // 存不了就只在本次生效
  }
  window.dispatchEvent(new CustomEvent("huaxia:window-controls-changed"));
}

export function writeImmersiveControls(value: boolean): void {
  try {
    window.localStorage.setItem(IMMERSIVE_STORAGE_KEY, value ? "1" : "0");
  } catch {
    // 存不了就只在本次生效
  }
  window.dispatchEvent(new CustomEvent("huaxia:window-controls-changed"));
}

export default function WindowControlsPassthrough() {
  const [enabled, setEnabled] = useState(readPassthrough);
  const [immersiveEnabled, setImmersiveEnabled] = useState(readImmersiveControls);
  /** 当前是不是沉浸模式（阅读器/视频沉浸会给 body 加 class）。 */
  const [immersive, setImmersive] = useState(false);

  useEffect(() => {
    const sync = () => {
      setEnabled(readPassthrough());
      setImmersiveEnabled(readImmersiveControls());
    };
    window.addEventListener("huaxia:window-controls-changed", sync);
    return () => window.removeEventListener("huaxia:window-controls-changed", sync);
  }, []);

  // 沉浸态探测：body 上有 reader-immersive / video 沉浸类名时算沉浸。
  useEffect(() => {
    const check = () => {
      setImmersive(
        document.body.classList.contains("reader-immersive") ||
          document.body.classList.contains("is-video-immersive"),
      );
    };
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  // 沉浸模式下如果用户关掉了「沉浸三键」，就整层不渲染。
  if (immersive && !immersiveEnabled) return null;
  // 非沉浸模式下如果关掉了穿透，也不渲染（回到原来的行为）。
  if (!immersive && !enabled) return null;

  const act = (kind: "min" | "max" | "close") => {
    const win = getCurrentWindow();
    if (kind === "min") void win.minimize();
    else if (kind === "max") void win.toggleMaximize();
    else void win.close();
  };

  return (
    <div
      className={`window-controls-passthrough${immersive ? " is-immersive" : ""}`}
      // 不参与布局、不挡别处：只覆盖右上角三键那一小块。
      aria-label="窗口控制"
    >
      {(
        [
          ["min", "最小化"],
          ["max", "最大化/还原"],
          ["close", "关闭"],
        ] as ["min" | "max" | "close", string][]
      ).map(([kind, tip]) => (
        <button
          key={kind}
          type="button"
          title={tip}
          aria-label={tip}
          className={`window-control-passthrough is-${kind}`}
          onClick={() => act(kind)}
        >
          {/* 图标用纯 CSS 画，避免和标签栏那套 SVG 抢依赖。 */}
          <span className={`wc-glyph is-${kind}`} aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}
