import { useEffect } from "react";
import { AlertIcon, CheckIcon, CloseIcon } from "./Icons";

export type ToastKind = "info" | "success" | "error";

export interface ToastData {
  id: number;
  message: string;
  kind: ToastKind;
}

interface ToastProps {
  toast: ToastData;
  onClose: () => void;
}

export default function Toast({ toast, onClose }: ToastProps) {
  useEffect(() => {
    const timeout = window.setTimeout(onClose, toast.kind === "error" ? 7000 : 4200);
    return () => window.clearTimeout(timeout);
  }, [toast.id, toast.kind, onClose]);

  return (
    <div className={`toast toast-${toast.kind}`} role="status">
      <span className="toast-icon">
        {toast.kind === "error" ? (
          <AlertIcon width={16} height={16} />
        ) : toast.kind === "success" ? (
          <CheckIcon width={16} height={16} />
        ) : (
          /* 1.5.2：info 之前也显示对勾 —— 「已复制到剪贴板」这种中性提示
             画个勾，语义是错的（勾 = 成功完成了某事）。
             中性提示改用实心圆点，视觉权重也更低。 */
          <span className="toast-info-dot" aria-hidden="true" />
        )}
      </span>
      <span className="toast-message">{toast.message}</span>
      <button className="toast-close" onClick={onClose} aria-label="关闭提示">
        <CloseIcon width={14} height={14} />
      </button>
    </div>
  );
}
