import React, { useCallback, useMemo } from "react";
import { renderMarkdownToSafeHtml } from "../../lib/markdown";

export interface MarkdownContentProps {
  text: string;
  breaks?: boolean;
  compact?: boolean;
  className?: string;
}

export const MarkdownContent: React.FC<MarkdownContentProps> = React.memo(
  ({ text, breaks = false, compact = false, className }) => {
    const html = useMemo(
      () => renderMarkdownToSafeHtml(text, { breaks }),
      [text, breaks],
    );

    const handleClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      const copyBtn = target.closest<HTMLButtonElement>(
        "button[data-copy-code]",
      );
      if (!copyBtn) return;

      const well = copyBtn.closest(".code-well");
      const codeEl = well?.querySelector("code");
      const rawCode = codeEl?.textContent ?? "";
      if (!rawCode) return;

      void navigator.clipboard
        ?.writeText(rawCode)
        .then(() => {
          copyBtn.dataset.copied = "1";
          copyBtn.textContent = "Copied ✓";
          window.setTimeout(() => {
            if (copyBtn.isConnected) {
              delete copyBtn.dataset.copied;
              copyBtn.textContent = "Copy";
            }
          }, 1600);
        })
        .catch(() => {
          copyBtn.textContent = "Failed";
          window.setTimeout(() => {
            if (copyBtn.isConnected) copyBtn.textContent = "Copy";
          }, 1400);
        });
    }, []);

    const classes = [
      "md-prose",
      compact ? "md-prose-compact" : "",
      className ?? "",
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <div
        className={classes}
        onClick={handleClick}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  },
);

MarkdownContent.displayName = "MarkdownContent";
