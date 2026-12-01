/**
 * 1.4.21：一键全局静音（管理员点名第 5 项）。
 *
 * 原话：「配置一键全局静音快捷键绑定接口，默认鼠标滚轮按一下」。
 *
 * 这里的「滚轮按一下」= **按下滚轮**（中键，button 1），不是滚动。
 * 滚动已经被里程条占满了，再抢会打架；中键在播放器里本来也没用途。
 *
 * 做法：
 * - 全局只挂一份监听（App 挂载时调 installGlobalMute），捕获阶段拦中键；
 * - 静音状态是**全局一份**，写进 localStorage，所有 <video> 跟着它走；
 * - 每个播放器自己监听 MUTE_CHANGED_EVENT 把 video.muted 同步过去，
 *   这样新挂载的播放器也能立刻拿到当前状态；
 * - 绑定可改：设置页录制任意键/组合键，存 localStorage。
 *
 * 为什么不用 Rust 全局热键：中键只在窗口内按下才有意义（窗口外按中键
 * 是别的程序的事），前端捕获阶段拦就够了，不用碰原生层。
 */

/** 静音状态变化事件（detail = 是否静音）。 */
export const MUTE_CHANGED_EVENT = "huaxia:global-mute-changed";
/** 绑定变化事件（设置页改完通知监听方重挂）。 */
export const MUTE_BINDING_CHANGED_EVENT = "huaxia:global-mute-binding-changed";

const MUTED_KEY = "huaxia.audio.globalMuted";
const BINDING_KEY = "huaxia.audio.muteBinding";

/**
 * 默认绑定：鼠标中键。
 *
 * 绑定串格式与阅读器快捷键一致（"Ctrl+M"、"F8"…），
 * 鼠标键单独用 "Mouse1"（中键）/ "Mouse2"（右键）这种写法。
 */
export const DEFAULT_MUTE_BINDING = "Mouse1";

/** 读当前是否全局静音（默认不静音）。 */
export function readGlobalMuted(): boolean {
  try {
    return window.localStorage.getItem(MUTED_KEY) === "1";
  } catch {
    return false;
  }
}

/** 写全局静音并广播，所有播放器跟着变。 */
export function writeGlobalMuted(muted: boolean): void {
  try {
    window.localStorage.setItem(MUTED_KEY, muted ? "1" : "0");
  } catch {
    // 存不了就只在本次生效
  }
  window.dispatchEvent(
    new CustomEvent(MUTE_CHANGED_EVENT, { detail: muted }),
  );
}

/** 翻转静音，返回翻转后的状态。 */
export function toggleGlobalMuted(): boolean {
  const next = !readGlobalMuted();
  writeGlobalMuted(next);
  return next;
}

/** 读静音绑定（默认中键）。 */
export function readMuteBinding(): string {
  try {
    const raw = window.localStorage.getItem(BINDING_KEY);
    return raw && raw.trim() ? raw : DEFAULT_MUTE_BINDING;
  } catch {
    return DEFAULT_MUTE_BINDING;
  }
}

/** 写静音绑定。 */
export function writeMuteBinding(binding: string): void {
  try {
    window.localStorage.setItem(BINDING_KEY, binding);
  } catch {
    // 同上
  }
  window.dispatchEvent(new CustomEvent(MUTE_BINDING_CHANGED_EVENT));
}

/** 鼠标键 → 绑定串（只认中键，左右键留给正常交互）。 */
function mouseBinding(button: number): string | null {
  if (button === 1) return "Mouse1";
  return null;
}

/** 键盘事件 → 绑定串（与阅读器快捷键同一套写法）。 */
function keyBinding(event: KeyboardEvent): string | null {
  const key = event.key;
  if (key === "Control" || key === "Shift" || key === "Alt" || key === "Meta") {
    return null;
  }
  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey) parts.push("Shift");
  let main = key;
  if (main === " ") main = "Space";
  if (main === "Escape") main = "Esc";
  if (main.length === 1) main = main.toUpperCase();
  parts.push(main);
  return parts.join("+");
}

/**
 * 装上全局静音监听，返回卸载函数。
 *
 * 只在 App 里装一次。中键在捕获阶段拦下来并 preventDefault，
 * 否则 WebView 会把它当成「自动滚动」的起点。
 */
export function installGlobalMute(): () => void {
  let binding = readMuteBinding();

  const onMouseDown = (event: MouseEvent) => {
    const hit = mouseBinding(event.button);
    if (!hit || hit !== binding) return;
    // 输入框里按中键是粘贴，别抢。
    const target = event.target as HTMLElement | null;
    if (
      target?.closest("input, textarea, [contenteditable='true']")
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    toggleGlobalMuted();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (binding.startsWith("Mouse")) return;
    const hit = keyBinding(event);
    if (!hit || hit !== binding) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, [contenteditable='true']")) return;
    event.preventDefault();
    toggleGlobalMuted();
  };

  const onBindingChanged = () => {
    binding = readMuteBinding();
  };

  window.addEventListener("mousedown", onMouseDown, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener(MUTE_BINDING_CHANGED_EVENT, onBindingChanged);

  return () => {
    window.removeEventListener("mousedown", onMouseDown, true);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener(MUTE_BINDING_CHANGED_EVENT, onBindingChanged);
  };
}

/**
 * 把一个 <video> 挂到全局静音上：立刻同步当前状态，之后跟着事件走。
 * 返回卸载函数。
 */
export function bindVideoToGlobalMute(video: HTMLVideoElement): () => void {
  const apply = () => {
    video.muted = readGlobalMuted();
  };
  apply();
  window.addEventListener(MUTE_CHANGED_EVENT, apply);
  return () => window.removeEventListener(MUTE_CHANGED_EVENT, apply);
}

/** 绑定串展示成人类可读的样子。 */
export function describeMuteBinding(binding: string): string {
  if (!binding) return "未绑定";
  if (binding === "Mouse1") return "鼠标中键（滚轮按一下）";
  if (binding === "Mouse2") return "鼠标右键";
  return binding
    .replace("ArrowRight", "→")
    .replace("ArrowLeft", "←")
    .replace("ArrowUp", "↑")
    .replace("ArrowDown", "↓")
    .replace("Ctrl+", "Ctrl + ");
}
