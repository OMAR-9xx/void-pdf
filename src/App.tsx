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
import { spanKeyFor } from "./components/TextEditOverlay";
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
import { pdfRectToOverlayStyle } from "./state/editOverlay";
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
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([]);
  const [searchActiveIndex, setSearchActiveIndex] = useState(0);
  const [searchFocusSeq, setSearchFocusSeq] = useState(0);
  const [contextMenu, setContextMenu] = useState<SelectionContextMenuRequest | null>(null);
  const debouncedSearchQuery = useDebouncedValue(searchQuery, 150);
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
  const tabsRef = useRef(tabsState.tabs);
  tabsRef.current = tabsState.tabs;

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
  }, [tabsState.activeDocId]);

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
      if (!isTauriRuntime()) {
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

  // Restore previous session tabs once on startup when enabled.
  useEffect(() => {
    if (sessionRestoredRef.current || !isTauriRuntime() || isDemoMode()) return;
    sessionRestoredRef.current = true;
    if (!settings.restoreSession) return;
    const session = readSavedSession();
    if (session.paths.length === 0) return;
    const activeIndex = Math.min(
      Math.max(0, session.activeIndex),
      session.paths.length - 1,
    );
    void openPaths(session.paths, {
      path: session.paths[activeIndex],
      index: activeIndex,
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
      let cancelled = false;

      void extractPageTextCommand(docId, pageIndex)
        .then((map) => {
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
        if (textVersionRef.current.get(key) === version) {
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

      void listPageAnnotationsCommand(docId, pageIndex)
        .then((annotations) => {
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
        if (annotationsVersionRef.current.get(key) === version) {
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
      if (!activeTab || ocrProgress || pageIndices.length === 0) return;
      const docId = activeTab.docId;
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
    [activeTab, ocrProgress, applyEditResult],
  );

  const handleRecognizeText = useCallback(() => {
    if (!activeTab || ocrProgress) return;
    const docId = activeTab.docId;
    const pageIndex = activeTab.currentPage;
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
  }, [activeTab, ocrProgress, ocrLanguage, runOcrForPages]);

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
    if (!activeTab) return;
    setDismissedScanTabs((prev) => ({ ...prev, [activeTab.docId]: true }));
  }, [activeTab]);

  const handleQuickAnnotate = useCallback(
    (pageIndex: number, kind: AnnotationKind, rects: PdfRect[]) => {
      if (!activeTab || rects.length === 0) return;
      const colorRgb = resolveEditColorRgb(editColorId, customColorHex);
      void addAnnotationCommand(activeTab.docId, pageIndex, kind, rects, colorRgb)
        .then((res) => applyEditResult(activeTab.docId, res.edit))
        .catch((err) => {
          dispatch({ type: "setError", docId: activeTab.docId, error: formatError(err) });
        });
    },
    [activeTab, editColorId, customColorHex, applyEditResult],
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

  const handleRotatePage = useCallback(
    (pageIndex: number) => {
      if (!activeTab) return;
      void rotatePageCommand(activeTab.docId, pageIndex, 90)
        .then((pages) => {
          invalidateDocTextCache(activeTab.docId);
          dispatch({ type: "setPages", docId: activeTab.docId, pages });
        })
        .catch((err) => {
          dispatch({ type: "setError", docId: activeTab.docId, error: formatError(err) });
        });
    },
    [activeTab, invalidateDocTextCache],
  );

  const handleDeletePage = useCallback(
    (pageIndex: number) => {
      if (!activeTab) return;
      void deletePagesCommand(activeTab.docId, [pageIndex])
        .then((pages) => {
          invalidateDocTextCache(activeTab.docId);
          dispatch({
            type: "setPages",
            docId: activeTab.docId,
            pages,
            currentPage: Math.min(pageIndex, pages.length - 1),
          });
        })
        .catch((err) => {
          dispatch({ type: "setError", docId: activeTab.docId, error: formatError(err) });
        });
    },
    [activeTab, invalidateDocTextCache],
  );

  const handleReorderPages = useCallback(
    (newOrder: number[]) => {
      if (!activeTab) return;
      void reorderPagesCommand(activeTab.docId, newOrder)
        .then((pages) => {
          invalidateDocTextCache(activeTab.docId);
          dispatch({ type: "setPages", docId: activeTab.docId, pages });
        })
        .catch((err) => {
          dispatch({ type: "setError", docId: activeTab.docId, error: formatError(err) });
        });
    },
    [activeTab, invalidateDocTextCache],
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
    if (!activeTab) return;
    try {
      const stem = activeTab.title.replace(/\.pdf$/i, "");
      const picked = await pickSavePngPathCommand(`${stem}-page-${activeTab.currentPage + 1}.png`);
      if (!picked) return;
      await exportPagePngCommand(activeTab.docId, activeTab.currentPage, 2.5, picked);
    } catch (err) {
      dispatch({ type: "setError", docId: activeTab.docId, error: formatError(err) });
    }
  }, [activeTab]);

  const handlePrint = useCallback(async () => {
    if (!activeTab || printing) return;
    // Mount and fully load every page before opening the print dialog, otherwise
    // virtualization/single-page view would print placeholders or one page only.
    setPrinting(true);
    try {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      await waitForPrintImages(activeTab.pages.length);
      window.print();
    } finally {
      setPrinting(false);
    }
  }, [activeTab, printing]);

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
      if (!activeTab) return;
      dispatch({ type: "setViewLayout", docId: activeTab.docId, viewLayout });
    },
    [activeTab],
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
      // Hint Save As when a plain save fails (locked file, permissions, etc.).
      const hint = saveAs ? "" : " Try “Save As…” to save to a new location.";
      dispatch({ type: "setError", docId: tab.docId, error: `${formatError(err)}${hint}` });
      return false;
    }
  }, []);

  const handleSave = useCallback(() => {
    if (!activeTab) return;
    void saveTab(activeTab, false);
  }, [activeTab, saveTab]);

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

  const handleToolAction = useCallback(
    (action: "split" | "merge" | "rotate" | "deletePage") => {
      if (action === "split") {
        if (activeTab) setActiveModal("split");
      } else if (action === "merge") {
        setActiveModal("merge");
      } else if (action === "rotate") {
        if (activeTab) handleRotatePage(activeTab.currentPage);
      } else if (action === "deletePage") {
        if (activeTab) handleDeletePage(activeTab.currentPage);
      }
    },
    [activeTab, handleRotatePage, handleDeletePage],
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
      onPrint: handlePrint,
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
      handlePrint,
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
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-canvas text-primary">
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
        recentFiles={recentFiles}
        onOpenRecentFile={handleOpenRecentFile}
        onClearRecentFiles={handleClearRecentFiles}
        onExportPng={() => void handleExportPng()}
        onPrint={handlePrint}
        onSave={handleSave}
        onSaveAs={handleSaveAs}
        onUndo={() => void handleUndo()}
        onRedo={() => void handleRedo()}
        onFind={handleFocusSearch}
        onToggleEditMode={handleToggleEditMode}
        onToolAction={handleToolAction}
        onRecognizeText={handleRecognizeText}
        settings={settings}
        onChangeTheme={setTheme}
        onChangeSettings={handleChangeSettings}
        onOpenShortcuts={() => setActiveModal("shortcuts")}
        onOpenReportBug={() => setActiveModal("reportBug")}
        onOpenAbout={() => setActiveModal("about")}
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
          onRunThisPage={() => void runOcrForPages([activeTab.currentPage], ocrLanguage)}
          onRunAllPages={() =>
            void runOcrForPages(
              Array.from({ length: activeTab.pages.length }, (_, index) => index),
              ocrLanguage,
            )
          }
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
              onToggleEditBold={() => setEditBold((value) => !value)}
              onToggleEditItalic={() => setEditItalic((value) => !value)}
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
              onToggleEditBold={() => setEditBold((value) => !value)}
              onToggleEditItalic={() => setEditItalic((value) => !value)}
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
