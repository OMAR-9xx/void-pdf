import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { DocumentViewport, type JumpRequest, type ZoomRequest } from "./components/DocumentViewport";
import { DropOverlay } from "./components/DropOverlay";
import { EmptyState } from "./components/EmptyState";
import { ErrorBanner } from "./components/ErrorBanner";
import { FloatingControlPill } from "./components/FloatingControlPill";
import { AboutModal, ReportBugModal, ShortcutsModal } from "./components/HelpModals";
import { SelectionContextMenu } from "./components/SelectionContextMenu";
import { SettingsModal } from "./components/SettingsModal";
import { spanKeyFor } from "./components/TextEditOverlay";
import type { SelectionContextMenuRequest } from "./components/TextSelectionLayer";
import { ThumbnailSidebar } from "./components/ThumbnailSidebar";
import { UnifiedTopBar } from "./components/UnifiedTopBar";
import { UnsavedChangesDialog } from "./components/UnsavedChangesDialog";
import { useDebouncedValue } from "./hooks/useDebouncedValue";
import { useKeyboardShortcuts } from "./hooks/useKeyboardShortcuts";
import {
  closeDocumentCommand,
  editTextSpanCommand,
  extractPageTextCommand,
  isTauriRuntime,
  openDocumentCommand,
  pickPdfFilesCommand,
  pickSavePdfPathCommand,
  redoDocumentCommand,
  saveDocumentCommand,
  searchDocumentCommand,
  undoDocumentCommand,
  useFileDrop,
} from "./hooks/usePdfCommands";
import { useTheme } from "./hooks/useTheme";
import { createDemoDocument, isDemoMode } from "./state/demo";
import { pdfRectToOverlayStyle } from "./state/editOverlay";
import { copyTextToClipboard, isSpanEditable } from "./state/selection";
import { stepSearchIndex } from "./state/search";
import {
  readSettings,
  writeSettings,
  zoomPrefToInitial,
  type AppSettings,
} from "./state/settings";
import { initialTabsState, tabsReducer } from "./state/tabs";
import type {
  DocumentTab,
  EditResult,
  FitMode,
  PageTextMap,
  ScrollOffset,
  SearchMatch,
  TextSpan,
  TextSpanId,
  ViewMode,
} from "./state/types";
import { ZOOM_STEP } from "./state/zoom";

function isPdfPath(path: string): boolean {
  return path.trim().toLowerCase().endsWith(".pdf");
}

function fileNameFromPath(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function App() {
  const { theme, setTheme, cycleTheme } = useTheme();
  const [settings, setSettings] = useState<AppSettings>(readSettings);
  const [tabsState, dispatch] = useReducer(tabsReducer, initialTabsState, () => {
    if (!isDemoMode()) return initialTabsState;
    const init = zoomPrefToInitial(readSettings().defaultZoom);
    return tabsReducer(initialTabsState, {
      type: "open",
      doc: createDemoDocument(),
      initialZoom: init.zoom,
      initialFitMode: init.fitMode,
    });
  });
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    isDemoMode() ? readSettings().showThumbnailsOnOpen : false,
  );
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [dragHover, setDragHover] = useState(false);
  const [zoomRequest, setZoomRequest] = useState<ZoomRequest | null>(null);
  const [jumpRequest, setJumpRequest] = useState<JumpRequest | null>(null);

  const [pageTextByKey, setPageTextByKey] = useState<Record<string, PageTextMap>>({});
  const [activeSpanKey, setActiveSpanKey] = useState<string | null>(null);
  const [pendingCloseDocId, setPendingCloseDocId] = useState<number | null>(null);
  const [savingBeforeClose, setSavingBeforeClose] = useState(false);

  const [activeModal, setActiveModal] = useState<
    "settings" | "shortcuts" | "reportBug" | "about" | null
  >(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([]);
  const [searchActiveIndex, setSearchActiveIndex] = useState(0);
  const [searchFocusSeq, setSearchFocusSeq] = useState(0);
  const [contextMenu, setContextMenu] = useState<SelectionContextMenuRequest | null>(null);
  const debouncedSearchQuery = useDebouncedValue(searchQuery, 150);

  const reqSeqRef = useRef(0);
  // Keep live scroll offsets in a ref map so scrolling never re-renders top bar or HUD.
  const scrollMapRef = useRef<Map<number, ScrollOffset>>(new Map());
  // Tracks the version loaded (or currently in flight) for each `docId:pageIndex`.
  const textVersionRef = useRef<Map<string, number>>(new Map());
  const tabsRef = useRef(tabsState.tabs);
  tabsRef.current = tabsState.tabs;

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

  const pendingCloseTab = useMemo(() => {
    if (pendingCloseDocId === null) return null;
    return tabsState.tabs.find((tab) => tab.docId === pendingCloseDocId) ?? null;
  }, [pendingCloseDocId, tabsState.tabs]);

  useEffect(() => {
    setActiveSpanKey(null);
    setContextMenu(null);
  }, [tabsState.activeDocId]);

  useEffect(() => {
    if (!activeTab?.editMode) {
      setActiveSpanKey(null);
    } else {
      setContextMenu(null);
    }
  }, [activeTab?.editMode]);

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
        const init = zoomPrefToInitial(settings.defaultZoom);
        dispatch({
          type: "open",
          doc: info,
          initialZoom: init.zoom,
          initialFitMode: init.fitMode,
        });
        if (settings.showThumbnailsOnOpen) {
          setSidebarOpen(true);
        }
      } catch (err) {
        errors.push(formatError(err));
      }
    }
    setGlobalError(errors.length > 0 ? errors.join(" · ") : null);
  }, [settings]);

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
      setGlobalError(formatError(err));
    }
  }, [openPaths]);

  const finalizeCloseTab = useCallback((docId: number) => {
    scrollMapRef.current.delete(docId);
    const prefix = `${docId}:`;
    for (const key of Array.from(textVersionRef.current.keys())) {
      if (key.startsWith(prefix)) textVersionRef.current.delete(key);
    }
    setPageTextByKey((prev) => {
      let changed = false;
      const next: Record<string, PageTextMap> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(prefix)) changed = true;
        else next[k] = v;
      }
      return changed ? next : prev;
    });
    setPendingCloseDocId((curr) => (curr === docId ? null : curr));
    dispatch({ type: "close", docId });
    if (isTauriRuntime()) {
      void closeDocumentCommand(docId).catch(() => {
        // Best-effort cleanup on backend.
      });
    }
  }, []);

  const handleCloseTab = useCallback(
    (docId: number) => {
      const target = tabsRef.current.find((tab) => tab.docId === docId);
      if (target?.isDirty) {
        setPendingCloseDocId(docId);
        return;
      }
      finalizeCloseTab(docId);
    },
    [finalizeCloseTab],
  );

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

  const handleToggleEditMode = useCallback(() => {
    if (!activeTab) return;
    dispatch({ type: "setEditMode", docId: activeTab.docId, editMode: !activeTab.editMode });
  }, [activeTab]);

  const handleExitEditMode = useCallback(() => {
    if (!activeTab) return;
    setActiveSpanKey(null);
    dispatch({ type: "setEditMode", docId: activeTab.docId, editMode: false });
  }, [activeTab]);

  const applyEditResult = useCallback((docId: number, result: EditResult) => {
    const key = `${docId}:${result.page_index}`;
    const current = tabsRef.current.find((t) => t.docId === docId);
    const nextVersion = (current?.pageVersions[result.page_index] ?? 0) + 1;
    textVersionRef.current.set(key, nextVersion);
    setPageTextByKey((prev) => ({ ...prev, [key]: result.page_text }));
    dispatch({
      type: "applyEditResult",
      docId,
      pageIndex: result.page_index,
      isDirty: result.is_dirty,
      canUndo: result.can_undo,
      canRedo: result.can_redo,
    });
  }, []);

  const handleRequestTextMap = useCallback(
    (docId: number, pageIndex: number, version: number) => {
      const key = `${docId}:${pageIndex}`;
      if (textVersionRef.current.get(key) === version) return;
      textVersionRef.current.set(key, version);

      void extractPageTextCommand(docId, pageIndex)
        .then((map) => {
          if (textVersionRef.current.get(key) === version) {
            setPageTextByKey((prev) => ({ ...prev, [key]: map }));
          }
        })
        .catch((err) => {
          if (textVersionRef.current.get(key) === version) {
            textVersionRef.current.delete(key);
          }
          dispatch({ type: "setError", docId, error: formatError(err) });
        });
    },
    [],
  );

  const handleCommitSpan = useCallback(
    async (
      docId: number,
      pageIndex: number,
      spanId: TextSpanId,
      newText: string,
    ): Promise<boolean> => {
      try {
        const result = await editTextSpanCommand(docId, pageIndex, spanId, newText);
        applyEditResult(docId, result);
        return true;
      } catch (err) {
        dispatch({ type: "setError", docId, error: formatError(err) });
        return false;
      }
    },
    [applyEditResult],
  );

  const handleUndo = useCallback(async () => {
    if (!activeTab || !activeTab.canUndo) return;
    setActiveSpanKey(null);
    try {
      const result = await undoDocumentCommand(activeTab.docId);
      applyEditResult(activeTab.docId, result);
    } catch (err) {
      dispatch({ type: "setError", docId: activeTab.docId, error: formatError(err) });
    }
  }, [activeTab, applyEditResult]);

  const handleRedo = useCallback(async () => {
    if (!activeTab || !activeTab.canRedo) return;
    setActiveSpanKey(null);
    try {
      const result = await redoDocumentCommand(activeTab.docId);
      applyEditResult(activeTab.docId, result);
    } catch (err) {
      dispatch({ type: "setError", docId: activeTab.docId, error: formatError(err) });
    }
  }, [activeTab, applyEditResult]);

  const saveTab = useCallback(async (tab: DocumentTab, saveAs: boolean): Promise<boolean> => {
    try {
      let targetPath: string | null = null;
      if (saveAs || !tab.path) {
        const picked = await pickSavePdfPathCommand(tab.title);
        if (!picked) return false;
        targetPath = picked;
      }
      const saved = await saveDocumentCommand(tab.docId, targetPath);
      dispatch({
        type: "markSaved",
        docId: tab.docId,
        path: saved.path,
        title: saved.title || fileNameFromPath(saved.path),
      });
      return true;
    } catch (err) {
      dispatch({ type: "setError", docId: tab.docId, error: formatError(err) });
      return false;
    }
  }, []);

  const handleSave = useCallback(() => {
    if (!activeTab) return;
    void saveTab(activeTab, false);
  }, [activeTab, saveTab]);

  const handleSaveAs = useCallback(() => {
    if (!activeTab) return;
    void saveTab(activeTab, true);
  }, [activeTab, saveTab]);

  const handleConfirmSaveAndClose = useCallback(async () => {
    if (!pendingCloseTab) return;
    setSavingBeforeClose(true);
    const saved = await saveTab(pendingCloseTab, false);
    setSavingBeforeClose(false);
    if (saved) {
      finalizeCloseTab(pendingCloseTab.docId);
    }
  }, [pendingCloseTab, saveTab, finalizeCloseTab]);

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

  const handleChangeSettings = useCallback((next: AppSettings) => {
    setSettings(next);
    writeSettings(next);
  }, []);

  const handleFocusSearch = useCallback(() => {
    if (!activeTab) return;
    setSearchFocusSeq((prev) => prev + 1);
  }, [activeTab]);

  const handleChangeSearchQuery = useCallback((next: string) => {
    setSearchQuery(next);
    setSearchActiveIndex(0);
    if (!next.trim()) setSearchMatches([]);
  }, []);

  const handleToggleSearchCase = useCallback(() => {
    setSearchCaseSensitive((prev) => !prev);
    setSearchActiveIndex(0);
  }, []);

  const handleClearSearch = useCallback(() => {
    setSearchQuery("");
    setSearchMatches([]);
    setSearchActiveIndex(0);
  }, []);

  const handleContextMenuRequest = useCallback((request: SelectionContextMenuRequest) => {
    setContextMenu(request);
  }, []);

  const handleCloseContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  const handleCopySelection = useCallback((text: string) => {
    void copyTextToClipboard(text);
  }, []);

  const handleSearchSelection = useCallback(
    (text: string) => {
      const cleaned = text.trim();
      if (!activeTab || !cleaned) return;
      setSearchQuery(cleaned);
      setSearchActiveIndex(0);
      setSearchFocusSeq((prev) => prev + 1);
    },
    [activeTab],
  );

  const handleEditSpanFromMenu = useCallback(
    (span: TextSpan) => {
      if (!activeTab || !isSpanEditable(span)) return;
      window.getSelection()?.removeAllRanges();
      setActiveSpanKey(spanKeyFor(span.id));
      if (!activeTab.editMode) {
        dispatch({ type: "setEditMode", docId: activeTab.docId, editMode: true });
      }
    },
    [activeTab],
  );

  const handleToolAction = useCallback((action: "split" | "merge" | "rotate" | "deletePage") => {
    const labels: Record<typeof action, string> = {
      split: "Split / Extract Pages",
      merge: "Merge PDFs",
      rotate: "Rotate Current Page 90° CW",
      deletePage: "Delete Current Page",
    };
    setGlobalError(`${labels[action]} is not wired to the desktop backend yet.`);
  }, []);

  const jumpToSearchMatch = useCallback(
    (match: SearchMatch, doc: DocumentTab) => {
      const page = doc.pages[match.page_index];
      const firstRect = match.rects[0];
      const yRatio =
        page && firstRect
          ? Math.min(1, Math.max(0, pdfRectToOverlayStyle(firstRect, page).topPct / 100))
          : undefined;
      reqSeqRef.current += 1;
      setJumpRequest({
        seq: reqSeqRef.current,
        pageIndex: match.page_index,
        yRatio,
        smooth: true,
      });
    },
    [],
  );

  // Native PDFium search (debounced 150ms) across the active document.
  const activeDocId = activeTab?.docId ?? null;
  const activePageVersionsKey = activeTab ? JSON.stringify(activeTab.pageVersions) : "";
  useEffect(() => {
    if (activeDocId === null || !debouncedSearchQuery.trim()) {
      setSearchMatches([]);
      setSearchActiveIndex(0);
      return;
    }
    let cancelled = false;
    void searchDocumentCommand(activeDocId, debouncedSearchQuery, searchCaseSensitive)
      .then((matches) => {
        if (cancelled) return;
        setSearchMatches(matches);
        setSearchActiveIndex(0);
        const doc = tabsRef.current.find((t) => t.docId === activeDocId);
        if (doc && matches.length > 0) {
          jumpToSearchMatch(matches[0], doc);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          dispatch({ type: "setError", docId: activeDocId, error: formatError(err) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeDocId, debouncedSearchQuery, searchCaseSensitive, activePageVersionsKey, jumpToSearchMatch]);

  const handleStepSearchMatch = useCallback(
    (delta: 1 | -1) => {
      if (!activeTab || searchMatches.length === 0) return;
      const nextIndex = stepSearchIndex(searchActiveIndex, delta, searchMatches.length);
      setSearchActiveIndex(nextIndex);
      const target = searchMatches[nextIndex];
      if (target) jumpToSearchMatch(target, activeTab);
    },
    [activeTab, searchMatches, searchActiveIndex, jumpToSearchMatch],
  );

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
      editMode: activeTab?.editMode ?? false,
      hasActiveSpanEditor: activeSpanKey !== null,
      onOpen: () => void handleOpenFile(),
      onCloseTab: () => {
        if (activeTab) handleCloseTab(activeTab.docId);
      },
      onCycleTab: handleCycleTab,
      onToggleEditMode: handleToggleEditMode,
      onFind: handleFocusSearch,
      onSave: handleSave,
      onSaveAs: handleSaveAs,
      onUndo: () => void handleUndo(),
      onRedo: () => void handleRedo(),
      onEscapeEdit: handleExitEditMode,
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
      activeSpanKey,
      handleOpenFile,
      handleCloseTab,
      handleCycleTab,
      handleToggleEditMode,
      handleFocusSearch,
      handleSave,
      handleSaveAs,
      handleUndo,
      handleRedo,
      handleExitEditMode,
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
        editMode={activeTab?.editMode ?? false}
        canUndo={activeTab?.canUndo ?? false}
        canRedo={activeTab?.canRedo ?? false}
        searchQuery={searchQuery}
        searchCaseSensitive={searchCaseSensitive}
        searchMatchCount={searchMatches.length}
        searchActiveIndex={searchActiveIndex}
        searchFocusSeq={searchFocusSeq}
        onToggleSidebar={handleToggleSidebar}
        onSelectTab={handleSelectTab}
        onCloseTab={handleCloseTab}
        onOpenFile={() => void handleOpenFile()}
        onSave={handleSave}
        onSaveAs={handleSaveAs}
        onUndo={() => void handleUndo()}
        onRedo={() => void handleRedo()}
        onFind={handleFocusSearch}
        onToggleEditMode={handleToggleEditMode}
        onToolAction={handleToolAction}
        onOpenSettings={() => setActiveModal("settings")}
        onOpenShortcuts={() => setActiveModal("shortcuts")}
        onOpenReportBug={() => setActiveModal("reportBug")}
        onOpenAbout={() => setActiveModal("about")}
        onChangeSearchQuery={handleChangeSearchQuery}
        onToggleSearchCase={handleToggleSearchCase}
        onStepSearchMatch={handleStepSearchMatch}
        onClearSearch={handleClearSearch}
        onCycleTheme={cycleTheme}
      />

      <main className="relative flex min-h-0 flex-1 overflow-hidden">
        {activeTabWithScroll ? (
          <>
            <DocumentViewport
              tab={activeTabWithScroll}
              zoomRequest={zoomRequest}
              jumpRequest={jumpRequest}
              pageTextByKey={pageTextByKey}
              activeSpanKey={activeSpanKey}
              searchMatches={searchMatches}
              activeSearchMatchIndex={searchActiveIndex}
              onSyncPage={handleSyncPage}
              onSyncZoom={handleSyncZoom}
              onSyncScroll={handleSyncScroll}
              onRequestTextMap={handleRequestTextMap}
              onSelectSpan={setActiveSpanKey}
              onCommitSpan={handleCommitSpan}
              onContextMenuRequest={handleContextMenuRequest}
            />
            <ThumbnailSidebar
              open={sidebarOpen}
              docId={activeTabWithScroll.docId}
              pages={activeTabWithScroll.pages}
              pageVersions={activeTabWithScroll.pageVersions}
              currentPage={activeTabWithScroll.currentPage}
              onSelectPage={handleGoToPage}
            />
            <FloatingControlPill
              pageCount={activeTabWithScroll.pages.length}
              currentPage={activeTabWithScroll.currentPage}
              zoom={activeTabWithScroll.zoom}
              fitMode={activeTabWithScroll.fitMode}
              viewMode={activeTabWithScroll.viewMode}
              editMode={activeTabWithScroll.editMode}
              editingSpanActive={activeSpanKey !== null}
              isDirty={activeTabWithScroll.isDirty}
              canUndo={activeTabWithScroll.canUndo}
              canRedo={activeTabWithScroll.canRedo}
              onGoToPage={handleGoToPage}
              onZoomIn={handleZoomIn}
              onZoomOut={handleZoomOut}
              onSelectZoomPreset={handleSelectZoomPreset}
              onSelectFit={handleSelectFit}
              onSelectViewMode={handleSelectViewMode}
              onToggleEditMode={handleToggleEditMode}
              onUndo={() => void handleUndo()}
              onRedo={() => void handleRedo()}
              onSave={handleSave}
            />
          </>
        ) : (
          <EmptyState onOpen={() => void handleOpenFile()} />
        )}
      </main>

      <DropOverlay visible={dragHover} />
      {contextMenu && (
        <SelectionContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          selectedText={contextMenu.text}
          editableSpan={isSpanEditable(contextMenu.span) ? contextMenu.span : null}
          onCopy={handleCopySelection}
          onSearch={handleSearchSelection}
          onEditSpan={handleEditSpanFromMenu}
          onClose={handleCloseContextMenu}
        />
      )}
      {activeModal === "settings" && (
        <SettingsModal
          theme={theme}
          settings={settings}
          onChangeTheme={setTheme}
          onChangeSettings={handleChangeSettings}
          onClose={() => setActiveModal(null)}
        />
      )}
      {activeModal === "shortcuts" && <ShortcutsModal onClose={() => setActiveModal(null)} />}
      {activeModal === "reportBug" && (
        <ReportBugModal theme={theme} onClose={() => setActiveModal(null)} />
      )}
      {activeModal === "about" && <AboutModal onClose={() => setActiveModal(null)} />}
      {pendingCloseTab && (
        <UnsavedChangesDialog
          fileName={pendingCloseTab.title}
          saving={savingBeforeClose}
          onSave={() => void handleConfirmSaveAndClose()}
          onDiscard={() => finalizeCloseTab(pendingCloseTab.docId)}
          onCancel={() => setPendingCloseDocId(null)}
        />
      )}
      {errorMessage && <ErrorBanner message={errorMessage} onDismiss={handleDismissError} />}
    </div>
  );
}

export default App;
