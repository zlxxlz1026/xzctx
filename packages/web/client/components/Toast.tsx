import React from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";

export interface ToastMessage {
  id: number;
  text: string;
  tone: "default" | "success" | "error";
}

export interface ToastStackProps {
  toasts: ToastMessage[];
  onDismiss: (id: number) => void;
}

export const ToastStack: React.FC<ToastStackProps> = ({
  toasts,
  onDismiss,
}) => {
  if (toasts.length === 0) return null;

  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="toast-item" data-tone={t.tone}>
          {t.tone === "error" ? (
            <AlertCircle size={15} style={{ flexShrink: 0 }} />
          ) : t.tone === "success" ? (
            <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
          ) : (
            <Info size={15} style={{ flexShrink: 0 }} />
          )}
          <span>{t.text}</span>
          <button
            type="button"
            className="toast-close"
            onClick={() => onDismiss(t.id)}
            aria-label="Dismiss notification"
          >
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
};
