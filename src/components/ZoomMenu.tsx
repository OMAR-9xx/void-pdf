import { ChevronDown } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import type { FitMode, ViewLayout } from "../state/types";
import { ZOOM_PRESETS } from "../state/zoom";

interface ZoomMenuProps {
  resetKey?: number | string;
  zoom: number;
  fitMode: FitMode;
  viewLayout: ViewLayout;
  onSelectPreset: (preset: number) => void;
  onSelectFit: (mode: "fitWidth" | "fitPage") => void;
  onSelectViewLayout: (layout: ViewLayout) => void;
  onOpenChange?: (open: boolean) => void;
}

export const ZoomMenu = memo(function ZoomMenu({
  resetKey,
  zoom,
  fitMode,
  viewLayout,
  onSelectPreset,
  onSelectFit,
  onSelectViewLayout,
  onOpenChange,
}: ZoomMenuProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const setMenuOpen = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };

  useEffect(() => {
    setOpen(false);
    onOpenChange?.(false);
  }, [resetKey, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
        onOpenChange?.(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        onOpenChange?.(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onOpenChange]);

  const percentText = `${Math.round(zoom * 100)}%`;

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Zoom presets (Ctrl+0 for 100%)"
        onClick={() => setMenuOpen(!open)}
        className="flex h-7 min-w-[54px] shrink-0 items-center justify-center gap-0.5 whitespace-nowrap rounded-full px-1.5 font-mono text-[12px] text-primary tabular-nums transition-colors duration-150 hover:bg-hover active:bg-pressed sm:min-w-[66px] sm:gap-1 sm:px-2.5"
      >
        <span>{percentText}</span>
        <ChevronDown
          size={11}
          strokeWidth={1.7}
          className={[
            "text-muted transition-transform duration-150",
            open ? "rotate-180" : "",
          ].join(" ")}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          role="menu"
          className="glass-surface-strong animate-menu-rise quiet-scroll absolute bottom-[calc(100%+12px)] left-1/2 z-50 max-h-[min(72vh,460px)] w-[208px] -translate-x-1/2 overflow-y-auto rounded-xl border border-border-glass p-1.5 shadow-floating"
        >
          {ZOOM_PRESETS.map((preset) => {
            const active = fitMode === "custom" && Math.abs(zoom - preset) < 0.005;
            return (
              <MenuItem
                key={preset}
                label={`${Math.round(preset * 100)}%`}
                active={active}
                mono
                onClick={() => {
                  onSelectPreset(preset);
                  setMenuOpen(false);
                }}
              />
            );
          })}
          <div className="my-1.5 h-px bg-border-subtle" />
          <MenuItem
            label="Fit Width"
            active={fitMode === "fitWidth"}
            onClick={() => {
              onSelectFit("fitWidth");
              setMenuOpen(false);
            }}
          />
          <MenuItem
            label="Fit Page"
            active={fitMode === "fitPage"}
            onClick={() => {
              onSelectFit("fitPage");
              setMenuOpen(false);
            }}
          />
          <MenuItem
            label="Actual Size (100%)"
            shortcut="Ctrl+0"
            active={fitMode === "custom" && Math.abs(zoom - 1.0) < 0.005}
            onClick={() => {
              onSelectPreset(1.0);
              setMenuOpen(false);
            }}
          />
          <div className="my-1.5 h-px bg-border-subtle" />
          <MenuItem
            label="Single Page"
            active={viewLayout === "single"}
            onClick={() => {
              onSelectViewLayout("single");
              setMenuOpen(false);
            }}
          />
          <MenuItem
            label="Two-Page Spread"
            active={viewLayout === "two-page"}
            onClick={() => {
              onSelectViewLayout("two-page");
              setMenuOpen(false);
            }}
          />
        </div>
      )}
    </div>
  );
});

interface MenuItemProps {
  label: string;
  shortcut?: string;
  active: boolean;
  mono?: boolean;
  onClick: () => void;
}

function MenuItem({ label, shortcut, active, mono, onClick }: MenuItemProps) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={active}
      onClick={onClick}
      className={[
        "flex h-7 w-full items-center gap-2 rounded-lg px-2 text-[12.5px] transition-colors duration-150",
        active
          ? "bg-accent-soft text-primary"
          : "text-secondary hover:bg-hover hover:text-primary",
      ].join(" ")}
    >
      <span
        aria-hidden="true"
        className={[
          "h-1.5 w-1.5 shrink-0 rounded-full",
          active ? "bg-accent" : "bg-transparent",
        ].join(" ")}
      />
      <span className={["flex-1 text-left", mono ? "font-mono tabular-nums" : ""].join(" ")}>
        {label}
      </span>
      {shortcut && <span className="font-mono text-[11px] text-muted">{shortcut}</span>}
    </button>
  );
}
