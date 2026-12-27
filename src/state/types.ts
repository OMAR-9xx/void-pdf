export type ThemeMode = "dark" | "light" | "high-contrast";

export type ViewMode = "continuous" | "single";

export type FitMode = "custom" | "fitWidth" | "fitPage";

export interface PageInfo {
  widthPt: number;
  heightPt: number;
  rotation: number;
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
