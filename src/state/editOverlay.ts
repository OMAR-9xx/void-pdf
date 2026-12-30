import type { Editability, FontInfo, PageInfo, PdfRect } from "./types";
import type { FontFamilyId } from "./annotations";
import { standard14FontFamily } from "./ocr";

export interface OverlayPercentRect {
  leftPct: number;
  topPct: number;
  widthPct: number;
  heightPct: number;
}

/** Converts a JS UTF-16 selection offset into a Unicode scalar (`char`) index. */
export function utf16ToScalarIndex(text: string, utf16Index: number): number {
  let u16 = 0;
  let scalar = 0;
  for (const ch of text) {
    if (u16 >= utf16Index) return scalar;
    u16 += ch.length;
    scalar += 1;
  }
  return scalar;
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

const SUBSET_PREFIX_RE = /^[A-Z]{6}\+/;

const STANDARD_14_NAMES = new Set([
  "helvetica",
  "helvetica-bold",
  "helvetica-oblique",
  "helvetica-boldoblique",
  "times-roman",
  "times-bold",
  "times-italic",
  "times-bolditalic",
  "courier",
  "courier-bold",
  "courier-oblique",
  "courier-boldoblique",
]);

const SANS_ALIASES = [
  "helvetica",
  "helv",
  "arial",
  "liberationsans",
  "dejavusans",
  "inter",
  "roboto",
  "opensans",
  "notosans",
  "segoeui",
  "calibri",
  "verdana",
  "tahoma",
  "geneva",
  "sfpro",
  "sans",
];

const SERIF_ALIASES = [
  "times",
  "serif",
  "georgia",
  "garamond",
  "palatino",
  "cambria",
  "baskerville",
  "merriweather",
  "bookman",
  "charter",
  "minion",
  "caslon",
  "lora",
];

const MONO_ALIASES = [
  "courier",
  "cour",
  "mono",
  "consolas",
  "menlo",
  "fixed",
  "inconsolata",
  "jetbrains",
  "firacode",
  "sourcecode",
  "lucidaconsole",
  "andale",
];

export type FontBadgeState =
  | { kind: "mapped"; label: string; title: string }
  | { kind: "fallback"; label: "Fallback font"; title: string };

export function stripSubsetPrefix(name: string): string {
  return SUBSET_PREFIX_RE.test(name) ? name.slice(7) : name;
}

/** Infers a Standard-14 family from `base_font` aliases, or returns `null` if unrecognized. */
export function inferKnownFontFamily(font: Pick<FontInfo, "base_font">): FontFamilyId | null {
  const compact = stripSubsetPrefix(font.base_font)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  if (!compact) return null;
  if (MONO_ALIASES.some((alias) => compact.includes(alias))) return "Courier";
  if (SERIF_ALIASES.some((alias) => compact.includes(alias))) return "Times-Roman";
  if (SANS_ALIASES.some((alias) => compact.includes(alias))) return "Helvetica";
  return null;
}

export function detectFontFamily(font: Pick<FontInfo, "base_font" | "family">): FontFamilyId {
  const inferred = inferKnownFontFamily(font);
  if (inferred) return inferred;
  if (font.family === "Courier" || font.family === "Times-Roman" || font.family === "Helvetica") {
    return font.family;
  }
  return "Helvetica";
}

export function detectFontStyle(
  font: Pick<FontInfo, "base_font" | "is_bold" | "is_italic">,
): { bold: boolean; italic: boolean } {
  const stripped = stripSubsetPrefix(font.base_font);
  const compact = stripped.toLowerCase().replace(/[^a-z0-9]/g, "");
  const tokens = stripped
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
  const nameBold =
    ["bold", "semibold", "demibold", "demi", "heavy", "black", "extrabold", "ultrabold"].some((kw) =>
      compact.includes(kw),
    ) ||
    tokens.some((t) => t === "bd" || t === "b" || t.endsWith("bd")) ||
    stripped.endsWith("Bd") ||
    stripped.includes("BdIt") ||
    stripped.includes("BdObl") ||
    stripped.endsWith("-B");
  const nameItalic =
    ["italic", "oblique", "slanted", "inclined"].some((kw) => compact.includes(kw)) ||
    tokens.some((t) => t === "it" || t === "i" || t === "obl" || (t.endsWith("it") && t.length <= 4)) ||
    stripped.endsWith("It") ||
    stripped.endsWith("Obl") ||
    stripped.includes("BdIt") ||
    stripped.endsWith("-I");
  return {
    bold: Boolean(font.is_bold || nameBold),
    italic: Boolean(font.is_italic || nameItalic),
  };
}

/**
 * Classifies the editor badge for a span requiring font fallback.
 * Prefers `font_match_status` + `resolved_standard_font` from Rust font inspection
 * so the UI mirrors `resolve_fallback_standard_font` without guessing.
 */
export function getFontBadgeState(
  font: Pick<
    FontInfo,
    "base_font" | "family" | "is_bold" | "is_italic" | "resolved_standard_font" | "font_match_status"
  >,
  fallback: string | null,
): FontBadgeState | null {
  if (!fallback) return null;
  const stripped = stripSubsetPrefix(font.base_font).trim();
  const status =
    font.font_match_status ??
    (STANDARD_14_NAMES.has(stripped.toLowerCase())
      ? "native"
      : inferKnownFontFamily(font)
        ? "mapped"
        : "fallback");

  if (status === "native") {
    return null;
  }

  const { bold, italic } = detectFontStyle(font);
  if (status === "mapped") {
    const inferred = inferKnownFontFamily(font) ?? detectFontFamily(font);
    const targetVariant = font.resolved_standard_font || standard14FontFamily(inferred, bold, italic);
    const shortFamily = targetVariant.startsWith("Times")
      ? "Times New Roman"
      : targetVariant.startsWith("Courier")
        ? "Courier"
        : "Helvetica";
    return {
      kind: "mapped",
      label: `Mapped to ${shortFamily}`,
      title: `Embedded font '${stripped}' isn't directly editable; edits use ${targetVariant}`,
    };
  }

  return {
    kind: "fallback",
    label: "Fallback font",
    title: `Unknown font '${stripped}' — edits will fall back to Helvetica (preserving detected Bold/Italic when applicable).`,
  };
}
