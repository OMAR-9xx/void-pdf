import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";

interface InlineSearchControlProps {
  query: string;
  caseSensitive: boolean;
  matchCount: number;
  activeMatchIndex: number;
  focusSeq: number;
  onChangeQuery: (next: string) => void;
  onToggleCaseSensitive: () => void;
  onStepMatch: (delta: 1 | -1) => void;
  onClear: () => void;
}

/**
 * Slim 26px top-bar search input.
 * Always visible at >= 720px; below 720px collapses to an icon button that expands inline.
 */
export const InlineSearchControl = memo(function InlineSearchControl({
  query,
  caseSensitive,
  matchCount,
  activeMatchIndex,
  focusSeq,
  onChangeQuery,
  onToggleCaseSensitive,
  onStepMatch,
  onClear,
}: InlineSearchControlProps) {
  const [narrowExpanded, setNarrowExpanded] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const handledFocusSeqRef = useRef(0);
  const pendingFocusRef = useRef(false);

  useEffect(() => {
    if (focusSeq === 0 || focusSeq === handledFocusSeqRef.current) return;
    handledFocusSeqRef.current = focusSeq;
    pendingFocusRef.current = true;
    setNarrowExpanded(true);
    window.requestAnimationFrame(() => {
      if (!pendingFocusRef.current) return;
      inputRef.current?.focus();
      inputRef.current?.select();
      if (document.activeElement === inputRef.current) {
        pendingFocusRef.current = false;
      }
    });
  }, [focusSeq]);

  useEffect(() => {
    if (!narrowExpanded || !pendingFocusRef.current) return;
    inputRef.current?.focus();
    inputRef.current?.select();
    pendingFocusRef.current = false;
  }, [narrowExpanded]);

  const handleOpenNarrow = () => {
    setNarrowExpanded(true);
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  };

  const handleClearOrCollapse = () => {
    onClear();
    setNarrowExpanded(false);
    inputRef.current?.blur();
  };

  const hasQuery = query.length > 0;
  const counterText = hasQuery
    ? matchCount > 0
      ? `${activeMatchIndex + 1}/${matchCount}`
      : "0/0"
    : "";

  return (
    <div className="flex shrink-0 items-center">
      {/* Collapsed trigger shown only below 720px when not expanded */}
      {!narrowExpanded && (
        <button
          type="button"
          onClick={handleOpenNarrow}
          title="Find in document (Ctrl+F)"
          aria-label="Find in document"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary active:bg-pressed min-[720px]:hidden"
        >
          <Search size={14} strokeWidth={1.6} aria-hidden="true" />
        </button>
      )}

      {/* Slim inline search input */}
      <div
        data-testid="topbar-search"
        className={[
          "h-[26px] shrink-0 flex-nowrap items-center gap-0.5 rounded-lg border border-border-control bg-raised px-1.5 transition-colors duration-150 focus-within:border-accent",
          narrowExpanded ? "flex" : "hidden min-[720px]:flex",
        ].join(" ")}
      >
        <Search size={12.5} strokeWidth={1.6} className="shrink-0 text-muted" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          placeholder="Find..."
          aria-label="Find in document"
          onChange={(event) => onChangeQuery(event.target.value)}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Enter") {
              event.preventDefault();
              if (matchCount > 0) {
                onStepMatch(event.shiftKey ? -1 : 1);
              }
            } else if (event.key === "Escape") {
              event.preventDefault();
              handleClearOrCollapse();
            }
          }}
          className="h-full w-24 min-w-0 bg-transparent px-1 text-[12px] text-primary placeholder:text-muted outline-none min-[900px]:w-32"
        />

        {hasQuery && (
          <span
            data-testid="search-match-count"
            className="shrink-0 px-0.5 font-mono text-[11px] whitespace-nowrap text-muted tabular-nums"
          >
            {counterText}
          </span>
        )}

        <button
          type="button"
          onClick={onToggleCaseSensitive}
          aria-pressed={caseSensitive}
          aria-label="Match case"
          title="Match case"
          className={[
            "flex h-[18px] w-[20px] shrink-0 items-center justify-center rounded text-[10.5px] font-semibold whitespace-nowrap transition-colors duration-150",
            caseSensitive
              ? "bg-accent-soft text-accent"
              : "text-muted hover:bg-hover hover:text-primary",
          ].join(" ")}
        >
          Aa
        </button>

        <button
          type="button"
          disabled={matchCount === 0}
          onClick={() => onStepMatch(-1)}
          aria-label="Previous match"
          title="Previous match (Shift+Enter)"
          className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary disabled:opacity-30"
        >
          <ChevronUp size={12.5} strokeWidth={1.8} aria-hidden="true" />
        </button>

        <button
          type="button"
          disabled={matchCount === 0}
          onClick={() => onStepMatch(1)}
          aria-label="Next match"
          title="Next match (Enter)"
          className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary disabled:opacity-30"
        >
          <ChevronDown size={12.5} strokeWidth={1.8} aria-hidden="true" />
        </button>

        {(hasQuery || narrowExpanded) && (
          <button
            type="button"
            onClick={handleClearOrCollapse}
            aria-label="Clear search"
            title="Clear search (Esc)"
            className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded text-muted transition-colors duration-150 hover:bg-hover hover:text-primary"
          >
            <X size={11.5} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
});
