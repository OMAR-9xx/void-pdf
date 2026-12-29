import { describe, expect, it } from "vitest";
import { handleShortcutKeyDown, type ShortcutHandlers } from "../hooks/useKeyboardShortcuts";
import { clampMenuPosition, getSelectionMenuActions, isSpanEditable } from "./selection";
import type { TextSpan } from "./types";

function makeSpan(editability: TextSpan["editability"]): TextSpan {
  return {
    id: { page_index: 0, object_index: 1, stream_op_index: 2 },
    page_index: 0,
    text: "Hello world",
    bbox: { left: 10, bottom: 10, right: 100, top: 24 },
    font: {
      resource_name: "/F1",
      base_font: "Helvetica",
      size_pt: 12,
      is_subset: false,
      encoding: "WinAnsiEncoding",
      is_non_winansi: false,
      is_embedded: false,
    },
    editability,
  };
}

function makeHandlers(): ShortcutHandlers {
  return {
    hasDoc: true,
    editMode: false,
    hasActiveSpanEditor: false,
    onOpen: () => {},
    onCloseTab: () => {},
    onCycleTab: () => {},
    onToggleEditMode: () => {},
    onFind: () => {},
    onPrint: () => {},
    onSave: () => {},
    onSaveAs: () => {},
    onUndo: () => {},
    onRedo: () => {},
    onEscapeEdit: () => {},
    onZoomIn: () => {},
    onZoomOut: () => {},
    onZoomReset: () => {},
    onPrevPage: () => {},
    onNextPage: () => {},
    onFirstPage: () => {},
    onLastPage: () => {},
    onCycleTheme: () => {},
  };
}

describe("selection context menu helpers", () => {
  it("clamps menu position inside viewport bounds", () => {
    expect(clampMenuPosition(100, 120, 196, 100, 1280, 720)).toEqual({
      left: 100,
      top: 120,
    });
    expect(clampMenuPosition(1250, 700, 196, 100, 1280, 720)).toEqual({
      left: 1076,
      top: 612,
    });
    expect(clampMenuPosition(-20, -10, 196, 100, 1280, 720)).toEqual({
      left: 8,
      top: 8,
    });
  });

  it("includes Edit This Text only when the target span is editable", () => {
    const direct = makeSpan("Direct");
    const fallback = makeSpan({ RequiresFontFallback: { reason: "subset font" } });
    const unsupported = makeSpan({ Unsupported: { reason: "OCR layer" } });
    const ocrSpan = { ...makeSpan({ Unsupported: { reason: "Invisible text object" } }), is_ocr: true };

    expect(isSpanEditable(direct)).toBe(true);
    expect(isSpanEditable(fallback)).toBe(true);
    expect(isSpanEditable(unsupported)).toBe(false);
    expect(isSpanEditable(ocrSpan)).toBe(true);

    expect(getSelectionMenuActions(direct).map((a) => a.id)).toEqual(["copy", "search", "edit"]);
    expect(getSelectionMenuActions(fallback).map((a) => a.id)).toEqual(["copy", "search", "edit"]);
    expect(getSelectionMenuActions(unsupported).map((a) => a.id)).toEqual(["copy", "search"]);
    expect(getSelectionMenuActions(ocrSpan).map((a) => a.id)).toEqual(["copy", "search", "edit"]);
    expect(getSelectionMenuActions(null).map((a) => a.id)).toEqual(["copy", "search"]);
  });
});

describe("keyboard shortcuts copy non-interference", () => {
  it("does not intercept or preventDefault Ctrl+C or Cmd+C", () => {
    let prevented = false;
    const baseEvent = {
      key: "c",
      shiftKey: false,
      target: null,
      preventDefault: () => {
        prevented = true;
      },
    };
    const handlers = makeHandlers();

    expect(handleShortcutKeyDown({ ...baseEvent, ctrlKey: true, metaKey: false }, handlers)).toBe(
      false,
    );
    expect(handleShortcutKeyDown({ ...baseEvent, ctrlKey: false, metaKey: true }, handlers)).toBe(
      false,
    );
    expect(prevented).toBe(false);
  });
});
