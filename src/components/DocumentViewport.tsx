import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { pageImageUrl } from "../hooks/usePdfCommands";
import type { EditColorId, EditTool, FontFamilyId } from "../state/annotations";
import { pdfRectToOverlayStyle } from "../state/editOverlay";
import type {
  AnnotationKind,
  DocumentTab,
  PageAnnotation,
  PageInfo,
  PageTextMap,
  PdfRect,
  ScrollOffset,
  SearchMatch,
  TextSpan,
  TextSpanId,
  TextStyleOverride,
} from "../state/types";
import {
  MAX_ZOOM,
  MIN_ZOOM,
  RENDER_ZOOM_DEBOUNCE_MS,
  VIEW_MARGIN,
  anchoredContinuousScroll,
  anchoredSingleScroll,
  buildContinuousLayout,
  clampZoom,
  computeFitZoom,
  exactTargetWidthPx,
  mostVisiblePage,
  scalePercentForRender,
  stepZoom,
  wheelDeltaToZoomFactor,
} from "../state/zoom";
import { TextEditOverlay, type PendingEditSelection } from "./TextEditOverlay";
import {
  TextSelectionLayer,
  type SelectionContextMenuRequest,
} from "./TextSelectionLayer";

/** Upper bound for a single page bitmap fetch before surfacing a per-page error. */
const PAGE_LOAD_TIMEOUT_MS = 15_000;

/** Wait for scrolling to settle before firing background page text/annotation queries. */
const PAGE_QUERY_SETTLE_MS = 180;

/** Shared stable empty array so pages without annotations keep React.memo hits. */
const EMPTY_ANNOTATIONS: PageAnnotation[] = [];

export interface ZoomRequest {
  seq: number;
  kind: "step" | "factor" | "preset" | "fitWidth" | "fitPage";
  value?: number;
  anchor?: { x: number; y: number };
}

export interface JumpRequest {
  seq: number;
  pageIndex: number;
  /** Optional vertical target within the page (`0` = top, `1` = bottom), used for search hits. */
  yRatio?: number;
  smooth?: boolean;
}

interface DocumentViewportProps {
  tab: DocumentTab;
  /** True while a print job is being prepared: mounts every page with eager image loading. */
  printMode: boolean;
  zoomRequest: ZoomRequest | null;
  jumpRequest: JumpRequest | null;
  pageTextByKey: Record<string, PageTextMap>;
  pageAnnotationsByKey: Record<string, PageAnnotation[]>;
  activeSpanKey: string | null;
  editTool: EditTool;
  editColorId: EditColorId;
  customColorHex: string;
  editFontFamily: FontFamilyId;
  editFontSize: number;
  editBold: boolean;
  editItalic: boolean;
  searchMatches: SearchMatch[];
  activeSearchMatchIndex: number;
  pendingRotationByKey?: Record<string, number>;
  pendingEditSelection?: PendingEditSelection | null;
  onConsumePendingEditSelection?: () => void;
  onPageDecoded?: (docId: number, pageIndex: number, version: number) => void;
  onSyncPage: (docId: number, page: number) => void;
  onSyncZoom: (docId: number, zoom: number, fitMode: DocumentTab["fitMode"]) => void;
  onSyncScroll: (docId: number, offset: ScrollOffset) => void;
  onRequestTextMap: (docId: number, pageIndex: number, version: number) => void | (() => void);
  onRequestPageAnnotations: (docId: number, pageIndex: number, version: number) => void | (() => void);
  onSelectSpan: (spanKey: string | null) => void;
  onCommitSpan: (
    docId: number,
    pageIndex: number,
    spanId: TextSpanId,
    newText: string,
    style?: TextStyleOverride | null,
  ) => Promise<boolean>;
  onAddTextBox: (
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
  ) => Promise<boolean>;
  onPickCustomColor: (hex: string) => void;
  onQuickAnnotate: (pageIndex: number, kind: AnnotationKind, rects: PdfRect[]) => void;
  onContextMenuRequest: (request: SelectionContextMenuRequest) => void;
  onRemoveAnnotation: (docId: number, pageIndex: number, annotation: PageAnnotation) => void;
  onCommitOcrSpan: (
    docId: number,
    pageIndex: number,
    span: TextSpan,
    newText: string,
    style: TextStyleOverride | null,
    bgRgb: [number, number, number],
  ) => Promise<boolean>;
  onSamplePageBgColor: (
    docId: number,
    pageIndex: number,
    rect: PdfRect,
  ) => Promise<[number, number, number]>;
  onChangeEditColor: (colorId: EditColorId) => void;
  onChangeEditFontFamily: (family: FontFamilyId) => void;
  onChangeEditFontSize: (size: number) => void;
  onToggleEditBold: () => void;
  onToggleEditItalic: () => void;
}

function touchDistance(a: Touch, b: Touch): number {
  return Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
}

export const DocumentViewport = memo(function DocumentViewport({
  tab,
  printMode,
  zoomRequest,
  jumpRequest,
  pageTextByKey,
  pageAnnotationsByKey,
  activeSpanKey,
  editTool,
  editColorId,
  customColorHex,
  editFontFamily,
  editFontSize,
  editBold,
  editItalic,
  searchMatches,
  activeSearchMatchIndex,
  pendingRotationByKey,
  pendingEditSelection,
  onConsumePendingEditSelection,
  onPageDecoded,
  onSyncPage,
  onSyncZoom,
  onSyncScroll,
  onRequestTextMap,
  onRequestPageAnnotations,
  onSelectSpan,
  onCommitSpan,
  onAddTextBox,
  onCommitOcrSpan,
  onSamplePageBgColor,
  onPickCustomColor,
  onChangeEditColor,
  onChangeEditFontFamily,
  onChangeEditFontSize,
  onToggleEditBold,
  onToggleEditItalic,
  onQuickAnnotate,
  onContextMenuRequest,
  onRemoveAnnotation,
}: DocumentViewportProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [viewportSize, setViewportSize] = useState({ width: 800, height: 600 });
  const effectiveTwoPage = tab.viewLayout === "two-page" && viewportSize.width >= 720;
  const pendingScrollRef = useRef<ScrollOffset | null>(tab.scrollOffset);
  const prevZoomRef = useRef<number>(tab.zoom);
  const prevDocIdRef = useRef<number>(tab.docId);
  const handledZoomSeqRef = useRef<number>(0);
  const handledJumpSeqRef = useRef<number>(0);
  const scrollRafRef = useRef<number | null>(null);
  const pinchDistRef = useRef<number | null>(null);
  const zoomRafRef = useRef<number | null>(null);
  const pendingZoomFactorRef = useRef(1);
  const pendingZoomAnchorRef = useRef<{ x: number; y: number } | undefined>(undefined);

  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  // `displayZoom` drives CSS layout immediately at 60fps; `renderZoom` only changes
  // after zooming settles so PDFium is never hit while a gesture is in motion.
  const displayZoom = tab.zoom;
  const deferredEditMode = useDeferredValue(tab.editMode);
  const renderZoom = useDebouncedValue(displayZoom, RENDER_ZOOM_DEBOUNCE_MS);
  const renderScalePercent = useMemo(
    () => scalePercentForRender(renderZoom, Math.max(1, dpr)),
    [renderZoom, dpr],
  );

  // Measure viewport dimensions with ResizeObserver.
  useLayoutEffect(() => {
    const node = scrollerRef.current;
    if (!node) return;
    const update = () => {
      setViewportSize({
        width: Math.max(64, node.clientWidth),
        height: Math.max(64, node.clientHeight),
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // Recompute zoom cleanly whenever fitMode is active and viewport changes.
  useEffect(() => {
    if (tab.fitMode === "custom" || tab.pages.length === 0) return;
    const fitted = computeFitZoom(
      tab.pages,
      tab.fitMode,
      viewportSize.width,
      viewportSize.height,
      effectiveTwoPage,
    );
    if (Math.abs(fitted - tab.zoom) > 0.002) {
      prevZoomRef.current = fitted;
      onSyncZoom(tab.docId, fitted, tab.fitMode);
    }
  }, [
    tab.docId,
    tab.fitMode,
    tab.pages,
    tab.zoom,
    viewportSize.width,
    viewportSize.height,
    effectiveTwoPage,
    onSyncZoom,
  ]);

  // Restore saved scroll offset on tab switch.
  useLayoutEffect(() => {
    if (prevDocIdRef.current !== tab.docId) {
      prevDocIdRef.current = tab.docId;
      prevZoomRef.current = tab.zoom;
      const node = scrollerRef.current;
      if (node) {
        node.scrollLeft = tab.scrollOffset.x;
        node.scrollTop = tab.scrollOffset.y;
      }
    }
  }, [tab.docId, tab.scrollOffset.x, tab.scrollOffset.y, tab.zoom]);

  const applyAnchoredZoom = useCallback(
    (
      newZoom: number,
      fitMode: DocumentTab["fitMode"],
      anchor?: { x: number; y: number },
    ) => {
      const clampedZoom = clampZoom(newZoom);
      const node = scrollerRef.current;
      const oldZoom = prevZoomRef.current;
      if (node && tab.pages.length > 0 && Math.abs(clampedZoom - oldZoom) > 1e-5) {
        const vpW = Math.max(64, node.clientWidth);
        const vpH = Math.max(64, node.clientHeight);
        const ax = anchor ? anchor.x : vpW * 0.5;
        const ay = anchor ? anchor.y : vpH * 0.5;
        // Chain from pendingScrollRef when multiple pinch events arrive within one frame.
        const oldScroll = pendingScrollRef.current ?? { x: node.scrollLeft, y: node.scrollTop };
        const nextScroll =
          tab.viewMode === "continuous"
            ? anchoredContinuousScroll(
                tab.pages,
                oldZoom,
                clampedZoom,
                oldScroll,
                vpW,
                vpH,
                ax,
                ay,
                effectiveTwoPage,
              )
            : anchoredSingleScroll(
                tab.pages[Math.min(tab.currentPage, tab.pages.length - 1)],
                oldZoom,
                clampedZoom,
                oldScroll,
                vpW,
                vpH,
                ax,
                ay,
              );
        pendingScrollRef.current = nextScroll;
        onSyncScroll(tab.docId, nextScroll);
      }
      prevZoomRef.current = clampedZoom;
      onSyncZoom(tab.docId, clampedZoom, fitMode);
    },
    [tab.currentPage, tab.docId, tab.pages, tab.viewMode, effectiveTwoPage, onSyncScroll, onSyncZoom],
  );

  const applyAnchoredZoomRef = useRef(applyAnchoredZoom);
  applyAnchoredZoomRef.current = applyAnchoredZoom;

  const scheduleZoomRef = useRef<
    (factor: number, anchor?: { x: number; y: number }) => void
  >(() => {});

  // Coalesce wheel/pinch deltas into one anchored zoom update per animation frame.
  useEffect(() => {
    const flush = () => {
      zoomRafRef.current = null;
      const factor = pendingZoomFactorRef.current;
      const anchor = pendingZoomAnchorRef.current;
      pendingZoomFactorRef.current = 1;
      pendingZoomAnchorRef.current = undefined;
      if (!Number.isFinite(factor) || Math.abs(factor - 1) < 1e-5) return;
      const next = clampZoom(prevZoomRef.current * factor);
      applyAnchoredZoomRef.current(next, "custom", anchor);
    };

    scheduleZoomRef.current = (factor, anchor) => {
      if (!Number.isFinite(factor) || factor <= 0) return;
      pendingZoomFactorRef.current = Math.min(
        1e6,
        Math.max(1e-6, pendingZoomFactorRef.current * factor),
      );
      pendingZoomAnchorRef.current = anchor;
      if (zoomRafRef.current === null) {
        zoomRafRef.current = window.requestAnimationFrame(flush);
      }
    };

    return () => {
      if (zoomRafRef.current !== null) {
        window.cancelAnimationFrame(zoomRafRef.current);
        zoomRafRef.current = null;
      }
    };
  }, []);

  // Process external zoom commands from Toolbar / shortcuts / ZoomMenu.
  useEffect(() => {
    if (!zoomRequest || zoomRequest.seq === handledZoomSeqRef.current) return;
    handledZoomSeqRef.current = zoomRequest.seq;

    if (zoomRequest.kind === "fitWidth" || zoomRequest.kind === "fitPage") {
      const next = computeFitZoom(
        tab.pages,
        zoomRequest.kind,
        viewportSize.width,
        viewportSize.height,
        effectiveTwoPage,
      );
      applyAnchoredZoom(next, zoomRequest.kind, zoomRequest.anchor);
    } else if (zoomRequest.kind === "preset" && zoomRequest.value !== undefined) {
      applyAnchoredZoom(zoomRequest.value, "custom", zoomRequest.anchor);
    } else if (zoomRequest.kind === "step" && zoomRequest.value !== undefined) {
      const next = stepZoom(prevZoomRef.current, zoomRequest.value >= 0 ? 1 : -1);
      applyAnchoredZoom(next, "custom", zoomRequest.anchor);
    } else if (zoomRequest.kind === "factor" && zoomRequest.value !== undefined) {
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, prevZoomRef.current * zoomRequest.value));
      applyAnchoredZoom(next, "custom", zoomRequest.anchor);
    }
  }, [zoomRequest, tab.pages, viewportSize.width, viewportSize.height, effectiveTwoPage, applyAnchoredZoom]);

  // Apply queued anchored scroll immediately after DOM dimensions update for the new zoom.
  useLayoutEffect(() => {
    const target = pendingScrollRef.current;
    const node = scrollerRef.current;
    if (!target || !node) return;
    pendingScrollRef.current = null;
    node.scrollLeft = target.x;
    node.scrollTop = target.y;
  });

  // Print mode always uses a single-column layout so pages stack one per printed sheet.
  const layoutTwoPage = printMode ? false : effectiveTwoPage;
  const continuousLayout = useMemo(
    () => buildContinuousLayout(tab.pages, displayZoom, viewportSize.width, layoutTwoPage),
    [tab.pages, displayZoom, viewportSize.width, layoutTwoPage],
  );

  // Process page jump commands (sidebar click, prev/next, Home/End, page input).
  useEffect(() => {
    if (!jumpRequest || jumpRequest.seq === handledJumpSeqRef.current) return;
    handledJumpSeqRef.current = jumpRequest.seq;
    const node = scrollerRef.current;
    if (!node) return;
    if (tab.viewMode === "continuous") {
      const slot = continuousLayout.slots[jumpRequest.pageIndex];
      if (slot) {
        const y =
          jumpRequest.yRatio !== undefined
            ? Math.max(
                0,
                Math.round(slot.top + slot.height * jumpRequest.yRatio - node.clientHeight * 0.35),
              )
            : Math.max(0, Math.round(slot.top - VIEW_MARGIN));
        if (jumpRequest.smooth) {
          node.scrollTo({ top: y, behavior: "smooth" });
        } else {
          node.scrollTop = y;
        }
        onSyncScroll(tab.docId, { x: node.scrollLeft, y });
      }
    } else {
      const y =
        jumpRequest.yRatio !== undefined
          ? Math.max(
              0,
              Math.round(
                (continuousLayout.slots[jumpRequest.pageIndex]?.height ?? 0) * jumpRequest.yRatio -
                  node.clientHeight * 0.35,
              ),
            )
          : 0;
      node.scrollLeft = 0;
      if (jumpRequest.smooth) {
        node.scrollTo({ top: y, behavior: "smooth" });
      } else {
        node.scrollTop = y;
      }
      onSyncScroll(tab.docId, { x: 0, y });
    }
    onSyncPage(tab.docId, jumpRequest.pageIndex);
  }, [jumpRequest, tab.docId, tab.viewMode, continuousLayout.slots, onSyncPage, onSyncScroll]);

  // Non-passive wheel listener on the viewport handles Windows Precision Touchpad
  // pinch (ctrlKey + fractional pixel deltaY) and Ctrl/Cmd + mouse wheel. A capture
  // listener also keeps WebView2 from triggering native browser zoom anywhere else.
  useEffect(() => {
    const node = scrollerRef.current;
    if (!node) return;

    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();

      const factor = wheelDeltaToZoomFactor(event.deltaY, event.deltaMode);
      if (Math.abs(factor - 1.0) < 1e-5) return;

      const rect = node.getBoundingClientRect();
      const inside =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom;
      scheduleZoomRef.current(
        factor,
        inside
          ? { x: event.clientX - rect.left, y: event.clientY - rect.top }
          : undefined,
      );
    };

    const preventBrowserZoom = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) event.preventDefault();
    };

    node.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("wheel", preventBrowserZoom, { passive: false, capture: true });
    return () => {
      node.removeEventListener("wheel", onWheel);
      window.removeEventListener("wheel", preventBrowserZoom, { capture: true });
    };
  }, []);

  // Two-finger TouchEvent pinch fallback for touchscreens and drivers that emit touch events.
  useEffect(() => {
    const node = scrollerRef.current;
    if (!node) return;

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length === 2) {
        pinchDistRef.current = touchDistance(event.touches[0], event.touches[1]);
      } else {
        pinchDistRef.current = null;
      }
    };

    const onTouchMove = (event: TouchEvent) => {
      if (event.touches.length !== 2) return;
      const dist = touchDistance(event.touches[0], event.touches[1]);
      const prev = pinchDistRef.current;
      pinchDistRef.current = dist;
      if (prev === null || prev <= 0 || dist <= 0) return;

      event.preventDefault();
      const factor = Math.min(2.0, Math.max(0.5, dist / prev));
      const rect = node.getBoundingClientRect();
      const midX = (event.touches[0].clientX + event.touches[1].clientX) * 0.5 - rect.left;
      const midY = (event.touches[0].clientY + event.touches[1].clientY) * 0.5 - rect.top;
      scheduleZoomRef.current(factor, {
        x: Math.max(0, midX),
        y: Math.max(0, midY),
      });
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) {
        pinchDistRef.current = null;
      }
    };

    node.addEventListener("touchstart", onTouchStart, { passive: true });
    node.addEventListener("touchmove", onTouchMove, { passive: false });
    node.addEventListener("touchend", onTouchEnd, { passive: true });
    node.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      node.removeEventListener("touchstart", onTouchStart);
      node.removeEventListener("touchmove", onTouchMove);
      node.removeEventListener("touchend", onTouchEnd);
      node.removeEventListener("touchcancel", onTouchEnd);
    };
  }, []);

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const node = scrollerRef.current;
      if (!node) return;
      const offset = { x: node.scrollLeft, y: node.scrollTop };
      onSyncScroll(tab.docId, offset);
      if (tab.viewMode === "continuous") {
        const best = mostVisiblePage(
          continuousLayout,
          node.scrollTop,
          node.scrollTop + node.clientHeight,
        );
        if (best !== tab.currentPage) {
          onSyncPage(tab.docId, best);
        }
      }
    });
  }, [tab.docId, tab.viewMode, tab.currentPage, continuousLayout, onSyncPage, onSyncScroll]);

  const handleScrollRef = useRef(handleScroll);
  handleScrollRef.current = handleScroll;

  useEffect(() => {
    const node = scrollerRef.current;
    if (!node) return;
    const onScroll = () => handleScrollRef.current();
    node.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      node.removeEventListener("scroll", onScroll);
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, []);

  if (tab.viewMode === "single" && !printMode) {
    const pageIndex = Math.min(tab.currentPage, Math.max(0, tab.pages.length - 1));
    const page = tab.pages[pageIndex];
    const width = Math.round(page.widthPt * displayZoom);
    const height = Math.round(page.heightPt * displayZoom);
    const renderCssWidth = Math.round(page.widthPt * renderZoom);
    const contentWidth = Math.max(viewportSize.width, width + 2 * VIEW_MARGIN);
    const contentHeight = Math.max(viewportSize.height, height + 2 * VIEW_MARGIN);
    const x = Math.round(Math.max(0, (contentWidth - width) / 2));
    const y = Math.round(
      height + 2 * VIEW_MARGIN <= viewportSize.height
        ? (viewportSize.height - height) / 2
        : VIEW_MARGIN,
    );
    const targetWidthPx = exactTargetWidthPx(renderCssWidth, dpr);

    return (
      <div
        ref={scrollerRef}
        className="print-viewport quiet-scroll relative flex-1 overflow-auto bg-canvas [touch-action:pan-x_pan-y]"
      >
        <div
          style={{ width: contentWidth, height: contentHeight + 72 }}
          className="relative"
        >
          <PageCanvas
            key={`${tab.docId}-${pageIndex}`}
            docId={tab.docId}
            pageIndex={pageIndex}
            page={page}
            pageVersion={tab.pageVersions[pageIndex] ?? 0}
            pendingRotationDeg={pendingRotationByKey?.[`${tab.docId}:${pageIndex}`] ?? 0}
            zoom={displayZoom}
            editMode={deferredEditMode}
            editTool={editTool}
            editColorId={editColorId}
            customColorHex={customColorHex}
            editFontFamily={editFontFamily}
            editFontSize={editFontSize}
            editBold={editBold}
            editItalic={editItalic}
            printMode={printMode}
            pageText={pageTextByKey[`${tab.docId}:${pageIndex}`]}
            annotations={pageAnnotationsByKey[`${tab.docId}:${pageIndex}`] ?? EMPTY_ANNOTATIONS}
            activeSpanKey={activeSpanKey}
            pendingEditSelection={pendingEditSelection}
            onConsumePendingEditSelection={onConsumePendingEditSelection}
            onPageDecoded={onPageDecoded}
            searchMatches={searchMatches}
            activeSearchMatchIndex={activeSearchMatchIndex}
            x={x}
            y={y}
            width={width}
            height={height}
            scalePercent={renderScalePercent}
            targetWidthPx={targetWidthPx}
            eager
            prefetch
            rootRef={scrollerRef}
            onRequestTextMap={onRequestTextMap}
            onRequestPageAnnotations={onRequestPageAnnotations}
            onSelectSpan={onSelectSpan}
            onCommitSpan={onCommitSpan}
            onAddTextBox={onAddTextBox}
            onCommitOcrSpan={onCommitOcrSpan}
            onSamplePageBgColor={onSamplePageBgColor}
            onPickCustomColor={onPickCustomColor}
            onChangeEditColor={onChangeEditColor}
            onChangeEditFontFamily={onChangeEditFontFamily}
            onChangeEditFontSize={onChangeEditFontSize}
            onToggleEditBold={onToggleEditBold}
            onToggleEditItalic={onToggleEditItalic}
            onQuickAnnotate={onQuickAnnotate}
            onContextMenuRequest={onContextMenuRequest}
            onRemoveAnnotation={onRemoveAnnotation}
          />
        </div>
      </div>
    );
  }

  return (
    <div
      ref={scrollerRef}
      className="print-viewport quiet-scroll relative flex-1 overflow-auto bg-canvas [touch-action:pan-x_pan-y]"
    >
      <div
        style={{
          width: Math.ceil(continuousLayout.contentWidth),
          height: Math.ceil(continuousLayout.contentHeight) + 72,
        }}
        className="relative"
      >
        {continuousLayout.slots.map((slot) => {
          const page = tab.pages[slot.pageIndex];
          const renderCssWidth = Math.round(page.widthPt * renderZoom);
          const targetWidthPx = exactTargetWidthPx(renderCssWidth, dpr);
          return (
            <PageCanvas
              key={`${tab.docId}-${slot.pageIndex}`}
              docId={tab.docId}
              pageIndex={slot.pageIndex}
              page={page}
              pageVersion={tab.pageVersions[slot.pageIndex] ?? 0}
              pendingRotationDeg={pendingRotationByKey?.[`${tab.docId}:${slot.pageIndex}`] ?? 0}
              zoom={displayZoom}
              editMode={deferredEditMode}
              editTool={editTool}
              editColorId={editColorId}
              customColorHex={customColorHex}
              editFontFamily={editFontFamily}
              editFontSize={editFontSize}
              editBold={editBold}
              editItalic={editItalic}
              printMode={printMode}
              pageText={pageTextByKey[`${tab.docId}:${slot.pageIndex}`]}
              annotations={pageAnnotationsByKey[`${tab.docId}:${slot.pageIndex}`] ?? EMPTY_ANNOTATIONS}
              activeSpanKey={activeSpanKey}
              pendingEditSelection={pendingEditSelection}
              onConsumePendingEditSelection={onConsumePendingEditSelection}
              onPageDecoded={onPageDecoded}
              searchMatches={searchMatches}
              activeSearchMatchIndex={activeSearchMatchIndex}
              x={Math.round(slot.x)}
              y={Math.round(slot.top)}
              width={Math.round(slot.width)}
              height={Math.round(slot.height)}
              scalePercent={renderScalePercent}
              targetWidthPx={targetWidthPx}
              eager={printMode}
              prefetch={printMode || Math.abs(slot.pageIndex - tab.currentPage) <= 1}
              rootRef={scrollerRef}
              onRequestTextMap={onRequestTextMap}
              onRequestPageAnnotations={onRequestPageAnnotations}
              onSelectSpan={onSelectSpan}
              onCommitSpan={onCommitSpan}
              onAddTextBox={onAddTextBox}
              onCommitOcrSpan={onCommitOcrSpan}
              onSamplePageBgColor={onSamplePageBgColor}
              onPickCustomColor={onPickCustomColor}
              onChangeEditColor={onChangeEditColor}
              onChangeEditFontFamily={onChangeEditFontFamily}
              onChangeEditFontSize={onChangeEditFontSize}
              onToggleEditBold={onToggleEditBold}
              onToggleEditItalic={onToggleEditItalic}
              onQuickAnnotate={onQuickAnnotate}
              onContextMenuRequest={onContextMenuRequest}
              onRemoveAnnotation={onRemoveAnnotation}
            />
          );
        })}
      </div>
    </div>
  );
});

interface PageCanvasProps {
  docId: number;
  pageIndex: number;
  page: PageInfo;
  pageVersion: number;
  pendingRotationDeg: number;
  zoom: number;
  editMode: boolean;
  editTool: EditTool;
  editColorId: EditColorId;
  customColorHex: string;
  editFontFamily: FontFamilyId;
  editFontSize: number;
  editBold: boolean;
  editItalic: boolean;
  printMode: boolean;
  pageText: PageTextMap | undefined;
  annotations: PageAnnotation[];
  activeSpanKey: string | null;
  pendingEditSelection?: PendingEditSelection | null;
  onConsumePendingEditSelection?: () => void;
  onPageDecoded?: (docId: number, pageIndex: number, version: number) => void;
  searchMatches: SearchMatch[];
  activeSearchMatchIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  scalePercent: number;
  targetWidthPx: number;
  eager: boolean;
  prefetch: boolean;
  rootRef: React.RefObject<HTMLDivElement | null>;
  onRequestTextMap: (docId: number, pageIndex: number, version: number) => void | (() => void);
  onRequestPageAnnotations: (docId: number, pageIndex: number, version: number) => void | (() => void);
  onSelectSpan: (spanKey: string | null) => void;
  onCommitSpan: (
    docId: number,
    pageIndex: number,
    spanId: TextSpanId,
    newText: string,
    style?: TextStyleOverride | null,
  ) => Promise<boolean>;
  onAddTextBox: (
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
  ) => Promise<boolean>;
  onPickCustomColor: (hex: string) => void;
  onQuickAnnotate: (pageIndex: number, kind: AnnotationKind, rects: PdfRect[]) => void;
  onContextMenuRequest: (request: SelectionContextMenuRequest) => void;
  onRemoveAnnotation: (docId: number, pageIndex: number, annotation: PageAnnotation) => void;
  onCommitOcrSpan: (
    docId: number,
    pageIndex: number,
    span: TextSpan,
    newText: string,
    style: TextStyleOverride | null,
    bgRgb: [number, number, number],
  ) => Promise<boolean>;
  onSamplePageBgColor: (
    docId: number,
    pageIndex: number,
    rect: PdfRect,
  ) => Promise<[number, number, number]>;
  onChangeEditColor: (colorId: EditColorId) => void;
  onChangeEditFontFamily: (family: FontFamilyId) => void;
  onChangeEditFontSize: (size: number) => void;
  onToggleEditBold: () => void;
  onToggleEditItalic: () => void;
}

/**
 * Virtualized PDF page slot:
 * - Loads only when intersecting the viewport (plus 800px overscan margin).
 * - Positioned on exact integer CSS pixels (`left`/`top`, no `translate3d` GPU
 *   layer resampling) so 1:1 HiDPI bitmaps render with razor-sharp text.
 * - Keeps showing the previous bitmap scaled smoothly while the debounced
 *   exact-resolution `voidpdf://` bitmap loads in the background.
 */
const PageCanvas = memo(function PageCanvas({
  docId,
  pageIndex,
  page,
  pageVersion,
  pendingRotationDeg,
  zoom,
  editMode,
  editTool,
  editColorId,
  customColorHex,
  editFontFamily,
  editFontSize,
  editBold,
  editItalic,
  printMode,
  pageText,
  annotations,
  activeSpanKey,
  pendingEditSelection,
  onConsumePendingEditSelection,
  onPageDecoded,
  searchMatches,
  activeSearchMatchIndex,
  x,
  y,
  width,
  height,
  scalePercent,
  targetWidthPx,
  eager,
  prefetch,
  rootRef,
  onRequestTextMap,
  onRequestPageAnnotations,
  onSelectSpan,
  onCommitSpan,
  onAddTextBox,
  onCommitOcrSpan,
  onSamplePageBgColor,
  onPickCustomColor,
  onChangeEditColor,
  onChangeEditFontFamily,
  onChangeEditFontSize,
  onToggleEditBold,
  onToggleEditItalic,
  onQuickAnnotate,
  onContextMenuRequest,
  onRemoveAnnotation,
}: PageCanvasProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState(prefetch);
  const [onScreen, setOnScreen] = useState(eager);
  const [layersReady, setLayersReady] = useState(false);
  const [displayedUrl, setDisplayedUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const loadGenerationRef = useRef(0);

  useEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setInView(entries.some((entry) => entry.isIntersecting));
      },
      // Keep at least one viewport of overscan above and below so adjacent pages stay decoded.
      { root: rootRef.current, rootMargin: "100% 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [rootRef]);

  useEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    // Layers only query text/annotations and mount Edit Mode overlays for pages actually on screen.
    const observer = new IntersectionObserver(
      (entries) => {
        setOnScreen(entries.some((entry) => entry.isIntersecting));
      },
      { root: rootRef.current, rootMargin: "0px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [rootRef]);

  useEffect(() => {
    setLayersReady(false);
    if (printMode || !(onScreen || eager)) return;
    const timer = window.setTimeout(() => setLayersReady(true), PAGE_QUERY_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [docId, pageIndex, onScreen, eager, printMode]);

  const targetUrl = useMemo(
    () =>
      inView || prefetch
        ? pageImageUrl(docId, pageIndex, scalePercent, targetWidthPx, pageVersion)
        : null,
    [inView, prefetch, docId, pageIndex, scalePercent, targetWidthPx, pageVersion],
  );

  useEffect(() => {
    if (!targetUrl || targetUrl === displayedUrl) return;
    let cancelled = false;
    const generation = loadGenerationRef.current + 1;
    loadGenerationRef.current = generation;
    setFailed(false);
    // Fail cleanly instead of hanging on "Rendering page…" if the bitmap request never settles.
    const timeoutId = window.setTimeout(() => {
      if (cancelled || loadGenerationRef.current !== generation) return;
      loadGenerationRef.current += 1;
      setFailed(true);
    }, PAGE_LOAD_TIMEOUT_MS);
    const loader = new Image();
    loader.decoding = "async";
    const commit = () => {
      if (cancelled || loadGenerationRef.current !== generation) return;
      window.clearTimeout(timeoutId);
      setDisplayedUrl(targetUrl);
      setFailed(false);
      onPageDecoded?.(docId, pageIndex, pageVersion);
    };
    loader.onload = () => {
      // Ignore stale responses so an older zoom level can never replace a newer bitmap.
      if (cancelled || loadGenerationRef.current !== generation) return;
      // Decode off-screen before swapping so WebView2 never flashes a blank/black frame.
      if (typeof loader.decode === "function") {
        loader.decode().then(commit, commit);
      } else {
        commit();
      }
    };
    loader.onerror = () => {
      if (cancelled || loadGenerationRef.current !== generation) return;
      window.clearTimeout(timeoutId);
      setFailed(true);
    };
    loader.src = targetUrl;
    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
      if (loadGenerationRef.current === generation) {
        loadGenerationRef.current += 1;
      }
    };
  }, [targetUrl, displayedUrl, docId, pageIndex, pageVersion, onPageDecoded]);

  return (
    <div
      ref={hostRef}
      style={{
        left: x,
        top: y,
        width,
        height,
      }}
      className="print-page absolute bg-page shadow-paper ring-1 ring-border-page"
    >
      {/* Isolate the rasterized page bitmap and paper backing without clipping overlays/popovers. */}
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden bg-page [contain:layout_paint] [transform:translateZ(0)]">
        {displayedUrl ? (
          <img
            src={displayedUrl}
            alt={`Page ${pageIndex + 1}`}
            draggable={false}
            style={
              pendingRotationDeg !== 0
                ? { transform: `rotate(${pendingRotationDeg}deg)` }
                : undefined
            }
            className={[
              "h-full w-full select-none object-contain",
              pendingRotationDeg !== 0 ? "transition-transform duration-150" : "",
            ].join(" ")}
          />
        ) : (
          <span className="text-[13px] text-muted">
            {failed ? `Page ${pageIndex + 1} could not be rendered` : `Rendering page ${pageIndex + 1}…`}
          </span>
        )}
      </div>
      {!printMode && searchMatches.length > 0 && (
        <div className="pointer-events-none absolute inset-0" aria-hidden="true">
          {searchMatches.map((match) => {
            if (match.page_index !== pageIndex) return null;
            const isActive = match.match_index === activeSearchMatchIndex;
            return match.rects.map((pdfRect, rectIdx) => {
              const rect = pdfRectToOverlayStyle(pdfRect, page);
              return (
                <div
                  key={`${match.match_index}:${rectIdx}`}
                  data-testid={isActive ? "search-highlight-active" : "search-highlight"}
                  style={{
                    left: `${rect.leftPct}%`,
                    top: `calc(${rect.topPct}% - 1px)`,
                    width: `${rect.widthPct}%`,
                    height: `calc(${rect.heightPct}% + 2px)`,
                  }}
                  className={[
                    "absolute rounded-[2px] border",
                    isActive
                      ? "border-search-match-active-border bg-search-match-active-bg"
                      : "border-search-match-border bg-search-match-bg",
                  ].join(" ")}
                />
              );
            });
          })}
        </div>
      )}
      {editMode && (editTool === "text" || editTool === "addText") && !printMode && layersReady && (
        <TextEditOverlay
          docId={docId}
          pageIndex={pageIndex}
          page={page}
          pageVersion={pageVersion}
          zoom={zoom}
          editTool={editTool}
          editColorId={editColorId}
          customColorHex={customColorHex}
          editFontFamily={editFontFamily}
          editFontSize={editFontSize}
          editBold={editBold}
          editItalic={editItalic}
          pageText={pageText}
          annotations={annotations}
          activeSpanKey={activeSpanKey}
          pendingEditSelection={pendingEditSelection}
          onConsumePendingEditSelection={onConsumePendingEditSelection}
          onPickCustomColor={onPickCustomColor}
          onRequestTextMap={onRequestTextMap}
          onRequestPageAnnotations={onRequestPageAnnotations}
          onSelectSpan={onSelectSpan}
          onCommitSpan={onCommitSpan}
          onAddTextBox={onAddTextBox}
          onCommitOcrSpan={onCommitOcrSpan}
          onSamplePageBgColor={onSamplePageBgColor}
          onChangeEditColor={onChangeEditColor}
          onChangeEditFontFamily={onChangeEditFontFamily}
          onChangeEditFontSize={onChangeEditFontSize}
          onToggleEditBold={onToggleEditBold}
          onToggleEditItalic={onToggleEditItalic}
          onContextMenuRequest={onContextMenuRequest}
          onRemoveAnnotation={onRemoveAnnotation}
        />
      )}
      {!printMode &&
        (!editMode ||
          editTool === "highlight" ||
          editTool === "underline" ||
          editTool === "strikeOut") &&
        layersReady && (
          <TextSelectionLayer
            docId={docId}
            pageIndex={pageIndex}
            page={page}
            pageVersion={pageVersion}
            pageText={pageText}
            annotations={annotations}
            annotationTool={
              editMode && editTool === "highlight"
                ? "Highlight"
                : editMode && editTool === "underline"
                  ? "Underline"
                  : editMode && editTool === "strikeOut"
                    ? "StrikeOut"
                    : null
            }
            onRequestTextMap={onRequestTextMap}
            onRequestPageAnnotations={onRequestPageAnnotations}
            onContextMenuRequest={onContextMenuRequest}
            onQuickAnnotate={onQuickAnnotate}
          />
        )}
    </div>
  );
});
