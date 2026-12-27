export type ThemeMode = "dark" | "light" | "high-contrast";

export type ViewMode = "continuous" | "single";

export type FitMode = "custom" | "fitWidth" | "fitPage";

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

export interface FontInfo {
  resource_name: string | null;
  base_font: string;
  size_pt: number;
  is_subset: boolean;
  encoding: string | null;
  is_non_winansi: boolean;
  is_embedded: boolean | null;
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
