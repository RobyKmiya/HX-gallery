/**
 * 1.4.11：侧栏收窄时的「收藏夹浮层」。
 *
 * 管理员点名两条：
 * 1. 画匣导航条最窄时，收藏键展开的不是收藏夹而是导航条；
 * 2. 影匣导航条收至最窄时，交互无反应。
 *
 * 根因是同一个：收窄后侧栏只剩图标，收藏夹列表也只剩一排分不清的图标，
 * 点「收藏夹」这个按钮要么去把整条侧栏撑宽（用户看到的是「导航条变宽了」），
 * 要么因为折叠条件里带 `sidebarWidth >= 150` 而恒不生效（点了没反应）。
 *
 * 现在收窄时点它弹这个浮层：贴着按钮右侧展开，直接列出收藏夹名字与数量，
 * 点一条就切过去。侧栏宽度一点不动——「展开的是收藏夹，不是导航条」。
 */
import { useEffect, useRef } from "react";

export interface FlyoutItem {
  id: number;
  label: string;
  count?: number;
  /** 副标题（影匣的分组名之类）。 */
  hint?: string;
  active?: boolean;
}

interface NavFlyoutProps {
  /** 锚点：按钮的屏幕矩形，浮层贴着它右侧展开。 */
  anchor: { left: number; top: number; right: number; bottom: number };
  title: string;
  items: FlyoutItem[];
  emptyHint: string;
  onPick: (id: number) => void;
  onClose: () => void;
}

export default function NavFlyout({
  anchor,
  title,
  items,
  emptyHint,
  onPick,
  onClose,
}: NavFlyoutProps) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      // 点触发按钮本身不关：那个按钮的 click 自己会做「再点一次收起」，
      // 这里再关一次会变成「关了又开」，看起来像点不动。
      if (target?.closest("[data-flyout-trigger]")) return;
      if (!ref.current?.contains(target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [onClose]);

  // 贴着按钮右边展开；右边放不下就翻到左边。上下夹在窗口内。
  const width = 232;
  const gap = 8;
  const left =
    anchor.right + gap + width <= window.innerWidth
      ? anchor.right + gap
      : Math.max(6, anchor.left - gap - width);
  const maxHeight = Math.min(420, window.innerHeight - 24);
  const top = Math.max(8, Math.min(anchor.top, window.innerHeight - maxHeight - 8));

  return (
    <div
      ref={ref}
      className="nav-flyout"
      style={{ left, top, width, maxHeight }}
      role="dialog"
      aria-label={title}
    >
      <header className="nav-flyout-head">
        <strong>{title}</strong>
        <span>{items.length}</span>
      </header>
      <div className="nav-flyout-list">
        {items.length === 0 ? (
          <p className="nav-flyout-empty">{emptyHint}</p>
        ) : (
          items.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-flyout-item${item.active ? " is-active" : ""}`}
              onClick={() => {
                onPick(item.id);
                onClose();
              }}
              title={item.hint ? `${item.hint} / ${item.label}` : item.label}
            >
              <span className="nav-flyout-label">{item.label}</span>
              {item.hint ? <small>{item.hint}</small> : null}
              {typeof item.count === "number" ? (
                <span className="nav-flyout-count">{item.count}</span>
              ) : null}
            </button>
          ))
        )}
      </div>
    </div>
  );
}
