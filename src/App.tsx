import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { DocumentViewport, type JumpRequest, type ZoomRequest } from "./components/DocumentViewport";
import { DropOverlay } from "./components/DropOverlay";
import { EmptyState } from "./components/EmptyState";
import { ErrorBanner } from "./components/ErrorBanner";
import { FloatingControlPill } from "./components/FloatingControlPill";
import { ThumbnailSidebar } from "./components/ThumbnailSidebar";
import { UnifiedTopBar } from "./components/UnifiedTopBar";
import { useKeyboardShortcuts } from "./hooks/useKeyboardShortcuts";
import {
  closeDocumentCommand,
  isTauriRuntime,
  openDocumentCommand,
  pickPdfFilesCommand,
  useFileDrop,
} from "./hooks/usePdfCommands";
import { useTheme } from "./hooks/useTheme";
import { createDemoDocument, isDemoMode } from "./state/demo";
import { initialTabsState, tabsReducer } from "./state/tabs";
import type { DocumentTab, FitMode, ScrollOffset, ViewMode } from "./state/types";
import { ZOOM_STEP } from "./state/zoom";

function isPdfPath(path: string): boolean {
  return path.trim().toLowerCase().endsWith(".pdf");
}

export function App() {
  const { theme, cycleTheme } = useTheme();
  const [tabsState, dispatch] = useReducer(tabsReducer, initialTabsState, () =>
    isDemoMode()
      ? tabsReducer(initialTabsState, { type: "open", doc: createDemoDocument() })
      : initialTabsState,
  );
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [dragHover, setDragHover] = useState(false);
  const [zoomRequest, setZoomRequest] = useState<ZoomRequest | null>(null);
  const [jumpRequest, setJumpRequest] = useState<JumpRequest | null>(null);

  const reqSeqRef = useRef(0);
  // Keep live scroll offsets in a ref map so scrolling never re-renders top bar or HUD.
  const scrollMapRef = useRef<Map<number, ScrollOffset>>(new Map());

  // Reveal the window only after the first styled frame paints (prevents white flash).
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const raf = window.requestAnimationFrame(() => {
      void getCurrentWindow()
        .show()
        .catch(() => {
          // Ignore if window is already shown or unavailable.
        });
    });
    return () => window.cancelAnimationFrame(raf);
  }, []);

  const activeTab: DocumentTab | null = useMemo(() => {
    if (tabsState.activeDocId === null) return null;
    return tabsState.tabs.find((tab) => tab.docId === tabsState.activeDocId) ?? null;
  }, [tabsState.tabs, tabsState.activeDocId]);

  const activeTabWithScroll = useMemo(() => {
    if (!activeTab) return null;
    const live = scrollMapRef.current.get(activeTab.docId);
    return live ? { ...activeTab, scrollOffset: live } : activeTab;
  }, [activeTab]);

  const openPaths = useCallback(async (paths: string[]) => {
    if (paths.length === 0) return;
    if (!isTauriRuntime()) {
      setGlobalError("Native file opening requires running inside the Tauri desktop app.");
      return;
    }

    const errors: string[] = [];
    for (const path of paths) {
      if (!isPdfPath(path)) {
        errors.push(`Not a PDF file: ${path}`);
        continue;
      }
      try {
        const info = await openDocumentCommand(path);
        dispatch({ type: "open", doc: info });
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    setGlobalError(errors.length > 0 ? errors.join(" · ") : null);
  }, []);

  const handleOpenFile = useCallback(async () => {
    if (!isTauriRuntime()) {
      setGlobalError("Open PDF uses the native Tauri dialog — launch with `npm run tauri dev`.");
      return;
    }
    try {
      const paths = await pickPdfFilesCommand();
      if (paths.length > 0) {
        await openPaths(paths);
      }
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : String(err));
    }
  }, [openPaths]);

  const handleCloseTab = useCallback((docId: number) => {
    scrollMapRef.current.delete(docId);
    dispatch({ type: "close", docId });
    if (isTauriRuntime()) {
      void closeDocumentCommand(docId).catch(() => {
        // Best-effort cleanup on backend.
      });
    }
  }, []);

  const handleSelectTab = useCallback((docId: number) => {
    dispatch({ type: "select", docId });
  }, []);

  const handleCycleTab = useCallback((delta: 1 | -1) => {
    dispatch({ type: "cycle", delta });
  }, []);

  const handleGoToPage = useCallback(
    (pageIndex: number) => {
      if (!activeTab) return;
      const clamped = Math.min(Math.max(0, activeTab.pages.length - 1), Math.max(0, pageIndex));
      reqSeqRef.current += 1;
      setJumpRequest({ seq: reqSeqRef.current, pageIndex: clamped });
    },
    [activeTab],
  );

  const issueZoom = useCallback((kind: ZoomRequest["kind"], value?: number) => {
    reqSeqRef.current += 1;
    setZoomRequest({ seq: reqSeqRef.current, kind, value });
  }, []);

  const handleZoomIn = useCallback(() => issueZoom("factor", ZOOM_STEP), [issueZoom]);
  const handleZoomOut = useCallback(() => issueZoom("factor", 1 / ZOOM_STEP), [issueZoom]);
  const handleSelectZoomPreset = useCallback(
    (preset: number) => issueZoom("preset", preset),
    [issueZoom],
  );
  const handleSelectFit = useCallback(
    (mode: "fitWidth" | "fitPage") => issueZoom(mode),
    [issueZoom],
  );
  const handleZoomReset = useCallback(() => issueZoom("preset", 1.0), [issueZoom]);

  const handleSelectViewMode = useCallback(
    (viewMode: ViewMode) => {
      if (!activeTab) return;
      dispatch({ type: "setViewMode", docId: activeTab.docId, viewMode });
    },
    [activeTab],
  );

  const handleSyncPage = useCallback((docId: number, page: number) => {
    dispatch({ type: "setPage", docId, page });
  }, []);

  const handleSyncZoom = useCallback((docId: number, zoom: number, fitMode: FitMode) => {
    dispatch({ type: "setZoom", docId, zoom, fitMode });
  }, []);

  const handleSyncScroll = useCallback((docId: number, offset: ScrollOffset) => {
    scrollMapRef.current.set(docId, offset);
  }, []);

  const handleToggleSidebar = useCallback(() => {
    setSidebarOpen((prev) => !prev);
  }, []);

  const handleDismissError = useCallback(() => {
    if (activeTab?.error) {
      dispatch({ type: "setError", docId: activeTab.docId, error: null });
    } else {
      setGlobalError(null);
    }
  }, [activeTab]);

  useFileDrop({
    onHoverChange: setDragHover,
    onDropPaths: openPaths,
  });

  const shortcutHandlers = useMemo(
    () => ({
      hasDoc: activeTab !== null,
      onOpen: () => void handleOpenFile(),
      onCloseTab: () => {
        if (activeTab) handleCloseTab(activeTab.docId);
      },
      onCycleTab: handleCycleTab,
      onZoomIn: handleZoomIn,
      onZoomOut: handleZoomOut,
      onZoomReset: handleZoomReset,
      onPrevPage: () => {
        if (activeTab && activeTab.currentPage > 0) {
          handleGoToPage(activeTab.currentPage - 1);
        }
      },
      onNextPage: () => {
        if (activeTab && activeTab.currentPage + 1 < activeTab.pages.length) {
          handleGoToPage(activeTab.currentPage + 1);
        }
      },
      onFirstPage: () => handleGoToPage(0),
      onLastPage: () => {
        if (activeTab) handleGoToPage(activeTab.pages.length - 1);
      },
      onCycleTheme: cycleTheme,
    }),
    [
      activeTab,
      handleOpenFile,
      handleCloseTab,
      handleCycleTab,
      handleZoomIn,
      handleZoomOut,
      handleZoomReset,
      handleGoToPage,
      cycleTheme,
    ],
  );
  useKeyboardShortcuts(shortcutHandlers);

  const errorMessage = activeTab?.error ?? globalError;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-canvas text-primary">
      <UnifiedTopBar
        tabs={tabsState.tabs}
        activeDocId={tabsState.activeDocId}
        sidebarOpen={sidebarOpen}
        theme={theme}
        onToggleSidebar={handleToggleSidebar}
        onSelectTab={handleSelectTab}
        onCloseTab={handleCloseTab}
        onOpenFile={() => void handleOpenFile()}
        onCycleTheme={cycleTheme}
      />

      <main className="relative flex min-h-0 flex-1 overflow-hidden">
        {activeTabWithScroll ? (
          <>
            <DocumentViewport
              tab={activeTabWithScroll}
              zoomRequest={zoomRequest}
              jumpRequest={jumpRequest}
              onSyncPage={handleSyncPage}
              onSyncZoom={handleSyncZoom}
              onSyncScroll={handleSyncScroll}
            />
            <ThumbnailSidebar
              open={sidebarOpen}
              docId={activeTabWithScroll.docId}
              pages={activeTabWithScroll.pages}
              currentPage={activeTabWithScroll.currentPage}
              onSelectPage={handleGoToPage}
            />
            <FloatingControlPill
              pageCount={activeTabWithScroll.pages.length}
              currentPage={activeTabWithScroll.currentPage}
              zoom={activeTabWithScroll.zoom}
              fitMode={activeTabWithScroll.fitMode}
              viewMode={activeTabWithScroll.viewMode}
              onGoToPage={handleGoToPage}
              onZoomIn={handleZoomIn}
              onZoomOut={handleZoomOut}
              onSelectZoomPreset={handleSelectZoomPreset}
              onSelectFit={handleSelectFit}
              onSelectViewMode={handleSelectViewMode}
            />
          </>
        ) : (
          <EmptyState onOpen={() => void handleOpenFile()} />
        )}
      </main>

      <DropOverlay visible={dragHover} />
      {errorMessage && <ErrorBanner message={errorMessage} onDismiss={handleDismissError} />}
    </div>
  );
}

export default App;
