import { memo, useLayoutEffect, useMemo, useRef, useEffect } from "react";
import { pdfRectToOverlayStyle } from "../state/editOverlay";
import { selectElementText } from "../state/selection";
import type { PageInfo, PageTextMap, TextSpan } from "../state/types";
import { spanKeyFor } from "./TextEditOverlay";

export interface SelectionContextMenuRequest {
  x: number;
  y: number;
  text: string;
  span: TextSpan | null;
}

interface TextSelectionLayerProps {
  docId: number;
  pageIndex: number;
  page: PageInfo;
  pageVersion: number;
  pageHeightPx: number;
  pageWidthPx: number;
  pageText: PageTextMap | undefined;
  onRequestTextMap: (docId: number, pageIndex: number, version: number) => void;
  onContextMenuRequest: (request: SelectionContextMenuRequest) => void;
}

/**
 * Transparent selectable text layer mounted over visible PDF pages in Reading Mode.
 * Reuses the shared `PageTextMap` cache with `TextEditOverlay` so switching modes is instant.
 */
export const TextSelectionLayer = memo(function TextSelectionLayer({
  docId,
  pageIndex,
  page,
  pageVersion,
  pageHeightPx,
  pageWidthPx,
  pageText,
  onRequestTextMap,
  onContextMenuRequest,
}: TextSelectionLayerProps) {
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    onRequestTextMap(docId, pageIndex, pageVersion);
  }, [docId, pageIndex, pageVersion, onRequestTextMap]);

  const spanByKey = useMemo(() => {
    const map = new Map<string, TextSpan>();
    if (pageText) {
      for (const span of pageText.spans) {
        map.set(spanKeyFor(span.id), span);
      }
    }
    return map;
  }, [pageText]);

  if (!pageText || pageText.spans.length === 0) {
    return null;
  }

  return (
    <div
      data-testid={`text-selection-layer-${pageIndex}`}
      onPointerDown={(event) => {
        pointerDownRef.current = { x: event.clientX, y: event.clientY };
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const start = pointerDownRef.current;
        if (!start || Math.hypot(event.clientX - start.x, event.clientY - start.y) < 4) {
          window.getSelection()?.removeAllRanges();
        }
      }}
      onContextMenu={(event) => {
        const currentSelection = window.getSelection()?.toString() ?? "";
        const targetSpanEl =
          event.target instanceof Element ? event.target.closest("[data-span-key]") : null;
        const span = targetSpanEl
          ? (spanByKey.get(targetSpanEl.getAttribute("data-span-key") ?? "") ?? null)
          : null;

        if (currentSelection.trim().length > 0) {
          event.preventDefault();
          onContextMenuRequest({
            x: event.clientX,
            y: event.clientY,
            text: currentSelection,
            span,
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
            span,
          });
        }
      }}
      className="pdf-text-layer absolute inset-0 z-10 cursor-default select-text"
    >
      {pageText.spans.map((span) => (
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

  // Scale the transparent text horizontally so selection & double-click bounds match the PDF bitmap.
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
