import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useEffect } from "react";
import {
  demoAddAnnotation,
  demoAddTextBox,
  demoCancelOcr,
  demoCoverAndReplaceOcrWord,
  demoDeletePages,
  demoDetectPageOcrStatus,
  demoEditTextSpan,
  demoExtractPageText,
  demoGetOcrLanguages,
  demoGetOutline,
  demoListPageAnnotations,
  demoOpenDocument,
  demoPageImageUrl,
  demoRedo,
  demoRemoveAnnotation,
  demoReorderPages,
  demoRotatePage,
  demoRunOcrOnPages,
  demoSamplePageBgColor,
  demoSaveDocument,
  demoSearchDocument,
  demoUndo,
  isDemoMode,
} from "../state/demo";
import type {
  AnnotationKind,
  AnnotationResult,
  DocumentInfo,
  EditResult,
  OcrApplyResult,
  OcrCoverStyleInput,
  OcrLanguage,
  OcrPageStatus,
  OcrProgressPayload,
  OutlineItem,
  PageAnnotation,
  PageInfo,
  PageTextMap,
  PdfRect,
  SaveResult,
  SearchMatch,
  TextSpanId,
  TextStyleOverride,
} from "../state/types";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Binary URI pointing to the Rust custom protocol handler.
 * On Windows WebView2, custom schemes are mapped to `http://{scheme}.localhost`.
 * Appends `&v={pageVersion}` (or `?v=`) so live edits immediately bust WebView2's immutable cache.
 */
export function pageImageUrl(
  docId: number,
  pageIndex: number,
  scalePercent: number,
  targetWidthPx?: number,
  pageVersion = 0,
): string {
  if (isDemoMode()) {
    return demoPageImageUrl(docId, pageIndex, scalePercent, pageVersion);
  }
  const safeScale = Math.max(10, Math.min(2400, Math.round(scalePercent)));
  const isWindows = navigator.userAgent.includes("Windows");
  const base = isWindows ? "http://voidpdf.localhost" : "voidpdf://localhost";
  const params = new URLSearchParams();
  if (targetWidthPx !== undefined && targetWidthPx > 0) {
    params.set("w", String(Math.min(8192, Math.max(1, Math.round(targetWidthPx)))));
  }
  params.set("v", String(Math.max(0, Math.round(pageVersion))));
  return `${base}/page/${docId}/${pageIndex}/${safeScale}?${params.toString()}`;
}

export async function openDocumentCommand(path: string): Promise<DocumentInfo> {
  if (isDemoMode() && path.startsWith("demo://")) {
    return demoOpenDocument(path);
  }
  return invoke<DocumentInfo>("open_document", { path });
}

export async function closeDocumentCommand(docId: number): Promise<void> {
  return invoke("close_document", { docId });
}

export async function getDocumentInfoCommand(docId: number): Promise<DocumentInfo> {
  return invoke<DocumentInfo>("get_document_info", { docId });
}

export async function getStartupPathsCommand(): Promise<string[]> {
  if (!isTauriRuntime()) return [];
  return invoke<string[]>("get_startup_paths");
}

export async function pickPdfFilesCommand(): Promise<string[]> {
  if (isDemoMode()) {
    return ["demo://sample-extra-a.pdf", "demo://sample-extra-b.pdf"];
  }
  return invoke<string[]>("pick_pdf_files");
}

export async function extractPageTextCommand(
  docId: number,
  pageIndex: number,
): Promise<PageTextMap> {
  if (isDemoMode()) {
    return demoExtractPageText(docId, pageIndex);
  }
  return invoke<PageTextMap>("extract_page_text", { docId, pageIndex });
}

export async function listPageAnnotationsCommand(
  docId: number,
  pageIndex: number,
): Promise<PageAnnotation[]> {
  if (isDemoMode()) {
    return demoListPageAnnotations(docId, pageIndex);
  }
  return invoke<PageAnnotation[]>("list_page_annotations", { docId, pageIndex });
}

export async function searchDocumentCommand(
  docId: number,
  query: string,
  caseSensitive: boolean,
): Promise<SearchMatch[]> {
  if (!query.trim()) return [];
  if (isDemoMode()) {
    return demoSearchDocument(docId, query, caseSensitive);
  }
  return invoke<SearchMatch[]>("search_document", { docId, query, caseSensitive });
}

export async function editTextSpanCommand(
  docId: number,
  pageIndex: number,
  spanId: TextSpanId,
  newText: string,
  style?: TextStyleOverride | null,
): Promise<EditResult> {
  if (isDemoMode()) {
    return demoEditTextSpan(docId, pageIndex, spanId, newText, style);
  }
  return invoke<EditResult>("edit_text_span", {
    docId,
    pageIndex,
    spanId,
    newText,
    style: style ?? null,
  });
}

export async function addAnnotationCommand(
  docId: number,
  pageIndex: number,
  kind: AnnotationKind,
  rects: PdfRect[],
  colorRgb: [number, number, number],
): Promise<AnnotationResult> {
  if (isDemoMode()) {
    return demoAddAnnotation(docId, pageIndex, kind, rects, colorRgb);
  }
  return invoke<AnnotationResult>("add_annotation", {
    docId,
    pageIndex,
    kind,
    rects,
    colorRgb,
  });
}

export async function removeAnnotationCommand(
  docId: number,
  pageIndex: number,
  annotId: [number, number],
): Promise<EditResult> {
  if (isDemoMode()) {
    return demoRemoveAnnotation(docId, pageIndex, annotId);
  }
  return invoke<EditResult>("remove_annotation", { docId, pageIndex, annotId });
}

export async function addTextBoxCommand(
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
): Promise<EditResult> {
  if (isDemoMode()) {
    return demoAddTextBox(docId, pageIndex, x, y, text, fontFamily, fontSize, colorRgb, bold, italic);
  }
  return invoke<EditResult>("add_text_box", {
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
  });
}

export async function rotatePageCommand(
  docId: number,
  pageIndex: number,
  degrees: number,
): Promise<PageInfo[]> {
  if (isDemoMode()) {
    return demoRotatePage(docId, pageIndex, degrees);
  }
  return invoke<PageInfo[]>("rotate_page", { docId, pageIndex, degrees });
}

export async function deletePagesCommand(
  docId: number,
  pageIndices: number[],
): Promise<PageInfo[]> {
  if (isDemoMode()) {
    return demoDeletePages(docId, pageIndices);
  }
  return invoke<PageInfo[]>("delete_pages", { docId, pageIndices });
}

export async function reorderPagesCommand(
  docId: number,
  newOrder: number[],
): Promise<PageInfo[]> {
  if (isDemoMode()) {
    return demoReorderPages(docId, newOrder);
  }
  return invoke<PageInfo[]>("reorder_pages", { docId, newOrder });
}

export async function splitDocumentCommand(
  docId: number,
  rangeSpec: string,
  outputPath: string,
): Promise<string> {
  if (isDemoMode()) {
    return outputPath;
  }
  return invoke<string>("split_document", { docId, rangeSpec, outputPath });
}

export async function mergeDocumentsCommand(
  inputPaths: string[],
  outputPath: string,
): Promise<string> {
  if (isDemoMode()) {
    return outputPath;
  }
  return invoke<string>("merge_documents", { inputPaths, outputPath });
}

export async function getOutlineCommand(docId: number): Promise<OutlineItem[]> {
  if (isDemoMode()) {
    return demoGetOutline();
  }
  return invoke<OutlineItem[]>("get_outline", { docId });
}

export async function exportPagePngCommand(
  docId: number,
  pageIndex: number,
  scale: number,
  outputPath: string,
): Promise<string> {
  if (isDemoMode()) {
    return outputPath;
  }
  return invoke<string>("export_page_png", { docId, pageIndex, scale, outputPath });
}

export async function undoDocumentCommand(docId: number): Promise<EditResult> {
  if (isDemoMode()) {
    return demoUndo(docId);
  }
  return invoke<EditResult>("undo_document", { docId });
}

export async function redoDocumentCommand(docId: number): Promise<EditResult> {
  if (isDemoMode()) {
    return demoRedo(docId);
  }
  return invoke<EditResult>("redo_document", { docId });
}

export async function saveDocumentCommand(
  docId: number,
  targetPath: string | null,
): Promise<SaveResult> {
  if (isDemoMode()) {
    const path = demoSaveDocument(docId, targetPath ?? undefined);
    const parts = path.split(/[\\/]/);
    return { path, title: parts[parts.length - 1] || path };
  }
  return invoke<SaveResult>("save_document", { docId, targetPath });
}

export async function pickSavePdfPathCommand(defaultName?: string): Promise<string | null> {
  if (isDemoMode()) {
    return `demo://saved-${defaultName ?? "document.pdf"}`;
  }
  return invoke<string | null>("pick_save_pdf_path", { defaultName: defaultName ?? null });
}

export async function pickSavePngPathCommand(defaultName?: string): Promise<string | null> {
  if (isDemoMode()) {
    return `demo://exported-${defaultName ?? "page.png"}`;
  }
  return invoke<string | null>("pick_save_png_path", { defaultName: defaultName ?? null });
}

export async function getOcrLanguagesCommand(): Promise<OcrLanguage[]> {
  if (isDemoMode()) {
    return demoGetOcrLanguages();
  }
  return invoke<OcrLanguage[]>("get_ocr_languages");
}

export async function detectPageOcrStatusCommand(
  docId: number,
  pageIndex: number,
): Promise<OcrPageStatus> {
  if (isDemoMode()) {
    return demoDetectPageOcrStatus(docId, pageIndex);
  }
  return invoke<OcrPageStatus>("detect_page_ocr_status", { docId, pageIndex });
}

export async function runOcrOnPagesCommand(
  docId: number,
  pageIndices: number[],
  languageTag: string | null,
  onDemoProgress?: (payload: OcrProgressPayload) => void,
): Promise<OcrApplyResult[]> {
  if (isDemoMode()) {
    return demoRunOcrOnPages(docId, pageIndices, languageTag, onDemoProgress);
  }
  return invoke<OcrApplyResult[]>("run_ocr_on_pages", {
    docId,
    pageIndices,
    languageTag,
  });
}

export async function cancelOcrCommand(docId: number): Promise<void> {
  if (isDemoMode()) {
    demoCancelOcr(docId);
    return;
  }
  return invoke("cancel_ocr", { docId });
}

export async function coverAndReplaceTextCommand(
  docId: number,
  pageIndex: number,
  targetRect: PdfRect,
  originalText: string,
  newText: string,
  style: OcrCoverStyleInput,
): Promise<EditResult> {
  if (isDemoMode()) {
    return demoCoverAndReplaceOcrWord(
      docId,
      pageIndex,
      targetRect,
      originalText,
      newText,
      style,
    );
  }
  return invoke<EditResult>("cover_and_replace_text", {
    docId,
    pageIndex,
    targetRect,
    originalText,
    newText,
    style,
  });
}

export async function samplePageBgColorCommand(
  docId: number,
  pageIndex: number,
  rect: PdfRect,
): Promise<[number, number, number]> {
  if (isDemoMode()) {
    return demoSamplePageBgColor(docId, pageIndex, rect);
  }
  return invoke<[number, number, number]>("sample_page_bg_color", {
    docId,
    pageIndex,
    rect,
  });
}

export async function openWindowsOcrSettingsCommand(): Promise<void> {
  if (isDemoMode()) return;
  return invoke("open_windows_ocr_settings");
}

/** Subscribes to native OCR progress events; returns a no-op when unavailable. */
export async function listenOcrProgress(
  handler: (payload: OcrProgressPayload) => void,
): Promise<() => void> {
  if (!isTauriRuntime() || isDemoMode()) return () => {};
  return listen<OcrProgressPayload>("void-pdf://ocr-progress", (event) => {
    handler(event.payload);
  });
}

interface DropCallbacks {
  onHoverChange: (hovered: boolean) => void;
  onDropPaths: (paths: string[]) => void;
}

/** Subscribes to native Tauri file drag-and-drop events (real filesystem paths). */
let internalDragActive = false;

/** Marks an internal HTML5 drag (e.g. thumbnail reorder) so OS file-drop overlay stays hidden. */
export function setInternalDragActive(active: boolean): void {
  internalDragActive = active;
}

export function useFileDrop({ onHoverChange, onDropPaths }: DropCallbacks): void {
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    getCurrentWebviewWindow()
      .onDragDropEvent((event) => {
        if (disposed) return;
        const payload = event.payload;
        if (internalDragActive) {
          if (payload.type === "leave" || payload.type === "drop") {
            onHoverChange(false);
          }
          return;
        }
        if (payload.type === "enter" || payload.type === "over") {
          onHoverChange(true);
        } else if (payload.type === "leave") {
          onHoverChange(false);
        } else if (payload.type === "drop") {
          onHoverChange(false);
          if (payload.paths.length > 0) {
            onDropPaths(payload.paths);
          }
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // Ignore listener setup failures in non-Tauri browser preview.
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [onHoverChange, onDropPaths]);
}
