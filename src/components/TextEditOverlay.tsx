import { Trash2 } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import {
  fallbackReason,
  isUnsupportedEditability,
  pdfRectToOverlayStyle,
  shouldCommitSpanText,
  unsupportedReason,
} from "../state/editOverlay";
import type { PageInfo, PageTextMap, TextSpan, TextSpanId } from "../state/types";

interface TextEditOverlayProps {
  docId: number;
  pageIndex: number;
  page: PageInfo;
  pageVersion: number;
  zoom: number;
  pageText: PageTextMap | undefined;
  activeSpanKey: string | null;
  onRequestTextMap: (docId: number, pageIndex: number, version: number) => void;
  onSelectSpan: (spanKey: string | null) => void;
  onCommitSpan: (
    docId: number,
    pageIndex: number,
    spanId: TextSpanId,
    newText: string,
  ) => Promise<boolean>;
}

export function spanKeyFor(id: TextSpanId): string {
  return `${id.page_index}:${id.object_index}`;
}

/**
 * Per-page inline text editing layer mounted only while `editMode` is enabled.
 * Renders subtle hover outlines over extracted spans and opens a frameless inline
 * `<input>` aligned to the clicked span's PDF-space bounding box.
 */
export const TextEditOverlay = memo(function TextEditOverlay({
  docId,
  pageIndex,
  page,
  pageVersion,
  zoom,
  pageText,
  activeSpanKey,
  onRequestTextMap,
  onSelectSpan,
  onCommitSpan,
}: TextEditOverlayProps) {
  useEffect(() => {
    onRequestTextMap(docId, pageIndex, pageVersion);
  }, [docId, pageIndex, pageVersion, onRequestTextMap]);

  if (!pageText || pageText.spans.length === 0) {
    return null;
  }

  return (
    <div
      data-testid={`text-edit-overlay-${pageIndex}`}
      aria-label={`Editable text on page ${pageIndex + 1}`}
      className="pointer-events-none absolute inset-0 z-10"
    >
      {pageText.spans.map((span) => {
        const key = spanKeyFor(span.id);
        const isEditing = activeSpanKey === key;
        return (
          <SpanOverlayItem
            key={key}
            docId={docId}
            pageIndex={pageIndex}
            page={page}
            zoom={zoom}
            span={span}
            spanKey={key}
            isEditing={isEditing}
            onSelectSpan={onSelectSpan}
            onCommitSpan={onCommitSpan}
          />
        );
      })}
    </div>
  );
});

interface SpanOverlayItemProps {
  docId: number;
  pageIndex: number;
  page: PageInfo;
  zoom: number;
  span: TextSpan;
  spanKey: string;
  isEditing: boolean;
  onSelectSpan: (spanKey: string | null) => void;
  onCommitSpan: (
    docId: number,
    pageIndex: number,
    spanId: TextSpanId,
    newText: string,
  ) => Promise<boolean>;
}

const SpanOverlayItem = memo(function SpanOverlayItem({
  docId,
  pageIndex,
  page,
  zoom,
  span,
  spanKey,
  isEditing,
  onSelectSpan,
  onCommitSpan,
}: SpanOverlayItemProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const finishedRef = useRef(false);
  const [draft, setDraft] = useState(span.text);
  const [committing, setCommitting] = useState(false);

  const unsupported = isUnsupportedEditability(span.editability);
  const fallback = fallbackReason(span.editability);
  const lockReason = unsupportedReason(span.editability);
  const rect = pdfRectToOverlayStyle(span.bbox, page);

  useEffect(() => {
    if (isEditing) {
      finishedRef.current = false;
      setDraft(span.text);
      setCommitting(false);
      window.requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [isEditing, span.text]);

  const finishCommit = async (value: string) => {
    if (finishedRef.current) return;
    finishedRef.current = true;

    if (!shouldCommitSpanText(span.text, value)) {
      onSelectSpan(null);
      return;
    }

    setCommitting(true);
    const ok = await onCommitSpan(docId, pageIndex, span.id, value);
    setCommitting(false);
    if (ok) {
      onSelectSpan(null);
    } else {
      // Keep editor open on validation errors (e.g. non-WinAnsi character) so the user can fix it.
      finishedRef.current = false;
      window.requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    }
  };

  const cancelEdit = () => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    setDraft(span.text);
    onSelectSpan(null);
  };

  const scaledFontPx = Math.max(10, Math.round(span.font.size_pt * zoom * 0.85));

  if (isEditing) {
    return (
      <div
        style={{
          left: `${rect.leftPct}%`,
          top: `${rect.topPct}%`,
          minWidth: `${Math.max(rect.widthPct, 12)}%`,
          height: `${Math.max(rect.heightPct, 2.8)}%`,
        }}
        className="pointer-events-auto absolute z-20 flex items-center"
      >
        {fallback && (
          <span
            title={fallback}
            data-testid="fallback-font-badge"
            className="glass-surface-strong absolute -top-6 left-0 whitespace-nowrap rounded-md border border-badge-fallback-border bg-badge-fallback-bg px-1.5 py-0.5 text-[10.5px] font-medium text-badge-fallback-fg shadow-menu"
          >
            Fallback font
          </span>
        )}
        <input
          ref={inputRef}
          type="text"
          aria-label={`Edit text: ${span.text}`}
          disabled={committing}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => {
            void finishCommit(draft);
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Enter") {
              event.preventDefault();
              void finishCommit(draft);
            } else if (event.key === "Escape") {
              event.preventDefault();
              cancelEdit();
            }
          }}
          style={{ fontSize: `${scaledFontPx}px` }}
          className="h-full min-w-0 flex-1 rounded-[3px] border border-edit-span-active-border bg-edit-span-active px-1 font-sans text-edit-span-active-fg outline-none shadow-menu"
        />
        <button
          type="button"
          data-testid="delete-span-button"
          disabled={committing}
          title="Delete text"
          aria-label="Delete text"
          onMouseDown={(event) => {
            // Prevent input blur from racing the delete click.
            event.preventDefault();
          }}
          onClick={(event) => {
            event.stopPropagation();
            void finishCommit("");
          }}
          className="glass-surface-strong ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-danger-border bg-danger-bg text-danger-fg shadow-menu transition-opacity duration-150 hover:opacity-90 disabled:opacity-50"
        >
          <Trash2 size={12} strokeWidth={1.6} aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      data-testid={
        unsupported
          ? "text-span-unsupported"
          : fallback
            ? "text-span-fallback"
            : "text-span-direct"
      }
      data-span-key={spanKey}
      aria-label={unsupported ? `Read-only text: ${span.text}` : `Edit text: ${span.text}`}
      aria-disabled={unsupported || undefined}
      title={
        unsupported
          ? lockReason ?? "Read-only text"
          : fallback
            ? `${span.font.base_font} · Fallback font will be used`
            : `${span.font.base_font} · Click to edit`
      }
      onClick={(event) => {
        event.stopPropagation();
        if (unsupported) return;
        onSelectSpan(spanKey);
      }}
      style={{
        left: `${rect.leftPct}%`,
        top: `${rect.topPct}%`,
        width: `${rect.widthPct}%`,
        height: `${rect.heightPct}%`,
      }}
      className={[
        "pointer-events-auto absolute rounded-[3px] border transition-[background-color,border-color] duration-150 focus-visible:outline-none",
        unsupported
          ? "cursor-not-allowed border-transparent hover:border-dashed hover:border-edit-span-readonly hover:bg-edit-span-readonly-hover"
          : "cursor-text border-transparent hover:border-edit-span-hover-border hover:bg-edit-span-hover focus-visible:border-edit-span-active-border focus-visible:bg-edit-span-hover",
      ].join(" ")}
    />
  );
});
