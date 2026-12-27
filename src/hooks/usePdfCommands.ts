import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useEffect } from "react";
import {
  demoEditTextSpan,
  demoExtractPageText,
  demoPageImageUrl,
  demoRedo,
  demoSaveDocument,
  demoSearchDocument,
  demoUndo,
  isDemoMode,
} from "../state/demo";
import type {
  DocumentInfo,
  EditResult,
  PageTextMap,
  SaveResult,
  SearchMatch,
  TextSpanId,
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
  return invoke<DocumentInfo>("open_document", { path });
}

export async function closeDocumentCommand(docId: number): Promise<void> {
  return invoke("close_document", { docId });
}

export async function getDocumentInfoCommand(docId: number): Promise<DocumentInfo> {
  return invoke<DocumentInfo>("get_document_info", { docId });
}

export async function pickPdfFilesCommand(): Promise<string[]> {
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
): Promise<EditResult> {
  if (isDemoMode()) {
    return demoEditTextSpan(docId, pageIndex, spanId, newText);
  }
  return invoke<EditResult>("edit_text_span", { docId, pageIndex, spanId, newText });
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

interface DropCallbacks {
  onHoverChange: (hovered: boolean) => void;
  onDropPaths: (paths: string[]) => void;
}

/** Subscribes to native Tauri file drag-and-drop events (real filesystem paths). */
export function useFileDrop({ onHoverChange, onDropPaths }: DropCallbacks): void {
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    getCurrentWebviewWindow()
      .onDragDropEvent((event) => {
        if (disposed) return;
        const payload = event.payload;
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
