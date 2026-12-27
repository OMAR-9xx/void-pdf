import { Copy, Pencil, Search } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  clampMenuPosition,
  getSelectionMenuActions,
  type SelectionMenuActionId,
} from "../state/selection";
import type { TextSpan } from "../state/types";

interface SelectionContextMenuProps {
  x: number;
  y: number;
  selectedText: string;
  editableSpan: TextSpan | null;
  onCopy: (text: string) => void;
  onSearch: (text: string) => void;
  onEditSpan: (span: TextSpan) => void;
  onClose: () => void;
}

const DEFAULT_WIDTH = 196;
const DEFAULT_HEIGHT = 104;

/** Compact macOS-style right-click context menu for Reading-Mode text selections. */
export const SelectionContextMenu = memo(function SelectionContextMenu({
  x,
  y,
  selectedText,
  editableSpan,
  onCopy,
  onSearch,
  onEditSpan,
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
  }, [x, y, editableSpan]);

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

  const handleAction = (id: SelectionMenuActionId) => {
    onClose();
    if (id === "copy") {
      onCopy(selectedText);
    } else if (id === "search") {
      onSearch(selectedText);
    } else if (id === "edit" && editableSpan) {
      onEditSpan(editableSpan);
    }
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Selection actions"
      data-testid="selection-context-menu"
      style={{ left: pos.left, top: pos.top }}
      className="glass-surface-strong animate-menu-rise fixed z-50 w-[196px] max-w-[200px] rounded-lg border border-border-subtle p-1 shadow-menu select-none"
    >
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
    </div>
  );
});
