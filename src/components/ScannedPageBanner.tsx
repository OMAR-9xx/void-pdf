import { RefreshCw, ScanText, X } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { detectPageOcrStatusCommand } from "../hooks/usePdfCommands";
import type { OcrLanguage, OcrPageStatus, OcrProgressPayload } from "../state/types";

const INSTALL_LANGUAGE_OPTION = "__install__";

/** Per-(docId, pageIndex, pageVersion) status cache so re-opening a tab never re-detects. */
const ocrStatusCache = new Map<string, OcrPageStatus>();

interface ScannedPageBannerProps {
  docId: number;
  pageIndex: number;
  pageVersion: number;
  dismissed: boolean;
  ocrProgress: OcrProgressPayload | null;
  /** `null` while loading, `[]` when no Windows OCR language packs are installed. */
  languages: OcrLanguage[] | null;
  selectedLanguage: string;
  onSelectLanguage: (tag: string) => void;
  onRunThisPage: () => void;
  onRunAllPages: () => void;
  onCancel: () => void;
  onRefreshLanguages: () => void;
  onOpenLanguageSettings: () => void;
  onDismiss: () => void;
}

/**
 * Slim frosted-glass strip under the top bar: detects a scanned page lazily and
 * offers on-demand OCR for this page or the whole document.
 */
export const ScannedPageBanner = memo(function ScannedPageBanner({
  docId,
  pageIndex,
  pageVersion,
  dismissed,
  ocrProgress,
  languages,
  selectedLanguage,
  onSelectLanguage,
  onRunThisPage,
  onRunAllPages,
  onCancel,
  onRefreshLanguages,
  onOpenLanguageSettings,
  onDismiss,
}: ScannedPageBannerProps) {
  const [status, setStatus] = useState<OcrPageStatus | null>(null);
  const [installOpen, setInstallOpen] = useState(false);
  const installRef = useRef<HTMLDivElement | null>(null);

  const cacheKey = `${docId}:${pageIndex}:${pageVersion}`;
  useEffect(() => {
    setInstallOpen(false);
  }, [docId]);

  useEffect(() => {
    const cached = ocrStatusCache.get(cacheKey);
    if (cached) {
      setStatus(cached);
      return;
    }
    if (dismissed || ocrProgress) return;
    // Drop the previous version's verdict so a new page/version never flashes stale UI.
    setStatus(null);
    let cancelled = false;
    // Lazy check: wait for the page to settle before asking the worker.
    const timer = window.setTimeout(() => {
      detectPageOcrStatusCommand(docId, pageIndex)
        .then((next) => {
          if (cancelled) return;
          if (ocrStatusCache.size > 200) ocrStatusCache.clear();
          ocrStatusCache.set(cacheKey, next);
          setStatus(next);
        })
        .catch(() => {
          if (!cancelled) setStatus(null);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [cacheKey, docId, pageIndex, dismissed, ocrProgress]);

  useEffect(() => {
    if (!installOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!installRef.current?.contains(event.target as Node)) setInstallOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setInstallOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [installOpen]);

  const hasScan = status !== null && status.is_likely_scanned && !status.has_ocr_layer;
  if (!ocrProgress && (!hasScan || dismissed)) return null;

  const noLanguages = languages !== null && languages.length === 0;
  const busy = ocrProgress !== null;

  return (
    <div
      data-testid="scanned-page-banner"
      role="status"
      className="glass-surface relative z-30 flex h-9 shrink-0 items-center gap-2 border-b border-badge-scan-border px-3 text-[11.5px]"
    >
      <ScanText size={13} strokeWidth={1.7} className="shrink-0 text-accent" aria-hidden="true" />
      {ocrProgress ? (
        <>
          <span className="whitespace-nowrap font-medium text-primary">Recognizing text…</span>
          <span className="whitespace-nowrap tabular-nums text-secondary">
            OCR {ocrProgress.current} / {ocrProgress.total}…
          </span>
          <button
            type="button"
            onClick={onCancel}
            className="ml-auto flex h-6 shrink-0 items-center rounded-md border border-border-control bg-raised px-2 text-[11px] text-primary transition-colors duration-150 hover:bg-hover"
          >
            Cancel
          </button>
        </>
      ) : (
        <>
          <span className="min-w-0 truncate text-primary">
            Scanned page detected — Run OCR to select, search & copy
          </span>
          {languages !== null && !noLanguages && (
            <div className="relative shrink-0" ref={installRef}>
              <select
                aria-label="OCR language"
                value={selectedLanguage}
                onChange={(event) => {
                  if (event.target.value === INSTALL_LANGUAGE_OPTION) {
                    setInstallOpen(true);
                    event.target.value = selectedLanguage;
                    return;
                  }
                  onSelectLanguage(event.target.value);
                }}
                className="h-6 max-w-[170px] rounded-md border border-border-control bg-raised px-1.5 text-[11px] text-primary outline-none"
              >
                {languages.map((language) => (
                  <option key={language.tag} value={language.tag}>
                    {language.displayName}
                  </option>
                ))}
                <option value={INSTALL_LANGUAGE_OPTION}>Install another language…</option>
              </select>
              {installOpen && (
                <div className="glass-surface-strong animate-menu-rise absolute right-0 top-[calc(100%+6px)] z-50 w-[280px] max-w-[calc(100vw-24px)] rounded-lg border border-border-subtle p-3 text-[11px] leading-snug text-secondary shadow-menu">
                  <p>
                    Windows OCR runs fully offline with the language packs installed in Windows
                    Settings. Install another language there, then refresh the list.
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={onOpenLanguageSettings}
                      className="flex h-6 shrink-0 items-center whitespace-nowrap rounded-md border border-border-control bg-raised px-2 text-[11px] text-primary transition-colors duration-150 hover:bg-hover"
                    >
                      Open Language Settings
                    </button>
                    <button
                      type="button"
                      onClick={onRefreshLanguages}
                      className="flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-border-control bg-raised px-2 text-[11px] text-primary transition-colors duration-150 hover:bg-hover"
                    >
                      <RefreshCw size={10} strokeWidth={1.8} aria-hidden="true" />
                      Refresh Languages
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {noLanguages && (
            <>
              <span
                className="min-w-0 truncate text-secondary"
                title="No Windows OCR language packs installed."
              >
                No Windows OCR language packs installed.
              </span>
              <button
                type="button"
                onClick={onOpenLanguageSettings}
                className="flex h-6 shrink-0 items-center rounded-md border border-border-control bg-raised px-2 text-[11px] text-primary transition-colors duration-150 hover:bg-hover"
              >
                Open Language Settings
              </button>
              <button
                type="button"
                onClick={onRefreshLanguages}
                className="flex h-6 shrink-0 items-center rounded-md border border-border-control bg-raised px-2 text-[11px] text-primary transition-colors duration-150 hover:bg-hover"
              >
                Refresh
              </button>
            </>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={busy || noLanguages || languages === null}
              onClick={onRunThisPage}
              className="flex h-6 items-center rounded-md border border-border-control bg-raised px-2 text-[11px] text-primary transition-colors duration-150 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-raised"
            >
              This Page
            </button>
            <button
              type="button"
              disabled={busy || noLanguages || languages === null}
              onClick={onRunAllPages}
              className="flex h-6 items-center rounded-md border border-border-control bg-accent px-2 text-[11px] font-medium text-accent-fg transition-colors duration-150 hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-accent"
            >
              All Pages
            </button>
          </div>
        </>
      )}
      <button
        type="button"
        onClick={onDismiss}
        title="Dismiss"
        aria-label="Dismiss scanned page banner"
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary"
      >
        <X size={12} strokeWidth={1.7} aria-hidden="true" />
      </button>
    </div>
  );
});