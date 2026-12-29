import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { memo, useState } from "react";
import { pickPdfFilesCommand } from "../hooks/usePdfCommands";
import { moveMergeItem } from "../state/organizer";
import { ModalShell } from "./ModalShell";

interface MergePdfModalProps {
  initialPaths: string[];
  onConfirm: (inputPaths: string[], openAfter: boolean) => Promise<boolean>;
  onClose: () => void;
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export const MergePdfModal = memo(function MergePdfModal({
  initialPaths,
  onConfirm,
  onClose,
}: MergePdfModalProps) {
  const [paths, setPaths] = useState<string[]>(initialPaths);
  const [openAfter, setOpenAfter] = useState(true);
  const [busy, setBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const handleAddFiles = async () => {
    if (busy) return;
    try {
      setAddError(null);
      const picked = await pickPdfFilesCommand();
      if (picked.length > 0) {
        setPaths((prev) => [...prev, ...picked]);
      }
    } catch (err) {
      setAddError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMerge = async () => {
    if (paths.length < 2 || busy) return;
    setBusy(true);
    const ok = await onConfirm(paths, openAfter);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <ModalShell id="merge-modal-title" title="Merge PDFs" size="md" onClose={onClose}>
      <div className="space-y-3">
        <div className="rounded-lg border border-border-subtle bg-chrome">
          {paths.length === 0 ? (
            <p className="px-3 py-4 text-center text-[12px] text-muted">
              Add at least two PDF files to combine them in order.
            </p>
          ) : (
            <div className="quiet-scroll max-h-48 divide-y divide-border-subtle overflow-y-auto">
              {paths.map((filePath, index) => (
                <div
                  key={`${filePath}-${index}`}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] text-primary">{baseName(filePath)}</div>
                    <div className="truncate font-mono text-[10.5px] text-muted">{filePath}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      disabled={busy || index === 0}
                      aria-label={`Move ${baseName(filePath)} up`}
                      onClick={() => setPaths((prev) => moveMergeItem(prev, index, -1))}
                      className="flex h-6 w-6 items-center justify-center rounded text-secondary hover:bg-hover hover:text-primary disabled:opacity-30"
                    >
                      <ArrowUp size={12} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={busy || index === paths.length - 1}
                      aria-label={`Move ${baseName(filePath)} down`}
                      onClick={() => setPaths((prev) => moveMergeItem(prev, index, 1))}
                      className="flex h-6 w-6 items-center justify-center rounded text-secondary hover:bg-hover hover:text-primary disabled:opacity-30"
                    >
                      <ArrowDown size={12} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`Remove ${baseName(filePath)}`}
                      onClick={() => setPaths((prev) => prev.filter((_, i) => i !== index))}
                      className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-danger-bg hover:text-danger-fg disabled:opacity-30"
                    >
                      <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {addError && (
            <p role="alert" className="border-t border-border-subtle px-2.5 py-1.5 text-[11px] text-danger-fg">
              {addError}
            </p>
          )}

          <div className="flex items-center justify-between border-t border-border-subtle px-2.5 py-1.5">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAddFiles()}
              className="flex h-6 items-center gap-1 rounded px-2 text-[11.5px] font-medium text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary disabled:opacity-45"
            >
              <Plus size={12.5} strokeWidth={1.7} aria-hidden="true" />
              <span>Add PDFs…</span>
            </button>
            <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-secondary">
              <input
                type="checkbox"
                checked={openAfter}
                onChange={(event) => setOpenAfter(event.target.checked)}
                className="h-3.5 w-3.5 accent-accent"
              />
              <span>Open result</span>
            </label>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-[11px] text-muted tabular-nums">
            {paths.length} file{paths.length === 1 ? "" : "s"}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="h-7 rounded-md border border-border-control bg-raised px-3 text-[12px] text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={paths.length < 2 || busy}
              onClick={() => void handleMerge()}
              className="h-7 rounded-md bg-accent px-3 text-[12px] font-medium text-accent-fg transition-colors duration-150 hover:bg-accent-hover disabled:opacity-45"
            >
              {busy ? "Merging…" : "Merge…"}
            </button>
          </div>
        </div>
      </div>
    </ModalShell>
  );
});
