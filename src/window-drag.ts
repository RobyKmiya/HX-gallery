/**
 * 1.4.20：全局顶栏拖拽 + 双击全屏（管理员点名「全局顶端可拖拽功能做一下，
 * 很多地方不能拖拽双击全屏很麻烦」）。
 *
 * 以前只有标签条那一小段空白能拖窗口，画匣顶栏、影匣顶栏、设置页顶栏、
 * 详情面板顶栏全都拖不动——想挪窗口得先找到那条缝。
 *
 * 现在统一成一套：
 * - 任何带 `data-hx-drag` 的元素都能拖窗口（Tauri 的 drag region）；
 * - 双击它切换全屏；
 * - 按钮/输入框/链接上不接管（它们自己的点击优先）。
 *
 * 用法：给顶栏加 `{...dragRegionProps()}` 即可。
 */
import { getCurrentWindow } from "@tauri-apps/api/window";

/** 双击切换窗口全屏（拿不到窗口时静默）。 */
export async function toggleFullscreen(): Promise<void> {
  try {
    const win = getCurrentWindow();
    const isFull = await win.isFullscreen();
    await win.setFullscreen(!isFull);
  } catch {
    // 拆窗/异常时静默，不影响主流程
  }
}

/**
 * 给顶栏用的 props：拖拽区 + 双击全屏。
 *
 * 返回的对象直接展开到元素上：
 * `<header {...dragRegionProps()} className="topbar">`
 */
export function dragRegionProps(): {
  "data-tauri-drag-region": true;
  onDoubleClick: (event: React.MouseEvent) => void;
} {
  return {
    "data-tauri-drag-region": true,
    onDoubleClick: (event: React.MouseEvent) => {
      const target = event.target as HTMLElement;
      // 按钮/输入框/链接/下拉：不接管双击。
      if (target.closest("button, input, select, textarea, a, [role='menuitem']")) {
        return;
      }
      event.preventDefault();
      void toggleFullscreen();
    },
  };
}
