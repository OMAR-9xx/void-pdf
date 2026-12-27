import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useEffect } from "react";
import { demoPageImageUrl, isDemoMode } from "../state/demo";
import type { DocumentInfo } from "../state/types";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Binary URI pointing to the Rust custom protocol handler.
 * On Windows WebView2, custom schemes are mapped to `http://{scheme}.localhost`.
 */
export function pageImageUrl(
  docId: number,
  pageIndex: number,
  scalePercent: number,
  targetWidthPx?: number,
): string {
  if (isDemoMode()) {
    return demoPageImageUrl(pageIndex, scalePercent);
  }
  const safeScale = Math.max(10, Math.min(2400, Math.round(scalePercent)));
  const isWindows = navigator.userAgent.includes("Windows");
  const base = isWindows ? "http://voidpdf.localhost" : "voidpdf://localhost";
  const query =
    targetWidthPx !== undefined && targetWidthPx > 0
      ? `?w=${Math.min(8192, Math.max(1, Math.round(targetWidthPx)))}`
      : "";
  return `${base}/page/${docId}/${pageIndex}/${safeScale}${query}`;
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
