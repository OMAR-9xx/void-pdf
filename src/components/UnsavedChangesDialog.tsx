import { memo, useEffect, useRef } from "react";

interface UnsavedChangesDialogProps {
  fileName: string;
  saving?: boolean;
  onSave: () => void;
  onDiscard: () => void;
  onCancel: () => void;
}

/** Compact frosted-glass confirmation dialog shown before closing a tab with unsaved edits. */
export const UnsavedChangesDialog = memo(function UnsavedChangesDialog({
  fileName,
  saving = false,
  onSave,
  onDiscard,
  onCancel,
}: UnsavedChangesDialogProps) {
  const saveButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    saveButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onCancel]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="unsaved-dialog-title"
      aria-describedby="unsaved-dialog-desc"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onCancel();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim-modal p-4"
    >
      <div className="glass-surface-strong animate-menu-rise w-full max-w-[360px] rounded-2xl border border-border-glass p-5 shadow-floating">
        <h2
          id="unsaved-dialog-title"
          className="text-[14px] font-semibold tracking-tight text-primary"
        >
          Save changes before closing?
        </h2>
        <p
          id="unsaved-dialog-desc"
          className="mt-1.5 text-[12.5px] leading-relaxed text-secondary"
        >
          Your edits to <span className="font-medium text-primary">{fileName}</span> have not been
          saved yet.
        </p>

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={onCancel}
            className="h-8 rounded-lg border border-border-control px-3 text-[12.5px] font-medium text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary active:bg-pressed disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={onDiscard}
            className="h-8 rounded-lg border border-danger-border bg-danger-bg px-3 text-[12.5px] font-medium text-danger-fg transition-colors duration-150 hover:opacity-90 active:opacity-80 disabled:opacity-50"
          >
            Discard
          </button>
          <button
            ref={saveButtonRef}
            type="button"
            disabled={saving}
            onClick={onSave}
            className="h-8 rounded-lg bg-accent px-3.5 text-[12.5px] font-medium text-accent-fg transition-colors duration-150 hover:bg-accent-hover disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
});
