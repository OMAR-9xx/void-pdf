import { memo, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { findAnnotationAtPdfPoint } from "../state/annotations";
import { displayNormalizedToPdf, pdfRectToOverlayStyle } from "../state/editOverlay";
import { selectElementText } from "../state/selection";
import type {
  AnnotationKind,
  PageAnnotation,
  PageInfo,
  PageTextMap,
  PdfRect,
  TextSpan,
} from "../state/types";
import { spanKeyFor } from "./TextEditOverlay";

export interface SelectionContextMenuRequest {
  x: number;
  y: number;
  text: string;
  pageIndex: number;
  rects: PdfRect[];
  span: TextSpan | null;
  annotation?: PageAnnotation | null;
}

interface TextSelectionLayerProps {
  docId: number;
  pageIndex: number;
  page: PageInfo;
  pageVersion: number;
  pageHeightPx: number;
  pageWidthPx: number;
  pageText: PageTextMap | undefined;
  annotations?: PageAnnotation[];
  /** Non-null when an annotation tool (Highlight / Underline / StrikeOut) is active. */
  annotationTool: AnnotationKind | null;
  onRequestTextMap: (docId: number, pageIndex: number, version: number) => void | (() => void);
  onRequestPageAnnotations: (docId: number, pageIndex: number, version: number) => void | (() => void);
  onContextMenuRequest: (request: SelectionContextMenuRequest) => void;
  onQuickAnnotate?: (pageIndex: number, kind: AnnotationKind, rects: PdfRect[]) => void;
}

function clientPointToPdfPoint(
  layerEl: HTMLElement,
  page: PageInfo,
  clientX: number,
  clientY: number,
): { x: number; y: number } | null {
  const rect = layerEl.getBoundingClientRect();
  if (rect.width <= 1 || rect.height <= 1) return null;
  const u = (clientX - rect.left) / rect.width;
  const v = (clientY - rect.top) / rect.height;
  if (u < 0 || u > 1 || v < 0 || v > 1) return null;
  // Rotation-aware inverse mapping so rotated pages hit-test correctly.
  return displayNormalizedToPdf(u, v, page);
}

function clientRectsToPdfRects(
  layerEl: HTMLElement,
  page: PageInfo,
  range: Range,
): PdfRect[] {
  const layerRect = layerEl.getBoundingClientRect();
  if (layerRect.width <= 1 || layerRect.height <= 1) return [];
  const raw = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1);
  return raw.map((r) => {
    const u1 = Math.min(1, Math.max(0, (r.left - layerRect.left) / layerRect.width));
    const u2 = Math.min(1, Math.max(0, (r.right - layerRect.left) / layerRect.width));
    const v1 = Math.min(1, Math.max(0, (r.top - layerRect.top) / layerRect.height));
    const v2 = Math.min(1, Math.max(0, (r.bottom - layerRect.top) / layerRect.height));
    // Rotation-aware inverse mapping for all four corners of the client rect.
    const tl = displayNormalizedToPdf(u1, v1, page);
    const tr = displayNormalizedToPdf(u2, v1, page);
    const bl = displayNormalizedToPdf(u1, v2, page);
    const br = displayNormalizedToPdf(u2, v2, page);
    return {
      left: Math.min(tl.x, tr.x, bl.x, br.x),
      right: Math.max(tl.x, tr.x, bl.x, br.x),
      top: Math.max(tl.y, tr.y, bl.y, br.y),
      bottom: Math.min(tl.y, tr.y, bl.y, br.y),
    };
  });
}

/**
 * Transparent selectable text layer mounted over visible PDF pages in Reading Mode
 * and in markup annotation tools (`Highlight`, `Underline`, `StrikeOut`).
 */
export const TextSelectionLayer = memo(function TextSelectionLayer({
  docId,
  pageIndex,
  page,
  pageVersion,
  pageHeightPx,
  pageWidthPx,
  pageText,
  annotations = [],
  annotationTool,
  onRequestTextMap,
  onRequestPageAnnotations,
  onContextMenuRequest,
  onQuickAnnotate,
}: TextSelectionLayerProps) {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(
    () => onRequestTextMap(docId, pageIndex, pageVersion),
    [docId, pageIndex, pageVersion, onRequestTextMap],
  );

  useEffect(
    () => onRequestPageAnnotations(docId, pageIndex, pageVersion),
    [docId, pageIndex, pageVersion, onRequestPageAnnotations],
  );

  const spanByKey = useMemo(() => {
    const map = new Map<string, TextSpan>();
    if (pageText) {
      for (const span of pageText.spans) {
        map.set(spanKeyFor(span.id), span);
      }
    }
    return map;
  }, [pageText]);

  if ((!pageText || pageText.spans.length === 0) && annotations.length === 0) {
    return null;
  }

  const commitActiveSelectionAsAnnot = () => {
    if (!annotationTool || !onQuickAnnotate || !layerRef.current) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.toString().trim().length === 0) return;
    const range = sel.getRangeAt(0);
    if (!layerRef.current.contains(range.commonAncestorContainer)) return;
    const rects = clientRectsToPdfRects(layerRef.current, page, range);
    if (rects.length > 0) {
      sel.removeAllRanges();
      onQuickAnnotate(pageIndex, annotationTool, rects);
    }
  };

  return (
    <div
      ref={layerRef}
      data-testid={`text-selection-layer-${pageIndex}`}
      onPointerDown={(event) => {
        pointerDownRef.current = { x: event.clientX, y: event.clientY };
      }}
      onPointerUp={() => {
        if (annotationTool) {
          commitActiveSelectionAsAnnot();
        }
      }}
      onDoubleClick={() => {
        if (annotationTool) {
          window.requestAnimationFrame(commitActiveSelectionAsAnnot);
        }
      }}
      onClick={(event) => {
        if (annotationTool || event.target !== event.currentTarget) return;
        const start = pointerDownRef.current;
        if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) < 4) {
          window.getSelection()?.removeAllRanges();
        }
      }}
      onContextMenu={(event) => {
        if (layerRef.current && annotations.length > 0) {
          const point = clientPointToPdfPoint(
            layerRef.current,
            page,
            event.clientX,
            event.clientY,
          );
          const hit = point ? findAnnotationAtPdfPoint(annotations, point.x, point.y) : null;
          if (hit) {
            event.preventDefault();
            onContextMenuRequest({
              x: event.clientX,
              y: event.clientY,
              text: "",
              pageIndex,
              rects: hit.rects,
              span: null,
              annotation: hit,
            });
            return;
          }
        }
        if (annotationTool) return;
        const sel = window.getSelection();
        const currentSelection = sel?.toString() ?? "";
        const targetSpanEl =
          event.target instanceof Element ? event.target.closest("[data-span-key]") : null;
        const span = targetSpanEl
          ? (spanByKey.get(targetSpanEl.getAttribute("data-span-key") ?? "") ?? null)
          : null;

        if (currentSelection.trim().length > 0) {
          event.preventDefault();
          const rects =
            sel && sel.rangeCount > 0 && layerRef.current
              ? clientRectsToPdfRects(layerRef.current, page, sel.getRangeAt(0))
              : span
                ? [span.bbox]
                : [];
          onContextMenuRequest({
            x: event.clientX,
            y: event.clientY,
            text: currentSelection,
            pageIndex,
            rects,
            span,
            annotation: null,
          });
          return;
        }

        if (span && targetSpanEl instanceof HTMLElement) {
          event.preventDefault();
          const selected = selectElementText(targetSpanEl) || span.text;
          onContextMenuRequest({
            x: event.clientX,
            y: event.clientY,
            text: selected,
            pageIndex,
            rects: [span.bbox],
            span,
            annotation: null,
          });
        }
      }}
      className="pdf-text-layer absolute inset-0 z-10 cursor-default select-text"
    >
      {pageText?.spans.map((span) => (
        <SelectableSpan
          key={spanKeyFor(span.id)}
          span={span}
          spanKey={spanKeyFor(span.id)}
          page={page}
          pageHeightPx={pageHeightPx}
          pageWidthPx={pageWidthPx}
        />
      ))}
    </div>
  );
});

interface SelectableSpanProps {
  span: TextSpan;
  spanKey: string;
  page: PageInfo;
  pageHeightPx: number;
  pageWidthPx: number;
}

const SelectableSpan = memo(function SelectableSpan({
  span,
  spanKey,
  page,
  pageHeightPx,
  pageWidthPx,
}: SelectableSpanProps) {
  const spanRef = useRef<HTMLSpanElement | null>(null);
  const rect = pdfRectToOverlayStyle(span.bbox, page);
  const targetWidthPx = Math.max(1, (rect.widthPct / 100) * pageWidthPx);
  const targetHeightPx = Math.max(8, (rect.heightPct / 100) * pageHeightPx);
  const fontSizePx = Math.max(7, targetHeightPx * 0.88);

  useLayoutEffect(() => {
    const node = spanRef.current;
    if (!node) return;
    node.style.transform = "none";
    const naturalWidth = node.getBoundingClientRect().width;
    if (naturalWidth > 0.5 && Number.isFinite(targetWidthPx)) {
      const ratio = targetWidthPx / naturalWidth;
      node.style.transform = `scaleX(${ratio})`;
    }
  }, [span.text, targetWidthPx, fontSizePx]);

  return (
    <span
      ref={spanRef}
      data-span-key={spanKey}
      style={{
        left: `${rect.leftPct}%`,
        top: `${rect.topPct}%`,
        height: `${rect.heightPct}%`,
        fontSize: `${fontSizePx}px`,
        lineHeight: `${targetHeightPx}px`,
        transformOrigin: "left top",
        color: "transparent",
      }}
      className="absolute cursor-text whitespace-pre font-sans select-text"
    >
      {span.text}
    </span>
  );
});
