import {
  ChevronLeft,
  ChevronRight,
  File,
  Files,
  Highlighter,
  Maximize2,
  Minus,
  MoveHorizontal,
  Pencil,
  Plus,
  Redo2,
  RotateCw,
  Save,
  Strikethrough,
  Type,
  Underline,
  Undo2,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  ANNOTATION_SWATCHES,
  FONT_FAMILY_OPTIONS,
  type EditColorId,
  type EditTool,
  type FontFamilyId,
} from "../state/annotations";
import type { FitMode, ViewLayout, ViewMode } from "../state/types";
import { ColorPickerButton } from "./ColorPickerButton";
import { ZoomMenu } from "./ZoomMenu";

const IDLE_MS = 2500;

/** Curated quick-pick font sizes (points); the free input accepts 6–144. */
export const FONT_SIZE_PRESETS = [8, 10, 12, 14, 16, 18, 24, 36, 48];
export const MIN_FONT_SIZE_PT = 6;
export const MAX_FONT_SIZE_PT = 144;

interface FloatingControlPillProps {
  docId: number;
  pageCount: number;
  currentPage: number;
  zoom: number;
  fitMode: FitMode;
  viewMode: ViewMode;
  viewLayout: ViewLayout;
  editMode: boolean;
  editTool: EditTool;
  editColorId: EditColorId;
  customColorHex: string;
  editFontFamily: FontFamilyId;
  editFontSize: number;
  editBold: boolean;
  editItalic: boolean;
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
  onSelectViewLayout: (layout: ViewLayout) => void;
  onToggleEditMode: () => void;
  onChangeEditTool: (tool: EditTool) => void;
  onChangeEditColor: (colorId: EditColorId) => void;
  onPickCustomColor: (hex: string) => void;
  onChangeEditFontFamily: (family: FontFamilyId) => void;
  onChangeEditFontSize: (size: number) => void;
  onToggleEditBold: () => void;
  onToggleEditItalic: () => void;
  onRotatePage: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onSave: () => void;
}

export const FloatingControlPill = memo(function FloatingControlPill({
  docId,
  pageCount,
  currentPage,
  zoom,
  fitMode,
  viewMode,
  viewLayout,
  editMode,
  editTool,
  editColorId,
  customColorHex,
  editFontFamily,
  editFontSize,
  editBold,
  editItalic,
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
  onSelectViewLayout,
  onToggleEditMode,
  onChangeEditTool,
  onChangeEditColor,
  onPickCustomColor,
  onChangeEditFontFamily,
  onChangeEditFontSize,
  onToggleEditBold,
  onToggleEditItalic,
  onRotatePage,
  onUndo,
  onRedo,
  onSave,
}: FloatingControlPillProps) {
  const [editingPage, setEditingPage] = useState(false);
  const [pageDraft, setPageDraft] = useState(String(currentPage + 1));
  useEffect(() => {
    setEditingPage(false);
    setMenuOpen(false);
  }, [docId]);
  // Local draft so typing "1" then "0" never clamps mid-keystroke (the old
  // controlled number input snapped "10" to 6 on the first keystroke).
  const [sizeDraft, setSizeDraft] = useState(String(editFontSize));
  useEffect(() => {
    setSizeDraft(String(editFontSize));
  }, [editFontSize]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [engaged, setEngaged] = useState(false);
  const [receded, setReceded] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const pinnedRef = useRef(false);
  const prevEditingSpanRef = useRef(editingSpanActive);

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
    const exitedSpanEdit = prevEditingSpanRef.current && !editingSpanActive;
    prevEditingSpanRef.current = editingSpanActive;
    if (exitedSpanEdit) {
      const focusInside = Boolean(containerRef.current?.contains(document.activeElement));
      if (!focusInside) {
        setEngaged(false);
        pinnedRef.current = editingPage || menuOpen;
      }
      setReceded(false);
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
      }
      if (!pinnedRef.current) {
        scheduleRecede();
      }
      return;
    }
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

  /** Clamps the draft to 6–144 pt and only then notifies the parent. */
  const commitFontSize = (raw: string) => {
    const parsed = Number.parseFloat(raw);
    const clamped = Number.isFinite(parsed)
      ? Math.min(MAX_FONT_SIZE_PT, Math.max(MIN_FONT_SIZE_PT, Math.round(parsed)))
      : editFontSize;
    onChangeEditFontSize(clamped);
    setSizeDraft(String(clamped));
  };

  const isVisible = !receded || menuOpen || editingPage || engaged || editingSpanActive;

  const toolButtons: { id: EditTool; label: string; icon: React.ReactNode }[] = [
    { id: "text", label: "Edit Text", icon: <Pencil size={12.5} strokeWidth={1.6} aria-hidden="true" /> },
    { id: "addText", label: "Add Text", icon: <Type size={13} strokeWidth={1.6} aria-hidden="true" /> },
    { id: "highlight", label: "Highlight", icon: <Highlighter size={13} strokeWidth={1.6} aria-hidden="true" /> },
    { id: "underline", label: "Underline", icon: <Underline size={13} strokeWidth={1.6} aria-hidden="true" /> },
    { id: "strikeOut", label: "Strikethrough", icon: <Strikethrough size={13} strokeWidth={1.6} aria-hidden="true" /> },
  ];

  return (
    <div
      ref={containerRef}
      onPointerEnter={() => setEngaged(true)}
      onPointerLeave={() => setEngaged(false)}
      onFocusCapture={() => setEngaged(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setEngaged(false);
        }
      }}
      className={[
        "ease-studio absolute bottom-4 left-1/2 z-30 flex max-w-[calc(100%-24px)] -translate-x-1/2 flex-col items-center gap-1.5 transition-[opacity,transform] duration-300",
        isVisible ? "translate-y-0 opacity-100" : "pointer-events-none translate-y-1.5 opacity-0",
      ].join(" ")}
    >
      {/* Contextual compact edit toolbar strip (hidden while inline span editor is open) */}
      {editMode && !editingSpanActive && (
        <div
          role="toolbar"
          aria-label="Edit tools"
          data-testid="edit-toolbar"
          data-edit-toolbar=""
          className="glass-surface-strong animate-menu-rise flex h-8 max-w-[calc(100vw-24px)] flex-nowrap items-center gap-1 overflow-x-auto no-scrollbar rounded-full border border-border-glass px-2 shadow-menu"
        >
          {toolButtons.map((tool) => {
            const active = editTool === tool.id;
            return (
              <button
                key={tool.id}
                type="button"
                aria-label={tool.label}
                aria-pressed={active}
                title={tool.label}
                onClick={() => onChangeEditTool(tool.id)}
                className={[
                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors duration-150",
                  active
                    ? "bg-accent-soft text-accent"
                    : "text-secondary hover:bg-hover hover:text-primary",
                ].join(" ")}
              >
                {tool.icon}
              </button>
            );
          })}

          <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-border-subtle" />

          <div role="radiogroup" aria-label="Color swatch" className="flex shrink-0 items-center gap-1">
            {ANNOTATION_SWATCHES.map((sw) => {
              const selected = editColorId === sw.id;
              return (
                <button
                  key={sw.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={sw.label}
                  title={sw.label}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onChangeEditColor(sw.id)}
                  className={[
                    "h-3.5 w-3.5 shrink-0 rounded-full border transition-transform duration-150",
                    sw.cssClass,
                    selected
                      ? "scale-110 border-primary ring-1 ring-primary/40"
                      : "border-border-control hover:scale-105",
                  ].join(" ")}
                />
              );
            })}
            {/* Native color picker trigger with hex readout; remembers last custom color. */}
            <ColorPickerButton
              value={customColorHex}
              ariaLabel="Custom color"
              className={[
                "relative flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full border transition-transform duration-150",
                editColorId === "custom"
                  ? "scale-110 border-primary ring-1 ring-primary/40"
                  : "border-border-control hover:scale-105",
              ].join(" ")}
              onChange={(hex) => {
                onPickCustomColor(hex);
                onChangeEditColor("custom");
              }}
            />
            {editColorId === "custom" && (
              <span className="shrink-0 font-mono text-[10px] text-muted" aria-hidden="true">
                {customColorHex}
              </span>
            )}
          </div>

          {(editTool === "text" || editTool === "addText") && (
            <>
              <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-border-subtle" />
              <select
                aria-label="Font family"
                value={editFontFamily}
                onChange={(event) => onChangeEditFontFamily(event.target.value as FontFamilyId)}
                className="h-5 shrink-0 rounded border border-border-control bg-raised px-1 text-[11px] text-primary outline-none"
              >
                {FONT_FAMILY_OPTIONS.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.label}
                  </option>
                ))}
              </select>
              <input
                type="number"
                min={MIN_FONT_SIZE_PT}
                max={MAX_FONT_SIZE_PT}
                aria-label="Font size"
                value={sizeDraft}
                onChange={(event) => setSizeDraft(event.target.value)}
                onBlur={(event) => commitFontSize(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitFontSize(event.currentTarget.value);
                    event.currentTarget.blur();
                  }
                }}
                className="h-5 w-11 shrink-0 rounded border border-border-control bg-raised px-1 text-center font-mono text-[11px] text-primary tabular-nums outline-none"
              />
              <select
                aria-label="Font size preset"
                value=""
                onChange={(event) => {
                  const v = Number.parseFloat(event.target.value);
                  if (Number.isFinite(v)) {
                    onChangeEditFontSize(Math.min(MAX_FONT_SIZE_PT, Math.max(MIN_FONT_SIZE_PT, v)));
                  }
                }}
                className="h-5 shrink-0 rounded border border-border-control bg-raised px-0.5 text-[11px] text-primary outline-none"
              >
                <option value="" disabled>
                  Size
                </option>
                {FONT_SIZE_PRESETS.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </select>
              <button
                type="button"
                aria-label="Bold"
                aria-pressed={editBold}
                title="Bold"
                onMouseDown={(event) => event.preventDefault()}
                onClick={onToggleEditBold}
                className={[
                  "h-5 w-5 shrink-0 rounded font-mono text-[11px] font-bold transition-colors duration-150",
                  editBold
                    ? "bg-accent-soft text-accent"
                    : "text-secondary hover:bg-hover hover:text-primary",
                ].join(" ")}
              >
                B
              </button>
              <button
                type="button"
                aria-label="Italic"
                aria-pressed={editItalic}
                title="Italic"
                onMouseDown={(event) => event.preventDefault()}
                onClick={onToggleEditItalic}
                className={[
                  "h-5 w-5 shrink-0 rounded font-serif text-[11px] italic transition-colors duration-150",
                  editItalic
                    ? "bg-accent-soft text-accent"
                    : "text-secondary hover:bg-hover hover:text-primary",
                ].join(" ")}
              >
                I
              </button>
            </>
          )}
        </div>
      )}

      <nav
        aria-label="Reader controls"
        className={[
          "glass-surface flex h-10 max-w-[calc(100vw-24px)] flex-nowrap items-center rounded-full border border-border-glass shadow-floating",
          editMode ? "gap-0.5 px-1.5 sm:gap-1 sm:px-2" : "gap-0.5 px-1.5 sm:px-2",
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
        resetKey={docId}
        zoom={zoom}
        fitMode={fitMode}
        viewLayout={viewLayout}
        onSelectPreset={onSelectZoomPreset}
        onSelectFit={onSelectFit}
        onSelectViewLayout={onSelectViewLayout}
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
      <PillIconButton
        title="Rotate page 90° CW"
        onClick={onRotatePage}
      >
        <RotateCw size={13.5} strokeWidth={1.6} aria-hidden="true" />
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
    </div>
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
