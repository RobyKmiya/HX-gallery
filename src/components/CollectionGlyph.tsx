import type { CollectionIcon } from "../types";

/** 收藏夹可选的形状（管理员 11-22：五角星/爱心/圆形/正方形）。 */
export const COLLECTION_ICONS: CollectionIcon[] = [
  "star",
  "heart",
  "circle",
  "square",
];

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
  /** 描边色。1.4.1 起可省略——省略时用主题色（--accent）。 */
  color?: string;
  size?: number;
}

/**
 * 收藏夹的纯填充色块图标：无边框、无描边，就是一个实心形状（管理员要求）。
 */
export default function CollectionGlyph({
  icon,
  color,
  size = 16,
}: CollectionGlyphProps) {
  /**
   * 1.4.0（管理员点名）：收藏夹封面改成**空心爱心 + 主题色粗描边**。
   *
   * 以前是实心填充，收窄成图标条时一整块色块糊在一起，看不出是爱心。
   * 现在统一走 stroke：描边用主题色（--accent），填充透明，
   * 描边宽度 2.2 让它在 18px 下依然清楚。
   * 用户自定义的 color 仍然生效——描边优先用它，没配才退回主题色。
   */
  const stroke = color || "var(--accent)";
  const common = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke,
    strokeWidth: 2.2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };
  switch (icon) {
    case "star":
      return (
        <svg {...common}>
          <path d="M12 2.6l2.9 5.9 6.5.95-4.7 4.6 1.1 6.5-5.8-3.05-5.8 3.05 1.1-6.5-4.7-4.6 6.5-.95z" />
        </svg>
      );
    case "circle":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="8.6" />
        </svg>
      );
    case "square":
      return (
        <svg {...common}>
          <rect x="3.4" y="3.4" width="17.2" height="17.2" rx="2.6" />
        </svg>
      );
    case "heart":
    default:
      return (
        <svg {...common}>
          <path d="M12 20.4S4.5 15.8 4.5 10.4A4.7 4.7 0 0 1 12 6.6a4.7 4.7 0 0 1 7.5 3.8c0 5.4-7.5 10-7.5 10z" />
        </svg>
      );
  }
}
