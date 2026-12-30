export type ThemeMode = "dark" | "light" | "high-contrast";

export type ViewMode = "continuous" | "single";

export type ViewLayout = "single" | "two-page";

export type FitMode = "custom" | "fitWidth" | "fitPage";

export type AnnotationKind = "Highlight" | "Underline" | "StrikeOut";

export interface TextStyleOverride {
  font_family?: string | null;
  font_size?: number | null;
  color_rgb?: [number, number, number] | null;
  bold?: boolean | null;
  italic?: boolean | null;
  selection_start?: number | null;
  selection_end?: number | null;
}

export interface OutlineItem {
  title: string;
  page_index: number | null;
  children: OutlineItem[];
}

export interface AnnotationResult {
  edit: EditResult;
  annot_id: [number, number];
}

export interface PageAnnotation {
  annot_id: [number, number];
  kind: AnnotationKind;
  rects: PdfRect[];
}

export interface PageInfo {
  widthPt: number;
  heightPt: number;
  rotation: number;
  cropLeftPt?: number;
  cropBottomPt?: number;
}

export interface DocumentInfo {
  docId: number;
  path: string;
  title: string;
  pages: PageInfo[];
}

export interface ScrollOffset {
  x: number;
  y: number;
}

export interface TextSpanId {
  page_index: number;
  object_index: number;
  stream_op_index: number | null;
  stream_obj_id?: [number, number] | null;
}

export interface SaveResult {
  path: string;
  title: string;
}

export interface PdfRect {
  left: number;
  bottom: number;
  right: number;
  top: number;
}

export type FontMatchStatus = "native" | "mapped" | "fallback";

export interface FontInfo {
  resource_name: string | null;
  base_font: string;
  size_pt: number;
  is_subset: boolean;
  encoding: string | null;
  is_non_winansi: boolean;
  is_embedded: boolean | null;
  /** Canonical Standard-14 family detected from `base_font` (`"Helvetica"`, `"Times-Roman"`, or `"Courier"`). */
  family?: string;
  /** True when bold weight is detected from font name, descriptor flags/weight, or PDFium. */
  is_bold?: boolean;
  /** True when italic/oblique style is detected from font name, descriptor flags/angle, PDFium, or text skew. */
  is_italic?: boolean;
  /** Exact Standard-14 BaseFont name resolved by Rust fallback (e.g. `"Helvetica-Bold"`). */
  resolved_standard_font?: string | null;
  /** Match classification produced by Rust font inspection. */
  font_match_status?: FontMatchStatus | null;
}

export type Editability =
  | "Direct"
  | { RequiresFontFallback: { reason: string } }
  | { Unsupported: { reason: string } };

export interface TextSpan {
  id: TextSpanId;
  page_index: number;
  text: string;
  bbox: PdfRect;
  font: FontInfo;
  editability: Editability;
  /** True when the span comes from an injected `/VoidOcr` invisible text layer. */
  is_ocr?: boolean;
  /** True when this span merges multiple raw PDF runs on the same baseline into one line. */
  is_merged_line?: boolean;
  /** Non-stroking fill RGB color extracted from PDFium (each channel in `0..=1`). */
  color_rgb?: [number, number, number] | null;
}

export interface PageTextMap {
  page_index: number;
  spans: TextSpan[];
}

export interface SearchMatch {
  page_index: number;
  rects: PdfRect[];
  match_index: number;
}

export interface EditResult {
  page_index: number;
  page_text: PageTextMap;
  is_dirty: boolean;
  can_undo: boolean;
  can_redo: boolean;
}

export interface DocumentTab {
  docId: number;
  path: string;
  title: string;
  pages: PageInfo[];
  currentPage: number;
  zoom: number;
  fitMode: FitMode;
  viewMode: ViewMode;
  viewLayout: ViewLayout;
  scrollOffset: ScrollOffset;
  error: string | null;
  editMode: boolean;
  isDirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  pageVersions: Record<number, number>;
}

export interface PageSlot {
  pageIndex: number;
  top: number;
  x: number;
  width: number;
  height: number;
}

export interface PageLayout {
  slots: PageSlot[];
  contentWidth: number;
  contentHeight: number;
}

export interface OcrLanguage {
  tag: string;
  displayName: string;
}

export interface OcrPageStatus {
  is_likely_scanned: boolean;
  has_ocr_layer: boolean;
  image_object_count: number;
  text_char_count: number;
}

export interface OcrLayerResult {
  page_index: number;
  words_added: number;
  skipped_non_winansi: number;
}

export interface OcrApplyResult {
  layer: OcrLayerResult;
  edit: EditResult;
}

export interface OcrProgressPayload {
  docId: number;
  current: number;
  total: number;
  pageIndex: number;
  wordsAdded: number;
  skippedNonWinansi: number;
}

export interface OcrCoverStyleInput {
  bg_rgb: [number, number, number];
  fg_rgb: [number, number, number];
  font_family: string;
  font_size: number;
}
