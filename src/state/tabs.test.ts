import { describe, expect, it } from "vitest";
import { initialTabsState, tabsReducer } from "./tabs";
import type { DocumentInfo } from "./types";

function doc(docId: number, path: string, pages = 4): DocumentInfo {
  return {
    docId,
    path,
    title: path.split(/[\\/]/).pop() ?? path,
    pages: Array.from({ length: pages }, () => ({ widthPt: 612, heightPt: 792, rotation: 0 })),
  };
}

describe("tabsReducer", () => {
  it("opens multiple tabs, deduplicates same path, and preserves independent state", () => {
    let state = initialTabsState;
    state = tabsReducer(state, { type: "open", doc: doc(1, "C:\\docs\\first.pdf", 5) });
    state = tabsReducer(state, { type: "setPage", docId: 1, page: 3 });
    state = tabsReducer(state, { type: "setZoom", docId: 1, zoom: 1.75, fitMode: "custom" });
    state = tabsReducer(state, { type: "setViewMode", docId: 1, viewMode: "single" });
    state = tabsReducer(state, { type: "setScroll", docId: 1, scrollOffset: { x: 40, y: 520 } });

    state = tabsReducer(state, { type: "open", doc: doc(2, "C:\\docs\\second.pdf", 8) });
    expect(state.tabs).toHaveLength(2);
    expect(state.activeDocId).toBe(2);

    // Opening same path (different slash/case) focuses existing tab.
    state = tabsReducer(state, { type: "open", doc: doc(3, "c:/DOCS/first.pdf", 5) });
    expect(state.tabs).toHaveLength(2);
    expect(state.activeDocId).toBe(1);

    const first = state.tabs[0];
    expect(first.currentPage).toBe(3);
    expect(first.zoom).toBe(1.75);
    expect(first.fitMode).toBe("custom");
    expect(first.viewMode).toBe("single");
    expect(first.scrollOffset).toEqual({ x: 40, y: 520 });
  });

  it("cycles tabs, focuses neighbor on close, and returns empty on last close", () => {
    let state = initialTabsState;
    state = tabsReducer(state, { type: "open", doc: doc(1, "a.pdf") });
    state = tabsReducer(state, { type: "open", doc: doc(2, "b.pdf") });
    state = tabsReducer(state, { type: "open", doc: doc(3, "c.pdf") });
    expect(state.activeDocId).toBe(3);

    state = tabsReducer(state, { type: "cycle", delta: 1 });
    expect(state.activeDocId).toBe(1);
    state = tabsReducer(state, { type: "cycle", delta: -1 });
    expect(state.activeDocId).toBe(3);

    state = tabsReducer(state, { type: "close", docId: 3 });
    expect(state.activeDocId).toBe(2);

    state = tabsReducer(state, { type: "close", docId: 1 });
    expect(state.activeDocId).toBe(2);

    state = tabsReducer(state, { type: "close", docId: 2 });
    expect(state.tabs).toHaveLength(0);
    expect(state.activeDocId).toBeNull();
  });

  it("tracks edit mode, dirty state, undo/redo availability, pageVersions, and save", () => {
    let state = tabsReducer(initialTabsState, { type: "open", doc: doc(1, "C:\\docs\\edit.pdf") });
    expect(state.tabs[0].editMode).toBe(false);
    expect(state.tabs[0].isDirty).toBe(false);
    expect(state.tabs[0].canUndo).toBe(false);
    expect(state.tabs[0].canRedo).toBe(false);
    expect(state.tabs[0].pageVersions).toEqual({});

    state = tabsReducer(state, { type: "setEditMode", docId: 1, editMode: true });
    expect(state.tabs[0].editMode).toBe(true);

    state = tabsReducer(state, {
      type: "applyEditResult",
      docId: 1,
      pageIndex: 0,
      isDirty: true,
      canUndo: true,
      canRedo: false,
    });
    expect(state.tabs[0].isDirty).toBe(true);
    expect(state.tabs[0].canUndo).toBe(true);
    expect(state.tabs[0].canRedo).toBe(false);
    expect(state.tabs[0].pageVersions).toEqual({ 0: 1 });

    // Edit page 2 without bumping page 0's version.
    state = tabsReducer(state, {
      type: "applyEditResult",
      docId: 1,
      pageIndex: 2,
      isDirty: true,
      canUndo: true,
      canRedo: false,
    });
    expect(state.tabs[0].pageVersions).toEqual({ 0: 1, 2: 1 });

    // Undo back to clean state increments only the affected page version.
    state = tabsReducer(state, {
      type: "applyEditResult",
      docId: 1,
      pageIndex: 2,
      isDirty: false,
      canUndo: false,
      canRedo: true,
    });
    expect(state.tabs[0].isDirty).toBe(false);
    expect(state.tabs[0].canRedo).toBe(true);
    expect(state.tabs[0].pageVersions).toEqual({ 0: 1, 2: 2 });

    // Save As updates path, title, and clears dirty.
    state = tabsReducer(state, {
      type: "applyEditResult",
      docId: 1,
      pageIndex: 0,
      isDirty: true,
      canUndo: true,
      canRedo: false,
    });
    state = tabsReducer(state, {
      type: "markSaved",
      docId: 1,
      path: "C:\\docs\\edit-saved.pdf",
      title: "edit-saved.pdf",
    });
    expect(state.tabs[0].isDirty).toBe(false);
    expect(state.tabs[0].path).toBe("C:\\docs\\edit-saved.pdf");
    expect(state.tabs[0].title).toBe("edit-saved.pdf");

    // Reopening the original path after Save As opens a distinct second tab instead of snapping back.
    state = tabsReducer(state, { type: "open", doc: doc(2, "C:\\docs\\edit.pdf") });
    expect(state.tabs).toHaveLength(2);
    expect(state.activeDocId).toBe(2);
    expect(state.tabs[0].title).toBe("edit-saved.pdf");
    expect(state.tabs[1].title).toBe("edit.pdf");
  });
});
