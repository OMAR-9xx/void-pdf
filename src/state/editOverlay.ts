import type { Editability, PageInfo, PdfRect } from "./types";

export interface OverlayPercentRect {
  leftPct: number;
  topPct: number;
  widthPct: number;
  heightPct: number;
}

function normalizeRotation(degrees: number): 0 | 90 | 180 | 270 {
  const mod = ((Math.round(degrees) % 360) + 360) % 360;
  if (mod === 90 || mod === 180 || mod === 270) return mod;
  return 0;
}

function pdfToDisplayNormalized(
  x: number,
  y: number,
  cropLeft: number,
  cropBottom: number,
  unrotatedW: number,
  unrotatedH: number,
  rotation: 0 | 90 | 180 | 270,
): [number, number] {
  const a = (x - cropLeft) / unrotatedW;
  const b = (y - cropBottom) / unrotatedH;
  switch (rotation) {
    case 0:
      return [a, 1 - b];
    case 90:
      return [b, a];
    case 180:
      return [1 - a, b];
    case 270:
      return [1 - b, 1 - a];
  }
}

/**
 * Maps a PDF-space bounding box (points, bottom-left origin) into percentage-based
 * overlay coordinates over the rendered (rotated) page container.
 * Mirrors `PageGeometry::unrotated_to_display_normalized` in `void-pdf-core`.
 */
export function pdfRectToOverlayStyle(bbox: PdfRect, page: PageInfo): OverlayPercentRect {
  const rotation = normalizeRotation(page.rotation);
  const swaps = rotation === 90 || rotation === 270;
  const unrotatedW = Math.max(1e-3, swaps ? page.heightPt : page.widthPt);
  const unrotatedH = Math.max(1e-3, swaps ? page.widthPt : page.heightPt);
  const cropLeft = page.cropLeftPt ?? 0;
  const cropBottom = page.cropBottomPt ?? 0;

  const [u1, v1] = pdfToDisplayNormalized(
    bbox.left,
    bbox.bottom,
    cropLeft,
    cropBottom,
    unrotatedW,
    unrotatedH,
    rotation,
  );
  const [u2, v2] = pdfToDisplayNormalized(
    bbox.right,
    bbox.top,
    cropLeft,
    cropBottom,
    unrotatedW,
    unrotatedH,
    rotation,
  );

  const minU = Math.min(u1, u2);
  const maxU = Math.max(u1, u2);
  const minV = Math.min(v1, v2);
  const maxV = Math.max(v1, v2);

  return {
    leftPct: minU * 100,
    topPct: minV * 100,
    widthPct: (maxU - minU) * 100,
    heightPct: (maxV - minV) * 100,
  };
}

/**
 * Maps normalized display coordinates `(u, v)` (top-left origin, post-`/Rotate`)
 * back to PDF points (bottom-left origin, accounting for the unrotated crop box).
 * Mirrors `PageGeometry::display_normalized_to_pdf` in `void-pdf-core`.
 */
export function displayNormalizedToPdf(
  u: number,
  v: number,
  page: PageInfo,
): { x: number; y: number } {
  const rotation = normalizeRotation(page.rotation);
  const swaps = rotation === 90 || rotation === 270;
  const unrotatedW = Math.max(1e-3, swaps ? page.heightPt : page.widthPt);
  const unrotatedH = Math.max(1e-3, swaps ? page.widthPt : page.heightPt);
  const cropLeft = page.cropLeftPt ?? 0;
  const cropBottom = page.cropBottomPt ?? 0;
  let a: number;
  let b: number;
  switch (rotation) {
    case 0:
      a = u;
      b = 1 - v;
      break;
    case 90:
      a = v;
      b = u;
      break;
    case 180:
      a = 1 - u;
      b = v;
      break;
    case 270:
      a = 1 - v;
      b = 1 - u;
      break;
  }
  return {
    x: cropLeft + a * unrotatedW,
    y: cropBottom + b * unrotatedH,
  };
}

export function isUnsupportedEditability(
  editability: Editability,
): editability is { Unsupported: { reason: string } } {
  return typeof editability === "object" && "Unsupported" in editability;
}

export function fallbackReason(editability: Editability): string | null {
  if (typeof editability === "object" && "RequiresFontFallback" in editability) {
    return editability.RequiresFontFallback.reason;
  }
  return null;
}

export function unsupportedReason(editability: Editability): string | null {
  if (isUnsupportedEditability(editability)) {
    return editability.Unsupported.reason;
  }
  return null;
}

/**
 * Returns whether committing `nextText` over `originalText` should invoke the backend.
 * Clearing a non-empty span to `""` is treated as an intentional text deletion commit.
 */
export function shouldCommitSpanText(originalText: string, nextText: string): boolean {
  return nextText !== originalText;
}
