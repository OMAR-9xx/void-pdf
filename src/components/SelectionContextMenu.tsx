import { Copy, Highlighter, Pencil, Search, Trash2, Underline } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ANNOTATION_SWATCHES, type AnnotationSwatch } from "../state/annotations";
import {
  clampMenuPosition,
  getSelectionMenuActions,
  type SelectionMenuActionId,
} from "../state/selection";
import type { AnnotationKind, PageAnnotation, TextSpan } from "../state/types";

interface SelectionContextMenuProps {
  x: number;
  y: number;
  selectedText: string;
  editableSpan: TextSpan | null;
  annotation: PageAnnotation | null;
  onCopy: (text: string) => void;
  onSearch: (text: string) => void;
  onAnnotate: (kind: AnnotationKind, colorRgb: [number, number, number], span: TextSpan | null) => void;
  onEditSpan: (span: TextSpan, selectedText?: string) => void;
  onRemoveAnnotation: (annotation: PageAnnotation) => void;
  onClose: () => void;
}

const DEFAULT_WIDTH = 200;
const DEFAULT_HEIGHT = 204;

/** Compact macOS-style right-click context menu for Reading-Mode text selections. */
export const SelectionContextMenu = memo(function SelectionContextMenu({
  x,
  y,
  selectedText,
  editableSpan,
  annotation,
  onCopy,
  onSearch,
  onAnnotate,
  onEditSpan,
  onRemoveAnnotation,
  onClose,
}: SelectionContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState(() =>
    clampMenuPosition(
      x,
      y,
      DEFAULT_WIDTH,
      DEFAULT_HEIGHT,
      typeof window !== "undefined" ? window.innerWidth : 1280,
      typeof window !== "undefined" ? window.innerHeight : 720,
    ),
  );

  useLayoutEffect(() => {
    const node = menuRef.current;
    if (!node) return;
    setPos(
      clampMenuPosition(
        x,
        y,
        node.offsetWidth || DEFAULT_WIDTH,
        node.offsetHeight || DEFAULT_HEIGHT,
        window.innerWidth,
        window.innerHeight,
      ),
    );
  }, [x, y, editableSpan, annotation]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    const onScroll = () => onClose();

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [onClose]);

  const actions = getSelectionMenuActions(editableSpan);
  const quickSwatches: AnnotationSwatch[] = ANNOTATION_SWATCHES.slice(0, 4);
  const showSelectionTools = selectedText.trim().length > 0 || editableSpan !== null;

  const handleAction = (id: SelectionMenuActionId) => {
    onClose();
    if (id === "copy") {
      onCopy(selectedText);
    } else if (id === "search") {
      onSearch(selectedText);
    } else if (id === "edit" && editableSpan) {
      onEditSpan(editableSpan, selectedText);
    }
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Selection actions"
      data-testid="selection-context-menu"
      style={{ left: pos.left, top: pos.top }}
      className="glass-surface-strong animate-menu-rise fixed z-50 w-[200px] max-w-[200px] rounded-lg border border-border-subtle p-1 shadow-menu select-none"
    >
      {annotation && (
        <>
          <button
            type="button"
            role="menuitem"
            data-testid="remove-annotation-menu-item"
            onClick={() => {
              onClose();
              onRemoveAnnotation(annotation);
            }}
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] text-danger-fg transition-colors duration-150 hover:bg-danger-bg active:bg-pressed"
          >
            <Trash2 size={13} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
            <span>Remove Annotation</span>
          </button>
          {showSelectionTools && <div className="my-1 h-px bg-border-subtle" />}
        </>
      )}

      {showSelectionTools && (
        <>
          {actions.map((action) => (
            <button
              key={action.id}
              type="button"
              role="menuitem"
              onClick={() => handleAction(action.id)}
              className="flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-[12px] text-primary transition-colors duration-150 hover:bg-hover active:bg-pressed"
            >
              <span className="flex min-w-0 items-center gap-2">
                {action.id === "copy" && (
                  <Copy size={13} strokeWidth={1.5} className="shrink-0 text-muted" aria-hidden="true" />
                )}
                {action.id === "search" && (
                  <Search size={13} strokeWidth={1.5} className="shrink-0 text-muted" aria-hidden="true" />
                )}
                {action.id === "edit" && (
                  <Pencil size={13} strokeWidth={1.5} className="shrink-0 text-muted" aria-hidden="true" />
                )}
                <span className="truncate">{action.label}</span>
              </span>
              {action.shortcut && (
                <span className="shrink-0 font-mono text-[10.5px] text-muted">{action.shortcut}</span>
              )}
            </button>
          ))}

          <div className="my-1 h-px bg-border-subtle" />

          <div className="flex h-7 items-center justify-between gap-1.5 rounded-md px-2 text-[12px] text-primary">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                onClose();
                onAnnotate("Highlight", quickSwatches[0].rgb, editableSpan);
              }}
              className="flex items-center gap-2 text-left hover:text-accent"
            >
              <Highlighter size={13} strokeWidth={1.5} className="shrink-0 text-muted" aria-hidden="true" />
              <span>Highlight</span>
            </button>
            <div className="flex items-center gap-1">
              {quickSwatches.map((sw) => (
                <button
                  key={sw.id}
                  type="button"
                  aria-label={`Highlight ${sw.label}`}
                  title={`Highlight ${sw.label}`}
                  onClick={() => {
                    onClose();
                    onAnnotate("Highlight", sw.rgb, editableSpan);
                  }}
                  className={`h-3 w-3 rounded-full border border-border-control transition-transform duration-150 hover:scale-110 ${sw.cssClass}`}
                />
              ))}
            </div>
          </div>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              onClose();
              onAnnotate("Underline", quickSwatches[2].rgb, editableSpan);
            }}
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] text-primary transition-colors duration-150 hover:bg-hover active:bg-pressed"
          >
            <Underline size={13} strokeWidth={1.5} className="shrink-0 text-muted" aria-hidden="true" />
            <span>Underline</span>
          </button>
        </>
      )}
    </div>
  );
});
