/**
 * 画匣配色归档（单一来源）。
 *
 * 背景：分组色块、窗口控制键这类「色块 UI」以前散落在各组件里硬编码，
 * 换主题时要满仓库找色值、还容易改漏。这里集中定义，组件只许引用常量；
 * 静态色同步在 App.css 的 `:root` 里以 `--hx-*` 变量暴露，供纯 CSS 使用。
 *
 * 换主题的操作路径：
 * 1. 改本文件里的色值；
 * 2. 若该色在 CSS 里也用到，同步改 App.css 的 `:root`；
 * 3. 组色会随 localStorage 里已存的 group.color 一起走，老数据不会自动变色
 *    （有意为之：用户手动选过的颜色不该被主题覆盖）。
 */

/** 标签组可选色（Edge 风格 8 色）。顺序即新建组时的取色顺序。 */
export const GROUP_PALETTE = [
  { id: "blue", label: "蓝", value: "#4c8dff" },
  { id: "pink", label: "粉", value: "#e06c9f" },
  { id: "purple", label: "紫", value: "#9d7cff" },
  { id: "green", label: "绿", value: "#4bb88a" },
  { id: "teal", label: "青", value: "#3fb8d8" },
  { id: "orange", label: "橙", value: "#f0b574" },
  { id: "yellow", label: "黄", value: "#d4b24a" },
  { id: "gray", label: "灰", value: "#8b8b93" },
] as const;

/** 按序取色：新建第 n 个组时用 paletted[n % len]，保证同屏不撞色。 */
export function paletteColor(index: number): string {
  return GROUP_PALETTE[Math.abs(index) % GROUP_PALETTE.length].value;
}

/** 组色块上的文字色：深色字，蓝/紫/青这类深底上才可读。 */
export const GROUP_CHIP_TEXT = "#0c1020";

/** 窗口控制三键（— □ ✕）：橙色线条，等大。 */
export const WINDOW_CONTROL = {
  stroke: "#e8a35c",
  strokeHover: "#f0b574",
  closeHoverBg: "#c4362f",
  closeHoverStroke: "#ffffff",
} as const;

/** 标签栏自身的结构色（非主题重点，但同样不许在组件里硬编码）。 */
export const TAB_BAR = {
  background: "var(--bg-elev, #1c1c22)",
  border: "var(--border, #2c2c34)",
  activeBg: "var(--bg, #14141a)",
  text: "var(--text, #e8e8ee)",
  textDim: "var(--text-dim, #9a9aa4)",
  dropHint: "#4c8dff",
} as const;
