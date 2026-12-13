/**
 * 全站通用右键菜单（唯一底座）。
 *
 * 1.3.2 起所有页面右键共用这一套；1.6.25 起它变成**唯一实现**——
 * 以前有 5 套各写各的（ContextMenu / 画匣 ctx-menu / ReaderMenu / 标签 tab-context-menu /
 * 书签 tbb-pop），夹位和关闭行为各不相同，于是出现「阅读器滚轮翻页菜单不收起」
 * 「窗口缩放后菜单跑出屏幕」「卡片菜单估算尺寸和实际不符」这些不兼容。
 *
 * 这一版的兼容性保证：
 * ① portal 到 body —— 祖先有 transform/filter/contain 也不会让 fixed 定位失效；
 * ② 首帧 useLayoutEffect 测量，不会先在鼠标点闪一下再跳；
 * ③ ResizeObserver + window resize 持续重算（条目增减、窗口变窄都跟得上）；
 * ④ 关得掉：pointerdown / mousedown / wheel / scroll / blur / resize / Esc 七条；
 * ⑤ 超高不在屏幕外，容器内部滚动；超宽同理夹紧；
 * ⑥ 键盘可达：↑↓ 移动、Enter 激活、Esc 关闭。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

export interface MenuEntry {
  label: string;
  icon?: ReactNode;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  /** 勾选态（心仪 / 收藏 / 已启用这类）。 */
  checked?: boolean;
  /** 自定义行（评分星条这类横向控件）；给了它就不渲染成按钮，也不参与键盘导航。 */
  custom?: ReactNode;
  onClick?: () => void;
  /** true = 分隔线（此时 label 忽略）。 */
  separator?: boolean;
  /** 子菜单标题（不可点）。 */
  heading?: boolean;
}

interface ContextMenuProps {
  x: number;
  y: number;
  entries: MenuEntry[];
  /** 菜单最小宽度。 */
  width?: number;
  /** 最大宽度，默认 300（长标题在这里截断，不撑破屏幕）。 */
  maxWidth?: number;
  /** 层级，默认 1200。 */
  zIndex?: number;
  onClose: () => void;
}

/** 视口内边距：菜单离屏幕边缘至少留这么多，别贴死。 */
const EDGE = 6;

export default function ContextMenu({
  x,
  y,
  entries,
  width = 220,
  maxWidth = 300,
  zIndex = 1200,
  onClose,
}: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  /** 首次测量完成前先藏起来，避免在鼠标点闪一下再跳到夹紧位置。 */
  const [placed, setPlaced] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  /** 可点条目（跳过分隔线与标题），键盘导航只在这些上面走。 */
  const itemIndexes = entries.reduce<number[]>((acc, entry, index) => {
    if (!entry.separator && !entry.heading && !entry.custom && !entry.disabled) acc.push(index);
    return acc;
  }, []);

  useLayoutEffect(() => {
    if (activeIndex < 0) return;
    ref.current?.querySelector(".hx-ctx-item.is-active")?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const clamp = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const maxLeft = window.innerWidth - rect.width - EDGE;
    const maxTop = window.innerHeight - rect.height - EDGE;
    setPos({
      left: Math.max(EDGE, Math.min(x, Math.max(EDGE, maxLeft))),
      top: Math.max(EDGE, Math.min(y, Math.max(EDGE, maxTop))),
    });
    setPlaced(true);
  }, [x, y]);

  useLayoutEffect(() => {
    clamp();
  }, [clamp]);

  /**
   * 条目增减（进子级 / 分组变化）、窗口变窄导致高度宽度变化时重算一次。
   * 这是 1.6.24 解决「菜单进子级后超出下边界」的那一手，收进底座，所有页面共享。
   */
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(clamp);
    ro.observe(el);
    window.addEventListener("resize", clamp);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", clamp);
    };
  }, [clamp]);

  /**
   * 1.5.26（主人：「影匣内右键以后，菜单难以取消」）：
   *
   * 以前只监听 mousedown —— 但打开菜单靠的是 contextmenu，右键在别处再点一下
   * 会先 close 再被 contextmenu 重新打开，看起来就是「关不掉」；滚轮滚动、
   * 窗口失焦、点菜单外但按下过程被卡片 pointerdown 拦走的，也都关不掉。
   *
   * 1.6.25 补齐：这套关闭条件现在是唯一实现，ReaderMenu 也走这里，
   * 阅读器里滚轮翻页时菜单不会再飘在半空。
   */
  useEffect(() => {
    const close = (event: Event) => {
      const target = event.target as Node | null;
      if (target && ref.current?.contains(target)) return;
      onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (["Escape", "ArrowUp", "ArrowDown", "Enter", "Home", "End", " "].includes(event.key)) {
        // 拦在捕获阶段，避免读图快捷键和菜单响应同一次按键。
        if ((event.key === "Enter" || event.key === " ") && event.target instanceof HTMLElement && ref.current?.contains(event.target) && event.target.closest("button")) return;
        event.stopImmediatePropagation();
      }
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (!itemIndexes.length) return;
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        setActiveIndex(itemIndexes[event.key === "Home" ? 0 : itemIndexes.length - 1]);
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActiveIndex((current) => {
          const at = itemIndexes.indexOf(current);
          if (at < 0) return step > 0 ? itemIndexes[0] : itemIndexes[itemIndexes.length - 1];
          const next = (at + step + itemIndexes.length) % itemIndexes.length;
          return itemIndexes[next];
        });
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (event.repeat || !itemIndexes.includes(activeIndex)) return;
        const entry = entries[activeIndex];
        if (entry && !entry.disabled && !entry.separator && !entry.heading) {
          event.preventDefault();
          entry.onClick?.();
          onClose();
        }
      }
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("mousedown", close, true);
    window.addEventListener("wheel", close, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("mousedown", close, true);
      window.removeEventListener("wheel", close, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose, entries, activeIndex, itemIndexes]);

  /** 鼠标进到某条时同步键盘高亮，两种输入不打架。 */
  const onItemHover = (index: number) => {
    if (activeIndex !== index) setActiveIndex(index);
  };

  const node = (
    <div
      ref={ref}
      className="hx-ctx-menu"
      role="menu"
      aria-label="操作菜单"
      style={{
        ...menuStyle,
        zIndex,
        left: pos.left,
        top: pos.top,
        minWidth: `min(${width}px, calc(100vw - 12px))`,
        maxWidth: `min(${maxWidth}px, calc(100vw - 12px))`,
        boxSizing: "border-box",
        overscrollBehavior: "contain",
        maxHeight: "calc(100vh - 12px)",
        overflowY: "auto",
        overflowX: "hidden",
        visibility: placed ? "visible" : "hidden",
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      {entries.map((entry, index) =>
        entry.separator ? (
          <div key={`sep-${index}`} style={sepStyle} role="separator" />
        ) : entry.custom ? (
          <div key={`custom-${index}`} style={{ padding: "2px 4px" }}>
            {entry.custom}
          </div>
        ) : entry.heading ? (
          <div key={`head-${index}`} title={entry.label} style={headingStyle}>
            {entry.label}
          </div>
        ) : (
          <button
            key={`${entry.label}-${index}`}
            type="button"
            role="menuitem"
            className={`hx-ctx-item${entry.danger ? " is-danger" : ""}${
              activeIndex === index ? " is-active" : ""
            }`}
            style={{
              ...itemStyle,
              opacity: entry.disabled ? 0.38 : 1,
              background:
                activeIndex === index
                  ? "var(--accent-soft, rgba(255,255,255,.08))"
                  : "transparent",
            }}
            disabled={entry.disabled}
            onMouseEnter={() => onItemHover(index)}
            title={entry.label}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              if (event.button !== 0 || entry.disabled) return;
              entry.onClick?.();
              onClose();
            }}
          >
            <span
              className="hx-ctx-icon"
              style={{
                flex: "0 0 14px",
                textAlign: "center",
                color: "var(--accent, #7aa2ff)",
                fontSize: 11,
              }}
            >
              {entry.checked ? "✓" : (entry.icon ?? "")}
            </span>
            <span
              className="hx-ctx-label"
              style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis" }}
            >
              {entry.label}
            </span>
            {entry.hint ? (
              <span
                className="hx-ctx-hint"
                style={{
                  marginLeft: "auto",
                  paddingLeft: 12,
                  color: "var(--muted, #8b8a86)",
                  fontSize: 11,
                  flex: "0 0 auto",
                }}
              >
                {entry.hint}
              </span>
            ) : null}
          </button>
        ),
      )}
    </div>
  );

  // portal 到 body：不受祖先 transform / contain / overflow 影响，夹位永远按视口算。
  if (typeof document === "undefined") return node;
  return createPortal(node, document.body);
}

const menuStyle: CSSProperties = {
  position: "fixed",
  padding: 6,
  borderRadius: 11,
  border: "1px solid var(--border-strong, #2c2c34)",
  background: "var(--panel-raised, #191c22)",
  boxShadow: "0 16px 42px rgba(0,0,0,.6)",
  backdropFilter: "blur(10px)",
};

const itemStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 9,
  width: "100%",
  padding: "7px 10px",
  border: "none",
  borderRadius: 7,
  background: "transparent",
  color: "var(--text, #e8e8ee)",
  font: "inherit",
  fontSize: 12.5,
  textAlign: "left",
  cursor: "pointer",
  whiteSpace: "nowrap",
};

const sepStyle: CSSProperties = {
  height: 1,
  margin: "5px 8px",
  background: "var(--border, #2c2c34)",
};

const headingStyle: CSSProperties = {
  padding: "6px 10px 4px",
  color: "var(--muted, #8b8a86)",
  fontSize: 11,
  letterSpacing: "0.02em",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};

/** 简化：写菜单时少打字。 */
export function item(label: string, onClick: () => void, extra?: Partial<MenuEntry>): MenuEntry {
  return { label, onClick, ...extra };
}

export const SEP: MenuEntry = { label: "", separator: true };
