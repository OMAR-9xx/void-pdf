import { describe, expect, it } from "vitest";
import {
  createDemoDocument,
  demoCoverAndReplaceOcrWord,
  demoDetectPageOcrStatus,
  demoExtractPageText,
  demoRedo,
  demoRunOcrOnPages,
  demoSamplePageBgColor,
  demoUndo,
} from "./demo";
import { buildOcrCoverStyle, expandedRect, standard14FontFamily } from "./ocr";
import type { TextSpan } from "./types";

function makeOcrSpan(overrides: Partial<TextSpan> = {}): TextSpan {
  return {
    id: { page_index: 0, object_index: 1, stream_op_index: 1 },
    page_index: 0,
    text: "Scanned",
    bbox: { left: 10, bottom: 20, right: 70, top: 34 },
    font: {
      resource_name: "/VoidOcrF1",
      base_font: "Helvetica",
      size_pt: 12,
      is_subset: false,
      encoding: "WinAnsiEncoding",
      is_non_winansi: false,
      is_embedded: false,
    },
    editability: { Unsupported: { reason: "Invisible text object (e.g. OCR layer)" } },
    is_ocr: true,
    ...overrides,
  };
}

describe("ocr helpers", () => {
  it("maps font families and bold/italic to Standard-14 names", () => {
    expect(standard14FontFamily("Helvetica", false, false)).toBe("Helvetica");
    expect(standard14FontFamily("Helvetica", true, false)).toBe("Helvetica-Bold");
    expect(standard14FontFamily("Times-Roman", true, true)).toBe("Times-BoldItalic");
    expect(standard14FontFamily("Courier", false, true)).toBe("Courier-Oblique");
    expect(standard14FontFamily("Unknown", true, true)).toBe("Helvetica-BoldOblique");
  });

  it("expands word rects and builds a cover style from inline overrides", () => {
    expect(expandedRect({ left: 10, bottom: 20, right: 70, top: 34 }, 1)).toEqual({
      left: 9,
      bottom: 19,
      right: 71,
      top: 35,
    });
    const span = makeOcrSpan();
    const defaults = buildOcrCoverStyle(span, null, [0.9, 0.9, 0.85]);
    expect(defaults).toEqual({
      bg_rgb: [0.9, 0.9, 0.85],
      fg_rgb: [0.12, 0.16, 0.22],
      font_family: "Helvetica",
      font_size: 12,
    });
    const styled = buildOcrCoverStyle(
      span,
      { font_family: "Times-Roman", font_size: 18, color_rgb: [0.1, 0.2, 0.3], bold: true, italic: true },
      [1, 1, 1],
    );
    expect(styled.font_family).toBe("Times-BoldItalic");
    expect(styled.font_size).toBe(18);
    expect(styled.fg_rgb).toEqual([0.1, 0.2, 0.3]);
  });
});

describe("demo OCR flow", () => {
  it("detects the scanned page, applies OCR, and cover-replaces undoably", async () => {
    const doc = createDemoDocument();
    const docId = doc.docId;
    const before = demoDetectPageOcrStatus(docId, 2);
    expect(before.is_likely_scanned).toBe(true);
    expect(before.has_ocr_layer).toBe(false);
    expect(demoDetectPageOcrStatus(docId, 0).is_likely_scanned).toBe(false);

    const progress: number[] = [];
    const results = await demoRunOcrOnPages(docId, [2], "en-US", (payload) =>
      progress.push(payload.current),
    );
    expect(results).toHaveLength(1);
    expect(results[0].layer.words_added).toBeGreaterThan(0);
    expect(progress).toEqual([1]);
    const afterOcr = demoDetectPageOcrStatus(docId, 2);
    expect(afterOcr.has_ocr_layer).toBe(true);
    expect(afterOcr.is_likely_scanned).toBe(false);

    const page = demoExtractPageText(docId, 2);
    const ocrSpan = page.spans.find((span) => span.is_ocr && span.text === "Scanned");
    expect(ocrSpan).toBeDefined();
    const bg = demoSamplePageBgColor(docId, 2, ocrSpan!.bbox);
    expect(bg).toHaveLength(3);

    const replaced = demoCoverAndReplaceOcrWord(
      docId,
      2,
      ocrSpan!.bbox,
      ocrSpan!.text,
      "Patched",
      {
        bg_rgb: bg,
        fg_rgb: [0.1, 0.1, 0.1],
        font_family: "Helvetica",
        font_size: 14,
      },
    );
    expect(replaced.is_dirty).toBe(true);
    expect(replaced.page_text.spans.find((s) => s.id.object_index === ocrSpan!.id.object_index)?.text).toBe(
      "Patched",
    );

    demoUndo(docId);
    expect(demoExtractPageText(docId, 2).spans.find((s) => s.id.object_index === ocrSpan!.id.object_index)?.text).toBe(
      "Scanned",
    );
    demoUndo(docId);
    expect(demoExtractPageText(docId, 2).spans.some((s) => s.is_ocr)).toBe(false);
    demoRedo(docId);
    expect(demoExtractPageText(docId, 2).spans.find((s) => s.id.object_index === ocrSpan!.id.object_index)?.text).toBe(
      "Scanned",
    );
    demoRedo(docId);
    expect(demoExtractPageText(docId, 2).spans.find((s) => s.id.object_index === ocrSpan!.id.object_index)?.text).toBe(
      "Patched",
    );
  });
});