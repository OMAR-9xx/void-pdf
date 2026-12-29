import type { PageAnnotation, PdfRect } from "./types";

export type EditTool = "text" | "addText" | "highlight" | "underline" | "strikeOut";

export type FontFamilyId = "Helvetica" | "Times-Roman" | "Courier";

export interface AnnotationSwatch {
  id: "yellow" | "amber" | "green" | "blue" | "lavender" | "pink" | "coral" | "slate" | "neutral" | "white";
  label: string;
  cssClass: string;
  rgb: [number, number, number];
  /** Hex literal kept strictly inside pure state module for demo SVG payloads. */
  hex: string;
}

export const ANNOTATION_SWATCHES: AnnotationSwatch[] = [
  { id: "yellow", label: "Yellow", cssClass: "bg-swatch-yellow", rgb: [0.98, 0.8, 0.08], hex: "#facc15" },
  { id: "amber", label: "Amber", cssClass: "bg-swatch-amber", rgb: [0.96, 0.62, 0.04], hex: "#f59e0b" },
  { id: "green", label: "Mint Green", cssClass: "bg-swatch-green", rgb: [0.29, 0.87, 0.5], hex: "#4ade80" },
  { id: "blue", label: "Sky Blue", cssClass: "bg-swatch-blue", rgb: [0.38, 0.65, 0.98], hex: "#60a5fa" },
  { id: "lavender", label: "Lavender", cssClass: "bg-swatch-lavender", rgb: [0.65, 0.55, 0.98], hex: "#a78bfa" },
  { id: "pink", label: "Rose Pink", cssClass: "bg-swatch-pink", rgb: [0.96, 0.45, 0.71], hex: "#f472b6" },
  { id: "coral", label: "Coral Red", cssClass: "bg-swatch-coral", rgb: [0.98, 0.44, 0.52], hex: "#fb7185" },
  { id: "slate", label: "Slate Gray", cssClass: "bg-swatch-slate", rgb: [0.39, 0.45, 0.55], hex: "#64748b" },
  { id: "neutral", label: "Ink Black", cssClass: "bg-swatch-neutral", rgb: [0.12, 0.16, 0.22], hex: "#1f2937" },
  { id: "white", label: "White", cssClass: "bg-swatch-white", rgb: [0.97, 0.98, 0.99], hex: "#f8fafc" },
];

/** Sentinel id for the native color-picker custom color (not in the curated list). */
export type EditColorId = AnnotationSwatch["id"] | "custom";

/** Initial value for the native color picker when no custom color was saved yet. */
export const DEFAULT_CUSTOM_COLOR_HEX = "#f59e0b";

export const FONT_FAMILY_OPTIONS: { id: FontFamilyId; label: string }[] = [
  { id: "Helvetica", label: "Helvetica (Sans)" },
  { id: "Times-Roman", label: "Times New Roman (Serif)" },
  { id: "Courier", label: "Courier (Mono)" },
];

export function swatchById(id: AnnotationSwatch["id"]): AnnotationSwatch {
  return ANNOTATION_SWATCHES.find((s) => s.id === id) ?? ANNOTATION_SWATCHES[0];
}

/**
 * Resolves the active edit color to normalized RGB. `"custom"` uses the hex from
 * the native color picker (falling back to the first swatch when invalid).
 */
export function resolveEditColorRgb(
  id: EditColorId,
  customHex: string | null,
): [number, number, number] {
  if (id === "custom") {
    return (customHex ? hexToRgb(customHex) : null) ?? swatchById("yellow").rgb;
  }
  return swatchById(id).rgb;
}

export function rgbToHex(rgb: [number, number, number]): string {
  const toHex = (v: number) =>
    Math.min(255, Math.max(0, Math.round(v * 255)))
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`;
}

/** Parses `#rrggbb` (or `#rgb`) into normalized 0..1 RGB channels; returns null on bad input. */
export function hexToRgb(hex: string): [number, number, number] | null {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  let body = match[1];
  if (body.length === 3) {
    body = body[0] + body[0] + body[1] + body[1] + body[2] + body[2];
  }
  return [
    parseInt(body.slice(0, 2), 16) / 255,
    parseInt(body.slice(2, 4), 16) / 255,
    parseInt(body.slice(4, 6), 16) / 255,
  ];
}

export function annotationKey(annot: PageAnnotation): string {
  return `${annot.annot_id[0]}:${annot.annot_id[1]}`;
}

export function unionPdfRects(rects: PdfRect[]): PdfRect | null {
  if (rects.length === 0) return null;
  let left = Infinity;
  let bottom = Infinity;
  let right = -Infinity;
  let top = -Infinity;
  for (const rect of rects) {
    left = Math.min(left, rect.left, rect.right);
    right = Math.max(right, rect.left, rect.right);
    bottom = Math.min(bottom, rect.bottom, rect.top);
    top = Math.max(top, rect.bottom, rect.top);
  }
  return { left, bottom, right, top };
}

export function findAnnotationAtPdfPoint(
  annotations: PageAnnotation[],
  x: number,
  y: number,
): PageAnnotation | null {
  return (
    annotations.find((annot) =>
      annot.rects.some((rect) => {
        const left = Math.min(rect.left, rect.right);
        const right = Math.max(rect.left, rect.right);
        const bottom = Math.min(rect.bottom, rect.top);
        const top = Math.max(rect.bottom, rect.top);
        return x >= left && x <= right && y >= bottom && y <= top;
      }),
    ) ?? null
  );
}
