import { memo, useEffect, useRef, useState } from "react";
import { pageImageUrl } from "../hooks/usePdfCommands";
import type { PageInfo } from "../state/types";
import { exactTargetWidthPx, fitScale, scalePercentForRender } from "../state/zoom";

const THUMB_BOX_W = 132;
const THUMB_BOX_H = 160;

interface ThumbnailSidebarProps {
  open: boolean;
  docId: number;
  pages: PageInfo[];
  pageVersions: Record<number, number>;
  currentPage: number;
  onSelectPage: (pageIndex: number) => void;
}

/**
 * Smooth collapsible frosted-glass thumbnail drawer overlaid on the left edge
 * of the canvas so opening/closing never shifts page centering or forces re-rasterization.
 */
export const ThumbnailSidebar = memo(function ThumbnailSidebar({
  open,
  docId,
  pages,
  pageVersions,
  currentPage,
  onSelectPage,
}: ThumbnailSidebarProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());

  useEffect(() => {
    if (!open) return;
    const el = itemRefs.current.get(currentPage);
    if (el) {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [currentPage, docId, open]);

  return (
    <aside
      aria-label="Page thumbnails"
      aria-hidden={!open}
      className={[
        "glass-surface ease-studio absolute bottom-0 left-0 top-0 z-30 flex w-[212px] flex-col border-r border-border-glass shadow-floating transition-[transform,opacity] duration-[220ms]",
        open
          ? "translate-x-0 opacity-100"
          : "pointer-events-none -translate-x-full opacity-0",
      ].join(" ")}
    >
      <div className="flex h-9 shrink-0 items-center justify-between border-b border-border-subtle px-3.5 text-[12px]">
        <span className="font-medium text-secondary">Pages</span>
        <span className="font-mono text-[11.5px] text-muted tabular-nums">{pages.length}</span>
      </div>
      <div ref={scrollRef} className="quiet-scroll flex-1 overflow-y-auto px-2.5 py-2.5">
        <div className="flex flex-col gap-2">
          {pages.map((page, index) => (
            <ThumbnailItem
              key={`${docId}-${index}`}
              docId={docId}
              pageIndex={index}
              pageVersion={pageVersions[index] ?? 0}
              page={page}
              active={index === currentPage}
              tabIndex={open ? 0 : -1}
              rootRef={scrollRef}
              onSelect={onSelectPage}
              registerRef={(node) => {
                if (node) itemRefs.current.set(index, node);
                else itemRefs.current.delete(index);
              }}
            />
          ))}
        </div>
      </div>
    </aside>
  );
});

interface ThumbnailItemProps {
  docId: number;
  pageIndex: number;
  pageVersion: number;
  page: PageInfo;
  active: boolean;
  tabIndex: number;
  rootRef: React.RefObject<HTMLDivElement | null>;
  onSelect: (pageIndex: number) => void;
  registerRef: (node: HTMLButtonElement | null) => void;
}

const ThumbnailItem = memo(function ThumbnailItem({
  docId,
  pageIndex,
  pageVersion,
  page,
  active,
  tabIndex,
  rootRef,
  onSelect,
  registerRef,
}: ThumbnailItemProps) {
  const hostRef = useRef<HTMLButtonElement | null>(null);
  const [visible, setVisible] = useState(pageIndex < 6);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const node = hostRef.current;
    if (!node || visible) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { root: rootRef.current, rootMargin: "320px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [rootRef, visible]);

  const scale = fitScale(page.widthPt, page.heightPt, THUMB_BOX_W, THUMB_BOX_H);
  const w = Math.max(24, Math.round(page.widthPt * scale));
  const h = Math.max(24, Math.round(page.heightPt * scale));
  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const targetPx = Math.min(360, exactTargetWidthPx(w, dpr));
  const scalePct = scalePercentForRender(targetPx / Math.max(1, page.widthPt), 1);
  const src = visible ? pageImageUrl(docId, pageIndex, scalePct, targetPx, pageVersion) : null;

  return (
    <button
      ref={(node) => {
        hostRef.current = node;
        registerRef(node);
      }}
      type="button"
      tabIndex={tabIndex}
      onClick={() => onSelect(pageIndex)}
      className={[
        "group flex w-full flex-col items-center rounded-xl px-2 py-2.5 transition-colors duration-150",
        active ? "bg-accent-soft" : "hover:bg-hover",
      ].join(" ")}
    >
      <div
        style={{ width: w, height: h }}
        className={[
          "relative flex items-center justify-center overflow-hidden rounded-[4px] bg-page shadow-card transition-[box-shadow,transform] duration-150",
          active
            ? "ring-2 ring-accent ring-offset-2 ring-offset-chrome"
            : "border border-border-page group-hover:scale-[1.01]",
        ].join(" ")}
      >
        {src && !failed ? (
          <img
            src={src}
            alt={`Page ${pageIndex + 1} thumbnail`}
            draggable={false}
            loading="lazy"
            onError={() => setFailed(true)}
            className="h-full w-full object-contain"
          />
        ) : (
          <span className="font-mono text-[11px] text-muted">{failed ? "!" : "…"}</span>
        )}
      </div>
      <span
        className={[
          "mt-2 font-mono text-[11px] tabular-nums transition-colors duration-150",
          active ? "font-medium text-primary" : "text-muted group-hover:text-secondary",
        ].join(" ")}
      >
        {pageIndex + 1}
      </span>
    </button>
  );
});
