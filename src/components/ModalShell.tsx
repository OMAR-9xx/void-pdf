import { X } from "lucide-react";
import { useEffect, type ReactNode } from "react";

export type ModalSize = "xs" | "sm" | "md";

const SIZE_CLASSES: Record<ModalSize, string> = {
  xs: "max-w-[300px]",
  sm: "max-w-[340px]",
  md: "max-w-[380px]",
};

interface ModalShellProps {
  id: string;
  title?: string;
  size?: ModalSize;
  maxWidthClass?: string;
  onClose: () => void;
  children: ReactNode;
}

/** Compact macOS-style utility sheet with hairline border, Escape, and backdrop dismissal. */
export function ModalShell({
  id,
  title,
  size = "sm",
  maxWidthClass,
  onClose,
  children,
}: ModalShellProps) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const widthClass = maxWidthClass ?? SIZE_CLASSES[size];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={id}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim-modal p-4"
    >
      <div
        className={`glass-surface-strong animate-menu-rise w-full ${widthClass} rounded-xl border border-border-subtle p-4 shadow-menu`}
      >
        {title ? (
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 id={id} className="text-[13px] font-medium text-primary">
              {title}
            </h2>
            <button
              type="button"
              onClick={onClose}
              aria-label={`Close ${title}`}
              title="Close (Esc)"
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted transition-colors duration-150 hover:bg-hover hover:text-primary active:bg-pressed"
            >
              <X size={13} strokeWidth={1.6} aria-hidden="true" />
            </button>
          </div>
        ) : (
          <div className="mb-1 flex justify-end">
            <button
              type="button"
              onClick={onClose}
              aria-label="Close dialog"
              title="Close (Esc)"
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted transition-colors duration-150 hover:bg-hover hover:text-primary active:bg-pressed"
            >
              <X size={13} strokeWidth={1.6} aria-hidden="true" />
            </button>
          </div>
        )}
        {children}
      </div>
    </div>
  );
}
