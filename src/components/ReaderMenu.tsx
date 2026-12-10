/**
 * 阅读器右键菜单 —— 1.6.25 起是 ContextMenu 的薄封装。
 *
 * 为什么还要这个文件：阅读器与画匣空白区的调用点用的是「dividerBefore」这套旧接口，
 * 直接改所有调用点风险大（16 处 entries 字面量）。这里保留接口，内部转成统一底座，
 * 于是这两处立刻获得：portal 定位、首帧测量、ResizeObserver 重算、
 * wheel/scroll/blur 关闭、键盘 ↑↓/Enter。
 *
 * 以前它是独立实现（.reader-menu），只监听 pointerdown + Esc，
 * 所以阅读器里滚轮翻页菜单不收起、窗口缩放后位置不跟——这两条是主人点名的兼容性缺口。
 */
import ContextMenu, { type MenuEntry } from "./ContextMenu";

export interface ReaderMenuEntry {
  label: string;
  /** 右侧快捷键提示（纯展示）。 */
  hint?: string;
  onClick: () => void;
  disabled?: boolean;
  /** 这一条之前画一条分隔线（分组用）。 */
  dividerBefore?: boolean;
}

interface ReaderMenuProps {
  x: number;
  y: number;
  entries: ReaderMenuEntry[];
  onClose: () => void;
  /** 需要压在某些浮层之上时传（阅读器全屏时用 1500）。 */
  zIndex?: number;
  width?: number;
}

export default function ReaderMenu({ x, y, entries, onClose, zIndex, width }: ReaderMenuProps) {
  const converted: MenuEntry[] = [];
  entries.forEach((entry) => {
    if (entry.dividerBefore && converted.length > 0) {
      converted.push({ label: "", separator: true });
    }
    converted.push({
      label: entry.label,
      hint: entry.hint,
      disabled: entry.disabled,
      onClick: entry.onClick,
    });
  });

  return (
    <ContextMenu
      x={x}
      y={y}
      entries={converted}
      onClose={onClose}
      zIndex={zIndex}
      width={width}
    />
  );
}
