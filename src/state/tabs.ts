import type {
  DocumentInfo,
  DocumentTab,
  FitMode,
  PageInfo,
  ScrollOffset,
  ViewLayout,
  ViewMode,
} from "./types";

export interface TabsState {
  tabs: DocumentTab[];
  activeDocId: number | null;
}

export type TabsAction =
  | {
      type: "open";
      doc: DocumentInfo;
      initialZoom?: number;
      initialFitMode?: FitMode;
      initialPage?: number;
      initialViewLayout?: ViewLayout;
    }
  | { type: "select"; docId: number }
  | { type: "close"; docId: number }
  | { type: "cycle"; delta: 1 | -1 }
  | { type: "setPage"; docId: number; page: number }
  | { type: "setZoom"; docId: number; zoom: number; fitMode: FitMode }
  | { type: "setViewMode"; docId: number; viewMode: ViewMode }
  | { type: "setViewLayout"; docId: number; viewLayout: ViewLayout }
  | { type: "setPages"; docId: number; pages: PageInfo[]; currentPage?: number }
  | { type: "setPageRotated"; docId: number; pageIndex: number; pages: PageInfo[] }
  | { type: "setScroll"; docId: number; scrollOffset: ScrollOffset }
  | { type: "setError"; docId: number; error: string | null }
  | { type: "setEditMode"; docId: number; editMode: boolean }
  | {
      type: "applyEditResult";
      docId: number;
      pageIndex: number;
      isDirty: boolean;
      canUndo: boolean;
      canRedo: boolean;
    }
  | { type: "markSaved"; docId: number; path?: string; title?: string };

export const initialTabsState: TabsState = {
  tabs: [],
  activeDocId: null,
};

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").toLowerCase();
}

export function tabsReducer(state: TabsState, action: TabsAction): TabsState {
  switch (action.type) {
    case "open": {
      const needle = normalizePath(action.doc.path);
      const existing = state.tabs.find(
        (tab) => tab.docId === action.doc.docId || normalizePath(tab.path) === needle,
      );
      if (existing) {
        return { ...state, activeDocId: existing.docId };
      }
      const nextTab: DocumentTab = {
        docId: action.doc.docId,
        path: action.doc.path,
        title: action.doc.title,
        pages: action.doc.pages,
        currentPage: Math.min(
          Math.max(0, action.doc.pages.length - 1),
          Math.max(0, action.initialPage ?? 0),
        ),
        zoom: action.initialZoom ?? 1.0,
        fitMode: action.initialFitMode ?? "fitWidth",
        viewMode: "continuous",
        viewLayout: action.initialViewLayout ?? "single",
        scrollOffset: { x: 0, y: 0 },
        error: null,
        editMode: false,
        isDirty: false,
        canUndo: false,
        canRedo: false,
        pageVersions: {},
      };
      return {
        tabs: [...state.tabs, nextTab],
        activeDocId: nextTab.docId,
      };
    }

    case "select": {
      if (!state.tabs.some((tab) => tab.docId === action.docId)) {
        return state;
      }
      return { ...state, activeDocId: action.docId };
    }

    case "close": {
      const index = state.tabs.findIndex((tab) => tab.docId === action.docId);
      if (index === -1) return state;
      const tabs = state.tabs.filter((tab) => tab.docId !== action.docId);
      if (tabs.length === 0) {
        return { tabs: [], activeDocId: null };
      }
      let activeDocId = state.activeDocId;
      if (activeDocId === action.docId) {
        const nextIndex = Math.min(index, tabs.length - 1);
        activeDocId = tabs[nextIndex].docId;
      }
      return { tabs, activeDocId };
    }

    case "cycle": {
      if (state.tabs.length <= 1) return state;
      const currentIdx = Math.max(
        0,
        state.tabs.findIndex((tab) => tab.docId === state.activeDocId),
      );
      const nextIdx = (currentIdx + action.delta + state.tabs.length) % state.tabs.length;
      return { ...state, activeDocId: state.tabs[nextIdx].docId };
    }

    case "setPage":
      return updateTab(state, action.docId, (tab) => {
        const maxPage = Math.max(0, tab.pages.length - 1);
        const clamped = Math.min(maxPage, Math.max(0, action.page));
        return clamped === tab.currentPage ? tab : { ...tab, currentPage: clamped };
      });

    case "setZoom":
      return updateTab(state, action.docId, (tab) =>
        tab.zoom === action.zoom && tab.fitMode === action.fitMode
          ? tab
          : { ...tab, zoom: action.zoom, fitMode: action.fitMode },
      );

    case "setViewMode":
      return updateTab(state, action.docId, (tab) =>
        tab.viewMode === action.viewMode ? tab : { ...tab, viewMode: action.viewMode },
      );

    case "setViewLayout":
      return updateTab(state, action.docId, (tab) =>
        tab.viewLayout === action.viewLayout ? tab : { ...tab, viewLayout: action.viewLayout },
      );

    case "setPages":
      return updateTab(state, action.docId, (tab) => {
        const nextVersions: Record<number, number> = {};
        for (let i = 0; i < action.pages.length; i += 1) {
          nextVersions[i] = (tab.pageVersions[i] ?? 0) + 1;
        }
        const maxPage = Math.max(0, action.pages.length - 1);
        const targetPage = Math.min(maxPage, Math.max(0, action.currentPage ?? tab.currentPage));
        return {
          ...tab,
          pages: action.pages,
          currentPage: targetPage,
          isDirty: true,
          canUndo: false,
          canRedo: false,
          error: null,
          pageVersions: nextVersions,
        };
      });

    case "setPageRotated":
      return updateTab(state, action.docId, (tab) => {
        const nextVersion = (tab.pageVersions[action.pageIndex] ?? 0) + 1;
        return {
          ...tab,
          pages: action.pages,
          isDirty: true,
          canUndo: false,
          canRedo: false,
          error: null,
          pageVersions: {
            ...tab.pageVersions,
            [action.pageIndex]: nextVersion,
          },
        };
      });

    case "setScroll":
      return updateTab(state, action.docId, (tab) =>
        tab.scrollOffset.x === action.scrollOffset.x && tab.scrollOffset.y === action.scrollOffset.y
          ? tab
          : { ...tab, scrollOffset: action.scrollOffset },
      );

    case "setError":
      return updateTab(state, action.docId, (tab) =>
        tab.error === action.error ? tab : { ...tab, error: action.error },
      );

    case "setEditMode":
      return updateTab(state, action.docId, (tab) =>
        tab.editMode === action.editMode ? tab : { ...tab, editMode: action.editMode },
      );

    case "applyEditResult":
      return updateTab(state, action.docId, (tab) => {
        const nextVersion = (tab.pageVersions[action.pageIndex] ?? 0) + 1;
        return {
          ...tab,
          isDirty: action.isDirty,
          canUndo: action.canUndo,
          canRedo: action.canRedo,
          error: null,
          pageVersions: {
            ...tab.pageVersions,
            [action.pageIndex]: nextVersion,
          },
        };
      });

    case "markSaved":
      return updateTab(state, action.docId, (tab) => ({
        ...tab,
        isDirty: false,
        path: action.path ?? tab.path,
        title: action.title ?? tab.title,
        error: null,
      }));
  }
}

function updateTab(
  state: TabsState,
  docId: number,
  updater: (tab: DocumentTab) => DocumentTab,
): TabsState {
  let changed = false;
  const tabs = state.tabs.map((tab) => {
    if (tab.docId !== docId) return tab;
    const next = updater(tab);
    if (next !== tab) changed = true;
    return next;
  });
  return changed ? { ...state, tabs } : state;
}
