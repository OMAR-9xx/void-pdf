import { describe, expect, it } from "vitest";
import {
  fallbackReason,
  isUnsupportedEditability,
  pdfRectToOverlayStyle,
  shouldCommitSpanText,
  unsupportedReason,
} from "./editOverlay";
import type { PageInfo, PdfRect } from "./types";

function expectClose(actual: number, expected: number, label: string) {
  expect(Math.abs(actual - expected), `${label}: expected ${expected}, got ${actual}`).toBeLessThan(
    1e-3,
  );
}

describe("pdfRectToOverlayStyle", () => {
  const bbox: PdfRect = { left: 80, bottom: 120, right: 210, top: 145 };

  it("maps unrotated PDF points (0 deg) including crop origin", () => {
    const page: PageInfo = {
      widthPt: 200,
      heightPt: 300,
      rotation: 0,
      cropLeftPt: 50,
      cropBottomPt: 60,
    };
    const r = pdfRectToOverlayStyle(bbox, page);
    // a in [0.15, 0.80], b in [0.20, 0.2833] => u = a, v = 1 - b
    expectClose(r.leftPct, 15, "left");
    expectClose(r.widthPct, 65, "width");
    expectClose(r.topPct, (1 - 85 / 300) * 100, "top");
    expectClose(r.heightPct, (25 / 300) * 100, "height");
  });

  it("maps 90 degree rotation swapping width and height axes", () => {
    const page: PageInfo = {
      widthPt: 300,
      heightPt: 200,
      rotation: 90,
      cropLeftPt: 50,
      cropBottomPt: 60,
    };
    const r = pdfRectToOverlayStyle(bbox, page);
    // 90 deg: u = b, v = a
    expectClose(r.leftPct, 20, "left");
    expectClose(r.widthPct, (25 / 300) * 100, "width");
    expectClose(r.topPct, 15, "top");
    expectClose(r.heightPct, 65, "height");
  });

  it("maps 180 degree rotation inverting both axes", () => {
    const page: PageInfo = {
      widthPt: 200,
      heightPt: 300,
      rotation: 180,
      cropLeftPt: 50,
      cropBottomPt: 60,
    };
    const r = pdfRectToOverlayStyle(bbox, page);
    // 180 deg: u = 1 - a, v = b
    expectClose(r.leftPct, 20, "left");
    expectClose(r.widthPct, 65, "width");
    expectClose(r.topPct, 20, "top");
    expectClose(r.heightPct, (25 / 300) * 100, "height");
  });

  it("maps 270 degree rotation swapping and inverting axes", () => {
    const page: PageInfo = {
      widthPt: 300,
      heightPt: 200,
      rotation: 270,
      cropLeftPt: 50,
      cropBottomPt: 60,
    };
    const r = pdfRectToOverlayStyle(bbox, page);
    // 270 deg: u = 1 - b, v = 1 - a
    expectClose(r.leftPct, (1 - 85 / 300) * 100, "left");
    expectClose(r.widthPct, (25 / 300) * 100, "width");
    expectClose(r.topPct, 20, "top");
    expectClose(r.heightPct, 65, "height");
  });

  it("handles editability classification helpers", () => {
    expect(isUnsupportedEditability("Direct")).toBe(false);
    expect(fallbackReason("Direct")).toBeNull();
    expect(unsupportedReason("Direct")).toBeNull();

    const fb = { RequiresFontFallback: { reason: "subsetted" } };
    expect(isUnsupportedEditability(fb)).toBe(false);
    expect(fallbackReason(fb)).toBe("subsetted");
    expect(unsupportedReason(fb)).toBeNull();

    const unsup = { Unsupported: { reason: "OCR layer" } };
    expect(isUnsupportedEditability(unsup)).toBe(true);
    expect(fallbackReason(unsup)).toBeNull();
    expect(unsupportedReason(unsup)).toBe("OCR layer");
  });

  it("treats clearing a non-empty span to empty string as a deletion commit", () => {
    expect(shouldCommitSpanText("Hello", "")).toBe(true);
    expect(shouldCommitSpanText("Hello", "Hello")).toBe(false);
    expect(shouldCommitSpanText("Hello", "World")).toBe(true);
    expect(shouldCommitSpanText("", "")).toBe(false);
  });
});
