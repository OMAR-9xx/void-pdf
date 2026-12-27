import {
  ChevronLeft,
  ChevronRight,
  File,
  Files,
  Maximize2,
  Minus,
  MoveHorizontal,
  Pencil,
  Plus,
  Redo2,
  Save,
  Undo2,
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
  editMode: boolean;
  editingSpanActive: boolean;
  isDirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onGoToPage: (pageIndex: number) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onSelectZoomPreset: (preset: number) => void;
  onSelectFit: (mode: "fitWidth" | "fitPage") => void;
  onSelectViewMode: (mode: ViewMode) => void;
  onToggleEditMode: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onSave: () => void;
}

export const FloatingControlPill = memo(function FloatingControlPill({
  pageCount,
  currentPage,
  zoom,
  fitMode,
  viewMode,
  editMode,
  editingSpanActive,
  isDirty,
  canUndo,
  canRedo,
  onGoToPage,
  onZoomIn,
  onZoomOut,
  onSelectZoomPreset,
  onSelectFit,
  onSelectViewMode,
  onToggleEditMode,
  onUndo,
  onRedo,
  onSave,
}: FloatingControlPillProps) {
  const [editingPage, setEditingPage] = useState(false);
  const [pageDraft, setPageDraft] = useState(String(currentPage + 1));
  const [menuOpen, setMenuOpen] = useState(false);
  const [engaged, setEngaged] = useState(false);
  const [receded, setReceded] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const pinnedRef = useRef(false);

  pinnedRef.current = editingPage || menuOpen || engaged || editingSpanActive;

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
    if (menuOpen || editingPage || engaged || editingSpanActive) {
      setReceded(false);
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
      }
    } else {
      scheduleRecede();
    }
  }, [menuOpen, editingPage, engaged, editingSpanActive, scheduleRecede]);

  const commitPage = () => {
    setEditingPage(false);
    const parsed = Number.parseInt(pageDraft.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= pageCount) {
      onGoToPage(parsed - 1);
    }
  };

  const isVisible = !receded || menuOpen || editingPage || engaged || editingSpanActive;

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
        "glass-surface ease-studio absolute bottom-5 left-1/2 z-40 flex h-10 max-w-[calc(100vw-24px)] -translate-x-1/2 flex-nowrap items-center rounded-full border border-border-glass shadow-floating transition-[opacity,transform] duration-300",
        editMode
          ? "gap-0.5 px-1.5 sm:gap-1 sm:px-2"
          : "gap-0.5 px-1.5 sm:px-2",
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
        <div className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-hover px-1.5 font-mono text-[12px] text-primary tabular-nums sm:px-2">
          <span className="hidden text-muted sm:inline">Page</span>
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
            className="w-8 bg-transparent text-center font-mono text-[12px] text-primary tabular-nums outline-none sm:w-9"
          />
          <span className="text-muted">/ {pageCount}</span>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setEditingPage(true)}
          title="Click to jump to a page"
          className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-1.5 font-mono text-[12px] text-primary tabular-nums transition-colors duration-150 hover:bg-hover active:bg-pressed sm:px-2.5"
        >
          <span className="hidden text-muted sm:inline">Page</span>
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

      <PillDivider />

      {/* Reading-first Edit Mode toggle + contextual Undo/Redo/Save controls */}
      <PillIconButton
        active={editMode}
        title={editMode ? "Exit edit mode (Ctrl+E)" : "Edit text (Ctrl+E)"}
        onClick={onToggleEditMode}
      >
        <Pencil size={13.5} strokeWidth={1.6} aria-hidden="true" />
      </PillIconButton>

      {editMode && (
        <>
          <PillIconButton
            disabled={!canUndo}
            title="Undo (Ctrl+Z)"
            onClick={onUndo}
          >
            <Undo2 size={13.5} strokeWidth={1.6} aria-hidden="true" />
          </PillIconButton>
          <PillIconButton
            disabled={!canRedo}
            title="Redo (Ctrl+Y)"
            onClick={onRedo}
          >
            <Redo2 size={13.5} strokeWidth={1.6} aria-hidden="true" />
          </PillIconButton>
          <PillIconButton
            active={isDirty}
            disabled={!isDirty}
            title={isDirty ? "Save changes (Ctrl+S)" : "No unsaved changes"}
            onClick={onSave}
          >
            <Save size={13.5} strokeWidth={1.6} aria-hidden="true" />
          </PillIconButton>
        </>
      )}
    </nav>
  );
});

function PillDivider() {
  return <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border-subtle sm:mx-1" />;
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
        "flex h-7 w-6 shrink-0 items-center justify-center whitespace-nowrap rounded-full transition-colors duration-150 disabled:opacity-35 disabled:hover:bg-transparent sm:w-7",
        active
          ? "bg-accent-soft text-accent"
          : "text-secondary hover:bg-hover hover:text-primary active:bg-pressed",
      ].join(" ")}
    >
      {children}
    </button>
  );
}
