import {
  ChevronLeft,
  ChevronRight,
  File,
  Files,
  Maximize2,
  Minus,
  MoveHorizontal,
  Plus,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { FitMode, ViewMode } from "../state/types";
import { ZoomMenu } from "./ZoomMenu";

const IDLE_MS = 2500;

interface FloatingControlPillProps {
  pageCount: number;
  currentPage: number;
  zoom: number;
  fitMode: FitMode;
  viewMode: ViewMode;
  onGoToPage: (pageIndex: number) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onSelectZoomPreset: (preset: number) => void;
  onSelectFit: (mode: "fitWidth" | "fitPage") => void;
  onSelectViewMode: (mode: ViewMode) => void;
}

export const FloatingControlPill = memo(function FloatingControlPill({
  pageCount,
  currentPage,
  zoom,
  fitMode,
  viewMode,
  onGoToPage,
  onZoomIn,
  onZoomOut,
  onSelectZoomPreset,
  onSelectFit,
  onSelectViewMode,
}: FloatingControlPillProps) {
  const [editingPage, setEditingPage] = useState(false);
  const [pageDraft, setPageDraft] = useState(String(currentPage + 1));
  const [menuOpen, setMenuOpen] = useState(false);
  const [engaged, setEngaged] = useState(false);
  const [receded, setReceded] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const pinnedRef = useRef(false);

  pinnedRef.current = editingPage || menuOpen || engaged;

  const scheduleRecede = useCallback(() => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
    }
    idleTimerRef.current = window.setTimeout(() => {
      if (!pinnedRef.current) {
        setReceded(true);
      }
    }, IDLE_MS);
  }, []);

  const wake = useCallback(() => {
    setReceded(false);
    scheduleRecede();
  }, [scheduleRecede]);

  useEffect(() => {
    scheduleRecede();
    const onPointerMove = () => wake();
    const onKeyDown = () => wake();
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("keydown", onKeyDown, { passive: true });
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("keydown", onKeyDown);
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
      }
    };
  }, [wake, scheduleRecede]);

  useEffect(() => {
    if (editingPage) {
      setPageDraft(String(currentPage + 1));
      window.requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [editingPage, currentPage]);

  useEffect(() => {
    if (menuOpen || editingPage || engaged) {
      setReceded(false);
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
      }
    } else {
      scheduleRecede();
    }
  }, [menuOpen, editingPage, engaged, scheduleRecede]);

  const commitPage = () => {
    setEditingPage(false);
    const parsed = Number.parseInt(pageDraft.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= pageCount) {
      onGoToPage(parsed - 1);
    }
  };

  const isVisible = !receded || menuOpen || editingPage || engaged;

  return (
    <nav
      aria-label="Reader controls"
      onPointerEnter={() => setEngaged(true)}
      onPointerLeave={() => setEngaged(false)}
      onFocusCapture={() => setEngaged(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setEngaged(false);
        }
      }}
      className={[
        "glass-surface ease-studio absolute bottom-5 left-1/2 z-40 flex h-10 -translate-x-1/2 items-center gap-0.5 rounded-full border border-border-glass px-1.5 shadow-floating transition-[opacity,transform] duration-300",
        isVisible ? "translate-y-0 opacity-100" : "translate-y-1.5 opacity-25 hover:opacity-100",
      ].join(" ")}
    >
      {/* Page navigation */}
      <PillIconButton
        disabled={currentPage <= 0}
        title="Previous page (PgUp / Up)"
        onClick={() => onGoToPage(currentPage - 1)}
      >
        <ChevronLeft size={15} strokeWidth={1.6} aria-hidden="true" />
      </PillIconButton>

      {editingPage ? (
        <div className="flex h-7 items-center gap-1 rounded-full bg-hover px-2 font-mono text-[12px] text-primary tabular-nums">
          <span className="text-muted">Page</span>
          <input
            ref={inputRef}
            type="text"
            inputMode="numeric"
            aria-label="Jump to page number"
            value={pageDraft}
            onChange={(event) => setPageDraft(event.target.value)}
            onBlur={commitPage}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.currentTarget.blur();
              } else if (event.key === "Escape") {
                setEditingPage(false);
              }
            }}
            className="w-9 bg-transparent text-center font-mono text-[12px] text-primary tabular-nums outline-none"
          />
          <span className="text-muted">/ {pageCount}</span>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setEditingPage(true)}
          title="Click to jump to a page"
          className="flex h-7 items-center gap-1 rounded-full px-2.5 font-mono text-[12px] text-primary tabular-nums transition-colors duration-150 hover:bg-hover active:bg-pressed"
        >
          <span className="text-muted">Page</span>
          <span>{currentPage + 1}</span>
          <span className="text-muted">/ {pageCount}</span>
        </button>
      )}

      <PillIconButton
        disabled={currentPage + 1 >= pageCount}
        title="Next page (PgDn / Down)"
        onClick={() => onGoToPage(currentPage + 1)}
      >
        <ChevronRight size={15} strokeWidth={1.6} aria-hidden="true" />
      </PillIconButton>

      <PillDivider />

      {/* Zoom controls */}
      <PillIconButton title="Zoom out (-)" onClick={onZoomOut}>
        <Minus size={14} strokeWidth={1.7} aria-hidden="true" />
      </PillIconButton>

      <ZoomMenu
        zoom={zoom}
        fitMode={fitMode}
        onSelectPreset={onSelectZoomPreset}
        onSelectFit={onSelectFit}
        onOpenChange={setMenuOpen}
      />

      <PillIconButton title="Zoom in (+)" onClick={onZoomIn}>
        <Plus size={14} strokeWidth={1.7} aria-hidden="true" />
      </PillIconButton>

      <PillDivider />

      {/* Quick fit + view mode toggles */}
      <PillIconButton
        active={fitMode === "fitWidth"}
        title="Fit width"
        onClick={() => onSelectFit("fitWidth")}
      >
        <MoveHorizontal size={14} strokeWidth={1.6} aria-hidden="true" />
      </PillIconButton>
      <PillIconButton
        active={fitMode === "fitPage"}
        title="Fit page"
        onClick={() => onSelectFit("fitPage")}
      >
        <Maximize2 size={13} strokeWidth={1.6} aria-hidden="true" />
      </PillIconButton>
      <PillIconButton
        active={viewMode === "continuous"}
        title={
          viewMode === "continuous" ? "Switch to single page" : "Switch to continuous scroll"
        }
        onClick={() =>
          onSelectViewMode(viewMode === "continuous" ? "single" : "continuous")
        }
      >
        {viewMode === "continuous" ? (
          <Files size={13.5} strokeWidth={1.6} aria-hidden="true" />
        ) : (
          <File size={13.5} strokeWidth={1.6} aria-hidden="true" />
        )}
      </PillIconButton>
    </nav>
  );
});

function PillDivider() {
  return <span aria-hidden="true" className="mx-1 h-4 w-px bg-border-subtle" />;
}

interface PillIconButtonProps {
  active?: boolean;
  disabled?: boolean;
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}

function PillIconButton({ active, disabled, title, onClick, children }: PillIconButtonProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      title={title}
      aria-label={title}
      aria-pressed={active}
      onClick={onClick}
      className={[
        "flex h-7 w-7 items-center justify-center rounded-full transition-colors duration-150 disabled:opacity-35 disabled:hover:bg-transparent",
        active
          ? "bg-accent-soft text-accent"
          : "text-secondary hover:bg-hover hover:text-primary active:bg-pressed",
      ].join(" ")}
    >
      {children}
    </button>
  );
}
