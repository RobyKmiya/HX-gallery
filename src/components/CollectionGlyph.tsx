import type { CollectionIcon } from "../types";

/** 收藏夹可选的形状（管理员 11-22：五角星/爱心/圆形/正方形；1.4.3 加文件夹/图片）。 */
export const COLLECTION_ICONS: CollectionIcon[] = [
  "star",
  "heart",
  "circle",
  "square",
  "folder",
  "image",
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
  /**
   * 1.5.0：侧栏里用「色点」承载颜色。
   *
   * 侧栏原来直接渲染彩色描边图标，和系统项的灰色线性图标混在一条 40px 宽的
   * 条里，三套风格打架（实心方块 / 彩色空心 / 灰色线性）。
   * 现在侧栏里图标统一成跟随文字色的线性图标，形状归图标、颜色归色点 ——
   * 传 dot=true 时在图标右下角叠一个 6px 圆点，颜色仍是用户自定义色。
   */
  dot?: boolean;
}

/**
 * 收藏夹的图标。
 *
 * 1.4.0（管理员点名）：收藏夹封面改成**空心 + 主题色粗描边**。
 * 以前是实心填充，收窄成图标条时一整块色块糊在一起，看不出是爱心。
 * 用户自定义的 color 仍然生效——描边优先用它，没配才退回主题色。
 *
 * 1.5.0：新增 `dot` —— 侧栏里形状与颜色分离（见上）。
 */
export default function CollectionGlyph({
  icon,
  color,
  size = 16,
  dot = false,
}: CollectionGlyphProps) {
  const stroke = dot ? "currentColor" : color || "var(--accent)";
  const dotColor = color || "var(--accent)";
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
  const shape = (() => {
    switch (icon) {
      case "star":
        return (
          <path d="M12 2.6l2.9 5.9 6.5.95-4.7 4.6 1.1 6.5-5.8-3.05-5.8 3.05 1.1-6.5-4.7-4.6 6.5-.95z" />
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
        // 1.4.3：散图收藏夹专用——相框里一座小山 + 太阳，和爱心一眼分得开。
        return (
          <>
            <rect x="3.4" y="4.6" width="17.2" height="14.8" rx="2.4" />
            <circle cx="8.6" cy="9.4" r="1.5" />
            <path d="M4.2 17.2l4.6-4.4 3.2 3 2.6-2.4 4.8 4.2" />
          </>
        );
      case "heart":
      default:
        return (
          <path d="M12 20.4S4.5 15.8 4.5 10.4A4.7 4.7 0 0 1 12 6.6a4.7 4.7 0 0 1 7.5 3.8c0 5.4-7.5 10-7.5 10z" />
        );
    }
  })();

  if (!dot) {
    return <svg {...common}>{shape}</svg>;
  }

  // 色点模式：图标单色（跟随文字色），颜色由右下角圆点承载。
  // 用一个包一层 span 才能把圆点绝对定位到图标外沿。
  return (
    <span className="collection-glyph-dot" aria-hidden="true">
      <svg {...common}>{shape}</svg>
      <i style={{ background: dotColor }} />
    </span>
  );
}

