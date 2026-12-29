import { memo, useMemo, useState } from "react";
import { validateSplitRange } from "../state/organizer";
import { ModalShell } from "./ModalShell";

interface SplitPdfModalProps {
  fileName: string;
  pageCount: number;
  onConfirm: (rangeSpec: string, openAfter: boolean) => Promise<boolean>;
  onClose: () => void;
}

export const SplitPdfModal = memo(function SplitPdfModal({
  fileName,
  pageCount,
  onConfirm,
  onClose,
}: SplitPdfModalProps) {
  const [rangeSpec, setRangeSpec] = useState(pageCount > 1 ? `1-${pageCount}` : "1");
  const [openAfter, setOpenAfter] = useState(true);
  const [busy, setBusy] = useState(false);

  const check = useMemo(
    () => validateSplitRange(rangeSpec, pageCount),
    [rangeSpec, pageCount],
  );

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!check.valid || busy) return;
    setBusy(true);
    const ok = await onConfirm(rangeSpec.trim(), openAfter);
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <ModalShell id="split-modal-title" title="Split / Extract Pages" size="sm" onClose={onClose}>
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
        <div className="divide-y divide-border-subtle rounded-lg border border-border-subtle bg-chrome">
          <div className="px-3 py-2">
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <label htmlFor="split-range-input" className="text-primary">
                Pages
              </label>
              <span className="font-mono text-[11px] text-muted tabular-nums">
                1–{pageCount}
              </span>
            </div>
            <input
              id="split-range-input"
              type="text"
              autoFocus
              value={rangeSpec}
              onChange={(event) => setRangeSpec(event.target.value)}
              placeholder="e.g. 1-3, 5, 8-10"
              className="mt-1.5 h-7 w-full rounded-md border border-border-control bg-raised px-2 font-mono text-[12px] text-primary placeholder:text-muted outline-none focus:border-accent"
            />
            {check.error ? (
              <p className="mt-1 text-[11px] text-danger-fg">{check.error}</p>
            ) : (
              <p className="mt-1 truncate text-[11px] text-muted">
                Extracting {check.pages.length} page{check.pages.length === 1 ? "" : "s"} from{" "}
                {fileName}
              </p>
            )}
          </div>

          <label className="flex cursor-pointer items-center justify-between gap-3 px-3 py-2">
            <span className="text-[12px] text-primary">Open extracted PDF</span>
            <input
              type="checkbox"
              checked={openAfter}
              onChange={(event) => setOpenAfter(event.target.checked)}
              className="h-3.5 w-3.5 accent-accent"
            />
          </label>
        </div>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="h-7 rounded-md border border-border-control bg-raised px-3 text-[12px] text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!check.valid || busy}
            className="h-7 rounded-md bg-accent px-3 text-[12px] font-medium text-accent-fg transition-colors duration-150 hover:bg-accent-hover disabled:opacity-45"
          >
            {busy ? "Extracting…" : "Extract…"}
          </button>
        </div>
      </form>
    </ModalShell>
  );
});
