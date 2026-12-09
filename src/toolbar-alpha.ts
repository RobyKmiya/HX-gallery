/**
 * 1.5.27（主人：「画匣的工具栏我希望改成有透明度的，可设置，默认 20%，灰色打底」）。
 *
 * 做法：把透明度存成本机设置，写进 `:root` 的 CSS 变量 `--hx-toolbar-alpha`，
 * 所有工具栏（画匣/影匣顶栏、阅读器工具栏、视频详情头、回收站头）共用一条
 * 样式规则（见 App.css 末尾），换主题色也不会跑偏 —— 底色固定灰，只调 alpha。
 *
 * 为什么不放 React state：工具栏在三个独立子树里（主界面 / 阅读器 / 详情面板），
 * 用一个自定义事件 + CSS 变量同步最省事，也不会因为改设置把画廊重渲染一遍。
 */

export const TOOLBAR_ALPHA_KEY = "huaxia.toolbar.alpha";
export const TOOLBAR_ALPHA_EVENT = "huaxia:toolbar-alpha";
/** 默认 20%（主人点名）。上限留 90%，100% 就完全挡住底下了。 */
export const TOOLBAR_ALPHA_DEFAULT = 20;

export function readToolbarAlpha(): number {
  try {
    const raw = window.localStorage.getItem(TOOLBAR_ALPHA_KEY);
    if (raw === null) return TOOLBAR_ALPHA_DEFAULT;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return TOOLBAR_ALPHA_DEFAULT;
    return Math.min(90, Math.max(0, Math.round(parsed)));
  } catch {
    return TOOLBAR_ALPHA_DEFAULT;
  }
}

export function applyToolbarAlpha(value = readToolbarAlpha()): number {
  const alpha = Math.min(90, Math.max(0, Math.round(value)));
  document.documentElement.style.setProperty("--hx-toolbar-alpha", String(alpha / 100));
  return alpha;
}

export function writeToolbarAlpha(value: number): number {
  const alpha = Math.min(90, Math.max(0, Math.round(value)));
  try {
    window.localStorage.setItem(TOOLBAR_ALPHA_KEY, String(alpha));
  } catch {
    // 存不了就只在本次生效
  }
  applyToolbarAlpha(alpha);
  window.dispatchEvent(new CustomEvent(TOOLBAR_ALPHA_EVENT, { detail: alpha }));
  return alpha;
}

/** 启动时装一次：把本机设置同步到 CSS 变量，并监听其它窗口/页签的改动。 */
export function installToolbarAlpha(): void {
  applyToolbarAlpha();
  window.addEventListener(TOOLBAR_ALPHA_EVENT, () => applyToolbarAlpha());
  window.addEventListener("storage", (event) => {
    if (event.key === TOOLBAR_ALPHA_KEY) applyToolbarAlpha();
  });
}
