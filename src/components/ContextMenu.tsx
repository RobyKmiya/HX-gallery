/**
 * 1.3.2：全站通用右键菜单。
 *
 * 统一尺寸/配色/交互，所有页面右键都有明确指向：标签条、画集卡片、阅读器、
 * 下载项、收藏管理、标签中心、空白区域。样式跟随 --accent 主题。
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

export interface MenuEntry {
  label: string;
  icon?: ReactNode;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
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
  onClose: () => void;
}

export default function ContextMenu({ x, y, entries, width = 220, onClose }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const clamp = () => {
      const rect = el.getBoundingClientRect();
      setPos({
        left: Math.max(6, Math.min(x, window.innerWidth - rect.width - 6)),
        top: Math.max(6, Math.min(y, window.innerHeight - rect.height - 6)),
      });
    };
    clamp();
    // 1.6.24（主人：右键菜单继续优化适配）：条目增减、窗口变窄导致高度/宽度变化时重算一次，
    // 避免菜单进子级后超出下边界；超高时由容器内部滚动接住。
    const ro = new ResizeObserver(clamp);
    ro.observe(el);
    window.addEventListener("resize", clamp);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", clamp);
    };
  }, [x, y, entries]);

  /**
   * 1.5.26（主人：「影匣内右键以后，菜单难以取消」）：
   *
   * 以前只监听 mousedown —— 但打开菜单靠的是 contextmenu，右键在别处再点一下
   * 会先 close 再被 contextmenu 重新打开，看起来就是「关不掉」；滚轮滚动、
   * 窗口失焦、点菜单外但按下过程被卡片 pointerdown 拦走的，也都关不掉。
   *
   * 现在四条一起上：
   * ① 捕获阶段的 pointerdown（比卡片自己的 pointerdown 更早）；
   * ② wheel / scroll（列表一滚就收起，菜单不会飘在半空）；
   * ③ 窗口 blur / resize；
   * ④ Esc（已有）。
   */
  useEffect(() => {
    const close = (event: Event) => {
      const target = event.target as Node | null;
      if (target && ref.current?.contains(target)) return;
      onClose();
    };
    const esc = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("mousedown", close, true);
    window.addEventListener("wheel", close, true);
    window.addEventListener("scroll", close, true);
    window.addEventListener("keydown", esc, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("mousedown", close, true);
      window.removeEventListener("wheel", close, true);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("keydown", esc, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  return (
    <div
      ref={ref}
      className="hx-ctx-menu"
      style={{
        ...menuStyle,
        left: pos.left,
        top: pos.top,
        minWidth: width,
        maxHeight: "calc(100vh - 12px)",
        overflowY: "auto",
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {entries.map((entry, index) =>
        entry.separator ? (
          <div key={`sep-${index}`} style={sepStyle} />
        ) : entry.heading ? (
          <div key={`head-${index}`} style={headingStyle}>
            {entry.label}
          </div>
        ) : (
          <button
            key={`${entry.label}-${index}`}
            type="button"
            className={`hx-ctx-item${entry.danger ? " is-danger" : ""}`}
            style={{ ...itemStyle, opacity: entry.disabled ? 0.38 : 1 }}
            disabled={entry.disabled}
            onMouseDown={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (entry.disabled) return;
              entry.onClick?.();
              onClose();
            }}
          >
            <span className="hx-ctx-icon">{entry.icon ?? ""}</span>
            <span className="hx-ctx-label">{entry.label}</span>
            {entry.hint ? <span className="hx-ctx-hint">{entry.hint}</span> : null}
          </button>
        ),
      )}
    </div>
  );
}

const menuStyle: CSSProperties = {
  position: "fixed",
  zIndex: 1200,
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
};

/** 简化：写菜单时少打字。 */
export function item(label: string, onClick: () => void, extra?: Partial<MenuEntry>): MenuEntry {
  return { label, onClick, ...extra };
}
export const SEP: MenuEntry = { label: "", separator: true };
