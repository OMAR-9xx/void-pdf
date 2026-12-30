import { rgbToHex } from "./annotations";
import { expandedRect } from "./ocr";
import { estimateWordRect } from "./search";
import type {
  AnnotationKind,
  AnnotationResult,
  DocumentInfo,
  EditResult,
  OcrApplyResult,
  OcrCoverStyleInput,
  OcrLanguage,
  OcrPageStatus,
  OcrProgressPayload,
  OutlineItem,
  PageAnnotation,
  PageInfo,
  PageTextMap,
  PdfRect,
  SearchMatch,
  TextSpan,
  TextSpanId,
  TextStyleOverride,
} from "./types";

const DEMO_DOC_ID = 9001;
const PAGE_W_PT = 612;
const PAGE_H_PT = 792;
const PAGE_COUNT = 5;
const DEMO_SCANNED_PAGE_INDEX = 2;
const DEMO_SCAN_PAPER_HEX = "#f6f3ea";
const DEMO_SCAN_PAPER_RGB: [number, number, number] = [0.965, 0.953, 0.918];
const DEMO_SCAN_LINE_TEXTS = [
  "Scanned page text is searchable and editable.",
  "Run OCR to add an invisible text layer.",
  "Edit recognized words with Scan Patch.",
];

const SECTIONS = ["Reading Room", "Typography", "Layout", "Annotations", "Appendix"];

interface DemoAnnot {
  id: [number, number];
  kind: AnnotationKind;
  rects: PdfRect[];
  colorRgb: [number, number, number];
}

interface DemoAddedText {
  x: number;
  y: number;
  text: string;
  fontSize: number;
  colorHex: string;
  fontFamily?: string;
  bold?: boolean;
  italic?: boolean;
  /** Background cover rect for a Scan Patch edit (PDF user space). */
  coverRect?: PdfRect;
  bgHex?: string;
}

interface DemoSpanStyle {
  colorHex?: string;
  fontSize?: number;
  fontFamily?: string;
  bold?: boolean;
  italic?: boolean;
}

/** Maps a Standard-14 family id to an SVG/CSS font-family stack for demo rendering. */
function demoFontStack(family: string | undefined): string {
  switch (family) {
    case "Times-Roman":
      return "Times New Roman, Times, serif";
    case "Courier":
      return "Courier New, Courier, monospace";
    default:
      return "Helvetica, Arial, sans-serif";
  }
}

interface DemoPageState {
  info: PageInfo;
  textMap: PageTextMap;
  annots: DemoAnnot[];
  addedTexts: DemoAddedText[];
  styles: Record<number, DemoSpanStyle>;
  scanned: boolean;
  ocrApplied: boolean;
}

interface DemoHistoryEntry {
  kind: "text" | "annot" | "addText" | "ocr" | "ocrPatch";
  pageIndex: number;
  spanObjectIndex?: number;
  beforeText?: string;
  afterText?: string;
  annot?: DemoAnnot;
  annotAction?: "add" | "remove";
  addedText?: DemoAddedText;
  addedSpan?: TextSpan;
  addedSpans?: TextSpan[];
  beforeStateId: number;
  afterStateId: number;
}

interface DemoDocState {
  path: string;
  pages: DemoPageState[];
  undoStack: DemoHistoryEntry[];
  redoStack: DemoHistoryEntry[];
  nextStateId: number;
  currentStateId: number;
  savedStateId: number;
  nextAnnotId: number;
}

const demoDocs = new Map<number, DemoDocState>();
const demoOcrCancellations = new Set<number>();

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildInitialPageSpans(pageIndex: number): PageTextMap {
  const section = SECTIONS[pageIndex % SECTIONS.length];
  const spans: TextSpan[] = [
    {
      id: { page_index: pageIndex, object_index: 0, stream_op_index: 2 },
      page_index: pageIndex,
      text: "Void PDF · Sample Document",
      bbox: { left: 108, bottom: 676, right: 368, top: 697 },
      font: {
        resource_name: "/F2",
        base_font: "ABCDEF+Inter-Regular",
        size_pt: 17,
        is_subset: true,
        encoding: "WinAnsiEncoding",
        is_non_winansi: false,
        is_embedded: true,
      },
      editability: {
        RequiresFontFallback: {
          reason: "Subsetted font (ABCDEF+Inter-Regular) may lack required glyphs",
        },
      },
    },
    {
      id: { page_index: pageIndex, object_index: 1, stream_op_index: 5 },
      page_index: pageIndex,
      text: section,
      bbox: { left: 64, bottom: 602, right: 340, top: 640 },
      font: {
        resource_name: "/F1",
        base_font: "Helvetica",
        size_pt: 34,
        is_subset: false,
        encoding: "WinAnsiEncoding",
        is_non_winansi: false,
        is_embedded: false,
      },
      editability: "Direct",
    },
    {
      id: { page_index: pageIndex, object_index: 2, stream_op_index: null },
      page_index: pageIndex,
      text: `${pageIndex + 1} / ${PAGE_COUNT}`,
      bbox: { left: 492, bottom: 44, right: 548, top: 62 },
      font: {
        resource_name: "/F3",
        base_font: "OCR-Hidden",
        size_pt: 13,
        is_subset: false,
        encoding: "Identity-H",
        is_non_winansi: true,
        is_embedded: true,
      },
      editability: {
        Unsupported: {
          reason: "Invisible text object (e.g. OCR layer)",
        },
      },
    },
  ];
  return { page_index: pageIndex, spans };
}

function getDemoState(docId: number): DemoDocState {
  let state = demoDocs.get(docId);
  if (!state) {
    state = {
      path: "demo://void-pdf-sample-5-pages.pdf",
      pages: Array.from({ length: PAGE_COUNT }, (_, i) => ({
        info: {
          widthPt: PAGE_W_PT,
          heightPt: PAGE_H_PT,
          rotation: 0,
          cropLeftPt: 0,
          cropBottomPt: 0,
        },
        textMap:
          i === DEMO_SCANNED_PAGE_INDEX
            ? { page_index: i, spans: [] }
            : buildInitialPageSpans(i),
        annots: [],
        addedTexts: [],
        styles: {},
        scanned: i === DEMO_SCANNED_PAGE_INDEX,
        ocrApplied: false,
      })),
      undoStack: [],
      redoStack: [],
      nextStateId: 1,
      currentStateId: 0,
      savedStateId: 0,
      nextAnnotId: 1,
    };
    demoDocs.set(docId, state);
  }
  return state;
}

function clonePageMap(map: PageTextMap): PageTextMap {
  return {
    page_index: map.page_index,
    spans: map.spans.map((span) => ({
      ...span,
      id: { ...span.id },
      bbox: { ...span.bbox },
      font: { ...span.font },
    })),
  };
}

// Mirrors `encode_winansi` in crates/void-pdf-core/src/text_edit/mutate.rs.
const WINANSI_CP1252_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
const WINANSI_UNICODE_ALIASES = new Set([
  "\u200B", "\u200C", "\u200D", "\u200E", "\u200F", "\u2060", "\uFEFF",
  "\u2010", "\u2011", "\u2012", "\u2015", "\u201B", "\u201F", "\u2E3A", "\u2E3B",
  "\u2032", "\u2035", "\u2044", "\u210F", "\u2212", "\u2215",
  "\u2190", "\u2191", "\u2192", "\u2193", "\u2194", "\u21D0", "\u21D2", "\u21D4",
  "\u2200", "\u2202", "\u2205", "\u2206", "\u2207", "\u2208", "\u2209", "\u220F",
  "\u2211", "\u2217", "\u2219", "\u221A", "\u221E", "\u2227", "\u2228", "\u2229",
  "\u222A", "\u222B", "\u2243", "\u2245", "\u2248", "\u224A", "\u2260", "\u2261",
  "\u2263", "\u2264", "\u2265", "\u2266", "\u2267", "\u22C5", "\u22C6", "\u2A7D",
  "\u2A7E",
  "ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩαβγδεζηθικλμνξοπρςστυφχψω",
]);

function isWinAnsiEncodableChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  if (code <= 0xff || (code >= 0xfe00 && code <= 0xfe0f)) return true;
  return WINANSI_CP1252_EXTRA.includes(ch) || WINANSI_UNICODE_ALIASES.has(ch);
}

function assertWinAnsi(text: string): void {
  for (const ch of text.normalize("NFC")) {
    if (isWinAnsiEncodableChar(ch)) continue;
    const nfkc = ch.normalize("NFKC");
    if (nfkc !== ch && [...nfkc].every(isWinAnsiEncodableChar)) continue;
    const code = ch.codePointAt(0) ?? 0;
    throw new Error(
      `Invalid input: character '${ch}' (U+${code.toString(16).toUpperCase().padStart(4, "0")}) is not supported by WinAnsi encoding`,
    );
  }
}

/** Dev-only preview mode: `/?demo=1` outside Tauri seeds a mock document. */
export function isDemoMode(): boolean {
  return (
    import.meta.env.DEV &&
    typeof window !== "undefined" &&
    !("__TAURI_INTERNALS__" in window) &&
    new URLSearchParams(window.location.search).get("demo") === "1"
  );
}

export function createDemoDocument(): DocumentInfo {
  const state = getDemoState(DEMO_DOC_ID);
  return {
    docId: DEMO_DOC_ID,
    path: state.path,
    title: "Sample 5-Page Document.pdf",
    pages: state.pages.map((p) => ({ ...p.info })),
  };
}

let nextDemoDocId = DEMO_DOC_ID + 1;

export function demoOpenDocument(path: string): DocumentInfo {
  for (const [docId, existing] of demoDocs.entries()) {
    if (existing.path === path) {
      return {
        docId,
        path: existing.path,
        title: existing.path.split(/[\\/]/).pop() || "Demo Document.pdf",
        pages: existing.pages.map((p) => ({ ...p.info })),
      };
    }
  }
  const docId = nextDemoDocId++;
  const state = getDemoState(docId);
  state.path = path;
  return {
    docId,
    path,
    title: path.split(/[\\/]/).pop() || "Demo Document.pdf",
    pages: state.pages.map((p) => ({ ...p.info })),
  };
}

export function demoExtractPageText(docId: number, pageIndex: number): PageTextMap {
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  if (!page) {
    throw new Error(`page ${pageIndex + 1} is out of range`);
  }
  return clonePageMap(page.textMap);
}

function demoPageEditResult(state: DemoDocState, pageIndex: number): EditResult {
  const page = state.pages[pageIndex];
  if (!page) {
    throw new Error(`page ${pageIndex + 1} is out of range`);
  }
  return {
    page_index: pageIndex,
    page_text: clonePageMap(page.textMap),
    is_dirty: state.currentStateId !== state.savedStateId,
    can_undo: state.undoStack.length > 0,
    can_redo: state.redoStack.length > 0,
  };
}

function demoStandard14Family(name: string): {
  family: string;
  bold: boolean;
  italic: boolean;
} {
  const bold = name.includes("Bold");
  const italic = name.includes("Oblique") || name.includes("Italic");
  if (name.startsWith("Times")) return { family: "Times-Roman", bold, italic };
  if (name.startsWith("Courier")) return { family: "Courier", bold, italic };
  return { family: "Helvetica", bold, italic };
}

function demoScannedPageWords(pageIndex: number, startObjectIndex: number): TextSpan[] {
  const spans: TextSpan[] = [];
  let nextObject = startObjectIndex;
  let nextOp = 100 + startObjectIndex;

  const pushWord = (text: string, left: number, right: number, bottom: number, top: number) => {
    const size = Math.max(4, Math.min(200, (top - bottom) * 0.85));
    spans.push({
      id: {
        page_index: pageIndex,
        object_index: nextObject++,
        stream_op_index: nextOp++,
      },
      page_index: pageIndex,
      text,
      bbox: { left, bottom, right, top },
      font: {
        resource_name: "/VoidOcrF1",
        base_font: "Helvetica",
        size_pt: size,
        is_subset: false,
        encoding: "WinAnsiEncoding",
        is_non_winansi: false,
        is_embedded: false,
      },
      editability: { Unsupported: { reason: "Invisible text object (e.g. OCR layer)" } },
      is_ocr: true,
    });
  };

  const pushPhrase = (
    phrase: string,
    left: number,
    right: number,
    bottom: number,
    top: number,
  ) => {
    const words = phrase.split(/\s+/).filter(Boolean);
    if (words.length === 0) return;
    const gap = Math.min(6, (right - left) * 0.04);
    const totalChars = words.reduce((sum, word) => sum + word.length, 0);
    const usable = Math.max(1, right - left - gap * (words.length - 1));
    let cursor = left;
    for (const word of words) {
      const width = totalChars > 0 ? (word.length / totalChars) * usable : usable / words.length;
      pushWord(word, cursor, cursor + width, bottom, top);
      cursor += width + gap;
    }
  };

  pushPhrase("Void PDF · Sample Document", 108, 290, 676, 697);
  const section = SECTIONS[pageIndex % SECTIONS.length];
  pushPhrase(section, 64, 64 + Math.max(44, section.length * 18), 602, 640);
  pushPhrase(`${pageIndex + 1} / ${PAGE_COUNT}`, 515, 548, 44, 62);

  const charWidth = 7.6;
  const spaceWidth = 3.8;
  const fontSize = 15;
  DEMO_SCAN_LINE_TEXTS.forEach((line, lineIndex) => {
    const svgBaseline = 258 + lineIndex * 34;
    const baseline = PAGE_H_PT - svgBaseline;
    const bottom = baseline - fontSize * 0.25;
    const top = bottom + fontSize * 1.2;
    let x = 64;
    for (const word of line.split(/\s+/)) {
      const width = Math.max(2, word.length * charWidth);
      pushWord(word, x, x + width, bottom, top);
      x += width + spaceWidth;
    }
  });

  return spans;
}

export function demoGetOcrLanguages(): OcrLanguage[] {
  return [
    { tag: "en-US", displayName: "English (United States)" },
    { tag: "fr-FR", displayName: "French (France)" },
  ];
}

export function demoDetectPageOcrStatus(docId: number, pageIndex: number): OcrPageStatus {
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  if (!page) throw new Error(`page ${pageIndex + 1} is out of range`);
  const textCharCount = page.textMap.spans.reduce((sum, span) => sum + span.text.length, 0);
  const imageObjectCount = page.scanned ? 1 : 0;
  return {
    is_likely_scanned:
      imageObjectCount > 0 && textCharCount < 15 && !page.ocrApplied,
    has_ocr_layer: page.ocrApplied,
    image_object_count: imageObjectCount,
    text_char_count: textCharCount,
  };
}

export async function demoRunOcrOnPages(
  docId: number,
  pageIndices: number[],
  _languageTag: string | null,
  onProgress?: (payload: OcrProgressPayload) => void,
): Promise<OcrApplyResult[]> {
  const state = getDemoState(docId);
  demoOcrCancellations.delete(docId);
  const results: OcrApplyResult[] = [];
  const total = pageIndices.length;
  let current = 0;
  try {
    for (const pageIndex of pageIndices) {
      if (demoOcrCancellations.has(docId)) break;
      await new Promise((resolve) => setTimeout(resolve, 220));
      if (demoOcrCancellations.has(docId)) break;
      const page = state.pages[pageIndex];
      if (!page) throw new Error(`page ${pageIndex + 1} is out of range`);
      let wordsAdded = 0;
      if (page.scanned && !page.ocrApplied) {
        const addedSpans = demoScannedPageWords(pageIndex, page.textMap.spans.length);
        page.textMap.spans.push(...addedSpans);
        page.ocrApplied = true;
        wordsAdded = addedSpans.length;
        const beforeStateId = state.currentStateId;
        const afterStateId = state.nextStateId++;
        state.currentStateId = afterStateId;
        state.redoStack = [];
        state.undoStack.push({
          kind: "ocr",
          pageIndex,
          addedSpans,
          beforeStateId,
          afterStateId,
        });
      }
      current += 1;
      onProgress?.({
        docId,
        current,
        total,
        pageIndex,
        wordsAdded,
        skippedNonWinansi: 0,
      });
      results.push({
        layer: {
          page_index: pageIndex,
          words_added: wordsAdded,
          skipped_non_winansi: 0,
        },
        edit: demoPageEditResult(state, pageIndex),
      });
    }
  } finally {
    demoOcrCancellations.delete(docId);
  }
  return results;
}

export function demoCancelOcr(docId: number): void {
  demoOcrCancellations.add(docId);
}

export function demoSamplePageBgColor(
  docId: number,
  pageIndex: number,
  _rect: PdfRect,
): [number, number, number] {
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  if (!page) throw new Error(`page ${pageIndex + 1} is out of range`);
  return page.scanned ? [...DEMO_SCAN_PAPER_RGB] : [1, 1, 1];
}

export function demoCoverAndReplaceOcrWord(
  docId: number,
  pageIndex: number,
  targetRect: PdfRect,
  originalText: string,
  newText: string,
  style: OcrCoverStyleInput,
): EditResult {
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  if (!page) throw new Error(`page ${pageIndex + 1} is out of range`);
  assertWinAnsi(newText);

  const rect: PdfRect = {
    left: Math.min(targetRect.left, targetRect.right),
    bottom: Math.min(targetRect.bottom, targetRect.top),
    right: Math.max(targetRect.left, targetRect.right),
    top: Math.max(targetRect.bottom, targetRect.top),
  };
  const overlaps = (a: PdfRect, b: PdfRect) =>
    a.left < b.right && a.right > b.left && a.bottom < b.top && a.top > b.bottom;

  const cleanedOriginal = originalText.trim();
  let span: TextSpan | undefined;
  if (cleanedOriginal) {
    const matching = page.textMap.spans.filter(
      (candidate) =>
        candidate.is_ocr &&
        candidate.text.trim() === cleanedOriginal &&
        overlaps(candidate.bbox, rect),
    );
    span =
      matching[0] ??
      page.textMap.spans.find(
        (candidate) => candidate.is_ocr && candidate.text.trim() === cleanedOriginal,
      );
    if (!span) {
      throw new Error(
        `OCR word "${cleanedOriginal}" was not found in the page OCR layer`,
      );
    }
  }

  const beforeText = span?.text;
  if (span) span.text = newText;

  const { family, bold, italic } = demoStandard14Family(style.font_family);
  const fontSize = Number.isFinite(style.font_size)
    ? Math.min(200, Math.max(4, style.font_size))
    : 12;
  const patch: DemoAddedText = {
    x: rect.left,
    y: rect.bottom + fontSize * 0.21,
    text: newText,
    fontSize,
    colorHex: rgbToHex(style.fg_rgb),
    fontFamily: family,
    bold,
    italic,
    coverRect: expandedRect(rect, 1),
    bgHex: rgbToHex(style.bg_rgb),
  };
  page.addedTexts.push(patch);

  const beforeStateId = state.currentStateId;
  const afterStateId = state.nextStateId++;
  state.currentStateId = afterStateId;
  state.redoStack = [];
  state.undoStack.push({
    kind: "ocrPatch",
    pageIndex,
    spanObjectIndex: span?.id.object_index,
    beforeText,
    afterText: newText,
    addedText: patch,
    beforeStateId,
    afterStateId,
  });

  return demoPageEditResult(state, pageIndex);
}

export function demoListPageAnnotations(docId: number, pageIndex: number): PageAnnotation[] {
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  if (!page) {
    throw new Error(`page ${pageIndex + 1} is out of range`);
  }
  return page.annots.map((annot) => ({
    annot_id: [annot.id[0], annot.id[1]],
    kind: annot.kind,
    rects: annot.rects.map((rect) => ({ ...rect })),
  }));
}

/** Lightweight word-level mock mirroring native PDFium `search_document` for `?demo=1`. */
export function demoSearchDocument(
  docId: number,
  query: string,
  caseSensitive: boolean,
): SearchMatch[] {
  if (!query.trim()) return [];
  const state = getDemoState(docId);
  const needle = caseSensitive ? query : query.toLowerCase();
  const matches: SearchMatch[] = [];

  for (let pageIndex = 0; pageIndex < state.pages.length; pageIndex += 1) {
    const page = state.pages[pageIndex];
    for (const span of page.textMap.spans) {
      const haystack = caseSensitive ? span.text : span.text.toLowerCase();
      let fromIndex = 0;
      while (fromIndex <= haystack.length - needle.length) {
        const hit = haystack.indexOf(needle, fromIndex);
        if (hit === -1) break;
        matches.push({
          page_index: pageIndex,
          rects: [estimateWordRect(span.text, span.bbox, hit, hit + needle.length)],
          match_index: matches.length,
        });
        fromIndex = hit + Math.max(1, needle.length);
      }
    }
  }
  return matches;
}

export function demoEditTextSpan(
  docId: number,
  pageIndex: number,
  spanId: TextSpanId,
  newText: string,
  style?: TextStyleOverride | null,
): EditResult {
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  if (!page) {
    throw new Error(`page ${pageIndex + 1} is out of range`);
  }
  const span = page.textMap.spans.find(
    (s) => s.id.page_index === spanId.page_index && s.id.object_index === spanId.object_index,
  );
  if (!span) {
    throw new Error(`text span (object ${spanId.object_index}) not found on page ${pageIndex + 1}`);
  }
  assertWinAnsi(newText);

  const unsupported =
    typeof span.editability === "object" && "Unsupported" in span.editability && !span.is_ocr;
  if (unsupported) {
    // Cover & Replace fallback mirrors the Rust backend for unmapped/subsetted spans.
    const beforeText = span.text;
    span.text = newText;
    const fontSize =
      style?.font_size && Number.isFinite(style.font_size)
        ? Math.min(200, Math.max(4, style.font_size))
        : Math.min(200, Math.max(4, span.font.size_pt || 12));
    const baseName = style?.font_family ?? span.font.base_font;
    const parsed = demoStandard14Family(baseName);
    const patch: DemoAddedText = {
      x: span.bbox.left,
      y: span.bbox.bottom + fontSize * 0.21,
      text: newText,
      fontSize,
      colorHex: style?.color_rgb ? rgbToHex(style.color_rgb) : "#111827",
      fontFamily: parsed.family,
      bold: style?.bold ?? parsed.bold,
      italic: style?.italic ?? parsed.italic,
      coverRect: expandedRect(span.bbox, 1),
      bgHex: page.scanned ? DEMO_SCAN_PAPER_HEX : "#ffffff",
    };
    page.addedTexts.push(patch);
    const beforeStateId = state.currentStateId;
    const afterStateId = state.nextStateId++;
    state.currentStateId = afterStateId;
    state.redoStack = [];
    state.undoStack.push({
      kind: "ocrPatch",
      pageIndex,
      spanObjectIndex: span.id.object_index,
      beforeText,
      afterText: newText,
      addedText: patch,
      beforeStateId,
      afterStateId,
    });
    return demoPageEditResult(state, pageIndex);
  }

  const beforeText = span.text;
  span.text = newText;
  if (style) {
    const prev = page.styles[span.id.object_index];
    page.styles[span.id.object_index] = {
      colorHex: style.color_rgb ? rgbToHex(style.color_rgb) : prev?.colorHex,
      fontSize: style.font_size ?? prev?.fontSize,
      fontFamily: style.font_family ?? prev?.fontFamily,
      bold: style.bold ?? prev?.bold,
      italic: style.italic ?? prev?.italic,
    };
  }

  const beforeStateId = state.currentStateId;
  const afterStateId = state.nextStateId++;
  state.currentStateId = afterStateId;
  state.redoStack = [];
  state.undoStack.push({
    kind: "text",
    pageIndex,
    spanObjectIndex: span.id.object_index,
    beforeText,
    afterText: newText,
    beforeStateId,
    afterStateId,
  });

  return {
    page_index: pageIndex,
    page_text: clonePageMap(page.textMap),
    is_dirty: state.currentStateId !== state.savedStateId,
    can_undo: state.undoStack.length > 0,
    can_redo: state.redoStack.length > 0,
  };
}

export function demoAddAnnotation(
  docId: number,
  pageIndex: number,
  kind: AnnotationKind,
  rects: PdfRect[],
  colorRgb: [number, number, number],
): AnnotationResult {
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  if (!page) throw new Error(`page ${pageIndex + 1} is out of range`);
  const annot: DemoAnnot = {
    id: [state.nextAnnotId++, 0],
    kind,
    rects: rects.map((r) => ({ ...r })),
    colorRgb,
  };
  page.annots.push(annot);

  const beforeStateId = state.currentStateId;
  const afterStateId = state.nextStateId++;
  state.currentStateId = afterStateId;
  state.redoStack = [];
  state.undoStack.push({
    kind: "annot",
    pageIndex,
    annot,
    annotAction: "add",
    beforeStateId,
    afterStateId,
  });

  return {
    edit: {
      page_index: pageIndex,
      page_text: clonePageMap(page.textMap),
      is_dirty: state.currentStateId !== state.savedStateId,
      can_undo: state.undoStack.length > 0,
      can_redo: state.redoStack.length > 0,
    },
    annot_id: annot.id,
  };
}

export function demoRemoveAnnotation(
  docId: number,
  pageIndex: number,
  annotId: [number, number],
): EditResult {
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  if (!page) throw new Error(`page ${pageIndex + 1} is out of range`);
  const annot = page.annots.find((a) => a.id[0] === annotId[0] && a.id[1] === annotId[1]);
  if (!annot) throw new Error("annotation not found on page");
  page.annots = page.annots.filter((a) => a !== annot);
  const beforeStateId = state.currentStateId;
  const afterStateId = state.nextStateId++;
  state.currentStateId = afterStateId;
  state.redoStack = [];
  state.undoStack.push({
    kind: "annot",
    pageIndex,
    annot,
    annotAction: "remove",
    beforeStateId,
    afterStateId,
  });
  return {
    page_index: pageIndex,
    page_text: clonePageMap(page.textMap),
    is_dirty: state.currentStateId !== state.savedStateId,
    can_undo: state.undoStack.length > 0,
    can_redo: state.redoStack.length > 0,
  };
}

export function demoAddTextBox(
  docId: number,
  pageIndex: number,
  x: number,
  y: number,
  text: string,
  fontFamily: string,
  fontSize: number,
  colorRgb: [number, number, number],
  bold: boolean,
  italic: boolean,
): EditResult {
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  if (!page) throw new Error(`page ${pageIndex + 1} is out of range`);
  assertWinAnsi(text);
  const added: DemoAddedText = {
    x,
    y,
    text,
    fontSize,
    colorHex: rgbToHex(colorRgb),
    fontFamily,
    bold,
    italic,
  };
  page.addedTexts.push(added);

  const nextObjIdx = page.textMap.spans.length;
  const addedSpan: TextSpan = {
    id: { page_index: pageIndex, object_index: nextObjIdx, stream_op_index: nextObjIdx + 10 },
    page_index: pageIndex,
    text,
    bbox: { left: x, bottom: y, right: x + Math.max(40, text.length * fontSize * 0.55), top: y + fontSize },
    font: {
      resource_name: "/VoidFallbackHelv",
      base_font: fontFamily || "Helvetica",
      size_pt: fontSize,
      is_subset: false,
      encoding: "WinAnsiEncoding",
      is_non_winansi: false,
      is_embedded: false,
    },
    editability: "Direct",
  };
  page.textMap.spans.push(addedSpan);

  const beforeStateId = state.currentStateId;
  const afterStateId = state.nextStateId++;
  state.currentStateId = afterStateId;
  state.redoStack = [];
  state.undoStack.push({
    kind: "addText",
    pageIndex,
    addedText: added,
    addedSpan,
    beforeStateId,
    afterStateId,
  });

  return {
    page_index: pageIndex,
    page_text: clonePageMap(page.textMap),
    is_dirty: state.currentStateId !== state.savedStateId,
    can_undo: state.undoStack.length > 0,
    can_redo: state.redoStack.length > 0,
  };
}

export function demoRotatePage(docId: number, pageIndex: number, degrees: number): PageInfo[] {
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  if (!page) throw new Error(`page ${pageIndex + 1} is out of range`);
  const nextRot = ((page.info.rotation + degrees) % 360 + 360) % 360;
  const swaps = degrees === 90 || degrees === 270;
  page.info = {
    ...page.info,
    rotation: nextRot,
    widthPt: swaps ? page.info.heightPt : page.info.widthPt,
    heightPt: swaps ? page.info.widthPt : page.info.heightPt,
  };
  state.undoStack = [];
  state.redoStack = [];
  state.currentStateId = state.nextStateId++;
  return state.pages.map((p) => ({ ...p.info }));
}

export function demoDeletePages(docId: number, pageIndices: number[]): PageInfo[] {
  const state = getDemoState(docId);
  const toDelete = new Set(pageIndices);
  const kept = state.pages.filter((_, i) => !toDelete.has(i));
  if (kept.length === 0) {
    throw new Error("cannot remove every page; a PDF needs at least one page");
  }
  state.pages = kept;
  state.pages.forEach((p, idx) => {
    p.textMap.page_index = idx;
    p.textMap.spans.forEach((s) => {
      s.page_index = idx;
      s.id.page_index = idx;
    });
  });
  state.undoStack = [];
  state.redoStack = [];
  state.currentStateId = state.nextStateId++;
  return state.pages.map((p) => ({ ...p.info }));
}

export function demoReorderPages(docId: number, newOrder: number[]): PageInfo[] {
  const state = getDemoState(docId);
  if (newOrder.length !== state.pages.length) {
    throw new Error("reorder must list every page exactly once");
  }
  state.pages = newOrder.map((oldIdx, newIdx) => {
    const p = state.pages[oldIdx];
    p.textMap.page_index = newIdx;
    p.textMap.spans.forEach((s) => {
      s.page_index = newIdx;
      s.id.page_index = newIdx;
    });
    return p;
  });
  state.undoStack = [];
  state.redoStack = [];
  state.currentStateId = state.nextStateId++;
  return state.pages.map((p) => ({ ...p.info }));
}

export function demoGetOutline(): OutlineItem[] {
  return [
    {
      title: "1. Reading Room",
      page_index: 0,
      children: [
        { title: "1.1 Typography", page_index: 1, children: [] },
        { title: "1.2 Layout", page_index: 2, children: [] },
      ],
    },
    {
      title: "2. Annotations",
      page_index: 3,
      children: [],
    },
    {
      title: "3. Appendix",
      page_index: 4,
      children: [],
    },
  ];
}

export function demoUndo(docId: number): EditResult {
  const state = getDemoState(docId);
  const entry = state.undoStack.pop();
  if (!entry) throw new Error("Invalid input: nothing to undo");
  const page = state.pages[entry.pageIndex];
  if (entry.kind === "text" && entry.spanObjectIndex !== undefined) {
    const span = page.textMap.spans.find((s) => s.id.object_index === entry.spanObjectIndex);
    if (span && entry.beforeText !== undefined) span.text = entry.beforeText;
  } else if (entry.kind === "annot" && entry.annot) {
    if (entry.annotAction === "remove") {
      if (!page.annots.some((a) => a.id[0] === entry.annot!.id[0])) {
        page.annots.push(entry.annot);
      }
    } else {
      page.annots = page.annots.filter((a) => a.id[0] !== entry.annot!.id[0]);
    }
  } else if (entry.kind === "addText" && entry.addedText) {
    page.addedTexts = page.addedTexts.filter((t) => t !== entry.addedText);
    if (entry.addedSpan) {
      page.textMap.spans = page.textMap.spans.filter((s) => s !== entry.addedSpan);
    }
  } else if (entry.kind === "ocr" && entry.addedSpans) {
    const removed = new Set(entry.addedSpans.map((s) => s.id.object_index));
    page.textMap.spans = page.textMap.spans.filter((s) => !removed.has(s.id.object_index));
    page.ocrApplied = page.textMap.spans.some((s) => s.is_ocr);
  } else if (entry.kind === "ocrPatch") {
    if (entry.spanObjectIndex !== undefined && entry.beforeText !== undefined) {
      const span = page.textMap.spans.find((s) => s.id.object_index === entry.spanObjectIndex);
      if (span) span.text = entry.beforeText;
    }
    if (entry.addedText) {
      page.addedTexts = page.addedTexts.filter((t) => t !== entry.addedText);
    }
  }
  state.currentStateId = entry.beforeStateId;
  state.redoStack.push(entry);

  return {
    page_index: entry.pageIndex,
    page_text: clonePageMap(page.textMap),
    is_dirty: state.currentStateId !== state.savedStateId,
    can_undo: state.undoStack.length > 0,
    can_redo: state.redoStack.length > 0,
  };
}

export function demoRedo(docId: number): EditResult {
  const state = getDemoState(docId);
  const entry = state.redoStack.pop();
  if (!entry) throw new Error("Invalid input: nothing to redo");
  const page = state.pages[entry.pageIndex];
  if (entry.kind === "text" && entry.spanObjectIndex !== undefined) {
    const span = page.textMap.spans.find((s) => s.id.object_index === entry.spanObjectIndex);
    if (span && entry.afterText !== undefined) span.text = entry.afterText;
  } else if (entry.kind === "annot" && entry.annot) {
    if (entry.annotAction === "remove") {
      page.annots = page.annots.filter((a) => a.id[0] !== entry.annot!.id[0]);
    } else if (!page.annots.some((a) => a.id[0] === entry.annot!.id[0])) {
      page.annots.push(entry.annot);
    }
  } else if (entry.kind === "addText" && entry.addedText) {
    page.addedTexts.push(entry.addedText);
    if (entry.addedSpan && !page.textMap.spans.includes(entry.addedSpan)) {
      page.textMap.spans.push(entry.addedSpan);
    }
  } else if (entry.kind === "ocr" && entry.addedSpans) {
    for (const span of entry.addedSpans) {
      if (!page.textMap.spans.some((s) => s.id.object_index === span.id.object_index)) {
        page.textMap.spans.push(span);
      }
    }
    page.ocrApplied = true;
  } else if (entry.kind === "ocrPatch") {
    if (entry.spanObjectIndex !== undefined && entry.afterText !== undefined) {
      const span = page.textMap.spans.find((s) => s.id.object_index === entry.spanObjectIndex);
      if (span) span.text = entry.afterText;
    }
    if (entry.addedText && !page.addedTexts.includes(entry.addedText)) {
      page.addedTexts.push(entry.addedText);
    }
  }
  state.currentStateId = entry.afterStateId;
  state.undoStack.push(entry);

  return {
    page_index: entry.pageIndex,
    page_text: clonePageMap(page.textMap),
    is_dirty: state.currentStateId !== state.savedStateId,
    can_undo: state.undoStack.length > 0,
    can_redo: state.redoStack.length > 0,
  };
}

export function demoSaveDocument(docId: number, targetPath?: string): string {
  const state = getDemoState(docId);
  if (targetPath) {
    state.path = targetPath;
  }
  state.savedStateId = state.currentStateId;
  return state.path;
}

/** Lightweight placeholder page rendered as an inline SVG data URL reflecting demo edits & annotations. */
export function demoPageImageUrl(
  docId: number,
  pageIndex: number,
  scalePercent: number,
  version = 0,
): string {
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  const pageNumber = pageIndex + 1;
  const renderSpans = page ? page.textMap.spans.filter((span) => !span.is_ocr) : [];
  const subtitle = escapeXml(renderSpans[0]?.text ?? "Void PDF · Sample Document");
  const section = escapeXml(renderSpans[1]?.text ?? SECTIONS[pageIndex % SECTIONS.length]);
  const footer = escapeXml(renderSpans[2]?.text ?? `${pageNumber} / ${state.pages.length}`);
  const wPt = page?.info.widthPt ?? PAGE_W_PT;
  const hPt = page?.info.heightPt ?? PAGE_H_PT;
  const subStyle = page?.styles[0];
  const secStyle = page?.styles[1];
  const renderW = Math.max(1, Math.round((wPt * scalePercent) / 100));
  const renderH = Math.max(1, Math.round((hPt * scalePercent) / 100));

  const lines = page?.scanned
    ? DEMO_SCAN_LINE_TEXTS.map(
        (line, i) =>
          `<text x="64" y="${258 + i * 34}" font-family="Segoe UI, Arial, sans-serif" font-size="15" fill="#4b5563">${escapeXml(line)}</text>`,
      ).join("")
    : Array.from({ length: 13 }, (_, i) => {
        const width = 336 + ((i * 53 + pageNumber * 29) % 132);
        const y = 246 + i * 30;
        return `<rect x="64" y="${y}" width="${width}" height="9" rx="4.5" fill="#d9dee8"/>`;
      }).join("");

  const annotSvg = (page?.annots ?? [])
    .map((a) => {
      const hex = rgbToHex(a.colorRgb);
      return a.rects
        .map((r) => {
          const x = r.left;
          const yTop = PAGE_H_PT - r.top;
          const w = Math.max(2, r.right - r.left);
          const h = Math.max(2, r.top - r.bottom);
          if (a.kind === "Highlight") {
            return `<rect x="${x}" y="${yTop}" width="${w}" height="${h}" rx="2" fill="${hex}" fill-opacity="0.38"/>`;
          }
          if (a.kind === "Underline") {
            return `<line x1="${x}" y1="${yTop + h}" x2="${x + w}" y2="${yTop + h}" stroke="${hex}" stroke-width="2.5"/>`;
          }
          return `<line x1="${x}" y1="${yTop + h * 0.55}" x2="${x + w}" y2="${yTop + h * 0.55}" stroke="${hex}" stroke-width="2.2"/>`;
        })
        .join("");
    })
    .join("");

  const addedSvg = (page?.addedTexts ?? [])
    .map((t) => {
      const cover = t.coverRect
        ? `<rect x="${t.coverRect.left}" y="${PAGE_H_PT - t.coverRect.top}" width="${Math.max(1, t.coverRect.right - t.coverRect.left)}" height="${Math.max(1, t.coverRect.top - t.coverRect.bottom)}" fill="${t.bgHex ?? DEMO_SCAN_PAPER_HEX}"/>`
        : "";
      if (!t.text) return cover;
      const ySvg = PAGE_H_PT - t.y;
      const weight = t.bold ? ' font-weight="700"' : "";
      const style = t.italic ? ' font-style="italic"' : "";
      return `${cover}<text x="${t.x}" y="${ySvg}" font-family="${demoFontStack(t.fontFamily)}" font-size="${t.fontSize}"${weight}${style} fill="${t.colorHex}">${escapeXml(t.text)}</text>`;
    })
    .join("");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" data-v="${version}" data-rot="${page?.info.rotation ?? 0}" width="${renderW}" height="${renderH}" viewBox="0 0 ${PAGE_W_PT} ${PAGE_H_PT}">
  <rect width="${PAGE_W_PT}" height="${PAGE_H_PT}" fill="${page?.scanned ? DEMO_SCAN_PAPER_HEX : "#ffffff"}"/>
  <rect x="64" y="56" width="484" height="4" rx="2" fill="#e7ebf2"/>
  <circle cx="80" cy="104" r="16" fill="#e8f0fe"/>
  <text x="80" y="109" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="15" font-weight="600" fill="#2b5fd9">${pageNumber}</text>
  ${annotSvg}
  <text x="108" y="111" font-family="${demoFontStack(subStyle?.fontFamily)}" font-size="${subStyle?.fontSize ?? 17}"${subStyle?.bold ? ' font-weight="700"' : ""}${subStyle?.italic ? ' font-style="italic"' : ""} fill="${subStyle?.colorHex ?? "#667085"}">${subtitle}</text>
  <text x="64" y="182" font-family="${demoFontStack(secStyle?.fontFamily)}" font-size="${secStyle?.fontSize ?? 34}" font-weight="${secStyle?.bold ? "700" : "600"}"${secStyle?.italic ? ' font-style="italic"' : ""} fill="${secStyle?.colorHex ?? "#111827"}">${section}</text>
  <rect x="64" y="204" width="72" height="4" rx="2" fill="#3b6fe0"/>
  ${lines}
  <rect x="64" y="660" width="484" height="66" rx="10" fill="#f4f6fa"/>
  <rect x="84" y="682" width="230" height="8" rx="4" fill="#c9d1df"/>
  <rect x="84" y="698" width="150" height="8" rx="4" fill="#d9dee8"/>
  <text x="548" y="744" text-anchor="end" font-family="Segoe UI, Arial, sans-serif" font-size="13" fill="#98a2b3">${footer}</text>
  ${addedSvg}
</svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
