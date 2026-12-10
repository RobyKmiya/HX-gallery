/**
 * 1.4.20：全局顶部拖拽 + 双击全屏。管理员点名「全屏窗口拖移」，统一做一套。
 *
 * 1.6.13 修正：以前用 `data-tauri-drag-region` 让系统接管拖拽，但 Windows 上这个
 * 属性自带「双击=最大化」，和下面自己调的全屏撞在一起：双击后窗口先被系统最大化、
 * 接着 JS 又去切全屏（而 capabilities 里本来没有全屏权限，调用直接被拒），
 * 表现就是「闪一下就失败」。现在改成手动拖拽：按住鼠标移动超过 4px 才让系统接管，
 * 单击/双击的判定不受影响，两套行为不再打架。
 */
import { getCurrentWindow } from "@tauri-apps/api/window";

/** 双击切换全屏；权限/异常时退回最大化，不让双击白按。 */
export async function toggleFullscreen(): Promise<void> {
  const win = getCurrentWindow();
  try {
    const isFull = await win.isFullscreen();
    await win.setFullscreen(!isFull);
    return;
  } catch {
    // 全屏权限不可用：退回最大化/还原，至少双击有反应
  }
  try {
    const maximized = await win.isMaximized();
    if (maximized) await win.unmaximize();
    else await win.maximize();
  } catch {
    // 什么都不行就算了，不影响界面
  }
}

const NO_DRAG = "button, input, select, textarea, a, [role='menuitem'], [data-no-drag]";

/** 拖拽区 props：按下后移动超阀值才启动系统拖拽，双击全屏。 */
export function dragRegionProps(): {
  onPointerDown: (event: React.PointerEvent) => void;
  onPointerMove: (event: React.PointerEvent) => void;
  onPointerUp: (event: React.PointerEvent) => void;
  onDoubleClick: (event: React.MouseEvent) => void;
} {
  let armed = false;
  let startX = 0;
  let startY = 0;
  return {
    onPointerDown: (event) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (target && target.closest(NO_DRAG)) {
        armed = false;
        return;
      }
      armed = true;
      startX = event.clientX;
      startY = event.clientY;
    },
    onPointerMove: (event) => {
      if (!armed || event.buttons !== 1) return;
      if (Math.abs(event.clientX - startX) < 4 && Math.abs(event.clientY - startY) < 4) return;
      armed = false;
      void getCurrentWindow().startDragging().catch(() => {});
    },
    onPointerUp: () => {
      armed = false;
    },
    onDoubleClick: (event) => {
      const target = event.target as HTMLElement | null;
      if (target && target.closest(NO_DRAG)) return;
      event.preventDefault();
      void toggleFullscreen();
    },
  };
}
