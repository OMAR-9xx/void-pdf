import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef } from "react";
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

function spansShareVisualLine(a: TextSpan, b: TextSpan): boolean {
  const aHeight = a.bbox.top - a.bbox.bottom;
  const bHeight = b.bbox.top - b.bbox.bottom;
  const maxHeight = Math.max(aHeight, bHeight, 1);
  const minHeight = Math.min(aHeight, bHeight);
  const overlap = Math.min(a.bbox.top, b.bbox.top) - Math.max(a.bbox.bottom, b.bbox.bottom);
  const cyA = (a.bbox.bottom + a.bbox.top) / 2;
  const cyB = (b.bbox.bottom + b.bbox.top) / 2;
  return (
    (overlap > 0 && overlap >= 0.5 * minHeight) || Math.abs(cyA - cyB) <= 0.6 * maxHeight
  );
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

  const lineGroups = useMemo(() => {
    const groups: TextSpan[][] = [];
    for (const span of pageText?.spans ?? []) {
      const group = groups[groups.length - 1];
      if (group && spansShareVisualLine(group[group.length - 1], span)) {
        group.push(span);
      } else {
        groups.push([span]);
      }
    }
    return groups;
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
      style={{ containerType: "size", fontSize: 0, lineHeight: 0 }}
      className="pdf-text-layer absolute inset-0 z-10 cursor-default select-text"
    >
      {lineGroups.map((group, groupIdx) => {
        const rects = group.map((span) => pdfRectToOverlayStyle(span.bbox, page));
        const lineTopPct = Math.min(...rects.map((r) => r.topPct));
        const lineBottomPct = Math.max(...rects.map((r) => r.topPct + r.heightPct));
        const lineHeightPct = Math.max(lineBottomPct - lineTopPct, 0.01);
        return (
          <Fragment key={spanKeyFor(group[0].id)}>
            {groupIdx > 0 && (
              <br
                aria-hidden="true"
                style={{ fontSize: 0, lineHeight: 0 }}
                className="pointer-events-none selection:bg-transparent"
              />
            )}
            <div
              style={{
                top: `${lineTopPct}%`,
                height: `${lineHeightPct}%`,
              }}
              className="absolute inset-x-0"
            >
              {group.map((span, i) => (
                <SelectableSpan
                  key={spanKeyFor(span.id)}
                  span={span}
                  spanKey={spanKeyFor(span.id)}
                  page={page}
                  rect={rects[i]}
                  lineTopPct={lineTopPct}
                  lineHeightPct={lineHeightPct}
                />
              ))}
            </div>
          </Fragment>
        );
      })}
    </div>
  );
});

interface SelectableSpanProps {
  span: TextSpan;
  spanKey: string;
  page: PageInfo;
  rect: ReturnType<typeof pdfRectToOverlayStyle>;
  lineTopPct: number;
  lineHeightPct: number;
}

const SelectableSpan = memo(function SelectableSpan({
  span,
  spanKey,
  page,
  rect,
  lineTopPct,
  lineHeightPct,
}: SelectableSpanProps) {
  const spanRef = useRef<HTMLSpanElement | null>(null);
  const childTopPct = ((rect.topPct - lineTopPct) / lineHeightPct) * 100;
  const childHeightPct = (rect.heightPct / lineHeightPct) * 100;

  // Font sizes scale with the page via container units, so only measure the
  // horizontal width ratio once per span instead of on every zoom frame.
  useLayoutEffect(() => {
    const node = spanRef.current;
    const layer = node?.parentElement;
    if (!node || !layer) return;
    node.style.transform = "none";
    const naturalWidth = node.getBoundingClientRect().width;
    const targetWidthPx = (rect.widthPct / 100) * layer.getBoundingClientRect().width;
    if (naturalWidth > 0.5 && Number.isFinite(targetWidthPx) && targetWidthPx > 0) {
      node.style.transform = `scaleX(${targetWidthPx / naturalWidth})`;
    }
  }, [span, page, rect.widthPct]);

  return (
    <span
      ref={spanRef}
      data-span-key={spanKey}
      style={{
        left: `${rect.leftPct}%`,
        top: `${childTopPct}%`,
        height: `${childHeightPct}%`,
        fontSize: `max(7px, calc(max(8px, ${rect.heightPct}cqh) * 0.88))`,
        lineHeight: `max(8px, ${rect.heightPct}cqh)`,
        transformOrigin: "left top",
        color: "transparent",
      }}
      className="absolute cursor-text whitespace-pre font-sans select-text"
    >
      {span.text}
    </span>
  );
});
