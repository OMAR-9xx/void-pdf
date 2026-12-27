import { useEffect } from "react";

interface ShortcutHandlers {
  hasDoc: boolean;
  onOpen: () => void;
  onCloseTab: () => void;
  onCycleTab: (delta: 1 | -1) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomReset: () => void;
  onPrevPage: () => void;
  onNextPage: () => void;
  onFirstPage: () => void;
  onLastPage: () => void;
  onCycleTheme: () => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.isContentEditable
  );
}

export function useKeyboardShortcuts(handlers: ShortcutHandlers): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key;

      if (mod && key.toLowerCase() === "o") {
        event.preventDefault();
        handlers.onOpen();
        return;
      }
      if (mod && key.toLowerCase() === "w") {
        event.preventDefault();
        handlers.onCloseTab();
        return;
      }
      if (mod && key === "Tab") {
        event.preventDefault();
        handlers.onCycleTab(event.shiftKey ? -1 : 1);
        return;
      }
      if (key === "F5") {
        event.preventDefault();
        handlers.onCycleTheme();
        return;
      }

      // Always intercept browser zoom hotkeys so WebView2 never scales the UI chrome.
      if (mod && (key === "0" || key === "+" || key === "=" || key === "-" || key === "_")) {
        event.preventDefault();
        if (!handlers.hasDoc || isEditableTarget(event.target)) {
          return;
        }
        if (key === "0") {
          handlers.onZoomReset();
        } else if (key === "+" || key === "=") {
          handlers.onZoomIn();
        } else {
          handlers.onZoomOut();
        }
        return;
      }

      if (!handlers.hasDoc || isEditableTarget(event.target)) {
        return;
      }

      if (key === "+" || key === "=") {
        event.preventDefault();
        handlers.onZoomIn();
        return;
      }
      if (key === "-" || key === "_") {
        event.preventDefault();
        handlers.onZoomOut();
        return;
      }
      if (key === "Home") {
        event.preventDefault();
        handlers.onFirstPage();
        return;
      }
      if (key === "End") {
        event.preventDefault();
        handlers.onLastPage();
        return;
      }
      if (key === "PageUp" || key === "ArrowUp" || key === "ArrowLeft") {
        event.preventDefault();
        handlers.onPrevPage();
        return;
      }
      if (key === "PageDown" || key === "ArrowDown" || key === "ArrowRight") {
        event.preventDefault();
        handlers.onNextPage();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handlers]);
}
