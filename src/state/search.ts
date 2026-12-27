import type { PdfRect } from "./types";

/** Estimates a tight substring bounding box within a single-line span bbox (demo preview only). */
export function estimateWordRect(
  spanText: string,
  spanBbox: PdfRect,
  start: number,
  end: number,
): PdfRect {
  const len = Math.max(1, spanText.length);
  const width = spanBbox.right - spanBbox.left;
  return {
    left: spanBbox.left + (width * start) / len,
    right: spanBbox.left + (width * end) / len,
    bottom: spanBbox.bottom,
    top: spanBbox.top,
  };
}

/** Cycles an active match index with wrap-around when stepping prev/next. */
export function stepSearchIndex(current: number, delta: 1 | -1, total: number): number {
  if (total <= 0) return 0;
  return (current + delta + total) % total;
}
