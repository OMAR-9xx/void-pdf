import { useEffect, useRef } from "react";

export interface ShortcutHandlers {
  hasDoc: boolean;
  editMode: boolean;
  hasActiveSpanEditor: boolean;
  onOpen: () => void;
  onCloseTab: () => void;
  onCycleTab: (delta: 1 | -1) => void;
  onToggleEditMode: () => void;
  onFind: () => void;
  onPrint: () => void;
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

interface KeyLikeEvent {
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  key: string;
  target: EventTarget | null;
  preventDefault: () => void;
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown };
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    el.isContentEditable === true
  );
}

/** Handles global app shortcuts; returns `false` when the event should pass through natively (e.g. Ctrl+C). */
export function handleShortcutKeyDown(event: KeyLikeEvent, handlers: ShortcutHandlers): boolean {
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key;
  const lower = key.toLowerCase();
  const editingInput = isEditableTarget(event.target);

  // Always intercept browser zoom hotkeys so WebView2 never scales the UI chrome.
  if (mod && (key === "0" || key === "+" || key === "=" || key === "-" || key === "_")) {
    event.preventDefault();
    if (!handlers.hasDoc || editingInput) {
      return true;
    }
    if (key === "0") {
      handlers.onZoomReset();
    } else if (key === "+" || key === "=") {
      handlers.onZoomIn();
    } else {
      handlers.onZoomOut();
    }
    return true;
  }

  // Never fire global shortcuts while focus is in an editable control (input/textarea/select/contentEditable).
  if (editingInput) {
    return false;
  }

  if (mod && lower === "o") {
    event.preventDefault();
    handlers.onOpen();
    return true;
  }
  if (mod && lower === "w") {
    event.preventDefault();
    handlers.onCloseTab();
    return true;
  }
  if (mod && key === "Tab") {
    event.preventDefault();
    handlers.onCycleTab(event.shiftKey ? -1 : 1);
    return true;
  }
  if (key === "F5") {
    event.preventDefault();
    handlers.onCycleTheme();
    return true;
  }

  if (handlers.hasDoc && mod && lower === "f") {
    event.preventDefault();
    handlers.onFind();
    return true;
  }
  if (handlers.hasDoc && mod && lower === "p") {
    event.preventDefault();
    handlers.onPrint();
    return true;
  }
  if (handlers.hasDoc && mod && lower === "e") {
    event.preventDefault();
    handlers.onToggleEditMode();
    return true;
  }
  if (handlers.hasDoc && mod && lower === "s") {
    event.preventDefault();
    if (event.shiftKey) {
      handlers.onSaveAs();
    } else {
      handlers.onSave();
    }
    return true;
  }

  if (handlers.hasDoc && mod && lower === "z") {
    event.preventDefault();
    if (event.shiftKey) {
      handlers.onRedo();
    } else {
      handlers.onUndo();
    }
    return true;
  }
  if (handlers.hasDoc && mod && lower === "y") {
    event.preventDefault();
    handlers.onRedo();
    return true;
  }

  // Escape exits Edit Mode when no inline span editor is currently handling Escape.
  if (
    key === "Escape" &&
    handlers.hasDoc &&
    handlers.editMode &&
    !handlers.hasActiveSpanEditor
  ) {
    event.preventDefault();
    handlers.onEscapeEdit();
    return true;
  }

  if (!handlers.hasDoc) {
    return false;
  }

  if (key === "+" || key === "=") {
    event.preventDefault();
    handlers.onZoomIn();
    return true;
  }
  if (key === "-" || key === "_") {
    event.preventDefault();
    handlers.onZoomOut();
    return true;
  }
  if (key === "Home") {
    event.preventDefault();
    handlers.onFirstPage();
    return true;
  }
  if (key === "End") {
    event.preventDefault();
    handlers.onLastPage();
    return true;
  }
  if (key === "PageUp" || key === "ArrowUp" || key === "ArrowLeft") {
    event.preventDefault();
    handlers.onPrevPage();
    return true;
  }
  if (key === "PageDown" || key === "ArrowDown" || key === "ArrowRight") {
    event.preventDefault();
    handlers.onNextPage();
    return true;
  }
  return false;
}

export function useKeyboardShortcuts(handlers: ShortcutHandlers): void {
  // Latest-ref pattern: subscribe once and always dispatch through the newest
  // handlers, so re-renders (e.g. per-frame zoom updates) never churn listeners.
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      handleShortcutKeyDown(event, handlersRef.current);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
