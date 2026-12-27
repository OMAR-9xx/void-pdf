import type { DocumentInfo, PageInfo } from "./types";

const DEMO_DOC_ID = 9001;
const PAGE_W_PT = 612;
const PAGE_H_PT = 792;
const PAGE_COUNT = 5;

const SECTIONS = ["Reading Room", "Typography", "Layout", "Annotations", "Appendix"];

/** Dev-only preview mode: `/ ?demo=1` outside Tauri seeds a mock document. */
export function isDemoMode(): boolean {
  return (
    import.meta.env.DEV &&
    typeof window !== "undefined" &&
    !("__TAURI_INTERNALS__" in window) &&
    new URLSearchParams(window.location.search).get("demo") === "1"
  );
}

export function createDemoDocument(): DocumentInfo {
  const pages: PageInfo[] = Array.from({ length: PAGE_COUNT }, () => ({
    widthPt: PAGE_W_PT,
    heightPt: PAGE_H_PT,
    rotation: 0,
  }));
  return {
    docId: DEMO_DOC_ID,
    path: "demo://void-pdf-sample-5-pages.pdf",
    title: "Sample 5-Page Document.pdf",
    pages,
  };
}

/** Lightweight placeholder page rendered as an inline SVG data URL. */
export function demoPageImageUrl(pageIndex: number, scalePercent: number): string {
  const pageNumber = pageIndex + 1;
  const section = SECTIONS[pageIndex % SECTIONS.length];
  const renderW = Math.max(1, Math.round((PAGE_W_PT * scalePercent) / 100));
  const renderH = Math.max(1, Math.round((PAGE_H_PT * scalePercent) / 100));

  const lines = Array.from({ length: 13 }, (_, i) => {
    const width = 336 + ((i * 53 + pageNumber * 29) % 132);
    const y = 246 + i * 30;
    return `<rect x="64" y="${y}" width="${width}" height="9" rx="4.5" fill="#d9dee8"/>`;
  }).join("");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${renderW}" height="${renderH}" viewBox="0 0 ${PAGE_W_PT} ${PAGE_H_PT}">
  <rect width="${PAGE_W_PT}" height="${PAGE_H_PT}" fill="#ffffff"/>
  <rect x="64" y="56" width="484" height="4" rx="2" fill="#e7ebf2"/>
  <circle cx="80" cy="104" r="16" fill="#e8f0fe"/>
  <text x="80" y="109" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-size="15" font-weight="600" fill="#2b5fd9">${pageNumber}</text>
  <text x="108" y="111" font-family="Segoe UI, Arial, sans-serif" font-size="17" fill="#667085">Void PDF · Sample Document</text>
  <text x="64" y="182" font-family="Segoe UI, Arial, sans-serif" font-size="34" font-weight="600" fill="#111827">${section}</text>
  <rect x="64" y="204" width="72" height="4" rx="2" fill="#3b6fe0"/>
  ${lines}
  <rect x="64" y="660" width="484" height="66" rx="10" fill="#f4f6fa"/>
  <rect x="84" y="682" width="230" height="8" rx="4" fill="#c9d1df"/>
  <rect x="84" y="698" width="150" height="8" rx="4" fill="#d9dee8"/>
  <text x="548" y="744" text-anchor="end" font-family="Segoe UI, Arial, sans-serif" font-size="13" fill="#98a2b3">${pageNumber} / ${PAGE_COUNT}</text>
</svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
