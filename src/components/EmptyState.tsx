import { FileText } from "lucide-react";
import { memo } from "react";

interface EmptyStateProps {
  onOpen: () => void;
}

const SHORTCUTS = [
  { keys: "Ctrl+O", label: "Open" },
  { keys: "Ctrl+Wheel", label: "Zoom" },
  { keys: "Ctrl+W", label: "Close" },
] as const;

export const EmptyState = memo(function EmptyState({ onOpen }: EmptyStateProps) {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center bg-canvas px-6">
      <div className="flex w-full max-w-[420px] flex-col items-center text-center">
        <div className="mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border border-border-subtle bg-raised text-accent shadow-card">
          <FileText size={26} strokeWidth={1.4} aria-hidden="true" />
        </div>

        <h1 className="text-[28px] font-medium tracking-[-0.02em] text-primary">Void PDF</h1>
        <p className="mt-2 max-w-[300px] text-[14px] leading-relaxed text-secondary">
          A quiet space for reading PDFs without clutter.
        </p>

        <button
          type="button"
          onClick={onOpen}
          className="mt-7 flex h-10 min-w-[168px] items-center justify-center gap-2 rounded-full bg-accent px-6 text-[13.5px] font-medium text-accent-fg shadow-card transition-[background-color,transform] duration-150 hover:bg-accent-hover active:scale-[0.98]"
        >
          Open PDF
        </button>

        <p className="mt-3.5 text-[12.5px] text-muted">or drop PDF files anywhere</p>

        <div className="mt-10 flex flex-wrap items-center justify-center gap-2">
          {SHORTCUTS.map(({ keys, label }) => (
            <div
              key={keys}
              className="flex items-center gap-1.5 rounded-full border border-border-subtle bg-keycap-bg px-2.5 py-1 text-[11.5px] text-muted"
            >
              <kbd className="font-mono text-[11px] text-secondary">{keys}</kbd>
              <span>{label}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
});
