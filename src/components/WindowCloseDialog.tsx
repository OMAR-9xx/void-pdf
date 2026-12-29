import { memo, useEffect, useRef } from "react";

interface WindowCloseDialogProps {
  dirtyFileNames: string[];
  saving?: boolean;
  onSaveAll: () => void;
  onDiscardAll: () => void;
  onCancel: () => void;
}

/** Confirmation dialog shown when closing the window while tabs still have unsaved edits. */
export const WindowCloseDialog = memo(function WindowCloseDialog({
  dirtyFileNames,
  saving = false,
  onSaveAll,
  onDiscardAll,
  onCancel,
}: WindowCloseDialogProps) {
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
      aria-labelledby="window-close-dialog-title"
      aria-describedby="window-close-dialog-desc"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onCancel();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim-modal p-4"
    >
      <div className="glass-surface-strong animate-menu-rise w-full max-w-[400px] rounded-2xl border border-border-glass p-5 shadow-floating">
        <h2
          id="window-close-dialog-title"
          className="text-[14px] font-semibold tracking-tight text-primary"
        >
          Save changes before closing?
        </h2>
        <p
          id="window-close-dialog-desc"
          className="mt-1.5 text-[12.5px] leading-relaxed text-secondary"
        >
          {dirtyFileNames.length === 1 ? (
            <>
              Your edits to <span className="font-medium text-primary">{dirtyFileNames[0]}</span>{" "}
              have not been saved yet.
            </>
          ) : (
            <>
              {dirtyFileNames.length} open documents have unsaved changes:{" "}
              <span className="font-medium text-primary">
                {dirtyFileNames.join(", ")}
              </span>
            </>
          )}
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
            onClick={onDiscardAll}
            className="h-8 rounded-lg border border-danger-border bg-danger-bg px-3 text-[12.5px] font-medium text-danger-fg transition-colors duration-150 hover:opacity-90 active:opacity-80 disabled:opacity-50"
          >
            Close without saving
          </button>
          <button
            ref={saveButtonRef}
            type="button"
            disabled={saving}
            onClick={onSaveAll}
            className="h-8 rounded-lg bg-accent px-3.5 text-[12.5px] font-medium text-accent-fg transition-colors duration-150 hover:bg-accent-hover disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save all & close"}
          </button>
        </div>
      </div>
    </div>
  );
});