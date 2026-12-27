import { useEffect } from "react";

interface ShortcutHandlers {
  hasDoc: boolean;
  editMode: boolean;
  hasActiveSpanEditor: boolean;
  onOpen: () => void;
  onCloseTab: () => void;
  onCycleTab: (delta: 1 | -1) => void;
  onToggleEditMode: () => void;
  onFind: () => void;
  onSave: () => void;
  onSaveAs: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onEscapeEdit: () => void;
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
      const lower = key.toLowerCase();
      const editingInput = isEditableTarget(event.target);

      if (mod && lower === "o") {
        event.preventDefault();
        handlers.onOpen();
        return;
      }
      if (mod && lower === "w") {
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

      if (handlers.hasDoc && mod && lower === "f") {
        event.preventDefault();
        handlers.onFind();
        return;
      }
      if (handlers.hasDoc && mod && lower === "e") {
        event.preventDefault();
        handlers.onToggleEditMode();
        return;
      }
      if (handlers.hasDoc && mod && lower === "s") {
        event.preventDefault();
        if (event.shiftKey) {
          handlers.onSaveAs();
        } else {
          handlers.onSave();
        }
        return;
      }

      // Guard document Undo/Redo so native input/textarea undo/redo keeps working while typing.
      if (handlers.hasDoc && !editingInput && mod && lower === "z") {
        event.preventDefault();
        if (event.shiftKey) {
          handlers.onRedo();
        } else {
          handlers.onUndo();
        }
        return;
      }
      if (handlers.hasDoc && !editingInput && mod && lower === "y") {
        event.preventDefault();
        handlers.onRedo();
        return;
      }

      // Escape exits Edit Mode when no inline span editor is currently handling Escape.
      if (key === "Escape" && handlers.hasDoc && handlers.editMode && !handlers.hasActiveSpanEditor && !editingInput) {
        event.preventDefault();
        handlers.onEscapeEdit();
        return;
      }

      // Always intercept browser zoom hotkeys so WebView2 never scales the UI chrome.
      if (mod && (key === "0" || key === "+" || key === "=" || key === "-" || key === "_")) {
        event.preventDefault();
        if (!handlers.hasDoc || editingInput) {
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

      if (!handlers.hasDoc || editingInput) {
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
