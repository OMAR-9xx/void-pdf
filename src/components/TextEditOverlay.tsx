import { Check, Trash2, X } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ANNOTATION_SWATCHES,
  FONT_FAMILY_OPTIONS,
  annotationKey,
  resolveEditColorRgb,
  rgbToHex,
  unionPdfRects,
  type EditColorId,
  type EditTool,
  type FontFamilyId,
} from "../state/annotations";
import {
  detectFontFamily,
  detectFontStyle,
  displayNormalizedToPdf,
  fallbackReason,
  getFontBadgeState,
  isUnsupportedEditability,
  pdfRectToOverlayStyle,
  shouldCommitSpanText,
  unsupportedReason,
  utf16ToScalarIndex,
} from "../state/editOverlay";
import type {
  PageAnnotation,
  PageInfo,
  PageTextMap,
  PdfRect,
  TextSpan,
  TextSpanId,
  TextStyleOverride,
} from "../state/types";
import type { SelectionContextMenuRequest } from "./TextSelectionLayer";
import { ColorPickerButton } from "./ColorPickerButton";

const MIN_FONT_SIZE_PT = 6;
const MAX_FONT_SIZE_PT = 144;

function fontFamilyCss(family: FontFamilyId): string {
  if (family === "Times-Roman") return '"Times New Roman", Times, serif';
  if (family === "Courier") return '"Courier New", Courier, monospace';
  return "Helvetica, Arial, sans-serif";
}

export interface PendingEditSelection {
  docId: number;
  pageIndex: number;
  selectedText: string;
  rect: PdfRect | null;
  targetSpanKey?: string;
}

interface TextEditOverlayProps {
  docId: number;
  pageIndex: number;
  page: PageInfo;
  pageVersion: number;
  zoom: number;
  editTool: EditTool;
  editColorId: EditColorId;
  customColorHex: string;
  editFontFamily: FontFamilyId;
  editFontSize: number;
  editBold: boolean;
  editItalic: boolean;
  pageText: PageTextMap | undefined;
  annotations: PageAnnotation[];
  activeSpanKey: string | null;
  pendingEditSelection?: PendingEditSelection | null;
  onConsumePendingEditSelection?: () => void;
  /** Persists a newly picked custom color globally (localStorage-backed in App). */
  onPickCustomColor: (hex: string) => void;
  onRequestTextMap: (docId: number, pageIndex: number, version: number) => void | (() => void);
  onRequestPageAnnotations: (docId: number, pageIndex: number, version: number) => void | (() => void);
  onSelectSpan: (spanKey: string | null) => void;
  onCommitSpan: (
    docId: number,
    pageIndex: number,
    spanId: TextSpanId,
    newText: string,
    style?: TextStyleOverride | null,
  ) => Promise<boolean>;
  onAddTextBox: (
    docId: number,
    pageIndex: number,
    x: number,
    y: number,
    text: string,
    fontFamily: string,
    fontSize: number,
    colorRgb: [number, number, number],
    bold: boolean,
    italic: boolean,
  ) => Promise<boolean>;
  onCommitOcrSpan: (
    docId: number,
    pageIndex: number,
    span: TextSpan,
    newText: string,
    style: TextStyleOverride | null,
    bgRgb: [number, number, number],
  ) => Promise<boolean>;
  onSamplePageBgColor: (
    docId: number,
    pageIndex: number,
    rect: PdfRect,
  ) => Promise<[number, number, number]>;
  onChangeEditColor: (colorId: EditColorId) => void;
  onChangeEditFontFamily: (family: FontFamilyId) => void;
  onChangeEditFontSize: (size: number) => void;
  onToggleEditBold: () => void;
  onToggleEditItalic: () => void;
  onContextMenuRequest: (request: SelectionContextMenuRequest) => void;
  onRemoveAnnotation: (docId: number, pageIndex: number, annotation: PageAnnotation) => void;
}

export function findBestSpanForSelection(
  spans: TextSpan[],
  selectedText: string,
  rect: PdfRect | null,
): { span: TextSpan; start: number; end: number } | null {
  const needle = selectedText.trim();
  if (!needle || spans.length === 0) return null;
  const lowerNeedle = needle.toLowerCase();
  let best: { span: TextSpan; start: number; end: number; score: number } | null = null;
  for (const span of spans) {
    const exactIdx = span.text.indexOf(needle);
    const ciIdx = exactIdx >= 0 ? exactIdx : span.text.toLowerCase().indexOf(lowerNeedle);
    let score = 0;
    if (exactIdx >= 0) score += 10;
    else if (ciIdx >= 0) score += 7;
    if (rect) {
      const overlapW = Math.min(span.bbox.right, rect.right) - Math.max(span.bbox.left, rect.left);
      const overlapH = Math.min(span.bbox.top, rect.top) - Math.max(span.bbox.bottom, rect.bottom);
      if (overlapW > 0 && overlapH > 0) {
        const area = Math.max(1e-3, (rect.right - rect.left) * (rect.top - rect.bottom));
        score += 5 + Math.min(5, (overlapW * overlapH) / area * 5);
      }
    }
    if (score === 0) continue;
    const start = ciIdx >= 0 ? ciIdx : 0;
    const end = ciIdx >= 0 ? Math.min(span.text.length, ciIdx + needle.length) : span.text.length;
    if (!best || score > best.score) {
      best = { span, start, end, score };
    }
  }
  return best ? { span: best.span, start: best.start, end: best.end } : null;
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
  editTool,
  editColorId,
  customColorHex,
  editFontFamily,
  editFontSize,
  editBold,
  editItalic,
  pageText,
  annotations,
  activeSpanKey,
  pendingEditSelection,
  onConsumePendingEditSelection,
  onPickCustomColor,
  onRequestTextMap,
  onRequestPageAnnotations,
  onSelectSpan,
  onCommitSpan,
  onAddTextBox,
  onCommitOcrSpan,
  onSamplePageBgColor,
  onChangeEditColor,
  onChangeEditFontFamily,
  onChangeEditFontSize,
  onToggleEditBold,
  onToggleEditItalic,
  onContextMenuRequest,
  onRemoveAnnotation,
}: TextEditOverlayProps) {
  const [newBox, setNewBox] = useState<{ leftPct: number; topPct: number; pdfX: number; pdfY: number } | null>(null);
  const [newBoxDraft, setNewBoxDraft] = useState("");
  const [selectedAnnotKey, setSelectedAnnotKey] = useState<string | null>(null);
  const [handoffRange, setHandoffRange] = useState<{ spanKey: string; start: number; end: number } | null>(null);
  const newBoxInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (
      !pendingEditSelection ||
      pendingEditSelection.docId !== docId ||
      pendingEditSelection.pageIndex !== pageIndex ||
      !pageText ||
      pageText.spans.length === 0
    ) {
      return;
    }
    const targetSpan = pendingEditSelection.targetSpanKey
      ? pageText.spans.find((s) => spanKeyFor(s.id) === pendingEditSelection.targetSpanKey)
      : undefined;
    const matched = targetSpan
      ? findBestSpanForSelection([targetSpan], pendingEditSelection.selectedText, pendingEditSelection.rect)
      : findBestSpanForSelection(
          pageText.spans,
          pendingEditSelection.selectedText,
          pendingEditSelection.rect,
        );
    onConsumePendingEditSelection?.();
    if (!matched) return;
    const key = spanKeyFor(matched.span.id);
    setHandoffRange({ spanKey: key, start: matched.start, end: matched.end });
    onSelectSpan(key);
  }, [pendingEditSelection, docId, pageIndex, pageText, onSelectSpan, onConsumePendingEditSelection]);

  useEffect(() => {
    if (handoffRange && activeSpanKey !== handoffRange.spanKey) {
      setHandoffRange(null);
    }
  }, [activeSpanKey, handoffRange]);

  useEffect(
    () => onRequestTextMap(docId, pageIndex, pageVersion),
    [docId, pageIndex, pageVersion, onRequestTextMap],
  );

  useEffect(
    () => onRequestPageAnnotations(docId, pageIndex, pageVersion),
    [docId, pageIndex, pageVersion, onRequestPageAnnotations],
  );

  useEffect(() => {
    if (selectedAnnotKey && !annotations.some((annot) => annotationKey(annot) === selectedAnnotKey)) {
      setSelectedAnnotKey(null);
    }
  }, [annotations, selectedAnnotKey]);

  const selectedAnnotation =
    selectedAnnotKey === null
      ? null
      : (annotations.find((annot) => annotationKey(annot) === selectedAnnotKey) ?? null);
  const selectedBounds = selectedAnnotation ? unionPdfRects(selectedAnnotation.rects) : null;
  const selectedBoundsStyle = selectedBounds ? pdfRectToOverlayStyle(selectedBounds, page) : null;

  const renderAnnotationItems = () => {
    if (annotations.length === 0) return null;
    return (
      <>
        {annotations.map((annot) =>
          annot.rects.map((pdfRect, rectIndex) => {
            const key = annotationKey(annot);
            const rect = pdfRectToOverlayStyle(pdfRect, page);
            const selected = key === selectedAnnotKey;
            return (
              <button
                key={`${key}:${rectIndex}`}
                type="button"
                data-testid={`annotation-target-${key}`}
                data-annot-key={key}
                aria-label={`${annot.kind} annotation`}
                title={`${annot.kind} annotation · Click to remove`}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onSelectSpan(null);
                  setSelectedAnnotKey(key);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onSelectSpan(null);
                  setSelectedAnnotKey(key);
                  onContextMenuRequest({
                    x: event.clientX,
                    y: event.clientY,
                    text: "",
                    pageIndex,
                    rects: annot.rects,
                    span: null,
                    annotation: annot,
                  });
                }}
                style={{
                  left: `${rect.leftPct}%`,
                  top: `${rect.topPct}%`,
                  width: `${rect.widthPct}%`,
                  height: `${rect.heightPct}%`,
                }}
                className={[
                  "pointer-events-auto absolute z-20 rounded-[2px] border transition-colors duration-150",
                  selected
                    ? "border-accent bg-accent-soft"
                    : "border-transparent hover:border-accent hover:bg-accent-soft",
                ].join(" ")}
              />
            );
          }),
        )}
        {selectedAnnotation && selectedBoundsStyle && (
          <button
            type="button"
            data-testid="remove-annotation-button"
            aria-label="Remove Annotation"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              const target = selectedAnnotation;
              setSelectedAnnotKey(null);
              onRemoveAnnotation(docId, pageIndex, target);
            }}
            style={{
              left: `${selectedBoundsStyle.leftPct}%`,
              top: `${selectedBoundsStyle.topPct}%`,
              transform: "translateY(calc(-100% - 4px))",
            }}
            className="glass-surface-strong pointer-events-auto absolute z-30 flex h-6 items-center gap-1 whitespace-nowrap rounded-md border border-danger-border bg-danger-bg px-1.5 text-[11px] font-medium text-danger-fg shadow-menu transition-opacity duration-150 hover:opacity-90"
          >
            <Trash2 size={11} strokeWidth={1.6} aria-hidden="true" />
            <span>Remove Annotation</span>
          </button>
        )}
      </>
    );
  };

  useEffect(() => {
    if (editTool !== "addText") {
      setNewBox(null);
      setNewBoxDraft("");
    }
  }, [editTool]);

  useEffect(() => {
    if (newBox) {
      window.requestAnimationFrame(() => newBoxInputRef.current?.focus());
    }
  }, [newBox]);

  const commitNewBox = async () => {
    if (!newBox) return;
    const text = newBoxDraft.trim();
    const target = newBox;
    setNewBox(null);
    setNewBoxDraft("");
    if (!text) return;
    const rgb = resolveEditColorRgb(editColorId, customColorHex);
    await onAddTextBox(
      docId,
      pageIndex,
      target.pdfX,
      target.pdfY,
      text,
      editFontFamily,
      editFontSize,
      rgb,
      editBold,
      editItalic,
    );
  };

  // Commit the new text box only on Enter or an outside pointerdown — never on
  // blur, which fires whenever the user interacts with the style toolbar.
  useEffect(() => {
    if (!newBox) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (newBoxInputRef.current?.contains(target)) return;
      if (target.closest("[data-edit-toolbar]")) return;
      const active = document.activeElement;
      if (active instanceof HTMLSelectElement) return;
      if (active instanceof HTMLInputElement && active.type === "color") return;
      void commitNewBox();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  });

  if (editTool === "addText") {
    return (
      <div
        data-testid={`add-text-overlay-${pageIndex}`}
        onClick={(event) => {
          if (event.target !== event.currentTarget) return;
          const bounds = event.currentTarget.getBoundingClientRect();
          const u = Math.min(0.95, Math.max(0.02, (event.clientX - bounds.left) / Math.max(1, bounds.width)));
          const v = Math.min(0.95, Math.max(0.02, (event.clientY - bounds.top) / Math.max(1, bounds.height)));
          // Rotation-aware inverse mapping so rotated pages place text at the clicked location.
          const { x: pdfX, y: pdfY } = displayNormalizedToPdf(u, v, page);
          setNewBox({ leftPct: u * 100, topPct: v * 100, pdfX, pdfY });
          setNewBoxDraft("");
        }}
        className="absolute inset-0 z-10 cursor-crosshair"
      >
        {renderAnnotationItems()}
        {newBox && (
          <input
            ref={newBoxInputRef}
            type="text"
            value={newBoxDraft}
            placeholder="Type text, press Enter"
            aria-label="New text box"
            onChange={(event) => setNewBoxDraft(event.target.value)}
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onDragStart={(event) => event.preventDefault()}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Enter") {
                event.preventDefault();
                void commitNewBox();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setNewBox(null);
                setNewBoxDraft("");
              }
            }}
            style={{
              left: `${newBox.leftPct}%`,
              top: `${newBox.topPct}%`,
              fontSize: `${Math.max(11, Math.round(editFontSize * zoom * 0.85))}px`,
              color: rgbToHex(resolveEditColorRgb(editColorId, customColorHex)),
              backgroundColor: "#ffffff",
              caretColor: "#111111",
              userSelect: "text",
            }}
            className="pdf-edit-input absolute z-20 min-w-[140px] cursor-text select-text rounded-[3px] border border-edit-span-active-border px-1.5 py-0.5 shadow-menu outline-none"
          />
        )}
      </div>
    );
  }

  if ((!pageText || pageText.spans.length === 0) && annotations.length === 0) {
    return null;
  }

  return (
    <div
      data-testid={`text-edit-overlay-${pageIndex}`}
      aria-label={`Editable text on page ${pageIndex + 1}`}
      className="pointer-events-none absolute inset-0 z-10"
    >
      {renderAnnotationItems()}
      {pageText?.spans.map((span) => {
        const key = spanKeyFor(span.id);
        const isEditing = activeSpanKey === key;
        let syncRange: { start: number; end: number } | null = null;
        if (
          isEditing &&
          pendingEditSelection &&
          pendingEditSelection.docId === docId &&
          pendingEditSelection.pageIndex === pageIndex &&
          (!pendingEditSelection.targetSpanKey || pendingEditSelection.targetSpanKey === key)
        ) {
          const hit = findBestSpanForSelection(
            [span],
            pendingEditSelection.selectedText,
            pendingEditSelection.rect,
          );
          if (hit) syncRange = { start: hit.start, end: hit.end };
        }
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
            initialSelectionRange={
              syncRange ??
              (isEditing && handoffRange?.spanKey === key
                ? { start: handoffRange.start, end: handoffRange.end }
                : null)
            }
            editColorId={editColorId}
            editFontFamily={editFontFamily}
            editFontSize={editFontSize}
            editBold={editBold}
            editItalic={editItalic}
            customColorHex={customColorHex}
            onPickCustomColor={onPickCustomColor}
            onChangeEditColor={onChangeEditColor}
            onChangeEditFontFamily={onChangeEditFontFamily}
            onChangeEditFontSize={onChangeEditFontSize}
            onToggleEditBold={onToggleEditBold}
            onToggleEditItalic={onToggleEditItalic}
            onSelectSpan={onSelectSpan}
            onCommitSpan={onCommitSpan}
            onCommitOcrSpan={onCommitOcrSpan}
            onSamplePageBgColor={onSamplePageBgColor}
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
  initialSelectionRange?: { start: number; end: number } | null;
  editColorId: EditColorId;
  editFontFamily: FontFamilyId;
  editFontSize: number;
  editBold: boolean;
  editItalic: boolean;
  customColorHex: string;
  onPickCustomColor: (hex: string) => void;
  onChangeEditColor: (colorId: EditColorId) => void;
  onChangeEditFontFamily: (family: FontFamilyId) => void;
  onChangeEditFontSize: (size: number) => void;
  onToggleEditBold: () => void;
  onToggleEditItalic: () => void;
  onSelectSpan: (spanKey: string | null) => void;
  onCommitSpan: (
    docId: number,
    pageIndex: number,
    spanId: TextSpanId,
    newText: string,
    style?: TextStyleOverride | null,
  ) => Promise<boolean>;
  onCommitOcrSpan: (
    docId: number,
    pageIndex: number,
    span: TextSpan,
    newText: string,
    style: TextStyleOverride | null,
    bgRgb: [number, number, number],
  ) => Promise<boolean>;
  onSamplePageBgColor: (
    docId: number,
    pageIndex: number,
    rect: PdfRect,
  ) => Promise<[number, number, number]>;
}

interface SpanStyleOverrides {
  fontFamily?: FontFamilyId;
  fontSize?: number;
  colorId?: EditColorId;
  colorHex?: string;
  bold?: boolean;
  italic?: boolean;
}

const SpanOverlayItem = memo(function SpanOverlayItem({
  docId,
  pageIndex,
  page,
  zoom,
  span,
  spanKey,
  isEditing,
  initialSelectionRange,
  editColorId,
  editFontFamily,
  editFontSize,
  editBold,
  editItalic,
  customColorHex,
  onPickCustomColor,
  onChangeEditColor,
  onChangeEditFontFamily,
  onChangeEditFontSize,
  onToggleEditBold,
  onToggleEditItalic,
  onSelectSpan,
  onCommitSpan,
  onCommitOcrSpan,
  onSamplePageBgColor,
}: SpanOverlayItemProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const editorRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const finishedRef = useRef(false);
  const [draft, setDraft] = useState(span.text);
  const [committing, setCommitting] = useState(false);
  const [overrides, setOverrides] = useState<SpanStyleOverrides>({});
  const [sizeDraft, setSizeDraft] = useState("");
  const [popoverShift, setPopoverShift] = useState<{ x: number; y: number; above: boolean }>({
    x: 0,
    y: 0,
    above: false,
  });
  const globals = {
    editColorId,
    editFontFamily,
    editFontSize,
    editBold,
    editItalic,
    customColorHex,
  };
  // Read latest globals inside the editor-open effect without re-running it on style changes.
  const latestGlobalRef = useRef(globals);
  latestGlobalRef.current = globals;
  const prevGlobalRef = useRef(globals);

  // Invisible OCR spans stay read-only for regular text editing but open the
  // Scan Patch editor (Cover & Replace), which never mutates the page image.
  const unsupported = isUnsupportedEditability(span.editability) && !span.is_ocr;
  const fallback = fallbackReason(span.editability);
  const fontBadge = getFontBadgeState(span.font, fallback);
  const lockReason = unsupportedReason(span.editability);
  const rect = pdfRectToOverlayStyle(span.bbox, page);
  const [scanBgRgb, setScanBgRgb] = useState<[number, number, number]>([1, 1, 1]);

  useEffect(() => {
    if (!isEditing || !span.is_ocr) return;
    let cancelled = false;
    onSamplePageBgColor(docId, pageIndex, span.bbox)
      .then((rgb) => {
        if (!cancelled) setScanBgRgb(rgb);
      })
      .catch(() => {
        // Keep the white default when sampling fails.
      });
    return () => {
      cancelled = true;
    };
  }, [isEditing, docId, pageIndex, span.bbox, onSamplePageBgColor]);

  const spanFamily = detectFontFamily(span.font);
  const { bold: spanBold, italic: spanItalic } = detectFontStyle(span.font);
  const spanSizePt = Math.min(MAX_FONT_SIZE_PT, Math.max(MIN_FONT_SIZE_PT, Math.round(span.font.size_pt)));
  const lastSelectionRef = useRef<{ start: number; end: number } | null>(null);

  const latestSelectionRangeRef = useRef(initialSelectionRange);
  latestSelectionRangeRef.current = initialSelectionRange;

  useEffect(() => {
    if (isEditing) {
      finishedRef.current = false;
      setDraft(span.text);
      prevGlobalRef.current = latestGlobalRef.current;
      // Start clean so clicking a span and clicking outside never commits stale global bold/italic.
      setOverrides({});
      setSizeDraft(String(spanSizePt));
      setCommitting(false);
      const selRange = latestSelectionRangeRef.current;
      lastSelectionRef.current = selRange ?? null;
      window.requestAnimationFrame(() => {
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        if (selRange) {
          const start = Math.max(0, Math.min(input.value.length, selRange.start));
          const end = Math.max(start, Math.min(input.value.length, selRange.end));
          input.setSelectionRange(start, end);
          lastSelectionRef.current = { start, end };
        } else {
          input.select();
        }
      });
    }
  }, [isEditing, span.text, spanSizePt]);

  // Mirror style changes made from the floating pill into this inline editor's
  // preview and commit payload (and vice versa: inline edits update the pill).
  useEffect(() => {
    const current = {
      editColorId,
      editFontFamily,
      editFontSize,
      editBold,
      editItalic,
      customColorHex,
    };
    if (!isEditing) {
      prevGlobalRef.current = current;
      return;
    }
    const prev = prevGlobalRef.current;
    prevGlobalRef.current = current;
    const changed: SpanStyleOverrides = {};
    if (current.editFontFamily !== prev.editFontFamily) {
      changed.fontFamily = current.editFontFamily;
    }
    if (current.editFontSize !== prev.editFontSize) {
      changed.fontSize = current.editFontSize;
      setSizeDraft(String(current.editFontSize));
    }
    if (current.editBold !== prev.editBold) changed.bold = current.editBold;
    if (current.editItalic !== prev.editItalic) changed.italic = current.editItalic;
    if (
      current.editColorId !== prev.editColorId ||
      current.customColorHex !== prev.customColorHex
    ) {
      changed.colorId = current.editColorId;
      if (current.editColorId === "custom") changed.colorHex = current.customColorHex;
    }
    if (Object.keys(changed).length > 0) {
      setOverrides((existing) => ({ ...existing, ...changed }));
    }
  }, [isEditing, editColorId, editFontFamily, editFontSize, editBold, editItalic, customColorHex]);

  const handleFontChange = (value: FontFamilyId) => {
    setOverrides((o) => ({
      ...o,
      fontFamily: value,
      bold: o.bold ?? spanBold,
      italic: o.italic ?? spanItalic,
    }));
    onChangeEditFontFamily(value);
  };

  const handleSizeChange = (value: string) => {
    setSizeDraft(value);
    const parsed = Number.parseFloat(value);
    if (!Number.isFinite(parsed)) {
      setOverrides((o) => ({ ...o, fontSize: undefined }));
      return;
    }
    const clamped = Math.min(MAX_FONT_SIZE_PT, Math.max(MIN_FONT_SIZE_PT, Math.round(parsed)));
    setOverrides((o) => ({ ...o, fontSize: clamped }));
    onChangeEditFontSize(clamped);
  };

  const handleToggleBold = () => {
    const next = !(overrides.bold ?? spanBold);
    setOverrides((o) => ({
      ...o,
      fontFamily: o.fontFamily ?? spanFamily,
      bold: next,
      italic: o.italic ?? spanItalic,
    }));
    if (next !== editBold) onToggleEditBold();
  };

  const handleToggleItalic = () => {
    const next = !(overrides.italic ?? spanItalic);
    setOverrides((o) => ({
      ...o,
      fontFamily: o.fontFamily ?? spanFamily,
      bold: o.bold ?? spanBold,
      italic: next,
    }));
    if (next !== editItalic) onToggleEditItalic();
  };

  const handleSelectColor = (id: EditColorId) => {
    setOverrides((o) => ({
      ...o,
      colorId: id,
      colorHex: id === "custom" ? (o.colorHex ?? customColorHex) : undefined,
    }));
    onChangeEditColor(id);
  };

  const handleCustomColor = (hex: string) => {
    setOverrides((o) => ({ ...o, colorId: "custom", colorHex: hex }));
    onPickCustomColor(hex);
    onChangeEditColor("custom");
  };

  const buildStyleOverride = (
    value: string,
    selection: { start: number; end: number } | null,
  ): TextStyleOverride | null => {
    const hasFont = overrides.fontFamily !== undefined;
    const hasSize = overrides.fontSize !== undefined;
    const hasColor = overrides.colorId !== undefined;
    const hasBold = overrides.bold !== undefined;
    const hasItalic = overrides.italic !== undefined;
    if (!hasFont && !hasSize && !hasColor && !hasBold && !hasItalic) return null;
    let selectionStart: number | null = null;
    let selectionEnd: number | null = null;
    // Partial-range styling only applies to untouched text; UTF-16 offsets -> Unicode scalars.
    if (
      value === span.text &&
      selection &&
      selection.end > selection.start &&
      selection.end - selection.start < value.length
    ) {
      const scalarStart = utf16ToScalarIndex(value, selection.start);
      const scalarEnd = utf16ToScalarIndex(value, selection.end);
      const scalarCount = Array.from(value).length;
      if (scalarStart >= 0 && scalarEnd > scalarStart && scalarEnd <= scalarCount) {
        selectionStart = scalarStart;
        selectionEnd = scalarEnd;
      }
    }
    return {
      font_family: overrides.fontFamily ?? null,
      font_size: overrides.fontSize ?? null,
      color_rgb:
        hasColor && overrides.colorId
          ? resolveEditColorRgb(overrides.colorId, overrides.colorHex ?? customColorHex)
          : null,
      bold: hasBold ? (overrides.bold ?? null) : null,
      italic: hasItalic ? (overrides.italic ?? null) : null,
      selection_start: selectionStart,
      selection_end: selectionEnd,
    };
  };

  const baseSpanColorHex =
    span.color_rgb && span.color_rgb.length === 3 ? rgbToHex(span.color_rgb) : "#111111";
  // Partial-selection overrides only style the selected substring in the PDF, so the
  // whole inline <input> must keep its original style instead of repainting everything.
  const liveInput = inputRef.current;
  const selectionAtRender =
    liveInput && liveInput.selectionStart !== null && liveInput.selectionEnd !== null
      ? { start: liveInput.selectionStart, end: liveInput.selectionEnd }
      : lastSelectionRef.current;
  const hasPartialSelection =
    draft === span.text &&
    selectionAtRender !== null &&
    selectionAtRender.end > selectionAtRender.start &&
    selectionAtRender.end - selectionAtRender.start < draft.length;
  const previewColorHex =
    overrides.colorId !== undefined
      ? rgbToHex(resolveEditColorRgb(overrides.colorId, overrides.colorHex ?? customColorHex))
      : baseSpanColorHex;
  const previewFontFamily = overrides.fontFamily ?? spanFamily;
  const previewBold = overrides.bold ?? spanBold;
  const previewItalic = overrides.italic ?? spanItalic;
  const previewSize = overrides.fontSize ?? span.font.size_pt;
  const inputColorHex = hasPartialSelection ? baseSpanColorHex : previewColorHex;
  const inputFontFamily = hasPartialSelection ? spanFamily : previewFontFamily;
  const inputBold = hasPartialSelection ? spanBold : previewBold;
  const inputItalic = hasPartialSelection ? spanItalic : previewItalic;
  const inputSize = hasPartialSelection ? span.font.size_pt : previewSize;

  const finishCommit = async (value: string) => {
    if (finishedRef.current) return;
    finishedRef.current = true;

    const input = inputRef.current;
    const liveSelection =
      input && input.selectionStart !== null && input.selectionEnd !== null
        ? { start: input.selectionStart, end: input.selectionEnd }
        : null;
    const style = buildStyleOverride(value, lastSelectionRef.current ?? liveSelection);
    if (!style && !shouldCommitSpanText(span.text, value)) {
      onSelectSpan(null);
      return;
    }

    setCommitting(true);
    const ok = span.is_ocr
      ? await onCommitOcrSpan(docId, pageIndex, span, value, style, scanBgRgb)
      : await onCommitSpan(docId, pageIndex, span.id, value, style);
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

  // Close (and commit) only when a pointer lands outside the editor, its style
  // popover, and the floating edit toolbar — never on blur.
  useEffect(() => {
    if (!isEditing) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (editorRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      if (target.closest("[data-edit-toolbar]")) return;
      const colorLabel = target.closest("label");
      if (colorLabel?.querySelector('input[type="color"]')) return;
      const active = document.activeElement;
      if (active instanceof HTMLSelectElement) return;
      if (active instanceof HTMLInputElement && active.type === "color") return;
      void finishCommit(draft);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  });

  useLayoutEffect(() => {
    if (!isEditing) {
      setPopoverShift((prev) => (prev.x === 0 && prev.y === 0 && !prev.above ? prev : { x: 0, y: 0, above: false }));
      return;
    }
    const pop = popoverRef.current;
    const editor = editorRef.current;
    if (!pop || !editor || typeof window === "undefined") return;
    const margin = 8;
    const popRect = pop.getBoundingClientRect();
    const edRect = editor.getBoundingClientRect();
    const above = edRect.bottom + 4 + popRect.height > window.innerHeight - margin &&
      edRect.top - 4 - popRect.height >= margin;
    const baseLeft = edRect.left;
    const baseTop = above ? edRect.top - 4 - popRect.height : edRect.bottom + 4;
    const maxLeft = Math.max(margin, window.innerWidth - margin - popRect.width);
    const maxTop = Math.max(margin, window.innerHeight - margin - popRect.height);
    const targetLeft = Math.min(maxLeft, Math.max(margin, baseLeft));
    const targetTop = Math.min(maxTop, Math.max(margin, baseTop));
    const nextX = Math.round(targetLeft - baseLeft);
    const nextY = Math.round(targetTop - baseTop);
    setPopoverShift((prev) =>
      prev.x === nextX && prev.y === nextY && prev.above === above
        ? prev
        : { x: nextX, y: nextY, above },
    );
  }, [isEditing, zoom, rect.leftPct, rect.topPct, rect.widthPct, rect.heightPct]);

  const scaledFontPx = Math.max(10, Math.round(inputSize * zoom * 0.85));

  if (isEditing) {
    return (
      <div
        ref={editorRef}
        style={{
          left: `${rect.leftPct}%`,
          top: `${rect.topPct}%`,
          minWidth: `${Math.max(rect.widthPct, 12)}%`,
          height: `${Math.max(rect.heightPct, 2.8)}%`,
        }}
        className="pointer-events-auto absolute z-20 flex items-center"
      >
        {fontBadge && (
          <span
            title={fontBadge.title}
            data-testid={
              fontBadge.kind === "mapped" ? "mapped-font-badge" : "fallback-font-badge"
            }
            className={
              fontBadge.kind === "mapped"
                ? "glass-surface-strong absolute -top-6 left-0 whitespace-nowrap rounded-md border border-border-control bg-raised/90 px-1.5 py-0.5 text-[10.5px] font-normal text-secondary shadow-menu"
                : "glass-surface-strong absolute -top-6 left-0 whitespace-nowrap rounded-md border border-badge-fallback-border bg-badge-fallback-bg px-1.5 py-0.5 text-[10.5px] font-medium text-badge-fallback-fg shadow-menu"
            }
          >
            {fontBadge.label}
          </span>
        )}
        {span.is_ocr && (
          <span
            data-testid="ocr-scan-patch-badge"
            className="glass-surface-strong absolute -top-6 left-0 whitespace-nowrap rounded-md border border-badge-scan-border bg-badge-scan-bg px-1.5 py-0.5 text-[10.5px] font-medium text-badge-scan-fg shadow-menu"
          >
            Scan Patch
          </span>
        )}
        {/* Compact inline styling bar attached below active editor (flips/clamps within viewport) */}
        <div
          ref={popoverRef}
          data-testid="span-style-popover"
          style={{
            transform: popoverShift.x || popoverShift.y
              ? `translate(${popoverShift.x}px, ${popoverShift.y}px)`
              : undefined,
          }}
          onMouseDown={(event) => {
            if (!(event.target instanceof HTMLSelectElement) && !(event.target instanceof HTMLInputElement)) {
              event.preventDefault();
            }
          }}
          className={[
            "glass-surface-strong absolute left-0 z-30 flex h-7 max-w-[calc(100vw-16px)] items-center gap-1 overflow-x-auto no-scrollbar rounded-md border border-border-subtle px-1.5 shadow-menu",
            popoverShift.above ? "bottom-[calc(100%+4px)]" : "top-[calc(100%+4px)]",
          ].join(" ")}
        >
          <select
            aria-label="Span font"
            value={overrides.fontFamily ?? spanFamily}
            onChange={(event) => handleFontChange(event.target.value as FontFamilyId)}
            className="h-5 rounded border border-border-control bg-raised px-1 text-[10.5px] text-primary outline-none"
          >
            {FONT_FAMILY_OPTIONS.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </select>
          <input
            type="number"
            min={6}
            max={144}
            placeholder={`${Math.round(span.font.size_pt)}`}
            aria-label="Span size"
            value={sizeDraft}
            onChange={(event) => handleSizeChange(event.target.value)}
            className="h-5 w-10 rounded border border-border-control bg-raised px-1 text-center font-mono text-[10.5px] text-primary tabular-nums outline-none"
          />
          <button
            type="button"
            aria-label="Bold"
            aria-pressed={previewBold}
            title="Bold"
            onMouseDown={(event) => event.preventDefault()}
            onClick={handleToggleBold}
            className={[
              "h-5 w-5 rounded font-mono text-[10.5px] font-bold transition-colors duration-150",
              previewBold ? "bg-accent-soft text-accent" : "text-secondary hover:bg-hover",
            ].join(" ")}
          >
            B
          </button>
          <button
            type="button"
            aria-label="Italic"
            aria-pressed={previewItalic}
            title="Italic"
            onMouseDown={(event) => event.preventDefault()}
            onClick={handleToggleItalic}
            className={[
              "h-5 w-5 rounded font-serif text-[10.5px] italic transition-colors duration-150",
              previewItalic ? "bg-accent-soft text-accent" : "text-secondary hover:bg-hover",
            ].join(" ")}
          >
            I
          </button>
          <div className="flex items-center gap-1 pl-0.5">
            {ANNOTATION_SWATCHES.map((sw) => (
              <button
                key={sw.id}
                type="button"
                aria-label={`Text color ${sw.label}`}
                title={sw.label}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => handleSelectColor(sw.id)}
                className={[
                  "h-3 w-3 rounded-full border",
                  sw.cssClass,
                  overrides.colorId === sw.id ? "border-primary scale-110" : "border-border-control",
                ].join(" ")}
              />
            ))}
            {/* Native color picker for a custom span color; shares the global last-color memory. */}
            <ColorPickerButton
              value={customColorHex}
              ariaLabel="Custom text color"
              className={[
                "relative flex h-3.5 w-3.5 cursor-pointer items-center justify-center rounded-full border transition-transform duration-150",
                overrides.colorId === "custom"
                  ? "border-primary scale-110"
                  : "border-border-control hover:scale-110",
              ].join(" ")}
              onChange={handleCustomColor}
            />
          </div>
        </div>
        <input
          ref={inputRef}
          type="text"
          aria-label={`Edit text: ${span.text}`}
          disabled={committing}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onSelect={(event) => {
            const el = event.currentTarget;
            if (el.selectionStart !== null && el.selectionEnd !== null) {
              lastSelectionRef.current = { start: el.selectionStart, end: el.selectionEnd };
            }
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onDragStart={(event) => event.preventDefault()}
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
          style={{
            fontSize: `${scaledFontPx}px`,
            fontFamily: inputFontFamily ? fontFamilyCss(inputFontFamily) : undefined,
            fontWeight: inputBold ? 700 : undefined,
            fontStyle: inputItalic ? "italic" : undefined,
            color: inputColorHex,
            backgroundColor: "#ffffff",
            caretColor: "#111111",
            userSelect: "text",
          }}
          className="pdf-edit-input h-full min-w-0 flex-1 cursor-text select-text rounded-[3px] border border-edit-span-active-border px-1 font-sans outline-none shadow-menu"
        />
        <button
          type="button"
          data-testid="apply-span-button"
          disabled={committing}
          title="Apply (Enter)"
          aria-label="Apply text edit"
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            void finishCommit(draft);
          }}
          className="glass-surface-strong ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border-control text-primary shadow-menu transition-colors duration-150 hover:bg-hover disabled:opacity-50"
        >
          <Check size={12} strokeWidth={1.8} aria-hidden="true" />
        </button>
        <button
          type="button"
          data-testid="cancel-span-button"
          disabled={committing}
          title="Cancel (Escape)"
          aria-label="Cancel text edit"
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            cancelEdit();
          }}
          className="glass-surface-strong ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border-control text-secondary shadow-menu transition-colors duration-150 hover:bg-hover disabled:opacity-50"
        >
          <X size={12} strokeWidth={1.8} aria-hidden="true" />
        </button>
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
        span.is_ocr
          ? "text-span-ocr"
          : unsupported
            ? "text-span-unsupported"
            : fallback
              ? "text-span-fallback"
              : "text-span-direct"
      }
      data-span-key={spanKey}
      aria-label={`Edit text: ${span.text}`}
      title={
        span.is_ocr
          ? "Scanned text · Click to patch"
          : unsupported
            ? `${lockReason ?? "Unsupported text"} · Cover & Replace fallback will be used`
            : fontBadge
              ? fontBadge.title
              : `${span.font.base_font} · Click to edit`
      }
      onClick={(event) => {
        event.stopPropagation();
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
        "cursor-text border-transparent hover:border-edit-span-hover-border hover:bg-edit-span-hover focus-visible:border-edit-span-active-border focus-visible:bg-edit-span-hover",
      ].join(" ")}
    />
  );
});
