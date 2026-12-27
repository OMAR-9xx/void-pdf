import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { pageImageUrl } from "../hooks/usePdfCommands";
import { pdfRectToOverlayStyle } from "../state/editOverlay";
import type {
  DocumentTab,
  PageInfo,
  PageTextMap,
  ScrollOffset,
  SearchMatch,
  TextSpanId,
} from "../state/types";
import {
  MAX_ZOOM,
  MIN_ZOOM,
  VIEW_MARGIN,
  anchoredContinuousScroll,
  anchoredSingleScroll,
  buildContinuousLayout,
  clampZoom,
  computeFitZoom,
  exactTargetWidthPx,
  mostVisiblePage,
  scalePercentForRender,
  wheelDeltaToZoomFactor,
} from "../state/zoom";
import { TextEditOverlay } from "./TextEditOverlay";
import {
  TextSelectionLayer,
  type SelectionContextMenuRequest,
} from "./TextSelectionLayer";

export interface ZoomRequest {
  seq: number;
  kind: "factor" | "preset" | "fitWidth" | "fitPage";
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
  zoomRequest: ZoomRequest | null;
  jumpRequest: JumpRequest | null;
  pageTextByKey: Record<string, PageTextMap>;
  activeSpanKey: string | null;
  searchMatches: SearchMatch[];
  activeSearchMatchIndex: number;
  onSyncPage: (docId: number, page: number) => void;
  onSyncZoom: (docId: number, zoom: number, fitMode: DocumentTab["fitMode"]) => void;
  onSyncScroll: (docId: number, offset: ScrollOffset) => void;
  onRequestTextMap: (docId: number, pageIndex: number, version: number) => void;
  onSelectSpan: (spanKey: string | null) => void;
  onCommitSpan: (
    docId: number,
    pageIndex: number,
    spanId: TextSpanId,
    newText: string,
  ) => Promise<boolean>;
  onContextMenuRequest: (request: SelectionContextMenuRequest) => void;
}

function touchDistance(a: Touch, b: Touch): number {
  return Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
}

export const DocumentViewport = memo(function DocumentViewport({
  tab,
  zoomRequest,
  jumpRequest,
  pageTextByKey,
  activeSpanKey,
  searchMatches,
  activeSearchMatchIndex,
  onSyncPage,
  onSyncZoom,
  onSyncScroll,
  onRequestTextMap,
  onSelectSpan,
  onCommitSpan,
  onContextMenuRequest,
}: DocumentViewportProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [viewportSize, setViewportSize] = useState({ width: 800, height: 600 });
  const pendingScrollRef = useRef<ScrollOffset | null>(tab.scrollOffset);
  const prevZoomRef = useRef<number>(tab.zoom);
  const prevDocIdRef = useRef<number>(tab.docId);
  const handledZoomSeqRef = useRef<number>(0);
  const handledJumpSeqRef = useRef<number>(0);
  const scrollRafRef = useRef<number | null>(null);
  const pinchDistRef = useRef<number | null>(null);

  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  // Debounce high-DPI PDFium re-rasterization by 150ms while CSS scales immediately at 60fps.
  const debouncedZoom = useDebouncedValue(tab.zoom, 150);
  const debouncedViewport = useDebouncedValue(viewportSize, 150);
  const renderScalePercent = useMemo(
    () => scalePercentForRender(debouncedZoom, Math.max(1, dpr)),
    [debouncedZoom, dpr],
  );
  // Keep debouncedViewport referenced so resize settles trigger crisp re-rasterization.
  void debouncedViewport;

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
    const fitted = computeFitZoom(tab.pages, tab.fitMode, viewportSize.width, viewportSize.height);
    if (Math.abs(fitted - tab.zoom) > 0.002) {
      prevZoomRef.current = fitted;
      onSyncZoom(tab.docId, fitted, tab.fitMode);
    }
  }, [tab.docId, tab.fitMode, tab.pages, tab.zoom, viewportSize.width, viewportSize.height, onSyncZoom]);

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
    [tab.currentPage, tab.docId, tab.pages, tab.viewMode, onSyncScroll, onSyncZoom],
  );

  const applyAnchoredZoomRef = useRef(applyAnchoredZoom);
  applyAnchoredZoomRef.current = applyAnchoredZoom;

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
      );
      applyAnchoredZoom(next, zoomRequest.kind, zoomRequest.anchor);
    } else if (zoomRequest.kind === "preset" && zoomRequest.value !== undefined) {
      applyAnchoredZoom(zoomRequest.value, "custom", zoomRequest.anchor);
    } else if (zoomRequest.kind === "factor" && zoomRequest.value !== undefined) {
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, prevZoomRef.current * zoomRequest.value));
      applyAnchoredZoom(next, "custom", zoomRequest.anchor);
    }
  }, [zoomRequest, tab.pages, viewportSize.width, viewportSize.height, applyAnchoredZoom]);

  // Apply queued anchored scroll immediately after DOM dimensions update for the new zoom.
  useLayoutEffect(() => {
    const target = pendingScrollRef.current;
    const node = scrollerRef.current;
    if (!target || !node) return;
    pendingScrollRef.current = null;
    node.scrollLeft = target.x;
    node.scrollTop = target.y;
  });

  const continuousLayout = useMemo(
    () => buildContinuousLayout(tab.pages, tab.zoom, viewportSize.width),
    [tab.pages, tab.zoom, viewportSize.width],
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

  // Global capture-phase wheel listener handles both Windows Precision Touchpad pinch
  // (ctrlKey + fractional pixel deltaY) and Ctrl/Cmd + mouse wheel while blocking
  // WebView2's native browser-level page zoom.
  useEffect(() => {
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      event.stopPropagation();

      const factor = wheelDeltaToZoomFactor(event.deltaY, event.deltaMode);
      if (Math.abs(factor - 1.0) < 1e-5) return;

      const node = scrollerRef.current;
      let anchor: { x: number; y: number } | undefined;
      if (node) {
        const rect = node.getBoundingClientRect();
        if (
          event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top &&
          event.clientY <= rect.bottom
        ) {
          anchor = {
            x: event.clientX - rect.left,
            y: event.clientY - rect.top,
          };
        }
      }
      const next = clampZoom(prevZoomRef.current * factor);
      applyAnchoredZoomRef.current(next, "custom", anchor);
    };

    window.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => window.removeEventListener("wheel", onWheel, { capture: true });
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
      const next = clampZoom(prevZoomRef.current * factor);
      applyAnchoredZoomRef.current(next, "custom", {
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

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  if (tab.viewMode === "single") {
    const pageIndex = Math.min(tab.currentPage, Math.max(0, tab.pages.length - 1));
    const page = tab.pages[pageIndex];
    const width = Math.round(page.widthPt * tab.zoom);
    const height = Math.round(page.heightPt * tab.zoom);
    const debouncedCssWidth = Math.round(page.widthPt * debouncedZoom);
    const contentWidth = Math.max(viewportSize.width, width + 2 * VIEW_MARGIN);
    const contentHeight = Math.max(viewportSize.height, height + 2 * VIEW_MARGIN);
    const x = Math.round(Math.max(0, (contentWidth - width) / 2));
    const y = Math.round(
      height + 2 * VIEW_MARGIN <= viewportSize.height
        ? (viewportSize.height - height) / 2
        : VIEW_MARGIN,
    );
    const targetWidthPx = exactTargetWidthPx(debouncedCssWidth, dpr);

    return (
      <div
        ref={scrollerRef}
        onScroll={handleScroll}
        className="quiet-scroll relative flex-1 overflow-auto bg-canvas [touch-action:pan-x_pan-y]"
      >
        <div
          style={{ width: contentWidth, height: contentHeight + 72 }}
          className="relative"
        >
          <PageCanvas
            docId={tab.docId}
            pageIndex={pageIndex}
            page={page}
            pageVersion={tab.pageVersions[pageIndex] ?? 0}
            zoom={tab.zoom}
            editMode={tab.editMode}
            pageText={pageTextByKey[`${tab.docId}:${pageIndex}`]}
            activeSpanKey={activeSpanKey}
            searchMatches={searchMatches}
            activeSearchMatchIndex={activeSearchMatchIndex}
            x={x}
            y={y}
            width={width}
            height={height}
            scalePercent={renderScalePercent}
            targetWidthPx={targetWidthPx}
            eager
            rootRef={scrollerRef}
            onRequestTextMap={onRequestTextMap}
            onSelectSpan={onSelectSpan}
            onCommitSpan={onCommitSpan}
            onContextMenuRequest={onContextMenuRequest}
          />
        </div>
      </div>
    );
  }

  return (
    <div
      ref={scrollerRef}
      onScroll={handleScroll}
      className="quiet-scroll relative flex-1 overflow-auto bg-canvas [touch-action:pan-x_pan-y]"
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
          const debouncedCssWidth = Math.round(page.widthPt * debouncedZoom);
          const targetWidthPx = exactTargetWidthPx(debouncedCssWidth, dpr);
          return (
            <PageCanvas
              key={`${tab.docId}-${slot.pageIndex}`}
              docId={tab.docId}
              pageIndex={slot.pageIndex}
              page={page}
              pageVersion={tab.pageVersions[slot.pageIndex] ?? 0}
              zoom={tab.zoom}
              editMode={tab.editMode}
              pageText={pageTextByKey[`${tab.docId}:${slot.pageIndex}`]}
              activeSpanKey={activeSpanKey}
              searchMatches={searchMatches}
              activeSearchMatchIndex={activeSearchMatchIndex}
              x={Math.round(slot.x)}
              y={Math.round(slot.top)}
              width={Math.round(slot.width)}
              height={Math.round(slot.height)}
              scalePercent={renderScalePercent}
              targetWidthPx={targetWidthPx}
              eager={Math.abs(slot.pageIndex - tab.currentPage) <= 1}
              rootRef={scrollerRef}
              onRequestTextMap={onRequestTextMap}
              onSelectSpan={onSelectSpan}
              onCommitSpan={onCommitSpan}
              onContextMenuRequest={onContextMenuRequest}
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
  zoom: number;
  editMode: boolean;
  pageText: PageTextMap | undefined;
  activeSpanKey: string | null;
  searchMatches: SearchMatch[];
  activeSearchMatchIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
  scalePercent: number;
  targetWidthPx: number;
  eager: boolean;
  rootRef: React.RefObject<HTMLDivElement | null>;
  onRequestTextMap: (docId: number, pageIndex: number, version: number) => void;
  onSelectSpan: (spanKey: string | null) => void;
  onCommitSpan: (
    docId: number,
    pageIndex: number,
    spanId: TextSpanId,
    newText: string,
  ) => Promise<boolean>;
  onContextMenuRequest: (request: SelectionContextMenuRequest) => void;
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
  zoom,
  editMode,
  pageText,
  activeSpanKey,
  searchMatches,
  activeSearchMatchIndex,
  x,
  y,
  width,
  height,
  scalePercent,
  targetWidthPx,
  eager,
  rootRef,
  onRequestTextMap,
  onSelectSpan,
  onCommitSpan,
  onContextMenuRequest,
}: PageCanvasProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState(eager);
  const [displayedUrl, setDisplayedUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const node = hostRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setInView(entries.some((entry) => entry.isIntersecting));
      },
      { root: rootRef.current, rootMargin: "800px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [rootRef]);

  const targetUrl =
    inView || eager
      ? pageImageUrl(docId, pageIndex, scalePercent, targetWidthPx, pageVersion)
      : null;

  useEffect(() => {
    if (!targetUrl || targetUrl === displayedUrl) return;
    let cancelled = false;
    const loader = new Image();
    loader.decoding = "async";
    loader.onload = () => {
      if (!cancelled) {
        setDisplayedUrl(targetUrl);
        setFailed(false);
      }
    };
    loader.onerror = () => {
      if (!cancelled) setFailed(true);
    };
    loader.src = targetUrl;
    return () => {
      cancelled = true;
    };
  }, [targetUrl, displayedUrl]);

  return (
    <div
      ref={hostRef}
      style={{
        left: x,
        top: y,
        width,
        height,
      }}
      className="absolute flex items-center justify-center border border-border-page bg-page shadow-paper"
    >
      {displayedUrl ? (
        <img
          src={displayedUrl}
          alt={`Page ${pageIndex + 1}`}
          draggable={false}
          className="animate-page-reveal h-full w-full select-none object-contain"
        />
      ) : (
        <span className="text-[13px] text-muted">
          {failed ? `Page ${pageIndex + 1} could not be rendered` : `Rendering page ${pageIndex + 1}…`}
        </span>
      )}
      {searchMatches.length > 0 && (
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
      {editMode && (inView || eager) && (
        <TextEditOverlay
          docId={docId}
          pageIndex={pageIndex}
          page={page}
          pageVersion={pageVersion}
          zoom={zoom}
          pageText={pageText}
          activeSpanKey={activeSpanKey}
          onRequestTextMap={onRequestTextMap}
          onSelectSpan={onSelectSpan}
          onCommitSpan={onCommitSpan}
        />
      )}
      {!editMode && (inView || eager) && (
        <TextSelectionLayer
          docId={docId}
          pageIndex={pageIndex}
          page={page}
          pageVersion={pageVersion}
          pageWidthPx={width}
          pageHeightPx={height}
          pageText={pageText}
          onRequestTextMap={onRequestTextMap}
          onContextMenuRequest={onContextMenuRequest}
        />
      )}
    </div>
  );
});
