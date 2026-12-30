import { ChevronDown, ChevronRight, RotateCw, Trash2 } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getOutlineCommand, pageImageUrl, setInternalDragActive } from "../hooks/usePdfCommands";
import type { OutlineItem, PageInfo } from "../state/types";
import { exactTargetWidthPx, fitScale, scalePercentForRender } from "../state/zoom";

const THUMB_BOX_W = 132;
const THUMB_BOX_H = 160;

type SidebarTab = "thumbnails" | "outline";

interface ThumbnailSidebarProps {
  open: boolean;
  docId: number;
  pages: PageInfo[];
  pageVersions: Record<number, number>;
  currentPage: number;
  onSelectPage: (pageIndex: number) => void;
  onRotatePage: (pageIndex: number) => void;
  onDeletePage: (pageIndex: number) => void;
  onReorderPages: (newOrder: number[]) => void;
}

/**
 * Smooth collapsible frosted-glass drawer overlaid on the left edge with
 * `Thumbnails | Outline` views, hover Rotate/Delete controls, and drag reordering.
 */
export const ThumbnailSidebar = memo(function ThumbnailSidebar({
  open,
  docId,
  pages,
  pageVersions,
  currentPage,
  onSelectPage,
  onRotatePage,
  onDeletePage,
  onReorderPages,
}: ThumbnailSidebarProps) {
  const [tab, setTab] = useState<SidebarTab>("thumbnails");
  const [outline, setOutline] = useState<OutlineItem[] | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  useEffect(() => {
    setOutline(null);
  }, [docId]);

  useEffect(() => {
    if (!open || tab !== "outline" || outline !== null) return;
    let cancelled = false;
    void getOutlineCommand(docId)
      .then((items) => {
        if (!cancelled) setOutline(items);
      })
      .catch(() => {
        if (!cancelled) setOutline([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, tab, docId, outline]);

  useEffect(() => {
    if (!open || tab !== "thumbnails") return;
    const el = itemRefs.current.get(currentPage);
    if (el) el.scrollIntoView({ block: "nearest" });
  }, [currentPage, docId, open, tab]);

  const handleDropOn = useCallback((targetIndex: number) => {
    setDragFrom((from) => {
      if (from === null || from === targetIndex) return null;
      const order = pages.map((_, i) => i);
      const [moved] = order.splice(from, 1);
      order.splice(targetIndex, 0, moved);
      onReorderPages(order);
      return null;
    });
    setDragOver(null);
  }, [pages, onReorderPages]);

  const handleDragStart = useCallback((pageIndex: number) => {
    setDragFrom(pageIndex);
  }, []);

  const handleDragEnter = useCallback((pageIndex: number) => {
    setDragOver(pageIndex);
  }, []);

  const handleDragEnd = useCallback(() => {
    setDragFrom(null);
    setDragOver(null);
  }, []);

  const registerItemRef = useCallback((pageIndex: number, node: HTMLDivElement | null) => {
    if (node) itemRefs.current.set(pageIndex, node);
    else itemRefs.current.delete(pageIndex);
  }, []);

  return (
    <aside
      aria-label="Page sidebar"
      aria-hidden={!open}
      className={[
        "glass-surface ease-studio absolute bottom-0 left-0 top-0 z-30 flex w-[216px] flex-col border-r border-border-glass shadow-floating transition-[transform,opacity] duration-[220ms]",
        open
          ? "translate-x-0 opacity-100"
          : "pointer-events-none -translate-x-full opacity-0",
      ].join(" ")}
    >
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-2.5">
        <div
          role="tablist"
          aria-label="Sidebar view"
          className="inline-flex flex-1 items-center rounded-md border border-border-subtle bg-canvas p-0.5"
        >
          {(
            [
              ["thumbnails", "Thumbnails"],
              ["outline", "Outline"],
            ] as const
          ).map(([id, label]) => {
            const active = tab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={open ? 0 : -1}
                onClick={() => setTab(id)}
                className={[
                  "h-[22px] flex-1 rounded-[5px] text-[11.5px] font-medium whitespace-nowrap transition-colors duration-150",
                  active ? "bg-raised text-primary" : "text-muted hover:text-secondary",
                ].join(" ")}
              >
                {label}
              </button>
            );
          })}
        </div>
        {tab === "thumbnails" && (
          <span className="shrink-0 font-mono text-[11px] text-muted tabular-nums">
            {pages.length}
          </span>
        )}
      </div>

      {tab === "thumbnails" ? (
        <div ref={scrollRef} className="quiet-scroll flex-1 overflow-y-auto px-2.5 py-2.5">
          <div className="flex flex-col gap-2">
            {pages.map((page, index) => (
              <ThumbnailItem
                key={`${docId}-${index}`}
                docId={docId}
                pageIndex={index}
                pageCount={pages.length}
                pageVersion={pageVersions[index] ?? 0}
                page={page}
                active={index === currentPage}
                isDragOver={dragOver === index && dragFrom !== index}
                tabIndex={open ? 0 : -1}
                rootRef={scrollRef}
                onSelect={onSelectPage}
                onRotate={onRotatePage}
                onDelete={onDeletePage}
                onDragStart={handleDragStart}
                onDragEnter={handleDragEnter}
                onDragEnd={handleDragEnd}
                onDrop={handleDropOn}
                registerRef={registerItemRef}
              />
            ))}
          </div>
        </div>
      ) : (
        <div className="quiet-scroll flex-1 overflow-y-auto px-2 py-2">
          {outline === null ? (
            <p className="px-2 py-4 text-center text-[12px] text-muted">Loading outline…</p>
          ) : outline.length === 0 ? (
            <p className="px-2 py-4 text-center text-[12px] text-muted">
              No outline in this document
            </p>
          ) : (
            <div className="space-y-0.5">
              {outline.map((item, idx) => (
                <OutlineNode
                  key={`${item.title}-${idx}`}
                  item={item}
                  depth={0}
                  currentPage={currentPage}
                  onSelectPage={onSelectPage}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </aside>
  );
});

interface OutlineNodeProps {
  item: OutlineItem;
  depth: number;
  currentPage: number;
  onSelectPage: (pageIndex: number) => void;
}

function OutlineNode({ item, depth, currentPage, onSelectPage }: OutlineNodeProps) {
  const [expanded, setExpanded] = useState(true);
  const hasChildren = item.children.length > 0;
  const active = item.page_index !== null && item.page_index === currentPage;

  return (
    <div>
      <div
        style={{ paddingLeft: `${depth * 12 + 4}px` }}
        className={[
          "flex min-h-7 items-center gap-1 rounded-md pr-1.5 text-[12px] transition-colors duration-150",
          active ? "bg-accent-soft text-primary" : "text-secondary hover:bg-hover hover:text-primary",
        ].join(" ")}
      >
        {hasChildren ? (
          <button
            type="button"
            aria-label={expanded ? "Collapse section" : "Expand section"}
            onClick={() => setExpanded((prev) => !prev)}
            className="flex h-5 w-4 shrink-0 items-center justify-center rounded text-muted hover:text-primary"
          >
            {expanded ? (
              <ChevronDown size={12} strokeWidth={1.7} aria-hidden="true" />
            ) : (
              <ChevronRight size={12} strokeWidth={1.7} aria-hidden="true" />
            )}
          </button>
        ) : (
          <span className="w-4 shrink-0" />
        )}
        <button
          type="button"
          disabled={item.page_index === null}
          onClick={() => {
            if (item.page_index !== null) onSelectPage(item.page_index);
          }}
          className="flex min-w-0 flex-1 items-center justify-between gap-2 py-1 text-left disabled:opacity-50"
        >
          <span className="truncate">{item.title || "(Untitled)"}</span>
          {item.page_index !== null && (
            <span className="shrink-0 font-mono text-[10.5px] text-muted tabular-nums">
              {item.page_index + 1}
            </span>
          )}
        </button>
      </div>
      {hasChildren && expanded && (
        <div>
          {item.children.map((child, idx) => (
            <OutlineNode
              key={`${child.title}-${idx}`}
              item={child}
              depth={depth + 1}
              currentPage={currentPage}
              onSelectPage={onSelectPage}
            />
          ))}
        </div>
      )}
    </div>
  );
}

interface ThumbnailItemProps {
  docId: number;
  pageIndex: number;
  pageCount: number;
  pageVersion: number;
  page: PageInfo;
  active: boolean;
  isDragOver: boolean;
  tabIndex: number;
  rootRef: React.RefObject<HTMLDivElement | null>;
  onSelect: (pageIndex: number) => void;
  onRotate: (pageIndex: number) => void;
  onDelete: (pageIndex: number) => void;
  onDragStart: (pageIndex: number) => void;
  onDragEnter: (pageIndex: number) => void;
  onDragEnd: () => void;
  onDrop: (pageIndex: number) => void;
  registerRef: (pageIndex: number, node: HTMLDivElement | null) => void;
}

const ThumbnailItem = memo(function ThumbnailItem({
  docId,
  pageIndex,
  pageCount,
  pageVersion,
  page,
  active,
  isDragOver,
  tabIndex,
  rootRef,
  onSelect,
  onRotate,
  onDelete,
  onDragStart,
  onDragEnter,
  onDragEnd,
  onDrop,
  registerRef,
}: ThumbnailItemProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [pageVersion]);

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
      { root: rootRef.current, rootMargin: "120px 0px" },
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
  // Memoized so unrelated re-renders (e.g. zoom) never rebuild the thumbnail URL.
  const src = useMemo(
    () => (visible ? pageImageUrl(docId, pageIndex, scalePct, targetPx, pageVersion) : null),
    [visible, docId, pageIndex, scalePct, targetPx, pageVersion],
  );

  return (
    <div
      ref={(node) => {
        hostRef.current = node;
        registerRef(pageIndex, node);
      }}
      draggable
      onDragStart={(event) => {
        event.stopPropagation();
        event.dataTransfer.effectAllowed = "move";
        setInternalDragActive(true);
        onDragStart(pageIndex);
      }}
      onDragEnter={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onDragEnter(pageIndex);
      }}
      onDragOver={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onDragEnd={() => {
        setInternalDragActive(false);
        onDragEnd();
      }}
      onDrop={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setInternalDragActive(false);
        onDrop(pageIndex);
      }}
      className={[
        "group relative flex w-full flex-col items-center rounded-xl px-2 py-2.5 transition-colors duration-150",
        active ? "bg-accent-soft" : "hover:bg-hover",
        isDragOver ? "ring-1 ring-accent" : "",
      ].join(" ")}
    >
      {/* Compact hover/focus action buttons */}
      <div className="absolute right-1.5 top-1.5 z-10 flex items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
        <button
          type="button"
          tabIndex={tabIndex}
          title={`Rotate page ${pageIndex + 1} 90° CW`}
          aria-label={`Rotate page ${pageIndex + 1}`}
          onClick={(event) => {
            event.stopPropagation();
            onRotate(pageIndex);
          }}
          className="glass-surface-strong flex h-5 w-5 items-center justify-center rounded border border-border-subtle text-secondary hover:text-primary"
        >
          <RotateCw size={11} strokeWidth={1.6} aria-hidden="true" />
        </button>
        <button
          type="button"
          tabIndex={tabIndex}
          disabled={pageCount <= 1}
          title={`Delete page ${pageIndex + 1}`}
          aria-label={`Delete page ${pageIndex + 1}`}
          onClick={(event) => {
            event.stopPropagation();
            onDelete(pageIndex);
          }}
          className="glass-surface-strong flex h-5 w-5 items-center justify-center rounded border border-border-subtle text-secondary hover:text-danger-fg disabled:opacity-35"
        >
          <Trash2 size={11} strokeWidth={1.6} aria-hidden="true" />
        </button>
      </div>

      <button
        type="button"
        tabIndex={tabIndex}
        onClick={() => onSelect(pageIndex)}
        className="flex w-full flex-col items-center"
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
    </div>
  );
});
