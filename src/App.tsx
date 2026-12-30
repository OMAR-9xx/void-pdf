import { getCurrentWindow } from "@tauri-apps/api/window";
import { X } from "lucide-react";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { DocumentViewport, type JumpRequest, type ZoomRequest } from "./components/DocumentViewport";
import { DropOverlay } from "./components/DropOverlay";
import { EmptyState } from "./components/EmptyState";
import { ErrorBanner } from "./components/ErrorBanner";
import { FloatingControlPill } from "./components/FloatingControlPill";
import { AboutModal, ReportBugModal, ShortcutsModal } from "./components/HelpModals";
import { MergePdfModal } from "./components/MergePdfModal";
import { ScannedPageBanner } from "./components/ScannedPageBanner";
import { SelectionContextMenu } from "./components/SelectionContextMenu";
import { SplitPdfModal } from "./components/SplitPdfModal";
import { spanKeyFor, type PendingEditSelection } from "./components/TextEditOverlay";
import type { SelectionContextMenuRequest } from "./components/TextSelectionLayer";
import { ThumbnailSidebar } from "./components/ThumbnailSidebar";
import { UnifiedTopBar } from "./components/UnifiedTopBar";
import { UnsavedChangesDialog } from "./components/UnsavedChangesDialog";
import { WindowCloseDialog } from "./components/WindowCloseDialog";
import { useDebouncedValue } from "./hooks/useDebouncedValue";
import { useKeyboardShortcuts } from "./hooks/useKeyboardShortcuts";
import {
  addAnnotationCommand,
  addTextBoxCommand,
  cancelOcrCommand,
  closeDocumentCommand,
  coverAndReplaceTextCommand,
  deletePagesCommand,
  detectPageOcrStatusCommand,
  editTextSpanCommand,
  exportPagePngCommand,
  extractPageTextCommand,
  getOcrLanguagesCommand,
  getStartupPathsCommand,
  isTauriRuntime,
  listPageAnnotationsCommand,
  listenOcrProgress,
  mergeDocumentsCommand,
  openDocumentCommand,
  openWindowsOcrSettingsCommand,
  pickPdfFilesCommand,
  pickSavePdfPathCommand,
  pickSavePngPathCommand,
  redoDocumentCommand,
  removeAnnotationCommand,
  reorderPagesCommand,
  rotatePageCommand,
  runOcrOnPagesCommand,
  samplePageBgColorCommand,
  saveDocumentCommand,
  searchDocumentCommand,
  splitDocumentCommand,
  undoDocumentCommand,
  useFileDrop,
} from "./hooks/usePdfCommands";
import { useTheme } from "./hooks/useTheme";
import {
  DEFAULT_CUSTOM_COLOR_HEX,
  resolveEditColorRgb,
  type EditColorId,
  type EditTool,
  type FontFamilyId,
} from "./state/annotations";
import { createDemoDocument, isDemoMode } from "./state/demo";
import { displayNormalizedToPdf, pdfRectToOverlayStyle } from "./state/editOverlay";
import { buildOcrCoverStyle } from "./state/ocr";
import { copyTextToClipboard, isSpanEditable } from "./state/selection";
import { stepSearchIndex } from "./state/search";
import {
  getFileViewState,
  pickRestoredActiveIndex,
  pushRecentFile,
  readFileViewStates,
  readLastCustomColor,
  readRecentFiles,
  readSavedSession,
  readSettings,
  removeRecentFile,
  upsertFileViewState,
  writeLastCustomColor,
  writeFileViewStates,
  writeRecentFiles,
  writeSavedSession,
  writeSettings,
  zoomPrefToInitial,
  type AppSettings,
  type FileViewState,
} from "./state/settings";
import { initialTabsState, tabsReducer } from "./state/tabs";
import type {
  AnnotationKind,
  DocumentTab,
  EditResult,
  FitMode,
  OcrLanguage,
  OcrProgressPayload,
  PageAnnotation,
  PageTextMap,
  PdfRect,
  ScrollOffset,
  SearchMatch,
  TextSpan,
  TextSpanId,
  TextStyleOverride,
  ViewLayout,
  ViewMode,
} from "./state/types";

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

/**
 * Waits until every `.print-page` slot has mounted and its page image finished
 * loading, so `window.print()` never captures placeholder pages. Times out
 * gracefully and prints whatever is ready after `timeoutMs`.
 */
async function waitForPrintImages(pageCount: number, timeoutMs = 15000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const images = Array.from(document.querySelectorAll<HTMLImageElement>(".print-page img"));
    if (
      images.length >= pageCount &&
      images.every((img) => img.complete && img.naturalWidth > 0)
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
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
  const [pageAnnotationsByKey, setPageAnnotationsByKey] = useState<
    Record<string, PageAnnotation[]>
  >({});
  const [activeSpanKey, setActiveSpanKey] = useState<string | null>(null);
  const [pendingEditSelection, setPendingEditSelection] = useState<PendingEditSelection | null>(null);
  const [pendingRotationByKey, setPendingRotationByKey] = useState<Record<string, number>>({});
  const [ocrLanguages, setOcrLanguages] = useState<OcrLanguage[] | null>(null);
  const [ocrLanguage, setOcrLanguage] = useState("");
  const [ocrProgress, setOcrProgress] = useState<OcrProgressPayload | null>(null);
  const [dismissedScanTabs, setDismissedScanTabs] = useState<Record<number, boolean>>({});
  const [ocrNotice, setOcrNotice] = useState<string | null>(null);
  const [pendingCloseDocId, setPendingCloseDocId] = useState<number | null>(null);
  const [savingBeforeClose, setSavingBeforeClose] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [windowClosePrompt, setWindowClosePrompt] = useState(false);

  const [activeModal, setActiveModal] = useState<
    "shortcuts" | "reportBug" | "about" | "split" | "merge" | null
  >(null);
  const [recentFiles, setRecentFiles] = useState<string[]>(readRecentFiles);
  const [filePositions, setFilePositions] = useState<Record<string, FileViewState>>(readFileViewStates);
  const [editTool, setEditTool] = useState<EditTool>("text");
  const [editColorId, setEditColorId] = useState<EditColorId>("yellow");
  const [customColorHex, setCustomColorHex] = useState<string>(
    () => readLastCustomColor() ?? DEFAULT_CUSTOM_COLOR_HEX,
  );
  const [editFontFamily, setEditFontFamily] = useState<FontFamilyId>("Helvetica");
  const [editFontSize, setEditFontSize] = useState<number>(14);
  const [editBold, setEditBold] = useState(false);
  const [editItalic, setEditItalic] = useState(false);
  const [searchByDoc, setSearchByDoc] = useState<
    Record<number, { query: string; caseSensitive: boolean; activeIndex: number }>
  >({});
  const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([]);
  const [searchFocusSeq, setSearchFocusSeq] = useState(0);
  const [contextMenu, setContextMenu] = useState<SelectionContextMenuRequest | null>(null);
  const activeSearch = (tabsState.activeDocId !== null ? searchByDoc[tabsState.activeDocId] : undefined) ?? {
    query: "",
    caseSensitive: false,
    activeIndex: 0,
  };
  const searchQuery = activeSearch.query;
  const searchCaseSensitive = activeSearch.caseSensitive;
  const searchActiveIndex = activeSearch.activeIndex;
  const debouncedSearchQuery = useDebouncedValue(searchQuery, 150);
  const updateActiveSearch = useCallback(
    (patch: Partial<{ query: string; caseSensitive: boolean; activeIndex: number }>) => {
      const id = tabsState.activeDocId;
      if (id === null) return;
      setSearchByDoc((prev) => {
        const curr = prev[id] ?? { query: "", caseSensitive: false, activeIndex: 0 };
        return { ...prev, [id]: { ...curr, ...patch } };
      });
    },
    [tabsState.activeDocId],
  );
  const sessionRestoredRef = useRef(false);
  const positionTimerRef = useRef<number | null>(null);
  const filePositionsRef = useRef(filePositions);
  filePositionsRef.current = filePositions;

  const reqSeqRef = useRef(0);
  // Set right before a programmatic window close so the dirty-tab guard lets it through.
  const forceCloseRef = useRef(false);
  const windowClosePromptRef = useRef(false);
  // Keep live scroll offsets in a ref map so scrolling never re-renders top bar or HUD.
  const scrollMapRef = useRef<Map<number, ScrollOffset>>(new Map());
  // Tracks the version loaded (or currently in flight) for each `docId:pageIndex`.
  const textVersionRef = useRef<Map<string, number>>(new Map());
  const annotationsVersionRef = useRef<Map<string, number>>(new Map());
  const rotationTimersRef = useRef<Map<string, number>>(new Map());
  const rotationPendingDeltaRef = useRef<Map<string, number>>(new Map());
  const rotationExpectedVersionRef = useRef<Map<string, number>>(new Map());
  const savingDocIdsRef = useRef<Set<number>>(new Set());
  const tabsRef = useRef(tabsState.tabs);
  tabsRef.current = tabsState.tabs;
  // Mirror of tabsState.activeDocId so zoom-hot-path callbacks can read the
  // active doc without depending on `activeTab` (which changes identity on
  // every zoom frame and would re-render memoized children each frame).
  const activeDocIdRef = useRef<number | null>(tabsState.activeDocId);
  activeDocIdRef.current = tabsState.activeDocId;
  const getActiveTabRef = useCallback(
    () => tabsRef.current.find((tab) => tab.docId === activeDocIdRef.current) ?? null,
    [],
  );

  const refreshOcrLanguages = useCallback(() => {
    if (!isTauriRuntime() && !isDemoMode()) {
      setOcrLanguages([]);
      return;
    }
    void getOcrLanguagesCommand()
      .then((languages) => {
        setOcrLanguages(languages);
        setOcrLanguage((prev) =>
          languages.some((language) => language.tag === prev) ? prev : (languages[0]?.tag ?? ""),
        );
      })
      .catch(() => setOcrLanguages([]));
  }, []);

  useEffect(() => {
    refreshOcrLanguages();
  }, [refreshOcrLanguages]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenOcrProgress((payload) => {
      if (!disposed) setOcrProgress(payload);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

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

  // Guard window close: prompt when any tab still has unsaved edits.
  useEffect(() => {
    if (!isTauriRuntime() || isDemoMode()) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void getCurrentWindow()
      .onCloseRequested((event) => {
        if (forceCloseRef.current) return;
        if (!tabsRef.current.some((tab) => tab.isDirty)) return;
        // Second close attempt while the prompt is open exits cleanly instead of re-prompting.
        if (windowClosePromptRef.current) {
          forceCloseRef.current = true;
          return;
        }
        event.preventDefault();
        windowClosePromptRef.current = true;
        setWindowClosePrompt(true);
      })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Window close events are unavailable in some embedded contexts.
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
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
    setPendingEditSelection(null);
    setSearchMatches([]);
  }, [tabsState.activeDocId]);

  useEffect(() => {
    setPendingEditSelection((prev) =>
      prev && activeTab && (prev.docId !== activeTab.docId || prev.pageIndex !== activeTab.currentPage)
        ? null
        : prev,
    );
  }, [activeTab?.docId, activeTab?.currentPage]);

  useEffect(() => {
    if (!activeTab?.editMode) {
      setActiveSpanKey(null);
    } else {
      setContextMenu(null);
    }
  }, [activeTab?.editMode]);

  const openPaths = useCallback(
    async (
      paths: string[],
      restoreActive?: { path: string; index: number },
    ): Promise<number> => {
      if (paths.length === 0) return 0;
      if (!isTauriRuntime() && !isDemoMode()) {
        setGlobalError("Native file opening requires running inside the Tauri desktop app.");
        return 0;
      }

      const errors: string[] = [];
      const opened: { docId: number; path: string }[] = [];
      for (const path of paths) {
        if (!isPdfPath(path)) {
          errors.push(`Not a PDF file: ${path}`);
          continue;
        }
        try {
          const info = await openDocumentCommand(path);
          const saved = getFileViewState(filePositionsRef.current, info.path);
          const init = saved
            ? { fitMode: saved.zoomMode, zoom: saved.zoomPercent }
            : zoomPrefToInitial(settings.defaultZoom);
          dispatch({
            type: "open",
            doc: info,
            initialZoom: init.zoom,
            initialFitMode: init.fitMode,
            initialPage: saved?.pageIndex ?? 0,
          });
          opened.push({ docId: info.docId, path: info.path });
          setRecentFiles((prev) => {
            const next = pushRecentFile(prev, info.path);
            writeRecentFiles(next);
            return next;
          });
          if (settings.showThumbnailsOnOpen) {
            setSidebarOpen(true);
          }
        } catch (err) {
          errors.push(formatError(err));
        }
      }
      if (restoreActive && opened.length > 0) {
        const activeIndex = pickRestoredActiveIndex(
          opened.map((item) => item.path),
          restoreActive.path,
          restoreActive.index,
        );
        const target = activeIndex >= 0 ? opened[activeIndex] : undefined;
        if (target) {
          dispatch({ type: "select", docId: target.docId });
        }
      }
      setGlobalError(errors.length > 0 ? errors.join(" · ") : null);
      return opened.length;
    },
    [settings],
  );

  // Open startup `.pdf` CLI args (Explorer double-click) or restore previous session tabs once.
  useEffect(() => {
    if (sessionRestoredRef.current || !isTauriRuntime() || isDemoMode()) return;
    sessionRestoredRef.current = true;
    void getStartupPathsCommand()
      .then((startupPaths) => {
        if (startupPaths.length > 0) {
          return openPaths(startupPaths);
        }
        if (!settings.restoreSession) return 0;
        const session = readSavedSession();
        if (session.paths.length === 0) return 0;
        const activeIndex = Math.min(
          Math.max(0, session.activeIndex),
          session.paths.length - 1,
        );
        return openPaths(session.paths, {
          path: session.paths[activeIndex],
          index: activeIndex,
        });
      })
      .catch((err) => {
        setGlobalError(formatError(err));
      });
  }, [settings.restoreSession, openPaths]);

  // Persist open session tabs when restoreSession is enabled.
  useEffect(() => {
    if (!settings.restoreSession || isDemoMode()) return;
    const activeIdx = Math.max(
      0,
      tabsState.tabs.findIndex((t) => t.docId === tabsState.activeDocId),
    );
    writeSavedSession(
      tabsState.tabs.map((t) => t.path),
      activeIdx,
    );
  }, [settings.restoreSession, tabsState.tabs, tabsState.activeDocId]);

  const handleOpenFile = useCallback(async () => {
    if (!isTauriRuntime() && !isDemoMode()) {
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
    setSearchByDoc((prev) => {
      if (!(docId in prev)) return prev;
      const next = { ...prev };
      delete next[docId];
      return next;
    });
    const prefix = `${docId}:`;
    for (const key of Array.from(textVersionRef.current.keys())) {
      if (key.startsWith(prefix)) textVersionRef.current.delete(key);
    }
    for (const key of Array.from(annotationsVersionRef.current.keys())) {
      if (key.startsWith(prefix)) annotationsVersionRef.current.delete(key);
    }
    for (const [key, timer] of Array.from(rotationTimersRef.current.entries())) {
      if (key.startsWith(prefix)) {
        window.clearTimeout(timer);
        rotationTimersRef.current.delete(key);
      }
    }
    for (const key of Array.from(rotationPendingDeltaRef.current.keys())) {
      if (key.startsWith(prefix)) rotationPendingDeltaRef.current.delete(key);
    }
    for (const key of Array.from(rotationExpectedVersionRef.current.keys())) {
      if (key.startsWith(prefix)) rotationExpectedVersionRef.current.delete(key);
    }
    setPendingRotationByKey((prev) => {
      let changed = false;
      const next: Record<string, number> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(prefix)) changed = true;
        else next[k] = v;
      }
      return changed ? next : prev;
    });
    savingDocIdsRef.current.delete(docId);
    setPageTextByKey((prev) => {
      let changed = false;
      const next: Record<string, PageTextMap> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(prefix)) changed = true;
        else next[k] = v;
      }
      return changed ? next : prev;
    });
    setPageAnnotationsByKey((prev) => {
      let changed = false;
      const next: Record<string, PageAnnotation[]> = {};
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
      const tab = getActiveTabRef();
      if (!tab) return;
      const clamped = Math.min(Math.max(0, tab.pages.length - 1), Math.max(0, pageIndex));
      reqSeqRef.current += 1;
      setJumpRequest({ seq: reqSeqRef.current, pageIndex: clamped });
    },
    [getActiveTabRef],
  );

  const issueZoom = useCallback((kind: ZoomRequest["kind"], value?: number) => {
    reqSeqRef.current += 1;
    setZoomRequest({ seq: reqSeqRef.current, kind, value });
  }, []);

  const handleZoomIn = useCallback(() => issueZoom("step", 1), [issueZoom]);
  const handleZoomOut = useCallback(() => issueZoom("step", -1), [issueZoom]);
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
      const docId = activeDocIdRef.current;
      if (docId === null) return;
      dispatch({ type: "setViewMode", docId, viewMode });
    },
    [],
  );

  const handleToggleEditMode = useCallback(() => {
    const tab = getActiveTabRef();
    if (!tab) return;
    if (!tab.editMode) {
      // Capture any active Reading Mode selection before switching to Edit Mode.
      const sel = typeof window !== "undefined" ? window.getSelection() : null;
      const selectedText = sel?.toString().trim() ?? "";
      if (sel && sel.rangeCount > 0 && selectedText.length > 0) {
        const range = sel.getRangeAt(0);
        const anchorEl =
          range.commonAncestorContainer instanceof Element
            ? range.commonAncestorContainer
            : range.commonAncestorContainer.parentElement;
        const layerEl = anchorEl?.closest('[data-testid^="text-selection-layer-"]') as HTMLElement | null;
        if (layerEl) {
          const testId = layerEl.getAttribute("data-testid") ?? "";
          const pageIndex = Number.parseInt(testId.replace("text-selection-layer-", ""), 10);
          const page = Number.isFinite(pageIndex) ? tab.pages[pageIndex] : undefined;
          if (page) {
            const layerRect = layerEl.getBoundingClientRect();
            const selRect = range.getBoundingClientRect();
            let rect: PdfRect | null = null;
            if (layerRect.width > 1 && layerRect.height > 1 && selRect.width > 0 && selRect.height > 0) {
              const u1 = Math.min(1, Math.max(0, (selRect.left - layerRect.left) / layerRect.width));
              const u2 = Math.min(1, Math.max(0, (selRect.right - layerRect.left) / layerRect.width));
              const v1 = Math.min(1, Math.max(0, (selRect.top - layerRect.top) / layerRect.height));
              const v2 = Math.min(1, Math.max(0, (selRect.bottom - layerRect.top) / layerRect.height));
              const tl = displayNormalizedToPdf(u1, v1, page);
              const tr = displayNormalizedToPdf(u2, v1, page);
              const bl = displayNormalizedToPdf(u1, v2, page);
              const br = displayNormalizedToPdf(u2, v2, page);
              rect = {
                left: Math.min(tl.x, tr.x, bl.x, br.x),
                right: Math.max(tl.x, tr.x, bl.x, br.x),
                top: Math.max(tl.y, tr.y, bl.y, br.y),
                bottom: Math.min(tl.y, tr.y, bl.y, br.y),
              };
            }
            setPendingEditSelection({
              docId: tab.docId,
              pageIndex,
              selectedText,
              rect,
            });
            setEditTool("text");
            sel.removeAllRanges();
          }
        }
      }
    } else {
      setPendingEditSelection(null);
    }
    dispatch({ type: "setEditMode", docId: tab.docId, editMode: !tab.editMode });
  }, [getActiveTabRef]);

  const handleExitEditMode = useCallback(() => {
    const docId = activeDocIdRef.current;
    if (docId === null) return;
    setActiveSpanKey(null);
    dispatch({ type: "setEditMode", docId, editMode: false });
  }, []);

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

  const handleToggleEditBold = useCallback(() => {
    setEditBold((value) => !value);
  }, []);

  const handleToggleEditItalic = useCallback(() => {
    setEditItalic((value) => !value);
  }, []);

  const handleRequestTextMap = useCallback(
    (docId: number, pageIndex: number, version: number) => {
      const key = `${docId}:${pageIndex}`;
      if (textVersionRef.current.get(key) === version) return;
      textVersionRef.current.set(key, version);
      let cancelled = false;
      let settled = false;

      void extractPageTextCommand(docId, pageIndex)
        .then((map) => {
          settled = true;
          if (!cancelled && textVersionRef.current.get(key) === version) {
            setPageTextByKey((prev) => ({ ...prev, [key]: map }));
          }
        })
        .catch((err) => {
          if (cancelled) return;
          if (textVersionRef.current.get(key) === version) {
            textVersionRef.current.delete(key);
          }
          dispatch({ type: "setError", docId, error: formatError(err) });
        });
      return () => {
        cancelled = true;
        // Keep resolved entries cached so toggling Edit Mode reuses spans without a redundant IPC call.
        if (!settled && textVersionRef.current.get(key) === version) {
          textVersionRef.current.delete(key);
        }
      };
    },
    [],
  );

  const handleRequestPageAnnotations = useCallback(
    (docId: number, pageIndex: number, version: number) => {
      const key = `${docId}:${pageIndex}`;
      if (annotationsVersionRef.current.get(key) === version) return;
      annotationsVersionRef.current.set(key, version);
      let cancelled = false;
      let settled = false;

      void listPageAnnotationsCommand(docId, pageIndex)
        .then((annotations) => {
          settled = true;
          if (!cancelled && annotationsVersionRef.current.get(key) === version) {
            setPageAnnotationsByKey((prev) => ({ ...prev, [key]: annotations }));
          }
        })
        .catch((err) => {
          if (cancelled) return;
          if (annotationsVersionRef.current.get(key) === version) {
            annotationsVersionRef.current.delete(key);
          }
          dispatch({ type: "setError", docId, error: formatError(err) });
        });
      return () => {
        cancelled = true;
        if (!settled && annotationsVersionRef.current.get(key) === version) {
          annotationsVersionRef.current.delete(key);
        }
      };
    },
    [],
  );

  const handleRemoveAnnotation = useCallback(
    async (docId: number, pageIndex: number, annotation: PageAnnotation) => {
      try {
        const result = await removeAnnotationCommand(docId, pageIndex, annotation.annot_id);
        applyEditResult(docId, result);
      } catch (err) {
        dispatch({ type: "setError", docId, error: formatError(err) });
      }
    },
    [applyEditResult],
  );

  const handleRemoveAnnotationFromMenu = useCallback(
    (annotation: PageAnnotation) => {
      if (!activeTab || !contextMenu) return;
      void handleRemoveAnnotation(activeTab.docId, contextMenu.pageIndex, annotation);
    },
    [activeTab, contextMenu, handleRemoveAnnotation],
  );

  const handleRemoveAnnotationFromViewport = useCallback(
    (docId: number, pageIndex: number, annotation: PageAnnotation) => {
      void handleRemoveAnnotation(docId, pageIndex, annotation);
    },
    [handleRemoveAnnotation],
  );

  const handleCommitSpan = useCallback(
    async (
      docId: number,
      pageIndex: number,
      spanId: TextSpanId,
      newText: string,
      style?: TextStyleOverride | null,
    ): Promise<boolean> => {
      try {
        const result = await editTextSpanCommand(docId, pageIndex, spanId, newText, style);
        applyEditResult(docId, result);
        return true;
      } catch (err) {
        dispatch({ type: "setError", docId, error: formatError(err) });
        return false;
      }
    },
    [applyEditResult],
  );

  const handleAddTextBox = useCallback(
    async (
      docId: number,
      pageIndex: number,
      x: number,
      y: number,
      text: string,
      fontFamily: string,
      fontSize: number,
      colorRgb: [number, number, number],
      bold: boolean,
      italic: boolean,
    ): Promise<boolean> => {
      try {
        const result = await addTextBoxCommand(
          docId,
          pageIndex,
          x,
          y,
          text,
          fontFamily,
          fontSize,
          colorRgb,
          bold,
          italic,
        );
        applyEditResult(docId, result);
        return true;
      } catch (err) {
        dispatch({ type: "setError", docId, error: formatError(err) });
        return false;
      }
    },
    [applyEditResult],
  );

  const handleCommitOcrSpan = useCallback(
    async (
      docId: number,
      pageIndex: number,
      span: TextSpan,
      newText: string,
      style: TextStyleOverride | null,
      bgRgb: [number, number, number],
    ): Promise<boolean> => {
      try {
        const result = await coverAndReplaceTextCommand(
          docId,
          pageIndex,
          span.bbox,
          span.text,
          newText,
          buildOcrCoverStyle(span, style, bgRgb),
        );
        applyEditResult(docId, result);
        return true;
      } catch (err) {
        dispatch({ type: "setError", docId, error: formatError(err) });
        return false;
      }
    },
    [applyEditResult],
  );

  const handleSamplePageBgColor = useCallback(
    (docId: number, pageIndex: number, rect: PdfRect) =>
      samplePageBgColorCommand(docId, pageIndex, rect),
    [],
  );

  const runOcrForPages = useCallback(
    async (pageIndices: number[], languageTag: string) => {
      const tab = getActiveTabRef();
      if (!tab || ocrProgress || pageIndices.length === 0) return;
      const docId = tab.docId;
      setOcrProgress({
        docId,
        current: 0,
        total: pageIndices.length,
        pageIndex: pageIndices[0] ?? 0,
        wordsAdded: 0,
        skippedNonWinansi: 0,
      });
      let skipped = 0;
      try {
        const results = await runOcrOnPagesCommand(
          docId,
          pageIndices,
          languageTag || null,
          (payload) => setOcrProgress(payload),
        );
        let wordsAdded = 0;
        for (const result of results) {
          wordsAdded += result.layer.words_added;
          skipped += result.layer.skipped_non_winansi;
          applyEditResult(docId, result.edit);
        }
        if (skipped > 0) {
          setOcrNotice(
            `OCR added ${wordsAdded} word${wordsAdded === 1 ? "" : "s"} and skipped ${skipped} character${skipped === 1 ? "" : "s"} not available in the PDF text encoding.`,
          );
        }
      } catch (err) {
        dispatch({ type: "setError", docId, error: formatError(err) });
      } finally {
        setOcrProgress(null);
      }
    },
    [getActiveTabRef, ocrProgress, applyEditResult],
  );

  const handleRecognizeText = useCallback(() => {
    const tab = getActiveTabRef();
    if (!tab || ocrProgress) return;
    const docId = tab.docId;
    const pageIndex = tab.currentPage;
    void detectPageOcrStatusCommand(docId, pageIndex)
      .then((status) => {
        if (status.has_ocr_layer) {
          setOcrNotice("This page already has an OCR text layer.");
          return;
        }
        if (!status.is_likely_scanned) {
          setOcrNotice("This page does not look scanned — no OCR needed.");
          return;
        }
        void runOcrForPages([pageIndex], ocrLanguage);
      })
      .catch(() => {
        void runOcrForPages([pageIndex], ocrLanguage);
      });
  }, [getActiveTabRef, ocrProgress, ocrLanguage, runOcrForPages]);

  const handleCancelOcr = useCallback(() => {
    if (!ocrProgress) return;
    void cancelOcrCommand(ocrProgress.docId).catch(() => {});
  }, [ocrProgress]);

  const handleOpenOcrSettings = useCallback(() => {
    void openWindowsOcrSettingsCommand().catch((err) => {
      setGlobalError(formatError(err));
    });
  }, []);

  const handleDismissScannedBanner = useCallback(() => {
    const docId = activeDocIdRef.current;
    if (docId === null) return;
    setDismissedScanTabs((prev) => ({ ...prev, [docId]: true }));
  }, []);

  const handleQuickAnnotate = useCallback(
    (pageIndex: number, kind: AnnotationKind, rects: PdfRect[]) => {
      const docId = activeDocIdRef.current;
      if (docId === null || rects.length === 0) return;
      const colorRgb = resolveEditColorRgb(editColorId, customColorHex);
      void addAnnotationCommand(docId, pageIndex, kind, rects, colorRgb)
        .then((res) => applyEditResult(docId, res.edit))
        .catch((err) => {
          dispatch({ type: "setError", docId, error: formatError(err) });
        });
    },
    [editColorId, customColorHex, applyEditResult],
  );

  /** Stores a freshly picked custom color globally and remembers it across sessions. */
  const handlePickCustomColor = useCallback((hex: string) => {
    setCustomColorHex(hex);
    writeLastCustomColor(hex);
  }, []);

  const handleAnnotateFromMenu = useCallback(
    (kind: AnnotationKind, colorRgb: [number, number, number], span: TextSpan | null) => {
      if (!activeTab || !contextMenu) return;
      const rects = contextMenu.rects.length > 0 ? contextMenu.rects : span ? [span.bbox] : [];
      if (rects.length === 0) return;
      window.getSelection()?.removeAllRanges();
      void addAnnotationCommand(activeTab.docId, contextMenu.pageIndex, kind, rects, colorRgb)
        .then((res) => applyEditResult(activeTab.docId, res.edit))
        .catch((err) => {
          dispatch({ type: "setError", docId: activeTab.docId, error: formatError(err) });
        });
    },
    [activeTab, contextMenu, applyEditResult],
  );

  const invalidateDocTextCache = useCallback((docId: number) => {
    const prefix = `${docId}:`;
    for (const key of Array.from(textVersionRef.current.keys())) {
      if (key.startsWith(prefix)) textVersionRef.current.delete(key);
    }
    for (const key of Array.from(annotationsVersionRef.current.keys())) {
      if (key.startsWith(prefix)) annotationsVersionRef.current.delete(key);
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
    setPageAnnotationsByKey((prev) => {
      let changed = false;
      const next: Record<string, PageAnnotation[]> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(prefix)) changed = true;
        else next[k] = v;
      }
      return changed ? next : prev;
    });
  }, []);

  const invalidatePageCache = useCallback((docId: number, pageIndex: number) => {
    const key = `${docId}:${pageIndex}`;
    textVersionRef.current.delete(key);
    annotationsVersionRef.current.delete(key);
    setPageTextByKey((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setPageAnnotationsByKey((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const handlePageDecoded = useCallback((docId: number, pageIndex: number, version: number) => {
    const key = `${docId}:${pageIndex}`;
    const expected = rotationExpectedVersionRef.current.get(key);
    if (expected === undefined || version < expected) return;
    rotationExpectedVersionRef.current.delete(key);
    if (!rotationPendingDeltaRef.current.has(key)) {
      setPendingRotationByKey((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }, []);

  const handleConsumePendingEditSelection = useCallback(() => {
    setPendingEditSelection(null);
  }, []);

  const handleRotatePage = useCallback(
    (pageIndex: number) => {
      const docId = activeDocIdRef.current;
      if (docId === null) return;
      const key = `${docId}:${pageIndex}`;
      const nextDelta = ((rotationPendingDeltaRef.current.get(key) ?? 0) + 90) % 360;
      rotationPendingDeltaRef.current.set(key, nextDelta);

      // Immediate CSS preview while coalescing rapid clicks into one IPC call.
      setPendingRotationByKey((prev) => ({
        ...prev,
        [key]: (prev[key] ?? 0) + 90,
      }));

      const prevTimer = rotationTimersRef.current.get(key);
      if (prevTimer !== undefined) {
        window.clearTimeout(prevTimer);
      }
      const timer = window.setTimeout(() => {
        rotationTimersRef.current.delete(key);
        const totalDelta = rotationPendingDeltaRef.current.get(key) ?? 0;
        rotationPendingDeltaRef.current.delete(key);
        if (totalDelta === 0) {
          rotationExpectedVersionRef.current.delete(key);
          setPendingRotationByKey((prev) => {
            if (!(key in prev)) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
          return;
        }
        const currentTab = tabsRef.current.find((t) => t.docId === docId);
        const nextVersion = (currentTab?.pageVersions[pageIndex] ?? 0) + 1;
        rotationExpectedVersionRef.current.set(key, nextVersion);
        void rotatePageCommand(docId, pageIndex, totalDelta)
          .then((pages) => {
            invalidatePageCache(docId, pageIndex);
            setActiveSpanKey((curr) => (curr && curr.startsWith(`${pageIndex}:`) ? null : curr));
            setContextMenu((curr) => (curr && curr.pageIndex === pageIndex ? null : curr));
            dispatch({ type: "setPageRotated", docId, pageIndex, pages });
          })
          .catch((err) => {
            rotationExpectedVersionRef.current.delete(key);
            setPendingRotationByKey((prev) => {
              if (!(key in prev)) return prev;
              const next = { ...prev };
              delete next[key];
              return next;
            });
            dispatch({ type: "setError", docId, error: formatError(err) });
          });
      }, 180);
      rotationTimersRef.current.set(key, timer);
    },
    [invalidatePageCache],
  );

  const handleRotateActivePage = useCallback(() => {
    const tab = getActiveTabRef();
    if (!tab) return;
    handleRotatePage(tab.currentPage);
  }, [getActiveTabRef, handleRotatePage]);

  const handleDeletePage = useCallback(
    (pageIndex: number) => {
      const docId = activeDocIdRef.current;
      if (docId === null) return;
      void deletePagesCommand(docId, [pageIndex])
        .then((pages) => {
          invalidateDocTextCache(docId);
          setActiveSpanKey(null);
          setContextMenu(null);
          setPendingEditSelection(null);
          setSearchMatches([]);
          dispatch({
            type: "setPages",
            docId,
            pages,
            currentPage: Math.min(pageIndex, pages.length - 1),
          });
        })
        .catch((err) => {
          dispatch({ type: "setError", docId, error: formatError(err) });
        });
    },
    [invalidateDocTextCache],
  );

  const handleReorderPages = useCallback(
    (newOrder: number[]) => {
      const docId = activeDocIdRef.current;
      if (docId === null) return;
      void reorderPagesCommand(docId, newOrder)
        .then((pages) => {
          invalidateDocTextCache(docId);
          setActiveSpanKey(null);
          setContextMenu(null);
          setPendingEditSelection(null);
          setSearchMatches([]);
          dispatch({ type: "setPages", docId, pages });
        })
        .catch((err) => {
          dispatch({ type: "setError", docId, error: formatError(err) });
        });
    },
    [invalidateDocTextCache],
  );

  const handleConfirmSplit = useCallback(
    async (rangeSpec: string, openAfter: boolean): Promise<boolean> => {
      if (!activeTab) return false;
      try {
        const stem = activeTab.title.replace(/\.pdf$/i, "");
        const picked = await pickSavePdfPathCommand(`${stem}-extracted.pdf`);
        if (!picked) return false;
        const savedPath = await splitDocumentCommand(activeTab.docId, rangeSpec, picked);
        if (openAfter && isTauriRuntime()) {
          await openPaths([savedPath]);
        }
        return true;
      } catch (err) {
        dispatch({ type: "setError", docId: activeTab.docId, error: formatError(err) });
        return false;
      }
    },
    [activeTab, openPaths],
  );

  const handleConfirmMerge = useCallback(
    async (inputPaths: string[], openAfter: boolean): Promise<boolean> => {
      try {
        const picked = await pickSavePdfPathCommand("merged.pdf");
        if (!picked) return false;
        const savedPath = await mergeDocumentsCommand(inputPaths, picked);
        if (openAfter && isTauriRuntime()) {
          await openPaths([savedPath]);
        }
        return true;
      } catch (err) {
        setGlobalError(formatError(err));
        return false;
      }
    },
    [openPaths],
  );

  const handleExportPng = useCallback(async () => {
    const tab = getActiveTabRef();
    if (!tab) return;
    try {
      const stem = tab.title.replace(/\.pdf$/i, "");
      const picked = await pickSavePngPathCommand(`${stem}-page-${tab.currentPage + 1}.png`);
      if (!picked) return;
      await exportPagePngCommand(tab.docId, tab.currentPage, 2.5, picked);
    } catch (err) {
      dispatch({ type: "setError", docId: tab.docId, error: formatError(err) });
    }
  }, [getActiveTabRef]);

  const handlePrint = useCallback(async () => {
    const tab = getActiveTabRef();
    if (!tab || printing) return;
    // Mount and fully load every page before opening the print dialog, otherwise
    // virtualization/single-page view would print placeholders or one page only.
    setPrinting(true);
    try {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      await waitForPrintImages(tab.pages.length);
      window.print();
    } finally {
      setPrinting(false);
    }
  }, [getActiveTabRef, printing]);

  const handleOpenRecentFile = useCallback(
    (path: string) => {
      void openPaths([path]).then((count) => {
        if (count === 0 && isTauriRuntime()) {
          setRecentFiles((prev) => {
            const next = removeRecentFile(prev, path);
            writeRecentFiles(next);
            return next;
          });
        }
      });
    },
    [openPaths],
  );

  const handleClearRecentFiles = useCallback(() => {
    setRecentFiles([]);
    writeRecentFiles([]);
  }, []);

  const handleSelectViewLayout = useCallback(
    (viewLayout: ViewLayout) => {
      const docId = activeDocIdRef.current;
      if (docId === null) return;
      dispatch({ type: "setViewLayout", docId, viewLayout });
    },
    [],
  );

  const handleUndo = useCallback(async () => {
    const tab = getActiveTabRef();
    if (!tab || !tab.canUndo) return;
    setActiveSpanKey(null);
    try {
      const result = await undoDocumentCommand(tab.docId);
      applyEditResult(tab.docId, result);
    } catch (err) {
      dispatch({ type: "setError", docId: tab.docId, error: formatError(err) });
    }
  }, [getActiveTabRef, applyEditResult]);

  const handleRedo = useCallback(async () => {
    const tab = getActiveTabRef();
    if (!tab || !tab.canRedo) return;
    setActiveSpanKey(null);
    try {
      const result = await redoDocumentCommand(tab.docId);
      applyEditResult(tab.docId, result);
    } catch (err) {
      dispatch({ type: "setError", docId: tab.docId, error: formatError(err) });
    }
  }, [getActiveTabRef, applyEditResult]);

  const saveTab = useCallback(async (tab: DocumentTab, saveAs: boolean): Promise<boolean> => {
    if (savingDocIdsRef.current.has(tab.docId)) return false;
    savingDocIdsRef.current.add(tab.docId);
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
      setRecentFiles((prev) => {
        const next = pushRecentFile(prev, saved.path);
        writeRecentFiles(next);
        return next;
      });
      return true;
    } catch (err) {
      // Hint Save As when a plain save fails (locked file, permissions, etc.).
      const hint = saveAs ? "" : " Try “Save As…” to save to a new location.";
      dispatch({ type: "setError", docId: tab.docId, error: `${formatError(err)}${hint}` });
      return false;
    } finally {
      savingDocIdsRef.current.delete(tab.docId);
    }
  }, []);

  const handleSave = useCallback(() => {
    const tab = getActiveTabRef();
    if (!tab) return;
    void saveTab(tab, false);
  }, [getActiveTabRef, saveTab]);

  const dirtyTabs = useMemo(
    () => tabsState.tabs.filter((tab) => tab.isDirty),
    [tabsState.tabs],
  );

  const handleWindowCloseSaveAll = useCallback(async () => {
    setSavingBeforeClose(true);
    let allSaved = true;
    for (const tab of tabsRef.current.filter((t) => t.isDirty)) {
      const ok = await saveTab(tab, false);
      if (!ok) {
        allSaved = false;
        break;
      }
    }
    setSavingBeforeClose(false);
    if (allSaved) {
      forceCloseRef.current = true;
      windowClosePromptRef.current = false;
      setWindowClosePrompt(false);
      if (isTauriRuntime()) {
        await getCurrentWindow().close().catch(() => {});
      }
    }
  }, [saveTab]);

  const handleWindowCloseDiscard = useCallback(() => {
    forceCloseRef.current = true;
    windowClosePromptRef.current = false;
    setWindowClosePrompt(false);
    if (isTauriRuntime()) {
      void getCurrentWindow().close().catch(() => {});
    }
  }, []);

  const handleWindowCloseCancel = useCallback(() => {
    windowClosePromptRef.current = false;
    setWindowClosePrompt(false);
  }, []);

  const handleSaveAs = useCallback(() => {
    const tab = getActiveTabRef();
    if (!tab) return;
    void saveTab(tab, true);
  }, [getActiveTabRef, saveTab]);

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
    if (positionTimerRef.current !== null) {
      window.clearTimeout(positionTimerRef.current);
    }
    positionTimerRef.current = window.setTimeout(() => {
      positionTimerRef.current = null;
      const tab = tabsRef.current.find((t) => t.docId === docId);
      if (!tab || !tab.path || tab.path.startsWith("demo://")) return;
      const next = upsertFileViewState(filePositionsRef.current, tab.path, {
        pageIndex: tab.currentPage,
        scrollRatio: tab.pages.length > 1 ? tab.currentPage / (tab.pages.length - 1) : 0,
        zoomMode: tab.fitMode,
        zoomPercent: tab.zoom,
      });
      filePositionsRef.current = next;
      setFilePositions(next);
      writeFileViewStates(next);
    }, 300);
  }, []);

  const handleToggleSidebar = useCallback(() => {
    setSidebarOpen((prev) => !prev);
  }, []);

  const handleChangeSettings = useCallback((next: AppSettings) => {
    setSettings(next);
    writeSettings(next);
  }, []);

  const handleFocusSearch = useCallback(() => {
    if (activeDocIdRef.current === null) return;
    setSearchFocusSeq((prev) => prev + 1);
  }, []);

  const handleChangeSearchQuery = useCallback(
    (next: string) => {
      updateActiveSearch({ query: next, activeIndex: 0 });
      if (!next.trim()) setSearchMatches([]);
    },
    [updateActiveSearch],
  );

  const handleToggleSearchCase = useCallback(() => {
    updateActiveSearch({ caseSensitive: !searchCaseSensitive, activeIndex: 0 });
  }, [updateActiveSearch, searchCaseSensitive]);

  const handleClearSearch = useCallback(() => {
    updateActiveSearch({ query: "", activeIndex: 0 });
    setSearchMatches([]);
  }, [updateActiveSearch]);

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
      updateActiveSearch({ query: cleaned, activeIndex: 0 });
      setSearchFocusSeq((prev) => prev + 1);
    },
    [activeTab, updateActiveSearch],
  );

  const handleEditSpanFromMenu = useCallback(
    (span: TextSpan, selectedText?: string) => {
      if (!activeTab || !isSpanEditable(span)) return;
      const key = spanKeyFor(span.id);
      const needle = (selectedText ?? "").trim();
      setPendingEditSelection(
        needle
          ? {
              docId: activeTab.docId,
              pageIndex: span.page_index,
              selectedText: needle,
              rect: span.bbox,
              targetSpanKey: key,
            }
          : null,
      );
      setEditTool("text");
      window.getSelection()?.removeAllRanges();
      setActiveSpanKey(key);
      if (!activeTab.editMode) {
        dispatch({ type: "setEditMode", docId: activeTab.docId, editMode: true });
      }
    },
    [activeTab],
  );

  const handleToolAction = useCallback(
    (action: "split" | "merge" | "deletePage") => {
      if (action === "split") {
        if (activeDocIdRef.current !== null) setActiveModal("split");
      } else if (action === "merge") {
        setActiveModal("merge");
      } else if (action === "deletePage") {
        const tab = getActiveTabRef();
        if (tab) handleDeletePage(tab.currentPage);
      }
    },
    [getActiveTabRef, handleDeletePage],
  );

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
    if (debouncedSearchQuery !== searchQuery) return;
    if (activeDocId === null || !debouncedSearchQuery.trim()) {
      setSearchMatches([]);
      return;
    }
    let cancelled = false;
    void searchDocumentCommand(activeDocId, debouncedSearchQuery, searchCaseSensitive)
      .then((matches) => {
        if (cancelled) return;
        setSearchMatches(matches);
        setSearchByDoc((prev) => {
          const curr = prev[activeDocId] ?? { query: "", caseSensitive: false, activeIndex: 0 };
          const clamped = matches.length > 0 ? Math.min(curr.activeIndex, matches.length - 1) : 0;
          return clamped === curr.activeIndex
            ? prev
            : { ...prev, [activeDocId]: { ...curr, activeIndex: clamped } };
        });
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
  }, [activeDocId, searchQuery, debouncedSearchQuery, searchCaseSensitive, activePageVersionsKey, jumpToSearchMatch]);

  const handleStepSearchMatch = useCallback(
    (delta: 1 | -1) => {
      if (!activeTab || searchMatches.length === 0) return;
      const nextIndex = stepSearchIndex(searchActiveIndex, delta, searchMatches.length);
      updateActiveSearch({ activeIndex: nextIndex });
      const target = searchMatches[nextIndex];
      if (target) jumpToSearchMatch(target, activeTab);
    },
    [activeTab, searchMatches, searchActiveIndex, updateActiveSearch, jumpToSearchMatch],
  );

  const handleDismissError = useCallback(() => {
    const tab = getActiveTabRef();
    if (tab?.error) {
      dispatch({ type: "setError", docId: tab.docId, error: null });
    } else {
      setGlobalError(null);
    }
  }, [getActiveTabRef]);

  // Stable wrappers so memoized chrome (top bar, pill, banner) can skip
  // re-rendering on zoom/scroll frames where only tab.zoom changes.
  const handleOpenFileAction = useCallback(() => {
    void handleOpenFile();
  }, [handleOpenFile]);
  const handleExportPngAction = useCallback(() => {
    void handleExportPng();
  }, [handleExportPng]);
  const handleUndoAction = useCallback(() => {
    void handleUndo();
  }, [handleUndo]);
  const handleRedoAction = useCallback(() => {
    void handleRedo();
  }, [handleRedo]);
  const handleCloseTabAction = useCallback(() => {
    const docId = activeDocIdRef.current;
    if (docId !== null) handleCloseTab(docId);
  }, [handleCloseTab]);
  const handleOpenShortcutsModal = useCallback(() => setActiveModal("shortcuts"), []);
  const handleOpenReportBugModal = useCallback(() => setActiveModal("reportBug"), []);
  const handleOpenAboutModal = useCallback(() => setActiveModal("about"), []);
  const handleRunOcrThisPage = useCallback(() => {
    const tab = getActiveTabRef();
    if (tab) void runOcrForPages([tab.currentPage], ocrLanguage);
  }, [getActiveTabRef, runOcrForPages, ocrLanguage]);
  const handleRunOcrAllPages = useCallback(() => {
    const tab = getActiveTabRef();
    if (tab) {
      void runOcrForPages(
        Array.from({ length: tab.pages.length }, (_, index) => index),
        ocrLanguage,
      );
    }
  }, [getActiveTabRef, runOcrForPages, ocrLanguage]);
  const handlePrevPage = useCallback(() => {
    const tab = getActiveTabRef();
    if (tab && tab.currentPage > 0) handleGoToPage(tab.currentPage - 1);
  }, [getActiveTabRef, handleGoToPage]);
  const handleNextPage = useCallback(() => {
    const tab = getActiveTabRef();
    if (tab && tab.currentPage + 1 < tab.pages.length) handleGoToPage(tab.currentPage + 1);
  }, [getActiveTabRef, handleGoToPage]);
  const handleFirstPage = useCallback(() => handleGoToPage(0), [handleGoToPage]);
  const handleLastPage = useCallback(() => {
    const tab = getActiveTabRef();
    if (tab) handleGoToPage(tab.pages.length - 1);
  }, [getActiveTabRef, handleGoToPage]);

  // The tab strip only renders identity fields; keying the projection on a
  // signature keeps the array stable across zoom/scroll updates (which mint a
  // new tab object every frame) so UnifiedTopBar's memo can hold.
  const tabBarSignature = tabsState.tabs
    .map((tab) => `${tab.docId}\u0000${tab.path}\u0000${tab.title}\u0000${tab.isDirty ? 1 : 0}`)
    .join("\u0001");
  const tabBarTabs = useMemo(
    () =>
      tabsState.tabs.map((tab) => ({
        docId: tab.docId,
        path: tab.path,
        title: tab.title,
        isDirty: tab.isDirty,
      })),
    // tabBarSignature covers every field the top bar reads from tabs.
    [tabBarSignature],
  );

  useFileDrop({
    onHoverChange: setDragHover,
    onDropPaths: openPaths,
  });

  const shortcutHandlers = useMemo(
    () => ({
      hasDoc: activeTab !== null,
      editMode: activeTab?.editMode ?? false,
      hasActiveSpanEditor: activeSpanKey !== null,
      onOpen: handleOpenFileAction,
      onCloseTab: handleCloseTabAction,
      onCycleTab: handleCycleTab,
      onToggleEditMode: handleToggleEditMode,
      onFind: handleFocusSearch,
      onPrint: handlePrint,
      onSave: handleSave,
      onSaveAs: handleSaveAs,
      onUndo: handleUndoAction,
      onRedo: handleRedoAction,
      onEscapeEdit: handleExitEditMode,
      onZoomIn: handleZoomIn,
      onZoomOut: handleZoomOut,
      onZoomReset: handleZoomReset,
      onPrevPage: handlePrevPage,
      onNextPage: handleNextPage,
      onFirstPage: handleFirstPage,
      onLastPage: handleLastPage,
      onCycleTheme: cycleTheme,
    }),
    [
      activeTab,
      activeSpanKey,
      handleOpenFileAction,
      handleCloseTabAction,
      handleCycleTab,
      handleToggleEditMode,
      handleFocusSearch,
      handlePrint,
      handleSave,
      handleSaveAs,
      handleUndoAction,
      handleRedoAction,
      handleExitEditMode,
      handleZoomIn,
      handleZoomOut,
      handleZoomReset,
      handlePrevPage,
      handleNextPage,
      handleFirstPage,
      handleLastPage,
      cycleTheme,
    ],
  );
  useKeyboardShortcuts(shortcutHandlers);

  const errorMessage = activeTab?.error ?? globalError;

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-canvas text-primary">
      <UnifiedTopBar
        tabs={tabBarTabs}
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
        onOpenFile={handleOpenFileAction}
        recentFiles={recentFiles}
        onOpenRecentFile={handleOpenRecentFile}
        onClearRecentFiles={handleClearRecentFiles}
        onExportPng={handleExportPngAction}
        onPrint={handlePrint}
        onSave={handleSave}
        onSaveAs={handleSaveAs}
        onUndo={handleUndoAction}
        onRedo={handleRedoAction}
        onFind={handleFocusSearch}
        onToggleEditMode={handleToggleEditMode}
        onToolAction={handleToolAction}
        onRecognizeText={handleRecognizeText}
        settings={settings}
        onChangeTheme={setTheme}
        onChangeSettings={handleChangeSettings}
        onOpenShortcuts={handleOpenShortcutsModal}
        onOpenReportBug={handleOpenReportBugModal}
        onOpenAbout={handleOpenAboutModal}
        onChangeSearchQuery={handleChangeSearchQuery}
        onToggleSearchCase={handleToggleSearchCase}
        onStepSearchMatch={handleStepSearchMatch}
        onClearSearch={handleClearSearch}
        onCycleTheme={cycleTheme}
      />

      {activeTab && (
        <ScannedPageBanner
          docId={activeTab.docId}
          pageIndex={activeTab.currentPage}
          pageVersion={activeTab.pageVersions[activeTab.currentPage] ?? 0}
          dismissed={Boolean(dismissedScanTabs[activeTab.docId])}
          ocrProgress={ocrProgress}
          languages={ocrLanguages}
          selectedLanguage={ocrLanguage}
          onSelectLanguage={setOcrLanguage}
          onRunThisPage={handleRunOcrThisPage}
          onRunAllPages={handleRunOcrAllPages}
          onCancel={handleCancelOcr}
          onRefreshLanguages={refreshOcrLanguages}
          onOpenLanguageSettings={handleOpenOcrSettings}
          onDismiss={handleDismissScannedBanner}
        />
      )}

      <main className="relative flex min-h-0 flex-1 overflow-hidden">
        {activeTabWithScroll ? (
          <>
            <DocumentViewport
              tab={activeTabWithScroll}
              printMode={printing}
              zoomRequest={zoomRequest}
              jumpRequest={jumpRequest}
              pageTextByKey={pageTextByKey}
              pageAnnotationsByKey={pageAnnotationsByKey}
              activeSpanKey={activeSpanKey}
              editTool={editTool}
              editColorId={editColorId}
              customColorHex={customColorHex}
              editFontFamily={editFontFamily}
              editFontSize={editFontSize}
              editBold={editBold}
              editItalic={editItalic}
              onPickCustomColor={handlePickCustomColor}
              searchMatches={searchMatches}
              activeSearchMatchIndex={searchActiveIndex}
              pendingRotationByKey={pendingRotationByKey}
              pendingEditSelection={pendingEditSelection}
              onConsumePendingEditSelection={handleConsumePendingEditSelection}
              onPageDecoded={handlePageDecoded}
              onSyncPage={handleSyncPage}
              onSyncZoom={handleSyncZoom}
              onSyncScroll={handleSyncScroll}
              onRequestTextMap={handleRequestTextMap}
              onRequestPageAnnotations={handleRequestPageAnnotations}
              onSelectSpan={setActiveSpanKey}
              onCommitSpan={handleCommitSpan}
              onAddTextBox={handleAddTextBox}
              onCommitOcrSpan={handleCommitOcrSpan}
              onSamplePageBgColor={handleSamplePageBgColor}
              onChangeEditColor={setEditColorId}
              onChangeEditFontFamily={setEditFontFamily}
              onChangeEditFontSize={setEditFontSize}
              onToggleEditBold={handleToggleEditBold}
              onToggleEditItalic={handleToggleEditItalic}
              onQuickAnnotate={handleQuickAnnotate}
              onContextMenuRequest={handleContextMenuRequest}
              onRemoveAnnotation={handleRemoveAnnotationFromViewport}
            />
            <ThumbnailSidebar
              open={sidebarOpen}
              docId={activeTabWithScroll.docId}
              pages={activeTabWithScroll.pages}
              pageVersions={activeTabWithScroll.pageVersions}
              currentPage={activeTabWithScroll.currentPage}
              onSelectPage={handleGoToPage}
              onRotatePage={handleRotatePage}
              onDeletePage={handleDeletePage}
              onReorderPages={handleReorderPages}
            />
            <FloatingControlPill
              docId={activeTabWithScroll.docId}
              pageCount={activeTabWithScroll.pages.length}
              currentPage={activeTabWithScroll.currentPage}
              zoom={activeTabWithScroll.zoom}
              fitMode={activeTabWithScroll.fitMode}
              viewMode={activeTabWithScroll.viewMode}
              viewLayout={activeTabWithScroll.viewLayout}
              editMode={activeTabWithScroll.editMode}
              editTool={editTool}
              editColorId={editColorId}
              customColorHex={customColorHex}
              editFontFamily={editFontFamily}
              editFontSize={editFontSize}
              editBold={editBold}
              editItalic={editItalic}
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
              onSelectViewLayout={handleSelectViewLayout}
              onToggleEditMode={handleToggleEditMode}
              onChangeEditTool={setEditTool}
              onChangeEditColor={setEditColorId}
              onPickCustomColor={handlePickCustomColor}
              onChangeEditFontFamily={setEditFontFamily}
              onChangeEditFontSize={setEditFontSize}
              onToggleEditBold={handleToggleEditBold}
              onToggleEditItalic={handleToggleEditItalic}
              onRotatePage={handleRotateActivePage}
              onUndo={handleUndoAction}
              onRedo={handleRedoAction}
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
          annotation={contextMenu.annotation ?? null}
          onCopy={handleCopySelection}
          onSearch={handleSearchSelection}
          onAnnotate={handleAnnotateFromMenu}
          onEditSpan={handleEditSpanFromMenu}
          onRemoveAnnotation={handleRemoveAnnotationFromMenu}
          onClose={handleCloseContextMenu}
        />
      )}
      {activeModal === "split" && activeTab && (
        <SplitPdfModal
          fileName={activeTab.title}
          pageCount={activeTab.pages.length}
          onConfirm={handleConfirmSplit}
          onClose={() => setActiveModal(null)}
        />
      )}
      {activeModal === "merge" && (
        <MergePdfModal
          initialPaths={activeTab ? [activeTab.path] : []}
          onConfirm={handleConfirmMerge}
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
      {windowClosePrompt && (
        <WindowCloseDialog
          dirtyFileNames={dirtyTabs.map((tab) => tab.title)}
          saving={savingBeforeClose}
          onSaveAll={() => void handleWindowCloseSaveAll()}
          onDiscardAll={handleWindowCloseDiscard}
          onCancel={handleWindowCloseCancel}
        />
      )}
      {ocrNotice && (
        <div
          role="status"
          data-testid="ocr-notice"
          className="glass-surface-strong animate-toast-in fixed right-4 top-[116px] z-50 flex max-w-[380px] items-center gap-2 rounded-xl border border-border-subtle px-3 py-2 text-[12px] text-secondary shadow-floating"
        >
          <span className="min-w-0 flex-1 leading-snug">{ocrNotice}</span>
          <button
            type="button"
            onClick={() => setOcrNotice(null)}
            title="Dismiss"
            aria-label="Dismiss OCR notice"
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary"
          >
            <X size={12} strokeWidth={1.7} aria-hidden="true" />
          </button>
        </div>
      )}
      {errorMessage && <ErrorBanner message={errorMessage} onDismiss={handleDismissError} />}
    </div>
  );
}

export default App;
