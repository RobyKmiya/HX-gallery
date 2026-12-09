import type { CollectionIcon } from "../types";

/**
 * 收藏夹可选的图标形状（1.6.0 大幅扩充）。
 *
 * 1.5.x 的侧栏只让「形状」换、颜色挤在图标右下角一个 7px 圆点上，管理员
 * 原话是「只能右下角改红点，我很不喜欢」。1.6.0 改成：图标本身直接用
 * 自定义颜色描边（不再叠色点），形状从 6 个扩到 18 个 —— 想区分哪个
 * 收藏夹就挑一个不一样的。
 *
 * 新增形状只能追加，不要重排：库里的 `collections.icon` 存的是这里的
 * 字符串，后端 `set_collection_style` 有一份同样的白名单（db.rs）。
 */
export const COLLECTION_ICONS: CollectionIcon[] = [
  "star",
  "heart",
  "bookmark",
  "tag",
  "folder",
  "image",
  "book",
  "film",
  "music",
  "crown",
  "gem",
  "flame",
  "cloud",
  "moon",
  "pin",
  "sparkle",
  "circle",
  "square",
];

/** 图标选择器的中文名（tooltip / aria-label）。 */
export const COLLECTION_ICON_LABELS: Record<CollectionIcon, string> = {
  star: "五角星",
  heart: "爱心",
  bookmark: "书签",
  tag: "标签",
  folder: "文件夹",
  image: "图片",
  book: "书本",
  film: "胶片",
  music: "音符",
  crown: "皇冠",
  gem: "宝石",
  flame: "火焰",
  cloud: "云",
  moon: "月亮",
  pin: "定位",
  sparkle: "闪光",
  circle: "圆形",
  square: "正方形",
};

export const COLLECTION_COLORS = [
  "#e8737f",
  "#e8a35c",
  "#e6c85a",
  "#7fc46f",
  "#5fa8e8",
  "#9a7fe8",
  "#e87fb8",
  "#8a919e",
];

interface CollectionGlyphProps {
  icon: CollectionIcon;
  /** 描边色；省略时用主题色（--accent）。 */
  color?: string;
  size?: number;
}

/**
 * 收藏夹图标。
 *
 * 1.4.0：空心 + 主题色粗描边（以前实心填充，收窄成图标条时糊成一块）。
 * 1.5.0：侧栏改成「单色图标 + 右下角色点」——形状归形状、颜色归色点。
 * 1.6.0：**色点取消**，颜色回到描边上。色点只有一个 7px 的点，
 * 一排看过去几乎分不出颜色；直接给图标上色反而更好认，也少一个绝对
 * 定位的伪元素。
 */
export default function CollectionGlyph({
  icon,
  color,
  size = 16,
}: CollectionGlyphProps) {
  const stroke = color || "var(--accent)";
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke,
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };
  const shape = (() => {
    switch (icon) {
      case "star":
        return (
          <path d="M12 2.6l2.9 5.9 6.5.95-4.7 4.6 1.1 6.5-5.8-3.05-5.8 3.05 1.1-6.5-4.7-4.6 6.5-.95z" />
        );
      case "bookmark":
        return (
          <path d="M6.8 3.6h10.4a1 1 0 0 1 1 1v16l-6.2-4.1-6.2 4.1v-16a1 1 0 0 1 1-1z" />
        );
      case "tag":
        return (
          <>
            <path d="M3.9 11.3 11 4.2h7.1a1.8 1.8 0 0 1 1.8 1.8v7.1l-7.1 7.1a2 2 0 0 1-2.8 0l-6.1-6.1a2 2 0 0 1 0-2.8z" />
            <circle cx="16.2" cy="7.8" r="1.3" />
          </>
        );
      case "circle":
        return <circle cx="12" cy="12" r="8.6" />;
      case "square":
        return <rect x="3.4" y="3.4" width="17.2" height="17.2" rx="2.6" />;
      case "folder":
        return (
          <path d="M3.5 7.2a2 2 0 0 1 2-2h4l1.8 2.2h7.2a2 2 0 0 1 2 2v8.4a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
        );
      case "image":
        return (
          <>
            <rect x="3.4" y="4.6" width="17.2" height="14.8" rx="2.4" />
            <circle cx="8.6" cy="9.4" r="1.5" />
            <path d="M4.2 17.2l4.6-4.4 3.2 3 2.6-2.4 4.8 4.2" />
          </>
        );
      case "book":
        return (
          <>
            <path d="M11.6 6.1C10.6 5.2 9.2 4.7 7.4 4.7H4.2v14.1h3.2c1.8 0 3.2.5 4.2 1.4" />
            <path d="M12.4 6.1c1-.9 2.4-1.4 4.2-1.4h3.2v14.1h-3.2c-1.8 0-3.2.5-4.2 1.4" />
            <path d="M12 6.6v13.1" />
          </>
        );
      case "film":
        return (
          <>
            <rect x="3.4" y="5.4" width="17.2" height="13.2" rx="2.2" />
            <path d="M8 5.4v13.2M16 5.4v13.2M3.4 12h17.2" />
          </>
        );
      case "music":
        return (
          <>
            <circle cx="7.2" cy="17.4" r="2.4" />
            <circle cx="17.6" cy="15.4" r="2.4" />
            <path d="M9.6 17.4V6.6l10.4-2.3v11.1" />
          </>
        );
      case "crown":
        return (
          <path d="M3.4 18.2h17.2M4.4 18.2 3.1 7.4l5.3 3.5L12 4.9l3.6 6 5.3-3.5-1.3 10.8z" />
        );
      case "gem":
        return (
          <>
            <path d="M12 3.4l6.4 5.3-6.4 11.9-6.4-11.9z" />
            <path d="M5.6 8.7h12.8" />
          </>
        );
      case "flame":
        return (
          <path d="M12 3.4c2.9 3.3 5.2 5.9 5.2 9a5.2 5.2 0 0 1-10.4 0c0-1.6.6-2.9 1.8-4.3.4 1 .9 1.7 1.7 2.3-.2-2.4.4-4.6 1.7-7z" />
        );
      case "cloud":
        return (
          <path d="M7.4 18.2h9.8a3.8 3.8 0 0 0 .4-7.6 5.4 5.4 0 0 0-10.3 1.1 3.4 3.4 0 0 0 .1 6.5z" />
        );
      case "moon":
        return (
          <path d="M20.2 14.2A8.4 8.4 0 0 1 9.8 3.8a8.6 8.6 0 1 0 10.4 10.4z" />
        );
      case "pin":
        return (
          <>
            <path d="M12 20.8s6.1-5.6 6.1-10.1A6.1 6.1 0 0 0 5.9 10.7c0 4.5 6.1 10.1 6.1 10.1z" />
            <circle cx="12" cy="10.4" r="2.2" />
          </>
        );
      case "sparkle":
        return (
          <>
            <path d="M11 3.6l1.7 4.6 4.6 1.7-4.6 1.7L11 16.2 9.3 11.6 4.7 9.9l4.6-1.7z" />
            <path d="M18.2 15.2l.8 2.1 2.1.8-2.1.8-.8 2.1-.8-2.1-2.1-.8 2.1-.8z" />
          </>
        );
      case "heart":
      default:
        return (
          <path d="M12 20.4S4.5 15.8 4.5 10.4A4.7 4.7 0 0 1 12 6.6a4.7 4.7 0 0 1 7.5 3.8c0 5.4-7.5 10-7.5 10z" />
        );
    }
  })();

  return <svg {...common}>{shape}</svg>;
}
