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
});
