import { describe, expect, it } from "vitest";
import {
  detectFontFamily,
  detectFontStyle,
  displayNormalizedToPdf,
  fallbackReason,
  getFontBadgeState,
  isUnsupportedEditability,
  pdfRectToOverlayStyle,
  shouldCommitSpanText,
  stripSubsetPrefix,
  unsupportedReason,
  utf16ToScalarIndex,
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

describe("displayNormalizedToPdf", () => {
  it("inverts the 0-degree mapping including the crop origin", () => {
    const page: PageInfo = { widthPt: 200, heightPt: 300, rotation: 0, cropLeftPt: 50, cropBottomPt: 60 };
    // u=0.25, v=0.75 -> a=0.25, b=0.25 -> x=50+50=100, y=60+75=135
    const p = displayNormalizedToPdf(0.25, 0.75, page);
    expectClose(p.x, 100, "x");
    expectClose(p.y, 135, "y");
  });

  it("inverts 90/180/270 rotations using unrotated (swapped) dimensions", () => {
    const r90: PageInfo = { widthPt: 300, heightPt: 200, rotation: 90, cropLeftPt: 50, cropBottomPt: 60 };
    // 90 deg: a=v, b=u -> x=50+ (0.75*200)=200, y=60+(0.25*300)=135
    const p90 = displayNormalizedToPdf(0.25, 0.75, r90);
    expectClose(p90.x, 200, "x90");
    expectClose(p90.y, 135, "y90");

    const r180: PageInfo = { widthPt: 200, heightPt: 300, rotation: 180, cropLeftPt: 50, cropBottomPt: 60 };
    // 180 deg: a=1-u=0.75, b=v=0.75 -> x=50+150=200, y=60+225=285
    const p180 = displayNormalizedToPdf(0.25, 0.75, r180);
    expectClose(p180.x, 200, "x180");
    expectClose(p180.y, 285, "y180");

    const r270: PageInfo = { widthPt: 300, heightPt: 200, rotation: 270, cropLeftPt: 50, cropBottomPt: 60 };
    // 270 deg: a=1-v=0.25, b=1-u=0.75 -> x=50+50=100, y=60+225=285
    const p270 = displayNormalizedToPdf(0.25, 0.75, r270);
    expectClose(p270.x, 100, "x270");
    expectClose(p270.y, 285, "y270");
  });

  it("round-trips every rotation against pdfRectToOverlayStyle", () => {
    const bbox: PdfRect = { left: 80, bottom: 120, right: 210, top: 145 };
    const rotations: number[] = [0, 90, 180, 270];
    for (const rotation of rotations) {
      const swaps = rotation === 90 || rotation === 270;
      const page: PageInfo = {
        widthPt: swaps ? 300 : 200,
        heightPt: swaps ? 200 : 300,
        rotation,
        cropLeftPt: 50,
        cropBottomPt: 60,
      };
      const style = pdfRectToOverlayStyle(bbox, page);
      // Feed the rect's center back through the inverse mapping.
      const u = (style.leftPct + style.widthPct / 2) / 100;
      const v = (style.topPct + style.heightPct / 2) / 100;
      const p = displayNormalizedToPdf(u, v, page);
      const cx = (bbox.left + bbox.right) / 2;
      const cy = (bbox.bottom + bbox.top) / 2;
      expectClose(p.x, cx, `center x rot ${rotation}`);
      expectClose(p.y, cy, `center y rot ${rotation}`);
    }
  });

  it("keeps pre-fix (rotation-blind) math from passing: 90-degree click lands elsewhere", () => {
    // Regression guard for the audit item: a 90-degree rotated page must NOT
    // use display width/height directly. The old formula would give x=50+0.25*300=125.
    const page: PageInfo = { widthPt: 300, heightPt: 200, rotation: 90, cropLeftPt: 50, cropBottomPt: 60 };
    const p = displayNormalizedToPdf(0.25, 0.75, page);
    expect(Math.abs(p.x - 125)).toBeGreaterThan(1);
    expectClose(p.x, 200, "rotated x differs from naive mapping");
  });
});

describe("font detection helpers", () => {
  it("strips 6-uppercase subset prefixes and maps aliases to Standard-14 families", () => {
    expect(stripSubsetPrefix("ABCDEF+Inter-Bold")).toBe("Inter-Bold");
    expect(stripSubsetPrefix("Helvetica")).toBe("Helvetica");
    expect(detectFontFamily({ base_font: "ABCDEF+Inter-Bold" })).toBe("Helvetica");
    expect(detectFontFamily({ base_font: "ABCDEF+ArialMT" })).toBe("Helvetica");
    expect(detectFontFamily({ base_font: "LiberationSans-Regular" })).toBe("Helvetica");
    expect(detectFontFamily({ base_font: "TimesNewRomanPS-BoldItalicMT" })).toBe("Times-Roman");
    expect(detectFontFamily({ base_font: "Georgia" })).toBe("Times-Roman");
    expect(detectFontFamily({ base_font: "ABCDEF+LiberationMono-Italic" })).toBe("Courier");
    expect(detectFontFamily({ base_font: "Consolas" })).toBe("Courier");
  });

  it("detects bold and italic from names and backend descriptor flags", () => {
    expect(detectFontStyle({ base_font: "ABCDEF+Inter-Bold" })).toEqual({ bold: true, italic: false });
    expect(detectFontStyle({ base_font: "Helvetica-Bd" })).toEqual({ bold: true, italic: false });
    expect(detectFontStyle({ base_font: "Arial-SemiBold" })).toEqual({ bold: true, italic: false });
    expect(detectFontStyle({ base_font: "Courier-Obl" })).toEqual({ bold: false, italic: true });
    expect(detectFontStyle({ base_font: "TimesNewRomanPS-BoldItalicMT" })).toEqual({ bold: true, italic: true });
    expect(detectFontStyle({ base_font: "CustomFace", is_bold: true, is_italic: true })).toEqual({ bold: true, italic: true });
    expect(detectFontStyle({ base_font: "Inter-Regular" })).toEqual({ bold: false, italic: false });
  });

  it("classifies font badge states into hidden, mapped, and fallback", () => {
    const reason = "Subsetted font may lack required glyphs";

    // 1. Native Standard-14 (including subsetted prefix) -> hidden
    expect(getFontBadgeState({ base_font: "ABCDEF+Helvetica-Bold" }, reason)).toBeNull();
    expect(getFontBadgeState({ base_font: "Times-BoldItalic" }, reason)).toBeNull();
    expect(getFontBadgeState({ base_font: "XYZQWE+Courier-Oblique" }, reason)).toBeNull();
    expect(getFontBadgeState({ base_font: "ABCDEF+Inter-Bold" }, null)).toBeNull();

    // 2. Mapped alias / embedded non-Standard-14 -> subtle neutral hint
    expect(getFontBadgeState({ base_font: "ABCDEF+Inter-Bold" }, reason)).toEqual({
      kind: "mapped",
      label: "Mapped to Helvetica",
      title: "Embedded font 'Inter-Bold' isn't directly editable; edits use Helvetica-Bold",
    });
    expect(getFontBadgeState({ base_font: "ABCDEF+Georgia-Italic" }, reason)).toEqual({
      kind: "mapped",
      label: "Mapped to Times New Roman",
      title: "Embedded font 'Georgia-Italic' isn't directly editable; edits use Times-Italic",
    });

    // 3. Unrecognized font -> Fallback font warning with explicit tooltip
    expect(getFontBadgeState({ base_font: "ABCDEF+MysteryGlyphs" }, reason)).toEqual({
      kind: "fallback",
      label: "Fallback font",
      title: "Unknown font 'MysteryGlyphs' — edits will fall back to Helvetica (preserving detected Bold/Italic when applicable).",
    });

    // 4. Prefers authoritative backend font_match_status + resolved_standard_font directly
    expect(
      getFontBadgeState(
        {
          base_font: "ABCDEF+CustomSans",
          font_match_status: "mapped",
          resolved_standard_font: "Times-Bold",
        },
        reason,
      ),
    ).toEqual({
      kind: "mapped",
      label: "Mapped to Times New Roman",
      title: "Embedded font 'CustomSans' isn't directly editable; edits use Times-Bold",
    });
    expect(
      getFontBadgeState(
        {
          base_font: "ABCDEF+CustomFace",
          font_match_status: "native",
          resolved_standard_font: "Helvetica",
        },
        reason,
      ),
    ).toBeNull();
  });
});

describe("utf16ToScalarIndex", () => {
  it("maps BMP and surrogate-pair offsets to Unicode scalar indices", () => {
    expect(utf16ToScalarIndex("Northstar", 0)).toBe(0);
    expect(utf16ToScalarIndex("Northstar", 9)).toBe(9);
    expect(utf16ToScalarIndex("a😀b", 3)).toBe(2);
    expect(utf16ToScalarIndex("a😀b", 1)).toBe(1);
  });
});
