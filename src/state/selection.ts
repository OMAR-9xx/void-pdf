import { isUnsupportedEditability } from "./editOverlay";
import type { TextSpan } from "./types";

export interface MenuPosition {
  left: number;
  top: number;
}

/** Clamps a floating context menu inside the viewport with a small safety margin. */
export function clampMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 8,
): MenuPosition {
  const maxLeft = Math.max(margin, viewportWidth - menuWidth - margin);
  const maxTop = Math.max(margin, viewportHeight - menuHeight - margin);
  return {
    left: Math.min(Math.max(margin, x), maxLeft),
    top: Math.min(Math.max(margin, y), maxTop),
  };
}

export function isSpanEditable(span: TextSpan | null | undefined): span is TextSpan {
  // OCR spans are flagged Unsupported for normal edits but support Scan Patch.
  return Boolean(span && (span.is_ocr || !isUnsupportedEditability(span.editability)));
}

export type SelectionMenuActionId = "copy" | "search" | "edit";

export interface SelectionMenuAction {
  id: SelectionMenuActionId;
  label: string;
  shortcut?: string;
}

/** Returns the ordered actions for the Reading-Mode selection context menu. */
export function getSelectionMenuActions(editableSpan: TextSpan | null): SelectionMenuAction[] {
  const actions: SelectionMenuAction[] = [
    { id: "copy", label: "Copy", shortcut: "Ctrl+C" },
    { id: "search", label: "Search in Document" },
  ];
  if (isSpanEditable(editableSpan)) {
    actions.push({ id: "edit", label: "Edit This Text" });
  }
  return actions;
}

/** Copies plain text to the system clipboard with a textarea fallback for restricted WebViews. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback below.
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/** Selects all text content inside `element` and returns the selected string. */
export function selectElementText(element: Node): string {
  const selection = window.getSelection();
  if (!selection) return "";
  const range = document.createRange();
  range.selectNodeContents(element);
  selection.removeAllRanges();
  selection.addRange(range);
  return selection.toString();
}
