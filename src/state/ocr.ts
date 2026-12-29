import type { OcrCoverStyleInput, PdfRect, TextSpan, TextStyleOverride } from "./types";
import { swatchById } from "./annotations";

/** Maps the UI font family plus bold/italic flags to a Standard-14 PDF BaseFont name. */
export function standard14FontFamily(
  family: string | null | undefined,
  bold: boolean,
  italic: boolean,
): string {
  if (family === "Times-Roman") {
    if (bold && italic) return "Times-BoldItalic";
    if (bold) return "Times-Bold";
    if (italic) return "Times-Italic";
    return "Times-Roman";
  }
  if (family === "Courier") {
    if (bold && italic) return "Courier-BoldOblique";
    if (bold) return "Courier-Bold";
    if (italic) return "Courier-Oblique";
    return "Courier";
  }
  if (bold && italic) return "Helvetica-BoldOblique";
  if (bold) return "Helvetica-Bold";
  if (italic) return "Helvetica-Oblique";
  return "Helvetica";
}

/** Expands a word rectangle like the backend Cover & Replace bleed. */
export function expandedRect(rect: PdfRect, bleed: number): PdfRect {
  return {
    left: rect.left - bleed,
    bottom: rect.bottom - bleed,
    right: rect.right + bleed,
    top: rect.top + bleed,
  };
}

function familyFromSpan(span: TextSpan): string {
  const base = span.font.base_font.toLowerCase();
  if (base.startsWith("times")) return "Times-Roman";
  if (base.startsWith("courier")) return "Courier";
  return "Helvetica";
}

/** Builds the `cover_and_replace_text` style payload from the inline editor controls. */
export function buildOcrCoverStyle(
  span: TextSpan,
  style: TextStyleOverride | null,
  bgRgb: [number, number, number],
): OcrCoverStyleInput {
  const family = style?.font_family ?? familyFromSpan(span);
  const bold = Boolean(style?.bold);
  const italic = Boolean(style?.italic);
  const rawSize = style?.font_size;
  const fontSize =
    typeof rawSize === "number" && Number.isFinite(rawSize)
      ? Math.min(200, Math.max(4, rawSize))
      : Math.min(200, Math.max(4, span.font.size_pt || 12));
  return {
    bg_rgb: bgRgb,
    fg_rgb: style?.color_rgb ?? swatchById("neutral").rgb,
    font_family: standard14FontFamily(family, bold, italic),
    font_size: fontSize,
  };
}
