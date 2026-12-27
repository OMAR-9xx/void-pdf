import { estimateWordRect } from "./search";
import type {
  DocumentInfo,
  EditResult,
  PageInfo,
  PageTextMap,
  SearchMatch,
  TextSpan,
  TextSpanId,
} from "./types";

const DEMO_DOC_ID = 9001;
const PAGE_W_PT = 612;
const PAGE_H_PT = 792;
const PAGE_COUNT = 5;

const SECTIONS = ["Reading Room", "Typography", "Layout", "Annotations", "Appendix"];

interface DemoHistoryEntry {
  pageIndex: number;
  spanObjectIndex: number;
  beforeText: string;
  afterText: string;
  beforeStateId: number;
  afterStateId: number;
}

interface DemoDocState {
  path: string;
  pages: PageTextMap[];
  undoStack: DemoHistoryEntry[];
  redoStack: DemoHistoryEntry[];
  nextStateId: number;
  currentStateId: number;
  savedStateId: number;
}

const demoDocs = new Map<number, DemoDocState>();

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
      // Top-left origin SVG text around y=111 -> PDF bottom-left y = 792 - 111 = 681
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
      // SVG heading baseline at y=182 -> PDF y=610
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
      // SVG footer at y=744 -> PDF y=48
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
      pages: Array.from({ length: PAGE_COUNT }, (_, i) => buildInitialPageSpans(i)),
      undoStack: [],
      redoStack: [],
      nextStateId: 1,
      currentStateId: 0,
      savedStateId: 0,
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
  const pages: PageInfo[] = Array.from({ length: PAGE_COUNT }, () => ({
    widthPt: PAGE_W_PT,
    heightPt: PAGE_H_PT,
    rotation: 0,
    cropLeftPt: 0,
    cropBottomPt: 0,
  }));
  return {
    docId: DEMO_DOC_ID,
    path: state.path,
    title: "Sample 5-Page Document.pdf",
    pages,
  };
}

export function demoExtractPageText(docId: number, pageIndex: number): PageTextMap {
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  if (!page) {
    throw new Error(`page ${pageIndex + 1} is out of range`);
  }
  return clonePageMap(page);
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
    for (const span of page.spans) {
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
): EditResult {
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  if (!page) {
    throw new Error(`page ${pageIndex + 1} is out of range`);
  }
  const span = page.spans.find(
    (s) => s.id.page_index === spanId.page_index && s.id.object_index === spanId.object_index,
  );
  if (!span) {
    throw new Error(`text span (object ${spanId.object_index}) not found on page ${pageIndex + 1}`);
  }
  if (typeof span.editability === "object" && "Unsupported" in span.editability) {
    throw new Error(`cannot edit span: ${span.editability.Unsupported.reason}`);
  }

  // Mirror WinAnsi validation for demo testing (reject emoji/CJK).
  for (const ch of newText) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0xff && !"€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ".includes(ch)) {
      throw new Error(
        `Invalid input: character '${ch}' (U+${code.toString(16).toUpperCase().padStart(4, "0")}) is not supported by WinAnsi encoding`,
      );
    }
  }

  const beforeText = span.text;
  span.text = newText;

  const beforeStateId = state.currentStateId;
  const afterStateId = state.nextStateId++;
  state.currentStateId = afterStateId;
  state.redoStack = [];
  state.undoStack.push({
    pageIndex,
    spanObjectIndex: span.id.object_index,
    beforeText,
    afterText: newText,
    beforeStateId,
    afterStateId,
  });

  return {
    page_index: pageIndex,
    page_text: clonePageMap(page),
    is_dirty: state.currentStateId !== state.savedStateId,
    can_undo: state.undoStack.length > 0,
    can_redo: state.redoStack.length > 0,
  };
}

export function demoUndo(docId: number): EditResult {
  const state = getDemoState(docId);
  const entry = state.undoStack.pop();
  if (!entry) {
    throw new Error("Invalid input: nothing to undo");
  }
  const page = state.pages[entry.pageIndex];
  const span = page.spans.find((s) => s.id.object_index === entry.spanObjectIndex);
  if (span) span.text = entry.beforeText;
  state.currentStateId = entry.beforeStateId;
  state.redoStack.push(entry);

  return {
    page_index: entry.pageIndex,
    page_text: clonePageMap(page),
    is_dirty: state.currentStateId !== state.savedStateId,
    can_undo: state.undoStack.length > 0,
    can_redo: state.redoStack.length > 0,
  };
}

export function demoRedo(docId: number): EditResult {
  const state = getDemoState(docId);
  const entry = state.redoStack.pop();
  if (!entry) {
    throw new Error("Invalid input: nothing to redo");
  }
  const page = state.pages[entry.pageIndex];
  const span = page.spans.find((s) => s.id.object_index === entry.spanObjectIndex);
  if (span) span.text = entry.afterText;
  state.currentStateId = entry.afterStateId;
  state.undoStack.push(entry);

  return {
    page_index: entry.pageIndex,
    page_text: clonePageMap(page),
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

/** Lightweight placeholder page rendered as an inline SVG data URL reflecting demo edits. */
export function demoPageImageUrl(
  docId: number,
  pageIndex: number,
  scalePercent: number,
  version = 0,
): string {
  const pageNumber = pageIndex + 1;
  const state = getDemoState(docId);
  const page = state.pages[pageIndex];
  const subtitle = escapeXml(page?.spans[0]?.text ?? "Void PDF · Sample Document");
  const section = escapeXml(page?.spans[1]?.text ?? SECTIONS[pageIndex % SECTIONS.length]);
  const footer = escapeXml(page?.spans[2]?.text ?? `${pageNumber} / ${PAGE_COUNT}`);
  const renderW = Math.max(1, Math.round((PAGE_W_PT * scalePercent) / 100));
  const renderH = Math.max(1, Math.round((PAGE_H_PT * scalePercent) / 100));

  const lines = Array.from({ length: 13 }, (_, i) => {
    const width = 336 + ((i * 53 + pageNumber * 29) % 132);
    const y = 246 + i * 30;
    return `<rect x="64" y="${y}" width="${width}" height="9" rx="4.5" fill="#d9dee8"/>`;
  }).join("");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" data-v="${version}" width="${renderW}" height="${renderH}" viewBox="0 0 ${PAGE_W_PT} ${PAGE_H_PT}">
  <rect width="${PAGE_W_PT}" height="${PAGE_H_PT}" fill="#ffffff"/>
  <rect x="64" y="56" width="484" height="4" rx="2" fill="#e7ebf2"/>
  <circle cx="80" cy="104" r="16" fill="#e8f0fe"/>
  <text x="80" y="109" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="15" font-weight="600" fill="#2b5fd9">${pageNumber}</text>
  <text x="108" y="111" font-family="Segoe UI, Arial, sans-serif" font-size="17" fill="#667085">${subtitle}</text>
  <text x="64" y="182" font-family="Segoe UI, Arial, sans-serif" font-size="34" font-weight="600" fill="#111827">${section}</text>
  <rect x="64" y="204" width="72" height="4" rx="2" fill="#3b6fe0"/>
  ${lines}
  <rect x="64" y="660" width="484" height="66" rx="10" fill="#f4f6fa"/>
  <rect x="84" y="682" width="230" height="8" rx="4" fill="#c9d1df"/>
  <rect x="84" y="698" width="150" height="8" rx="4" fill="#d9dee8"/>
  <text x="548" y="744" text-anchor="end" font-family="Segoe UI, Arial, sans-serif" font-size="13" fill="#98a2b3">${footer}</text>
</svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
