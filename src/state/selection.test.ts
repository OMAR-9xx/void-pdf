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

  it("suppresses global shortcuts while focus is in input, textarea, select, or contentEditable", () => {
    const targets = [
      { tagName: "INPUT" },
      { tagName: "TEXTAREA" },
      { tagName: "SELECT" },
      { tagName: "DIV", isContentEditable: true },
    ] as unknown as EventTarget[];

    const combos: Array<{ key: string; ctrlKey?: boolean; shiftKey?: boolean }> = [
      { key: "o", ctrlKey: true },
      { key: "w", ctrlKey: true },
      { key: "s", ctrlKey: true },
      { key: "e", ctrlKey: true },
      { key: "f", ctrlKey: true },
      { key: "p", ctrlKey: true },
      { key: "z", ctrlKey: true },
      { key: "y", ctrlKey: true },
      { key: "Tab", ctrlKey: true },
      { key: "F5" },
      { key: "ArrowDown" },
      { key: "ArrowUp" },
      { key: "Home" },
      { key: "End" },
      { key: "PageDown" },
      { key: "Escape" },
      { key: "+" },
      { key: "-" },
      { key: " " },
      { key: "Delete" },
      { key: "Backspace" },
    ];

    for (const target of targets) {
      let called = false;
      const base = makeHandlers();
      const handlers: ShortcutHandlers = {
        ...base,
        editMode: true,
        onOpen: () => { called = true; },
        onCloseTab: () => { called = true; },
        onCycleTab: () => { called = true; },
        onToggleEditMode: () => { called = true; },
        onFind: () => { called = true; },
        onPrint: () => { called = true; },
        onSave: () => { called = true; },
        onSaveAs: () => { called = true; },
        onUndo: () => { called = true; },
        onRedo: () => { called = true; },
        onEscapeEdit: () => { called = true; },
        onZoomIn: () => { called = true; },
        onZoomOut: () => { called = true; },
        onZoomReset: () => { called = true; },
        onPrevPage: () => { called = true; },
        onNextPage: () => { called = true; },
        onFirstPage: () => { called = true; },
        onLastPage: () => { called = true; },
        onCycleTheme: () => { called = true; },
      };

      for (const combo of combos) {
        let prevented = false;
        const handled = handleShortcutKeyDown(
          {
            ctrlKey: Boolean(combo.ctrlKey),
            metaKey: false,
            shiftKey: Boolean(combo.shiftKey),
            key: combo.key,
            target,
            preventDefault: () => {
              prevented = true;
            },
          },
          handlers,
        );
        expect(handled).toBe(false);
        expect(prevented).toBe(false);
        expect(called).toBe(false);
      }

      // Ctrl+0/+/- still preventDefault browser zoom without calling app zoom handlers.
      let zoomPrevented = false;
      expect(
        handleShortcutKeyDown(
          {
            ctrlKey: true,
            metaKey: false,
            shiftKey: false,
            key: "0",
            target,
            preventDefault: () => {
              zoomPrevented = true;
            },
          },
          handlers,
        ),
      ).toBe(true);
      expect(zoomPrevented).toBe(true);
      expect(called).toBe(false);
    }
  });
});
