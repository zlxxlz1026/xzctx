import { useEffect } from "react";

export interface KeyboardShortcutHandlers {
  onOpenPalette: () => void;
  onFocusSearch: () => void;
  onToggleSidebar: () => void;
  onToggleInspector: () => void;
  onNextSession?: () => void;
  onPrevSession?: () => void;
  onEscape: () => void;
  onCopyMarkdown?: () => void;
  onCopyPath?: () => void;
  onToggleStar?: () => void;
  onToggleSelectMode?: () => void;
  onRenameTitle?: () => void;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return false;
}

export function useKeyboardShortcuts(handlers: KeyboardShortcutHandlers): void {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;

      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        handlers.onOpenPalette();
        return;
      }

      if (mod && e.shiftKey && e.key.toLowerCase() === "c") {
        if (handlers.onCopyMarkdown && !window.getSelection()?.toString()) {
          e.preventDefault();
          handlers.onCopyMarkdown();
        }
        return;
      }

      if (e.key === "Escape") {
        handlers.onEscape();
        return;
      }

      if (mod || e.altKey || isEditableElement(e.target)) return;

      if (e.key === "/") {
        e.preventDefault();
        handlers.onFocusSearch();
      } else if (e.key === "[") {
        e.preventDefault();
        handlers.onToggleSidebar();
      } else if (e.key === "]") {
        e.preventDefault();
        handlers.onToggleInspector();
      } else if (e.key === "j" && handlers.onNextSession) {
        e.preventDefault();
        handlers.onNextSession();
      } else if (e.key === "k" && handlers.onPrevSession) {
        e.preventDefault();
        handlers.onPrevSession();
      } else if (e.key === "y" && handlers.onCopyPath) {
        e.preventDefault();
        handlers.onCopyPath();
      } else if (e.key === "s" && handlers.onToggleStar) {
        e.preventDefault();
        handlers.onToggleStar();
      } else if (e.key === "v" && handlers.onToggleSelectMode) {
        e.preventDefault();
        handlers.onToggleSelectMode();
      } else if (e.key === "r" && handlers.onRenameTitle) {
        e.preventDefault();
        handlers.onRenameTitle();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handlers]);
}
