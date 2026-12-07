/**
 * M9.7：首次进入某功能的「轻引导」——一次性气泡提示，不是遮罩式教程。
 * 看过即不再出现（localStorage）；点击任意处或 8 秒后自动消失。
 */
import { useEffect, useState } from "react";

interface HintProps {
  /** 唯一标识，决定「看过就不再出现」。 */
  id: string;
  /** 目标元素的 CSS 选择器。 */
  target: string;
  text: string;
}

export default function Hint({ id, target, text }: HintProps) {
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [shown, setShown] = useState(false);

  useEffect(() => {
    const key = `huaxia.hint.${id}`;
    try {
      if (window.localStorage.getItem(key)) return;
    } catch {
      return;
    }
    const el = document.querySelector<HTMLElement>(target);
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setPos({ left: rect.left, top: rect.bottom + 8 });
    setShown(true);
    const dismiss = () => {
      setShown(false);
      try {
        window.localStorage.setItem(key, "1");
      } catch {
        /* 写不进去也不影响使用 */
      }
    };
    const timer = window.setTimeout(dismiss, 8000);
    window.addEventListener("pointerdown", dismiss, { once: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("pointerdown", dismiss);
    };
  }, [id, target]);

  if (!shown || !pos) return null;
  return (
    <div className="hx-hint" style={{ left: pos.left, top: pos.top }} role="status">
      {text}
    </div>
  );
}