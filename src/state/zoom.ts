import type { PageInfo, PageLayout, ScrollOffset } from "./types";

export const VIEW_MARGIN = 24;
export const PAGE_GAP = 12;
export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 8.0;
export const ZOOM_STEP = 1.25;
export const ZOOM_PRESETS = [0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 3.0, 4.0] as const;

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1.0;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

export function fitScale(
  width: number,
  height: number,
  maxWidth: number,
  maxHeight: number,
): number {
  if (width <= 0 || height <= 0 || maxWidth <= 0 || maxHeight <= 0) {
    return 1.0;
  }
  return Math.max(0.0001, Math.min(maxWidth / width, maxHeight / height));
}

export function computeFitZoom(
  pages: PageInfo[],
  mode: "fitWidth" | "fitPage",
  viewportWidth: number,
  viewportHeight: number,
): number {
  if (pages.length === 0 || viewportWidth <= 0 || viewportHeight <= 0) {
    return 1.0;
  }
  const maxWidth = pages.reduce((acc, p) => Math.max(acc, p.widthPt), 0);
  const maxHeight = pages.reduce((acc, p) => Math.max(acc, p.heightPt), 0);
  const usableW = Math.max(32, viewportWidth - 2 * VIEW_MARGIN - 12);
  const usableH = Math.max(32, viewportHeight - 2 * VIEW_MARGIN - 12);
  if (mode === "fitWidth") {
    return clampZoom(usableW / Math.max(1, maxWidth));
  }
  return clampZoom(fitScale(maxWidth, maxHeight, usableW, usableH));
}

/**
 * Converts a logical zoom + devicePixelRatio into an exact 1%-precision render scale
 * so WebView2 never stretches a down-rounded bitmap across fractional pixels.
 */
export function scalePercentForRender(zoom: number, devicePixelRatio: number): number {
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const raw = Math.round(clampZoom(zoom) * dpr * 100);
  return Math.min(2400, Math.max(10, raw));
}

/**
 * Exact physical pixel width for a page displayed at `cssWidthPx` on a `devicePixelRatio`
 * monitor, ensuring 1:1 pixel mapping with zero bilinear resampling.
 */
export function exactTargetWidthPx(cssWidthPx: number, devicePixelRatio: number): number {
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const scaled = Math.round(cssWidthPx * dpr);
  if (!Number.isFinite(scaled) || scaled <= 0) return 1;
  return Math.min(8192, Math.max(1, scaled));
}

/**
 * Converts a wheel/touchpad-pinch `deltaY` into a smooth multiplicative zoom factor.
 * Returns `1.0` for zero/non-finite deltas so horizontal pinch jitter never zooms out.
 */
export function wheelDeltaToZoomFactor(deltaY: number, deltaMode: number): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 1.0;
  const normalized =
    deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  // Precision touchpads emit small fractional pixel deltas (1–8px); mice emit ~100px.
  const factor = Math.exp(-normalized * 0.008);
  return Math.min(2.0, Math.max(0.5, factor));
}

export function buildContinuousLayout(
  pages: PageInfo[],
  zoom: number,
  viewportWidth: number,
): PageLayout {
  const maxWidth = pages.reduce((acc, p) => Math.max(acc, p.widthPt * zoom), 0);
  const contentWidth = Math.max(viewportWidth, maxWidth + 2 * VIEW_MARGIN);

  const slots = [];
  let y = VIEW_MARGIN;
  for (let i = 0; i < pages.length; i++) {
    const width = pages[i].widthPt * zoom;
    const height = pages[i].heightPt * zoom;
    slots.push({
      pageIndex: i,
      top: y,
      x: Math.max(0, (contentWidth - width) / 2),
      width,
      height,
    });
    y += height + PAGE_GAP;
  }

  const contentHeight = slots.length === 0 ? 2 * VIEW_MARGIN : y - PAGE_GAP + VIEW_MARGIN;
  return { slots, contentWidth, contentHeight };
}

export function mostVisiblePage(
  layout: PageLayout,
  viewportMinY: number,
  viewportMaxY: number,
): number {
  if (layout.slots.length === 0) return 0;
  let bestIdx = 0;
  let bestOverlap = -Infinity;
  for (const slot of layout.slots) {
    const overlap = Math.min(slot.top + slot.height, viewportMaxY) - Math.max(slot.top, viewportMinY);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestIdx = slot.pageIndex;
    }
  }
  return bestIdx;
}

/**
 * Computes the new single-axis scroll offset so the point under `anchor` (in viewport
 * coordinates) stays fixed when a centered-or-overflowing item scales from
 * `oldItemSize` to `newItemSize`.
 */
export function anchoredAxisScroll(
  oldScroll: number,
  oldItemSize: number,
  newItemSize: number,
  viewportSize: number,
  anchor: number,
  margin = VIEW_MARGIN,
): number {
  if (
    oldItemSize <= 0 ||
    newItemSize <= 0 ||
    viewportSize <= 0 ||
    !Number.isFinite(oldScroll) ||
    !Number.isFinite(oldItemSize) ||
    !Number.isFinite(newItemSize) ||
    !Number.isFinite(viewportSize) ||
    !Number.isFinite(anchor)
  ) {
    return 0;
  }
  const newContent = Math.max(viewportSize, newItemSize + 2 * margin);
  const maxScroll = Math.max(0, newContent - viewportSize);
  if (maxScroll <= 0) {
    return 0;
  }
  const oldContent = Math.max(viewportSize, oldItemSize + 2 * margin);
  const oldItemStart = (oldContent - oldItemSize) / 2;
  const newItemStart = (newContent - newItemSize) / 2;
  const rel = (oldScroll + anchor - oldItemStart) / oldItemSize;
  const newAnchorInContent = newItemStart + rel * newItemSize;
  return Math.min(maxScroll, Math.max(0, newAnchorInContent - anchor));
}

function mapContinuousY(oldLayout: PageLayout, newLayout: PageLayout, oldY: number): number {
  if (oldLayout.slots.length === 0) return oldY;
  if (oldY < oldLayout.slots[0].top) return oldY;

  for (let i = 0; i < oldLayout.slots.length; i++) {
    const oldSlot = oldLayout.slots[i];
    const newSlot = newLayout.slots[i];
    const oldBottom = oldSlot.top + oldSlot.height;
    if (oldY <= oldBottom) {
      const v = oldSlot.height > 0 ? (oldY - oldSlot.top) / oldSlot.height : 0;
      return newSlot.top + v * newSlot.height;
    }
    const nextOld = oldLayout.slots[i + 1];
    if (nextOld && oldY < nextOld.top) {
      return newSlot.top + newSlot.height + (oldY - oldBottom);
    }
  }

  const lastOld = oldLayout.slots[oldLayout.slots.length - 1];
  const lastNew = newLayout.slots[newLayout.slots.length - 1];
  return lastNew.top + lastNew.height + (oldY - (lastOld.top + lastOld.height));
}

export function anchoredContinuousScroll(
  pages: PageInfo[],
  oldZoom: number,
  newZoom: number,
  oldScroll: ScrollOffset,
  viewportWidth: number,
  viewportHeight: number,
  anchorX: number,
  anchorY: number,
): ScrollOffset {
  if (pages.length === 0 || oldZoom <= 0 || newZoom <= 0) {
    return { x: 0, y: 0 };
  }
  const maxWidthPt = pages.reduce((acc, p) => Math.max(acc, p.widthPt), 0);
  const x = anchoredAxisScroll(
    oldScroll.x,
    maxWidthPt * oldZoom,
    maxWidthPt * newZoom,
    viewportWidth,
    anchorX,
    VIEW_MARGIN,
  );

  const oldLayout = buildContinuousLayout(pages, oldZoom, viewportWidth);
  const newLayout = buildContinuousLayout(pages, newZoom, viewportWidth);
  const maxScrollY = Math.max(0, newLayout.contentHeight - viewportHeight);
  if (maxScrollY <= 0) {
    return { x, y: 0 };
  }
  const newAnchorY = mapContinuousY(oldLayout, newLayout, oldScroll.y + anchorY);
  const y = Math.min(maxScrollY, Math.max(0, newAnchorY - anchorY));
  return { x, y };
}

export function anchoredSingleScroll(
  page: PageInfo,
  oldZoom: number,
  newZoom: number,
  oldScroll: ScrollOffset,
  viewportWidth: number,
  viewportHeight: number,
  anchorX: number,
  anchorY: number,
): ScrollOffset {
  return {
    x: anchoredAxisScroll(
      oldScroll.x,
      page.widthPt * oldZoom,
      page.widthPt * newZoom,
      viewportWidth,
      anchorX,
      VIEW_MARGIN,
    ),
    y: anchoredAxisScroll(
      oldScroll.y,
      page.heightPt * oldZoom,
      page.heightPt * newZoom,
      viewportHeight,
      anchorY,
      VIEW_MARGIN,
    ),
  };
}
