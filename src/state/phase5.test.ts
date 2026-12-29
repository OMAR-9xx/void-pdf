import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ANNOTATION_SWATCHES,
  annotationKey,
  findAnnotationAtPdfPoint,
  hexToRgb,
  resolveEditColorRgb,
  rgbToHex,
  swatchById,
  unionPdfRects,
} from "./annotations";
import {
  demoAddAnnotation,
  demoListPageAnnotations,
  demoRedo,
  demoRemoveAnnotation,
  demoUndo,
} from "./demo";
import { moveMergeItem, validateSplitRange } from "./organizer";
import {
  LAST_CUSTOM_COLOR_STORAGE_KEY,
  MAX_FILE_POSITIONS,
  MAX_RECENT_FILES,
  pickRestoredActiveIndex,
  pushRecentFile,
  readLastCustomColor,
  readSavedSession,
  removeRecentFile,
  SESSION_STORAGE_KEY,
  upsertFileViewState,
  writeLastCustomColor,
  writeSavedSession,
  type FileViewState,
} from "./settings";
import { initialTabsState, tabsReducer } from "./tabs";
import type { DocumentInfo } from "./types";

afterEach(() => {
  vi.unstubAllGlobals();
});

const sampleDoc = (docId: number, path: string): DocumentInfo => ({
  docId,
  path,
  title: path.split(/[\\/]/).pop() ?? path,
  pages: [
    { widthPt: 612, heightPt: 792, rotation: 0 },
    { widthPt: 612, heightPt: 792, rotation: 0 },
  ],
});

describe("phase 5 pure helpers", () => {
  it("validates split range specifications against page bounds", () => {
    expect(validateSplitRange("1-3, 5", 5)).toEqual({
      valid: true,
      error: null,
      pages: [1, 2, 3, 5],
    });
    expect(validateSplitRange("", 5).valid).toBe(false);
    expect(validateSplitRange("6", 5).valid).toBe(false);
    expect(validateSplitRange("4-2", 5).valid).toBe(false);
    expect(validateSplitRange("0-2", 5).valid).toBe(false);
    expect(validateSplitRange("1, , 2", 5).valid).toBe(false);
  });

  it("reorders merge list items cleanly without mutating source", () => {
    const src = ["a.pdf", "b.pdf", "c.pdf"];
    expect(moveMergeItem(src, 0, 1)).toEqual(["b.pdf", "a.pdf", "c.pdf"]);
    expect(moveMergeItem(src, 2, -1)).toEqual(["a.pdf", "c.pdf", "b.pdf"]);
    expect(moveMergeItem(src, 0, -1)).toEqual(src);
    expect(moveMergeItem(src, 2, 1)).toEqual(src);
    expect(src).toEqual(["a.pdf", "b.pdf", "c.pdf"]);
  });

  it("resolves annotation swatches and converts RGB to hex", () => {
    expect(ANNOTATION_SWATCHES).toHaveLength(10);
    expect(swatchById("blue").id).toBe("blue");
    expect(rgbToHex([1, 0, 0.5])).toBe("#ff0080");
    expect(rgbToHex([0, 0, 0])).toBe("#000000");
    // Every curated swatch id is unique and every hex parses back to its rgb (within
    // rounding tolerance — curated rgb values are hand-rounded to 2 decimals).
    const ids = new Set(ANNOTATION_SWATCHES.map((sw) => sw.id));
    expect(ids.size).toBe(10);
    for (const sw of ANNOTATION_SWATCHES) {
      const parsed = hexToRgb(sw.hex);
      expect(parsed).not.toBeNull();
      sw.rgb.forEach((channel, i) => {
        expect(Math.abs((parsed as [number, number, number])[i] - channel)).toBeLessThan(0.005);
      });
    }
  });

  it("parses hex colors and resolves the custom edit color", () => {
    expect(hexToRgb("#f59e0b")).toEqual([0xf5 / 255, 0x9e / 255, 0x0b / 255]);
    expect(hexToRgb("f59e0b")).toEqual([0xf5 / 255, 0x9e / 255, 0x0b / 255]);
    expect(hexToRgb("#abc")).toEqual([0xaa / 255, 0xbb / 255, 0xcc / 255]);
    expect(hexToRgb("nope")).toBeNull();
    expect(resolveEditColorRgb("green", "#123456")).toEqual(swatchById("green").rgb);
    expect(resolveEditColorRgb("custom", "#123456")).toEqual([0x12 / 255, 0x34 / 255, 0x56 / 255]);
    // Invalid or missing custom hex falls back to the first swatch instead of NaN.
    expect(resolveEditColorRgb("custom", null)).toEqual(swatchById("yellow").rgb);
    expect(resolveEditColorRgb("custom", "zzz")).toEqual(swatchById("yellow").rgb);
  });

  it("remembers the last custom color across sessions and rejects invalid values", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
      },
    });
    expect(readLastCustomColor()).toBeNull();
    writeLastCustomColor("#a1b2c3");
    expect(readLastCustomColor()).toBe("#a1b2c3");
    expect(store.get(LAST_CUSTOM_COLOR_STORAGE_KEY)).toBe("#a1b2c3");
    // Invalid values never overwrite the stored color.
    writeLastCustomColor("red");
    expect(readLastCustomColor()).toBe("#a1b2c3");
  });

  it("maintains deduplicated recent files LRU capped at 8", () => {
    let list: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      list = pushRecentFile(list, `C:\\docs\\file-${i}.pdf`);
    }
    expect(list).toHaveLength(MAX_RECENT_FILES);
    expect(list[0]).toBe("C:\\docs\\file-10.pdf");
    // Re-opening file-5 moves it to front without duplicating.
    list = pushRecentFile(list, "c:/docs/file-5.pdf");
    expect(list).toHaveLength(MAX_RECENT_FILES);
    expect(list[0]).toBe("c:/docs/file-5.pdf");
    // Demo URLs are ignored.
    expect(pushRecentFile(list, "demo://ignored.pdf")).toEqual(list);
    expect(removeRecentFile(list, "C:\\docs\\file-5.pdf")).toHaveLength(MAX_RECENT_FILES - 1);
  });

  it("keeps remembered per-file view states bounded to 50 entries", () => {
    let map: Record<string, FileViewState> = {};
    for (let i = 0; i < 55; i += 1) {
      map = upsertFileViewState(
        map,
        `C:\\docs\\f-${i}.pdf`,
        { pageIndex: i % 5, scrollRatio: 0.5, zoomMode: "fitWidth", zoomPercent: 1.0 },
        i,
      );
    }
    expect(Object.keys(map)).toHaveLength(MAX_FILE_POSITIONS);
    expect(map["c:/docs/f-0.pdf"]).toBeUndefined();
    expect(map["c:/docs/f-54.pdf"]?.pageIndex).toBe(4);
  });

  it("toggles tab viewLayout between single and two-page spread", () => {
    let state = tabsReducer(initialTabsState, {
      type: "open",
      doc: sampleDoc(1, "C:\\docs\\a.pdf"),
    });
    expect(state.tabs[0].viewLayout).toBe("single");
    state = tabsReducer(state, {
      type: "setViewLayout",
      docId: 1,
      viewLayout: "two-page",
    });
    expect(state.tabs[0].viewLayout).toBe("two-page");
  });

  it("lists, hit-tests, removes, and undo/redoes demo markup annotations", () => {
    const docId = 424242;
    const rect = { left: 40, bottom: 100, right: 160, top: 120 };
    const other = { left: 300, bottom: 400, right: 320, top: 420 };
    const added = demoAddAnnotation(docId, 0, "Highlight", [rect, other], [0.98, 0.8, 0.08]);
    const listed = demoListPageAnnotations(docId, 0);
    expect(listed).toHaveLength(1);
    expect(annotationKey(listed[0])).toBe(`${added.annot_id[0]}:${added.annot_id[1]}`);
    expect(unionPdfRects(listed[0].rects)).toEqual({
      left: 40,
      bottom: 100,
      right: 320,
      top: 420,
    });
    expect(findAnnotationAtPdfPoint(listed, 100, 110)?.annot_id).toEqual(added.annot_id);
    expect(findAnnotationAtPdfPoint(listed, 200, 110)).toBeNull();

    const removed = demoRemoveAnnotation(docId, 0, added.annot_id);
    expect(removed.is_dirty).toBe(true);
    expect(removed.can_undo).toBe(true);
    expect(demoListPageAnnotations(docId, 0)).toHaveLength(0);

    demoUndo(docId);
    expect(demoListPageAnnotations(docId, 0)).toHaveLength(1);
    demoRedo(docId);
    expect(demoListPageAnnotations(docId, 0)).toHaveLength(0);

    demoUndo(docId);
    demoUndo(docId);
    expect(demoListPageAnnotations(docId, 0)).toHaveLength(0);
    demoRedo(docId);
    expect(demoListPageAnnotations(docId, 0)).toHaveLength(1);
  });

  it("persists saved session paths and clamps the restored active index", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
      },
    });

    writeSavedSession(["C:\\docs\\a.pdf", "demo://ignored.pdf", "C:\\docs\\b.pdf"], 2);
    expect(readSavedSession()).toEqual({
      paths: ["C:\\docs\\a.pdf", "C:\\docs\\b.pdf"],
      activeIndex: 1,
    });

    store.set(
      SESSION_STORAGE_KEY,
      JSON.stringify({ paths: ["C:\\docs\\a.pdf", "C:\\docs\\b.pdf"], activeIndex: 99 }),
    );
    expect(readSavedSession().activeIndex).toBe(1);

    store.set(
      SESSION_STORAGE_KEY,
      JSON.stringify({ paths: ["C:\\docs\\a.pdf", "C:\\docs\\b.pdf"], activeIndex: -4 }),
    );
    expect(readSavedSession().activeIndex).toBe(0);
  });

  it("selects the exact restored tab by path and clamps fallback index", () => {
    const opened = ["C:\\docs\\a.pdf", "C:\\docs\\b.pdf", "C:\\docs\\c.pdf"];
    expect(pickRestoredActiveIndex(opened, "c:/docs/b.pdf", 0)).toBe(1);
    expect(pickRestoredActiveIndex(opened, "C:\\docs\\missing.pdf", 9)).toBe(2);
    expect(pickRestoredActiveIndex(opened, "C:\\docs\\missing.pdf", 1)).toBe(1);
    expect(pickRestoredActiveIndex(["C:\\docs\\a.pdf"], "C:\\docs\\missing.pdf", 5)).toBe(0);
    expect(pickRestoredActiveIndex([], "C:\\docs\\a.pdf", 2)).toBe(-1);
  });
});
