//! Dedicated single-threaded PDFium worker holding multiple open documents.
//!
//! All PDFium calls (binding, loading documents, reading page geometry, and
//! rendering bitmaps) run exclusively on one thread because PDFium is not
//! thread-safe. Open documents live in a `HashMap<DocId, PdfDocument>` so
//! switching tabs is instantaneous without reloading from disk.
//!
//! Rendered PNGs are cached in a bounded LRU cache keyed by
//! `(doc_id, page_index, scale_bucket)`, allowing the custom `voidpdf://`
//! protocol handler to serve cached pages directly without touching PDFium.

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;

use crossbeam_channel::{Receiver, Sender, TryRecvError, bounded, select, unbounded};
use pdfium_render::prelude::{
    PdfBookmark, PdfColor, PdfDocument, PdfPage, PdfPageIndex, PdfPageRenderRotation,
    PdfRenderConfig, PdfSearchDirection, PdfSearchOptions, Pdfium,
};
use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::ocr::{
    OcrCoverStyle, OcrLayerResult, OcrPageStatus, OcrWord, PatchSegment, Standard14Font,
    TEXT_COVER_BLEED_PT, cover_and_replace_ocr_word as cover_replace_ocr_word,
    cover_and_replace_text_segments, detect_scanned_page, find_safe_blank_ops,
    inject_ocr_text_layer_with_patch, parse_text_patch, replace_text_patch,
    sample_background_rgb,
};
use crate::pdf_ops::{MergeSource, SplitMode, merge, parse_page_ranges, remove, reorder, split};
use crate::text_edit::mutate::{encode_winansi, resolve_fallback_standard_font};
use crate::text_edit::{
    AnnotationKind, EditHistory, Editability, HistoryAction, OutlineItem, PageAnnotation,
    PageTextMap, PdfRect, SearchMatch, TextSpan, TextSpanId, TextStyleOverride,
    add_markup_annotation, add_text_box as add_page_text_box, apply_annotation_patch,
    apply_text_edit_styled, extract_page_text as extract_page_text_map, list_markup_annotations,
    merge_same_line_rects, remove_annotation as remove_page_annotation, replace_page_content,
    replace_stream_content, split_char_range,
};

use super::cache::{
    BitmapCache, CacheKey, PAGE_CACHE_BYTES, PAGE_CACHE_ENTRIES, RenderedPng,
    THUMBNAIL_CACHE_BYTES, THUMBNAIL_CACHE_ENTRIES,
};
use super::coords::{PageGeometry, Rotation};
use super::{MAX_RENDER_WIDTH_PX, scale_bucket, target_width_from_scale_percent};

/// Monotonic identifier for an open PDF document tab.
pub type DocId = u64;

/// Target widths at or below this value use the thumbnail LRU cache.
const THUMBNAIL_MAX_WIDTH_PX: u32 = 360;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct PageMeta {
    pub geometry: PageGeometry,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DocumentMeta {
    pub pages: Vec<PageMeta>,
}

/// Raw RGBA pixels returned by direct render calls.
#[derive(Debug)]
pub struct RenderedImage {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// Raw BGRA pixels plus page geometry for on-demand OCR (never cached).
#[derive(Debug)]
pub struct OcrPageRaster {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
    pub geometry: PageGeometry,
}

/// Result of injecting a page OCR layer, including refreshed edit/history state.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct OcrApplyResult {
    pub layer: OcrLayerResult,
    pub edit: EditResult,
}

/// Target rasterization DPI for on-demand OCR and background sampling.
const OCR_RENDER_DPI: f32 = 300.0;

/// Refreshed page text and history state returned after an edit, undo, or redo.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EditResult {
    pub page_index: usize,
    pub page_text: PageTextMap,
    pub is_dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
}

/// Refreshed state plus the newly allocated indirect object id for a markup annotation.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AnnotationResult {
    pub edit: EditResult,
    pub annot_id: (u32, u16),
}

static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

enum WorkerCommand {
    OpenDocument {
        doc_id: DocId,
        path: PathBuf,
        reply: Sender<Result<DocumentMeta, AppError>>,
    },
    OpenDocumentBytes {
        doc_id: DocId,
        bytes: Vec<u8>,
        reply: Sender<Result<DocumentMeta, AppError>>,
    },
    GetDocumentInfo {
        doc_id: DocId,
        reply: Sender<Result<DocumentMeta, AppError>>,
    },
    CloseDocument {
        doc_id: DocId,
        reply: Sender<()>,
    },
    RenderPagePng {
        doc_id: DocId,
        page_index: usize,
        scale_bucket: u32,
        target_width_px: Option<u32>,
        render_gen: Option<u64>,
        reply: Sender<Result<RenderedPng, AppError>>,
    },
    RenderPageRgba {
        doc_id: DocId,
        page_index: usize,
        target_width_px: u32,
        reply: Sender<Result<RenderedImage, AppError>>,
    },
    ExtractPageText {
        doc_id: DocId,
        page_index: usize,
        reply: Sender<Result<PageTextMap, AppError>>,
    },
    DetectPageOcrStatus {
        doc_id: DocId,
        page_index: usize,
        reply: Sender<Result<OcrPageStatus, AppError>>,
    },
    RenderPageBgraForOcr {
        doc_id: DocId,
        page_index: usize,
        reply: Sender<Result<OcrPageRaster, AppError>>,
    },
    ApplyOcrLayer {
        doc_id: DocId,
        page_index: usize,
        words: Vec<OcrWord>,
        reply: Sender<Result<OcrApplyResult, AppError>>,
    },
    SamplePageBgColor {
        doc_id: DocId,
        page_index: usize,
        rect: PdfRect,
        reply: Sender<Result<[f32; 3], AppError>>,
    },
    CoverAndReplaceOcrWord {
        doc_id: DocId,
        page_index: usize,
        target_rect: PdfRect,
        original_text: String,
        new_text: String,
        style: OcrCoverStyle,
        reply: Sender<Result<EditResult, AppError>>,
    },
    ListPageAnnotations {
        doc_id: DocId,
        page_index: usize,
        reply: Sender<Result<Vec<PageAnnotation>, AppError>>,
    },
    SearchDocument {
        doc_id: DocId,
        query: String,
        case_sensitive: bool,
        reply: Sender<Result<Vec<SearchMatch>, AppError>>,
    },
    EditTextSpan {
        doc_id: DocId,
        page_index: usize,
        span_id: TextSpanId,
        new_text: String,
        style: Option<TextStyleOverride>,
        reply: Sender<Result<EditResult, AppError>>,
    },
    AddAnnotation {
        doc_id: DocId,
        page_index: usize,
        kind: AnnotationKind,
        rects: Vec<PdfRect>,
        color_rgb: [f32; 3],
        reply: Sender<Result<AnnotationResult, AppError>>,
    },
    RemoveAnnotation {
        doc_id: DocId,
        page_index: usize,
        annot_id: (u32, u16),
        reply: Sender<Result<EditResult, AppError>>,
    },
    AddTextBox {
        doc_id: DocId,
        page_index: usize,
        x: f32,
        y: f32,
        text: String,
        font_family: String,
        font_size: f32,
        color_rgb: [f32; 3],
        bold: bool,
        italic: bool,
        reply: Sender<Result<EditResult, AppError>>,
    },
    RotatePage {
        doc_id: DocId,
        page_index: usize,
        degrees: i32,
        reply: Sender<Result<DocumentMeta, AppError>>,
    },
    DeletePages {
        doc_id: DocId,
        page_indices: Vec<usize>,
        reply: Sender<Result<DocumentMeta, AppError>>,
    },
    ReorderPages {
        doc_id: DocId,
        new_order: Vec<usize>,
        reply: Sender<Result<DocumentMeta, AppError>>,
    },
    SplitDocument {
        doc_id: DocId,
        range_spec: String,
        output_path: PathBuf,
        reply: Sender<Result<PathBuf, AppError>>,
    },
    MergeDocuments {
        input_paths: Vec<PathBuf>,
        output_path: PathBuf,
        reply: Sender<Result<PathBuf, AppError>>,
    },
    GetOutline {
        doc_id: DocId,
        reply: Sender<Result<Vec<OutlineItem>, AppError>>,
    },
    ExportPagePng {
        doc_id: DocId,
        page_index: usize,
        scale: f32,
        output_path: PathBuf,
        reply: Sender<Result<PathBuf, AppError>>,
    },
    Undo {
        doc_id: DocId,
        reply: Sender<Result<EditResult, AppError>>,
    },
    Redo {
        doc_id: DocId,
        reply: Sender<Result<EditResult, AppError>>,
    },
    SaveDocument {
        doc_id: DocId,
        target_path: Option<PathBuf>,
        reply: Sender<Result<PathBuf, AppError>>,
    },
    #[cfg(test)]
    PanicForTest,
    Shutdown,
}

struct OpenEntry {
    doc: PdfDocument<'static>,
    meta: DocumentMeta,
    path: Option<PathBuf>,
    /// Raw PDF bytes retained until the first `extract_page_text` / edit / save parses `lopdf_doc`.
    source_bytes: Option<Vec<u8>>,
    lopdf_doc: Option<lopdf::Document>,
    history: EditHistory,
}

/// Thread-safe handle for talking to the dedicated PDFium worker.
#[derive(Clone)]
pub struct RenderWorker {
    inner: Arc<RenderWorkerInner>,
}

struct RenderWorkerInner {
    commands: Sender<WorkerCommand>,
    /// Interactive commands (page/bitmap renders) checked ahead of background text extraction.
    urgent_commands: Sender<WorkerCommand>,
    page_cache: Arc<Mutex<BitmapCache>>,
    thumb_cache: Arc<Mutex<BitmapCache>>,
    render_seq: Arc<AtomicU64>,
    latest_render: Arc<Mutex<HashMap<(DocId, usize), u64>>>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl RenderWorker {
    /// Spawns the dedicated PDFium worker thread. PDFium itself is bound lazily
    /// on the first document open so a missing library returns a normal error.
    pub fn spawn() -> Result<Self, AppError> {
        let (command_tx, command_rx) = unbounded();
        let (urgent_tx, urgent_rx) = unbounded();
        let page_cache = Arc::new(Mutex::new(BitmapCache::new(
            PAGE_CACHE_ENTRIES,
            PAGE_CACHE_BYTES,
        )));
        let thumb_cache = Arc::new(Mutex::new(BitmapCache::new(
            THUMBNAIL_CACHE_ENTRIES,
            THUMBNAIL_CACHE_BYTES,
        )));
        let page_cache_worker = Arc::clone(&page_cache);
        let thumb_cache_worker = Arc::clone(&thumb_cache);
        let render_seq = Arc::new(AtomicU64::new(1));
        let latest_render = Arc::new(Mutex::new(HashMap::new()));
        let latest_render_worker = Arc::clone(&latest_render);

        let thread = std::thread::Builder::new()
            .name("pdfium-worker".to_string())
            .spawn(move || {
                worker_main(
                    urgent_rx,
                    command_rx,
                    page_cache_worker,
                    thumb_cache_worker,
                    latest_render_worker,
                )
            })?;

        Ok(Self {
            inner: Arc::new(RenderWorkerInner {
                commands: command_tx,
                urgent_commands: urgent_tx,
                page_cache,
                thumb_cache,
                render_seq,
                latest_render,
                thread: Mutex::new(Some(thread)),
            }),
        })
    }

    /// Reads `path` on the worker thread and keeps the document open under `doc_id`.
    pub fn open_document(&self, doc_id: DocId, path: PathBuf) -> Result<DocumentMeta, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::OpenDocument {
            doc_id,
            path,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Opens an in-memory PDF buffer under `doc_id`.
    pub fn open_document_bytes(
        &self,
        doc_id: DocId,
        bytes: Vec<u8>,
    ) -> Result<DocumentMeta, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::OpenDocumentBytes {
            doc_id,
            bytes,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Returns cached page metadata for an already-open document.
    pub fn get_document_info(&self, doc_id: DocId) -> Result<DocumentMeta, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::GetDocumentInfo { doc_id, reply: tx })?;
        self.recv(rx)?
    }

    /// Closes `doc_id`, frees its PDFium handle, and evicts all of its cached PNGs.
    pub fn close_document(&self, doc_id: DocId) -> Result<(), AppError> {
        if let Ok(mut cache) = self.inner.page_cache.lock() {
            cache.remove_doc(doc_id);
        }
        if let Ok(mut cache) = self.inner.thumb_cache.lock() {
            cache.remove_doc(doc_id);
        }
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::CloseDocument { doc_id, reply: tx })?;
        let _ = self.recv(rx);
        Ok(())
    }

    /// Returns an encoded PNG for `(doc_id, page_index, scale_percent)`.
    /// When `exact_width_px` is `Some`, PDFium renders at that exact physical pixel
    /// width so the WebView can display it 1:1 with zero bilinear resampling.
    pub fn render_page_png(
        &self,
        doc_id: DocId,
        page_index: usize,
        scale_percent: u32,
    ) -> Result<RenderedPng, AppError> {
        self.render_page_png_with_width(doc_id, page_index, scale_percent, None)
    }

    pub fn render_page_png_with_width(
        &self,
        doc_id: DocId,
        page_index: usize,
        scale_percent: u32,
        exact_width_px: Option<u32>,
    ) -> Result<RenderedPng, AppError> {
        let bucket = scale_bucket(scale_percent);
        let width_override = exact_width_px.map(|w| w.clamp(1, MAX_RENDER_WIDTH_PX));
        if let Some(width_px) = width_override {
            let key = CacheKey {
                doc_id,
                page_index,
                width_px,
            };
            let cache = self.cache_for_width(width_px);
            if let Ok(mut guard) = cache.lock()
                && let Some(hit) = guard.get(&key)
            {
                return Ok(hit);
            }
        }

        let is_thumb = width_override.is_some_and(|w| w <= THUMBNAIL_MAX_WIDTH_PX);
        let render_gen = if is_thumb {
            None
        } else {
            let seq = self.inner.render_seq.fetch_add(1, Ordering::Relaxed);
            if let Ok(mut guard) = self.inner.latest_render.lock() {
                guard.insert((doc_id, page_index), seq);
            }
            Some(seq)
        };
        let (tx, rx) = bounded(1);
        let cmd = WorkerCommand::RenderPagePng {
            doc_id,
            page_index,
            scale_bucket: bucket,
            target_width_px: width_override,
            render_gen,
            reply: tx,
        };
        // Active page renders jump ahead of queued background text extraction; thumbnails don't.
        if is_thumb {
            self.send(cmd)?;
        } else {
            self.send_urgent(cmd)?;
        }
        self.recv(rx)?
    }

    /// Renders a page to raw RGBA bytes (used by tests and callers needing pixels directly).
    pub fn render_page_rgba(
        &self,
        doc_id: DocId,
        page_index: usize,
        target_width_px: u32,
    ) -> Result<RenderedImage, AppError> {
        let (tx, rx) = bounded(1);
        self.send_urgent(WorkerCommand::RenderPageRgba {
            doc_id,
            page_index,
            target_width_px,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Extracts text spans, font metadata, and editability flags for one page of an open document.
    pub fn extract_page_text(
        &self,
        doc_id: DocId,
        page_index: usize,
    ) -> Result<PageTextMap, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::ExtractPageText {
            doc_id,
            page_index,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Returns scan/OCR-layer diagnostics for one page without mutating the document.
    pub fn detect_page_ocr_status(
        &self,
        doc_id: DocId,
        page_index: usize,
    ) -> Result<OcrPageStatus, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::DetectPageOcrStatus {
            doc_id,
            page_index,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Rasterizes one page to uncached BGRA pixels for on-demand Windows OCR.
    pub fn render_page_bgra_for_ocr(
        &self,
        doc_id: DocId,
        page_index: usize,
    ) -> Result<OcrPageRaster, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::RenderPageBgraForOcr {
            doc_id,
            page_index,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Injects an invisible OCR text layer for `words` as an undoable edit.
    pub fn apply_ocr_layer(
        &self,
        doc_id: DocId,
        page_index: usize,
        words: Vec<OcrWord>,
    ) -> Result<OcrApplyResult, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::ApplyOcrLayer {
            doc_id,
            page_index,
            words,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Samples median background RGB around `rect` from an uncached OCR-DPI render.
    pub fn sample_page_bg_color(
        &self,
        doc_id: DocId,
        page_index: usize,
        rect: PdfRect,
    ) -> Result<[f32; 3], AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::SamplePageBgColor {
            doc_id,
            page_index,
            rect,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Applies a Cover & Replace edit to a scanned word as an undoable page patch.
    #[allow(clippy::too_many_arguments)]
    pub fn cover_and_replace_ocr_word(
        &self,
        doc_id: DocId,
        page_index: usize,
        target_rect: PdfRect,
        original_text: impl Into<String>,
        new_text: impl Into<String>,
        style: OcrCoverStyle,
    ) -> Result<EditResult, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::CoverAndReplaceOcrWord {
            doc_id,
            page_index,
            target_rect,
            original_text: original_text.into(),
            new_text: new_text.into(),
            style,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Lists indirect markup annotations (`Highlight`, `Underline`, `StrikeOut`) on one page.
    pub fn list_page_annotations(
        &self,
        doc_id: DocId,
        page_index: usize,
    ) -> Result<Vec<PageAnnotation>, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::ListPageAnnotations {
            doc_id,
            page_index,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Searches every page of `doc_id` with PDFium's native text search engine and returns
    /// tight word/segment bounding boxes in PDF user-space points.
    pub fn search_document(
        &self,
        doc_id: DocId,
        query: String,
        case_sensitive: bool,
    ) -> Result<Vec<SearchMatch>, AppError> {
        if query.trim().is_empty() {
            return Ok(Vec::new());
        }
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::SearchDocument {
            doc_id,
            query,
            case_sensitive,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Replaces the text of `span_id` on `page_index`, reloads PDFium from the mutated
    /// document, invalidates cached bitmaps for that page, and returns refreshed text spans.
    pub fn edit_text_span(
        &self,
        doc_id: DocId,
        page_index: usize,
        span_id: TextSpanId,
        new_text: impl Into<String>,
    ) -> Result<EditResult, AppError> {
        self.edit_text_span_styled(doc_id, page_index, span_id, new_text, None)
    }

    /// Replaces `span_id`'s text with optional font/size/color overrides.
    pub fn edit_text_span_styled(
        &self,
        doc_id: DocId,
        page_index: usize,
        span_id: TextSpanId,
        new_text: impl Into<String>,
        style: Option<TextStyleOverride>,
    ) -> Result<EditResult, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::EditTextSpan {
            doc_id,
            page_index,
            span_id,
            new_text: new_text.into(),
            style,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Adds a real ISO markup annotation (`Highlight`, `Underline`, or `StrikeOut`) to `page_index`.
    pub fn add_annotation(
        &self,
        doc_id: DocId,
        page_index: usize,
        kind: AnnotationKind,
        rects: Vec<PdfRect>,
        color_rgb: [f32; 3],
    ) -> Result<AnnotationResult, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::AddAnnotation {
            doc_id,
            page_index,
            kind,
            rects,
            color_rgb,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Removes an annotation by indirect object id from `page_index`.
    pub fn remove_annotation(
        &self,
        doc_id: DocId,
        page_index: usize,
        annot_id: (u32, u16),
    ) -> Result<EditResult, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::RemoveAnnotation {
            doc_id,
            page_index,
            annot_id,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Appends a standalone WinAnsi text box at `(x, y)` PDF points on `page_index`.
    #[allow(clippy::too_many_arguments)]
    pub fn add_text_box(
        &self,
        doc_id: DocId,
        page_index: usize,
        x: f32,
        y: f32,
        text: impl Into<String>,
        font_family: impl Into<String>,
        font_size: f32,
        color_rgb: [f32; 3],
        bold: bool,
        italic: bool,
    ) -> Result<EditResult, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::AddTextBox {
            doc_id,
            page_index,
            x,
            y,
            text: text.into(),
            font_family: font_family.into(),
            font_size,
            color_rgb,
            bold,
            italic,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Rotates `page_index` by `degrees` (`90`, `180`, or `270` CW) and reloads PDFium.
    pub fn rotate_page(
        &self,
        doc_id: DocId,
        page_index: usize,
        degrees: i32,
    ) -> Result<DocumentMeta, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::RotatePage {
            doc_id,
            page_index,
            degrees,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Deletes the given 0-based `page_indices` (rejects deleting the last remaining page).
    pub fn delete_pages(
        &self,
        doc_id: DocId,
        page_indices: Vec<usize>,
    ) -> Result<DocumentMeta, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::DeletePages {
            doc_id,
            page_indices,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Reorders pages according to the 0-based permutation `new_order`.
    pub fn reorder_pages(
        &self,
        doc_id: DocId,
        new_order: Vec<usize>,
    ) -> Result<DocumentMeta, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::ReorderPages {
            doc_id,
            new_order,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Extracts pages matching `range_spec` (e.g. `"1-3, 5"`) from the active document
    /// (including unsaved edits) and writes the result atomically to `output_path`.
    pub fn split_document(
        &self,
        doc_id: DocId,
        range_spec: String,
        output_path: PathBuf,
    ) -> Result<PathBuf, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::SplitDocument {
            doc_id,
            range_spec,
            output_path,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Merges 2+ PDF files in order and writes the result atomically to `output_path`.
    pub fn merge_documents(
        &self,
        input_paths: Vec<PathBuf>,
        output_path: PathBuf,
    ) -> Result<PathBuf, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::MergeDocuments {
            input_paths,
            output_path,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Extracts the document's nested bookmark/outline tree via PDFium.
    pub fn get_outline(&self, doc_id: DocId) -> Result<Vec<OutlineItem>, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::GetOutline { doc_id, reply: tx })?;
        self.recv(rx)?
    }

    /// Renders `page_index` at `scale` (e.g. `2.0`–`4.0`) and writes a PNG atomically to `output_path`.
    pub fn export_page_png(
        &self,
        doc_id: DocId,
        page_index: usize,
        scale: f32,
        output_path: PathBuf,
    ) -> Result<PathBuf, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::ExportPagePng {
            doc_id,
            page_index,
            scale,
            output_path,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    /// Undoes the most recent text edit on `doc_id` and returns refreshed page text.
    pub fn undo(&self, doc_id: DocId) -> Result<EditResult, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::Undo { doc_id, reply: tx })?;
        self.recv(rx)?
    }

    /// Redoes the most recently undone text edit on `doc_id` and returns refreshed page text.
    pub fn redo(&self, doc_id: DocId) -> Result<EditResult, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::Redo { doc_id, reply: tx })?;
        self.recv(rx)?
    }

    /// Atomically writes `doc_id` to `target_path` (or its current path when `None`).
    pub fn save_document(
        &self,
        doc_id: DocId,
        target_path: Option<PathBuf>,
    ) -> Result<PathBuf, AppError> {
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::SaveDocument {
            doc_id,
            target_path,
            reply: tx,
        })?;
        self.recv(rx)?
    }

    #[cfg(test)]
    pub(crate) fn panic_for_test(&self) -> Result<(), AppError> {
        self.send(WorkerCommand::PanicForTest)
    }

    /// Returns a snapshot of whether `(doc_id, page_index, width_px)` is currently cached.
    #[cfg(test)]
    pub fn is_page_cached(&self, doc_id: DocId, page_index: usize, width_px: u32) -> bool {
        let key = CacheKey {
            doc_id,
            page_index,
            width_px,
        };
        let cache = self.cache_for_width(width_px);
        cache.lock().is_ok_and(|g| g.peek(&key).is_some())
    }

    pub fn shutdown(&self) {
        let _ = self.inner.urgent_commands.send(WorkerCommand::Shutdown);
        if let Ok(mut slot) = self.inner.thread.lock()
            && let Some(handle) = slot.take()
        {
            let _ = handle.join();
        }
    }

    fn cache_for_width(&self, width_px: u32) -> &Arc<Mutex<BitmapCache>> {
        if width_px <= THUMBNAIL_MAX_WIDTH_PX {
            &self.inner.thumb_cache
        } else {
            &self.inner.page_cache
        }
    }

    fn send(&self, cmd: WorkerCommand) -> Result<(), AppError> {
        self.inner
            .commands
            .send(cmd)
            .map_err(|_| AppError::Renderer("PDF renderer worker stopped".to_string()))
    }

    fn send_urgent(&self, cmd: WorkerCommand) -> Result<(), AppError> {
        self.inner
            .urgent_commands
            .send(cmd)
            .map_err(|_| AppError::Renderer("PDF renderer worker stopped".to_string()))
    }

    fn recv<T>(&self, rx: Receiver<T>) -> Result<T, AppError> {
        rx.recv()
            .map_err(|_| AppError::Renderer("PDF renderer worker dropped reply".to_string()))
    }
}

impl Drop for RenderWorkerInner {
    fn drop(&mut self) {
        let _ = self.urgent_commands.send(WorkerCommand::Shutdown);
        if let Ok(mut slot) = self.thread.lock()
            && let Some(handle) = slot.take()
        {
            let _ = handle.join();
        }
    }
}

/// Blocks until a command arrives, preferring the urgent channel whenever both have work.
fn next_command(
    urgent: &Receiver<WorkerCommand>,
    commands: &Receiver<WorkerCommand>,
) -> Option<WorkerCommand> {
    match urgent.try_recv() {
        Ok(command) => return Some(command),
        Err(TryRecvError::Disconnected) => return commands.recv().ok(),
        Err(TryRecvError::Empty) => {}
    }
    select! {
        recv(urgent) -> msg => match msg {
            Ok(command) => Some(command),
            Err(_) => commands.recv().ok(),
        },
        recv(commands) -> msg => match msg {
            Ok(command) => Some(command),
            Err(_) => urgent.recv().ok(),
        },
    }
}

fn worker_main(
    urgent_commands: Receiver<WorkerCommand>,
    commands: Receiver<WorkerCommand>,
    page_cache: Arc<Mutex<BitmapCache>>,
    thumb_cache: Arc<Mutex<BitmapCache>>,
    latest_render: Arc<Mutex<HashMap<(DocId, usize), u64>>>,
) {
    let mut pdfium: Option<&'static Pdfium> = None;
    let mut documents: HashMap<DocId, OpenEntry> = HashMap::new();

    while let Some(command) = next_command(&urgent_commands, &commands) {
        if matches!(&command, WorkerCommand::Shutdown) {
            break;
        }
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match command {
            WorkerCommand::Shutdown => {}
            WorkerCommand::OpenDocument {
                doc_id,
                path,
                reply,
            } => {
                let result = std::fs::read(&path)
                    .map_err(AppError::from)
                    .and_then(|bytes| load_document(&mut pdfium, bytes));
                let out = store_document(doc_id, Some(path), result, &mut documents);
                let _ = reply.send(out);
            }
            WorkerCommand::OpenDocumentBytes {
                doc_id,
                bytes,
                reply,
            } => {
                let result = load_document(&mut pdfium, bytes);
                let out = store_document(doc_id, None, result, &mut documents);
                let _ = reply.send(out);
            }
            WorkerCommand::GetDocumentInfo { doc_id, reply } => {
                let result = documents
                    .get(&doc_id)
                    .map(|entry| entry.meta.clone())
                    .ok_or_else(|| {
                        AppError::InvalidInput(format!("document {doc_id} is not open"))
                    });
                let _ = reply.send(result);
            }
            WorkerCommand::CloseDocument { doc_id, reply } => {
                documents.remove(&doc_id);
                if let Ok(mut cache) = page_cache.lock() {
                    cache.remove_doc(doc_id);
                }
                if let Ok(mut cache) = thumb_cache.lock() {
                    cache.remove_doc(doc_id);
                }
                if let Ok(mut guard) = latest_render.lock() {
                    guard.retain(|(id, _), _| *id != doc_id);
                }
                let _ = reply.send(());
            }
            WorkerCommand::RenderPagePng {
                doc_id,
                page_index,
                scale_bucket: bucket,
                target_width_px,
                render_gen,
                reply,
            } => {
                // Latest-wins cancellation: skip superseded zoom/width renders for this page.
                if let Some(req_gen) = render_gen
                    && let Ok(guard) = latest_render.lock()
                    && guard.get(&(doc_id, page_index)).copied() != Some(req_gen)
                {
                    let _ =
                        reply.send(Err(AppError::InvalidInput("render superseded".to_string())));
                    return;
                }
                let result = match documents.get(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => {
                        let resolved_width = match target_width_px {
                            Some(exact) => Ok(exact.clamp(1, MAX_RENDER_WIDTH_PX)),
                            None => entry
                                .meta
                                .pages
                                .get(page_index)
                                .map(|page| {
                                    target_width_from_scale_percent(
                                        page.geometry.display_width(),
                                        bucket,
                                    )
                                })
                                .ok_or_else(|| {
                                    AppError::InvalidInput(format!(
                                        "page {} is out of range",
                                        page_index + 1
                                    ))
                                }),
                        };
                        resolved_width.and_then(|target_width| {
                            let key = CacheKey {
                                doc_id,
                                page_index,
                                width_px: target_width,
                            };
                            let cache = if target_width <= THUMBNAIL_MAX_WIDTH_PX {
                                &thumb_cache
                            } else {
                                &page_cache
                            };
                            // Re-check cache on worker thread to coalesce duplicate requests.
                            if let Ok(mut guard) = cache.lock()
                                && let Some(hit) = guard.get(&key)
                            {
                                return Ok(hit);
                            }

                            let image = render_page(&entry.doc, page_index, target_width)?;
                            let png_bytes = encode_png(&image)?;
                            let rendered = RenderedPng {
                                width: image.width,
                                height: image.height,
                                png_bytes: png_bytes.into(),
                            };
                            if let Ok(mut guard) = cache.lock() {
                                guard.insert(key, rendered.clone());
                            }
                            Ok(rendered)
                        })
                    }
                };
                let _ = reply.send(result);
            }
            WorkerCommand::RenderPageRgba {
                doc_id,
                page_index,
                target_width_px,
                reply,
            } => {
                let result = match documents.get(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => render_page(&entry.doc, page_index, target_width_px),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::ExtractPageText {
                doc_id,
                page_index,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => extract_text_from_entry(entry, page_index),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::DetectPageOcrStatus {
                doc_id,
                page_index,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => ocr_status_from_entry(entry, page_index),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::RenderPageBgraForOcr {
                doc_id,
                page_index,
                reply,
            } => {
                let result = match documents.get(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => render_page_bgra_for_ocr(&entry.doc, &entry.meta, page_index),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::ApplyOcrLayer {
                doc_id,
                page_index,
                words,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => apply_entry_ocr_layer(
                        &mut pdfium,
                        doc_id,
                        entry,
                        page_index,
                        &words,
                        &page_cache,
                        &thumb_cache,
                    ),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::SamplePageBgColor {
                doc_id,
                page_index,
                rect,
                reply,
            } => {
                let result = match documents.get(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => render_page_bgra_for_ocr(&entry.doc, &entry.meta, page_index)
                        .map(|raster| sample_page_bg_from_raster(&raster, rect)),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::CoverAndReplaceOcrWord {
                doc_id,
                page_index,
                target_rect,
                original_text,
                new_text,
                style,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => cover_and_replace_entry_ocr_word(
                        &mut pdfium,
                        doc_id,
                        entry,
                        page_index,
                        target_rect,
                        &original_text,
                        &new_text,
                        &style,
                        &page_cache,
                        &thumb_cache,
                    ),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::ListPageAnnotations {
                doc_id,
                page_index,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => list_annotations_from_entry(entry, page_index),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::SearchDocument {
                doc_id,
                query,
                case_sensitive,
                reply,
            } => {
                let result = match documents.get(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => search_entry_document(entry, &query, case_sensitive),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::EditTextSpan {
                doc_id,
                page_index,
                span_id,
                new_text,
                style,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => edit_entry_text_span(
                        &mut pdfium,
                        doc_id,
                        entry,
                        page_index,
                        span_id,
                        &new_text,
                        style.as_ref(),
                        &page_cache,
                        &thumb_cache,
                    ),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::AddAnnotation {
                doc_id,
                page_index,
                kind,
                rects,
                color_rgb,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => add_entry_annotation(
                        &mut pdfium,
                        doc_id,
                        entry,
                        page_index,
                        kind,
                        rects,
                        color_rgb,
                        &page_cache,
                        &thumb_cache,
                    ),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::RemoveAnnotation {
                doc_id,
                page_index,
                annot_id,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => remove_entry_annotation(
                        &mut pdfium,
                        doc_id,
                        entry,
                        page_index,
                        annot_id,
                        &page_cache,
                        &thumb_cache,
                    ),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::AddTextBox {
                doc_id,
                page_index,
                x,
                y,
                text,
                font_family,
                font_size,
                color_rgb,
                bold,
                italic,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => add_entry_text_box(
                        &mut pdfium,
                        doc_id,
                        entry,
                        page_index,
                        x,
                        y,
                        &text,
                        &font_family,
                        font_size,
                        color_rgb,
                        bold,
                        italic,
                        &page_cache,
                        &thumb_cache,
                    ),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::RotatePage {
                doc_id,
                page_index,
                degrees,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => rotate_entry_page(
                        &mut pdfium,
                        doc_id,
                        entry,
                        page_index,
                        degrees,
                        &page_cache,
                        &thumb_cache,
                    ),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::DeletePages {
                doc_id,
                page_indices,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => delete_entry_pages(
                        &mut pdfium,
                        doc_id,
                        entry,
                        &page_indices,
                        &page_cache,
                        &thumb_cache,
                    ),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::ReorderPages {
                doc_id,
                new_order,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => reorder_entry_pages(
                        &mut pdfium,
                        doc_id,
                        entry,
                        &new_order,
                        &page_cache,
                        &thumb_cache,
                    ),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::SplitDocument {
                doc_id,
                range_spec,
                output_path,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => split_entry_document(entry, &range_spec, &output_path),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::MergeDocuments {
                input_paths,
                output_path,
                reply,
            } => {
                let result = merge_path_documents(&input_paths, &output_path);
                let _ = reply.send(result);
            }
            WorkerCommand::GetOutline { doc_id, reply } => {
                let result = match documents.get(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => Ok(extract_outline(&entry.doc)),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::ExportPagePng {
                doc_id,
                page_index,
                scale,
                output_path,
                reply,
            } => {
                let result = match documents.get(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => export_entry_page_png(entry, page_index, scale, &output_path),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::Undo { doc_id, reply } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => apply_history_step(
                        &mut pdfium,
                        doc_id,
                        entry,
                        true,
                        &page_cache,
                        &thumb_cache,
                    ),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::Redo { doc_id, reply } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => apply_history_step(
                        &mut pdfium,
                        doc_id,
                        entry,
                        false,
                        &page_cache,
                        &thumb_cache,
                    ),
                };
                let _ = reply.send(result);
            }
            WorkerCommand::SaveDocument {
                doc_id,
                target_path,
                reply,
            } => {
                let result = match documents.get_mut(&doc_id) {
                    None => Err(AppError::InvalidInput(format!(
                        "document {doc_id} is closed"
                    ))),
                    Some(entry) => save_entry_document(entry, target_path),
                };
                let _ = reply.send(result);
            }
            #[cfg(test)]
            WorkerCommand::PanicForTest => {
                panic!("intentional RenderWorker test panic");
            }
        }));
        if let Err(payload) = outcome {
            let message = payload
                .downcast_ref::<&str>()
                .map(|text| (*text).to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "unknown panic payload".to_string());
            eprintln!("PDF renderer worker recovered from panic: {message}");
        }
    }

    // Explicitly drop documents while the leaked PDFium instance is still alive.
    documents.clear();
}

fn store_document(
    doc_id: DocId,
    path: Option<PathBuf>,
    result: Result<(PdfDocument<'static>, DocumentMeta, Vec<u8>), AppError>,
    documents: &mut HashMap<DocId, OpenEntry>,
) -> Result<DocumentMeta, AppError> {
    match result {
        Ok((doc, meta, source_bytes)) => {
            let returned = meta.clone();
            documents.insert(
                doc_id,
                OpenEntry {
                    doc,
                    meta,
                    path,
                    source_bytes: Some(source_bytes),
                    lopdf_doc: None,
                    history: EditHistory::default(),
                },
            );
            Ok(returned)
        }
        Err(err) => {
            documents.remove(&doc_id);
            Err(err)
        }
    }
}

fn ensure_lopdf_doc(entry: &mut OpenEntry) -> Result<&mut lopdf::Document, AppError> {
    if entry.lopdf_doc.is_none()
        && let Some(bytes) = entry.source_bytes.take()
    {
        entry.lopdf_doc = Some(lopdf::Document::load_mem(&bytes)?);
    }
    entry
        .lopdf_doc
        .as_mut()
        .ok_or_else(|| AppError::Pdf("document structure is unavailable for editing".to_string()))
}

fn extract_text_from_entry(
    entry: &mut OpenEntry,
    page_index: usize,
) -> Result<PageTextMap, AppError> {
    let page_count = usize::try_from(entry.doc.pages().len())
        .map_err(|_| AppError::Pdf("invalid page count".to_string()))?;
    if page_index >= page_count {
        return Err(AppError::InvalidInput(format!(
            "page {} is out of range",
            page_index + 1
        )));
    }
    if entry.lopdf_doc.is_none()
        && let Some(bytes) = entry.source_bytes.take()
    {
        entry.lopdf_doc = lopdf::Document::load_mem(&bytes).ok();
    }
    let page = entry.doc.pages().get(page_index as PdfPageIndex)?;
    extract_page_text_map(&page, page_index, entry.lopdf_doc.as_ref())
}

fn list_annotations_from_entry(
    entry: &mut OpenEntry,
    page_index: usize,
) -> Result<Vec<PageAnnotation>, AppError> {
    let page_count = usize::try_from(entry.doc.pages().len())
        .map_err(|_| AppError::Pdf("invalid page count".to_string()))?;
    if page_index >= page_count {
        return Err(AppError::InvalidInput(format!(
            "page {} is out of range",
            page_index + 1
        )));
    }
    if entry.lopdf_doc.is_none()
        && let Some(bytes) = entry.source_bytes.take()
    {
        entry.lopdf_doc = lopdf::Document::load_mem(&bytes).ok();
    }
    let Some(doc) = entry.lopdf_doc.as_ref() else {
        return Ok(Vec::new());
    };
    list_markup_annotations(doc, page_index)
}

fn search_entry_document(
    entry: &OpenEntry,
    query: &str,
    case_sensitive: bool,
) -> Result<Vec<SearchMatch>, AppError> {
    if query.trim().is_empty() {
        return Ok(Vec::new());
    }
    let options = PdfSearchOptions::new().match_case(case_sensitive);
    let page_count = usize::try_from(entry.doc.pages().len())
        .map_err(|_| AppError::Pdf("invalid page count".to_string()))?;
    let mut matches = Vec::new();

    for page_index in 0..page_count {
        let page = entry.doc.pages().get(page_index as PdfPageIndex)?;
        let Ok(text) = page.text() else {
            continue;
        };
        let Ok(search) = text.search(query, &options) else {
            continue;
        };
        for segments in search.iter(PdfSearchDirection::SearchForward) {
            let mut raw_rects = Vec::new();
            for seg in segments.iter() {
                let b = seg.bounds();
                let rect = PdfRect::new(
                    b.left().value,
                    b.bottom().value,
                    b.right().value,
                    b.top().value,
                )
                .normalized();
                if rect.is_finite() && rect.width() > 0.0 && rect.height() > 0.0 {
                    raw_rects.push(rect);
                } else if let Ok(chars) = seg.chars() {
                    // Fall back to loose glyph bounds when PDFium emits a degenerate segment rect.
                    let mut union: Option<PdfRect> = None;
                    for ch in chars.iter() {
                        let Ok(cb) = ch.loose_bounds() else {
                            continue;
                        };
                        let cr = PdfRect::new(
                            cb.left().value,
                            cb.bottom().value,
                            cb.right().value,
                            cb.top().value,
                        )
                        .normalized();
                        if !cr.is_finite() || cr.width() <= 0.0 || cr.height() <= 0.0 {
                            continue;
                        }
                        union = Some(match union {
                            None => cr,
                            Some(u) => PdfRect::new(
                                u.left.min(cr.left),
                                u.bottom.min(cr.bottom),
                                u.right.max(cr.right),
                                u.top.max(cr.top),
                            ),
                        });
                    }
                    if let Some(u) = union {
                        raw_rects.push(u);
                    }
                }
            }
            let rects = merge_same_line_rects(raw_rects);
            if !rects.is_empty() {
                let match_index = matches.len();
                matches.push(SearchMatch {
                    page_index,
                    rects,
                    match_index,
                });
            }
        }
    }

    Ok(matches)
}

struct MeasuredTextMetrics {
    advance: f32,
    ink_right: f32,
    rel_bottom: f32,
    rel_top: f32,
}

fn measure_standard14_metrics(
    pdfium: &Pdfium,
    base_font: &str,
    size_pt: f32,
    text: &str,
) -> Result<MeasuredTextMetrics, AppError> {
    use lopdf::content::{Content, Operation};
    use lopdf::{Dictionary, Document, Object, Stream, StringFormat, dictionary};

    let size = if size_pt.is_finite() {
        size_pt.clamp(4.0, 200.0)
    } else {
        12.0
    };
    if text.is_empty() {
        return Ok(MeasuredTextMetrics {
            advance: 0.0,
            ink_right: 0.0,
            rel_bottom: 0.0,
            rel_top: 0.0,
        });
    }
    let sentinel = format!("{text}|");
    let encoded = encode_winansi(&sentinel)?;

    const ORIGIN_X: f64 = 10.0;
    const ORIGIN_Y: f64 = 50.0;
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => base_font,
        "Encoding" => "WinAnsiEncoding",
    });
    let ops = vec![
        Operation::new("BT", vec![]),
        Operation::new(
            "Tf",
            vec![Object::Name(b"F1".to_vec()), Object::Real(f64::from(size))],
        ),
        Operation::new(
            "Tm",
            vec![
                Object::Integer(1),
                Object::Integer(0),
                Object::Integer(0),
                Object::Integer(1),
                Object::Real(ORIGIN_X),
                Object::Real(ORIGIN_Y),
            ],
        ),
        Operation::new("Tj", vec![Object::String(encoded, StringFormat::Literal)]),
        Operation::new("ET", vec![]),
    ];
    let stream_bytes = Content { operations: ops }.encode()?;
    let content_id = doc.add_object(Stream::new(Dictionary::new(), stream_bytes));
    let page_id = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 4000.into(), 400.into()],
        "Resources" => dictionary! { "Font" => dictionary! { "F1" => font_id } },
        "Contents" => content_id,
    });
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![Object::Reference(page_id)],
            "Count" => 1i64,
        }),
    );
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    doc.trailer.set("Root", catalog_id);

    let mut pdf_bytes = Vec::new();
    doc.save_to(&mut pdf_bytes)?;
    let temp_doc = pdfium.load_pdf_from_byte_vec(pdf_bytes, None)?;
    let page = temp_doc.pages().get(0)?;
    let text_page = page.text()?;

    let text_chars = text_page.chars();
    let all_chars: Vec<_> = text_chars.iter().collect();
    let sentinel_x = all_chars
        .iter()
        .rev()
        .find(|ch| ch.unicode_char() == Some('|'))
        .and_then(|ch| ch.origin().ok())
        .map(|(ox, _)| ox.value - ORIGIN_X as f32)
        .unwrap_or_else(|| size * 0.55 * text.chars().count() as f32);

    let mut ink_right = 0.0f32;
    let mut rel_bottom = 0.0f32;
    let mut rel_top = size * 0.72;
    let mut has_bounds = false;
    let text_char_len = all_chars.len().saturating_sub(1);
    for ch in all_chars.iter().take(text_char_len) {
        if let Ok(b) = ch.tight_bounds() {
            let r = b.right().value - ORIGIN_X as f32;
            let bt = b.bottom().value - ORIGIN_Y as f32;
            let tp = b.top().value - ORIGIN_Y as f32;
            if r.is_finite() && r > ink_right {
                ink_right = r;
            }
            if bt.is_finite() && tp.is_finite() {
                if !has_bounds {
                    rel_bottom = bt;
                    rel_top = tp;
                    has_bounds = true;
                } else {
                    rel_bottom = rel_bottom.min(bt);
                    rel_top = rel_top.max(tp);
                }
            }
        }
    }

    Ok(MeasuredTextMetrics {
        advance: sentinel_x.max(0.0),
        ink_right: ink_right.max(0.0),
        rel_bottom,
        rel_top,
    })
}

struct MeasuredSpanChars {
    origin_x: f32,
    baseline_y: f32,
    /// Per-char `(origin_x, tight_right)` aligned with `span.text.chars()`.
    char_positions: Vec<(f32, f32)>,
}

fn measure_span_char_origins(entry: &OpenEntry, page_index: usize, span: &TextSpan) -> MeasuredSpanChars {
    let fallback_size = span.font.size_pt.clamp(4.0, 200.0);
    let fallback_y = span.bbox.bottom + fallback_size * 0.21;
    let span_chars: Vec<char> = span.text.chars().collect();
    let fallback_positions = || {
        let count = span_chars.len().max(1) as f32;
        let step = span.bbox.width() / count;
        (0..span_chars.len())
            .map(|i| (span.bbox.left + step * i as f32, span.bbox.left + step * (i + 1) as f32))
            .collect()
    };

    let Ok(page) = entry.doc.pages().get(page_index as PdfPageIndex) else {
        return MeasuredSpanChars {
            origin_x: span.bbox.left,
            baseline_y: fallback_y,
            char_positions: fallback_positions(),
        };
    };
    let Ok(text_page) = page.text() else {
        return MeasuredSpanChars {
            origin_x: span.bbox.left,
            baseline_y: fallback_y,
            char_positions: fallback_positions(),
        };
    };

    let search_rect = span.bbox.expanded(3.0);
    let mut nearby: Vec<(char, f32, f32, f32)> = Vec::new();
    for ch in text_page.chars().iter() {
        let Some(c) = ch.unicode_char() else {
            continue;
        };
        if c == '\r' || c == '\n' {
            continue;
        }
        let Ok((ox, oy)) = ch.origin() else {
            continue;
        };
        let ox = ox.value;
        let oy = oy.value;
        let inside = search_rect.contains(ox, oy)
            || ch.loose_bounds().ok().is_some_and(|b| {
                let cx = (b.left().value + b.right().value) * 0.5;
                let cy = (b.bottom().value + b.top().value) * 0.5;
                search_rect.contains(cx, cy)
            });
        if !inside {
            continue;
        }
        let right = ch
            .tight_bounds()
            .ok()
            .map(|b| b.right().value)
            .unwrap_or(ox);
        nearby.push((c, ox, oy, right));
    }

    // Match the contiguous char sequence for `span.text` (preferring the last match in painter's order).
    let needle_len = span_chars.len();
    if needle_len > 0 && nearby.len() >= needle_len {
        for start in (0..=nearby.len() - needle_len).rev() {
            let matches = nearby[start..start + needle_len]
                .iter()
                .zip(span_chars.iter())
                .all(|((c, _, _, _), want)| c == want);
            if matches {
                let slice = &nearby[start..start + needle_len];
                let origin_x = slice[0].1;
                let baseline_y = slice[0].2;
                let char_positions = slice.iter().map(|(_, ox, _, r)| (*ox, *r)).collect();
                return MeasuredSpanChars {
                    origin_x,
                    baseline_y,
                    char_positions,
                };
            }
        }
    }

    if let Some((_, ox, oy, _)) = nearby.first() {
        let origin_x = *ox;
        let baseline_y = *oy;
        let char_positions = if nearby.len() == needle_len {
            nearby.iter().map(|(_, x, _, r)| (*x, *r)).collect()
        } else {
            fallback_positions()
        };
        return MeasuredSpanChars {
            origin_x,
            baseline_y,
            char_positions,
        };
    }

    MeasuredSpanChars {
        origin_x: span.bbox.left,
        baseline_y: fallback_y,
        char_positions: fallback_positions(),
    }
}

fn char_x_at(measured: &MeasuredSpanChars, span_bbox: PdfRect, total_chars: usize, idx: usize) -> f32 {
    if let Some((ox, _)) = measured.char_positions.get(idx)
        && ox.is_finite()
    {
        return *ox;
    }
    if total_chars == 0 {
        return measured.origin_x;
    }
    if idx >= total_chars {
        return span_bbox.right.max(measured.origin_x);
    }
    measured.origin_x + span_bbox.width() * (idx as f32 / total_chars as f32)
}

fn union_rect(a: PdfRect, b: PdfRect) -> PdfRect {
    let a = a.normalized();
    let b = b.normalized();
    PdfRect::new(
        a.left.min(b.left),
        a.bottom.min(b.bottom),
        a.right.max(b.right),
        a.top.max(b.top),
    )
}

fn segment_bounds(x: f32, y: f32, metrics: &MeasuredTextMetrics) -> PdfRect {
    let right = x + metrics.advance.max(metrics.ink_right);
    PdfRect::new(x, y + metrics.rel_bottom, right, y + metrics.rel_top).normalized()
}

fn style_changes_font_metrics(
    orig_font: Standard14Font,
    orig_size: f32,
    new_font: Standard14Font,
    new_size: f32,
) -> bool {
    orig_font != new_font || (orig_size - new_size).abs() > 0.05
}

fn finish_ocr_patch(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    page_index: usize,
    patch: crate::ocr::OcrPatch,
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) -> Result<EditResult, AppError> {
    if let Err(err) = reload_entry_from_lopdf(pdfium_slot, entry) {
        if let Some(doc) = entry.lopdf_doc.as_mut() {
            let _ = replace_page_content(doc, page_index, patch.before_content);
        }
        return Err(err);
    }
    entry.history.push_action(HistoryAction::Ocr(patch));
    invalidate_page_caches(doc_id, page_index, page_cache, thumb_cache);
    build_edit_result(entry, page_index)
}

#[allow(clippy::too_many_arguments)]
fn edit_entry_text_span(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    page_index: usize,
    span_id: TextSpanId,
    new_text: &str,
    style: Option<&TextStyleOverride>,
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) -> Result<EditResult, AppError> {
    let current_map = extract_text_from_entry(entry, page_index)?;
    let span = current_map
        .spans
        .into_iter()
        .find(|s| s.id == span_id)
        .ok_or_else(|| {
            AppError::InvalidInput(format!(
                "text span (object {}) not found on page {}",
                span_id.object_index,
                page_index + 1
            ))
        })?;

    // Check WinAnsi validity upfront so invalid characters fail before any mutation.
    encode_winansi(new_text)?;

    let total_chars = span.text.chars().count();
    let partial_range = match style.and_then(|s| Some((s.selection_start?, s.selection_end?))) {
        Some((start, end)) if start < end && end <= total_chars && new_text == span.text => {
            if start > 0 || end < total_chars {
                Some((start, end))
            } else {
                None
            }
        }
        _ => None,
    };

    // Case A: Re-editing (or splitting) a span/segment inside an existing `/VoidTextPatch`.
    if let Some(patch_id) = span.patch_id {
        let lopdf_doc = ensure_lopdf_doc(entry)?;
        if let Some((_, _, mut meta)) = parse_text_patch(lopdf_doc, page_index, patch_id)? {
            let seg_idx = meta
                .segments
                .iter()
                .position(|seg| seg.op_index.is_some() && seg.op_index == span.id.stream_op_index)
                .or_else(|| {
                    meta.segments
                        .iter()
                        .position(|seg| seg.text.trim() == span.text.trim())
                });
            if let Some(seg_idx) = seg_idx {
                let target_seg = meta.segments[seg_idx].clone();
                let (_, new_base_font) = resolve_fallback_standard_font(&span, style)?;
                let new_font = Standard14Font::from_pdf_name(new_base_font);
                let new_size = style
                    .and_then(|s| s.font_size)
                    .filter(|sz| sz.is_finite())
                    .unwrap_or(target_seg.font_size)
                    .clamp(4.0, 200.0);
                let new_fg = style.and_then(|s| s.color_rgb).unwrap_or(target_seg.fg_rgb);

                let pdfium = (*pdfium_slot)
                    .ok_or_else(|| AppError::Renderer("PDFium is not initialized".to_string()))?;
                let mut cover_union = meta.cover_rect;
                let mut new_segs: Vec<PatchSegment> = Vec::new();
                let shift_after: bool;
                let mut cursor_x = target_seg.x;

                if let Some((sel_start, sel_end)) = partial_range
                    && let Some((prefix, selection, suffix)) =
                        split_char_range(&span.text, sel_start, sel_end)
                {
                    let measured = measure_span_char_origins(entry, page_index, &span);
                    let metrics_changed = style_changes_font_metrics(
                        target_seg.font_family,
                        target_seg.font_size,
                        new_font,
                        new_size,
                    );
                    let prefix_x = target_seg.x;
                    let sel_x = if prefix.is_empty() {
                        prefix_x
                    } else {
                        char_x_at(&measured, span.bbox, total_chars, sel_start)
                    };
                    if !prefix.is_empty() && !prefix.trim().is_empty() {
                        let m = measure_standard14_metrics(
                            pdfium,
                            target_seg.font_family.pdf_name(),
                            target_seg.font_size,
                            prefix,
                        )?;
                        cover_union =
                            union_rect(cover_union, segment_bounds(prefix_x, target_seg.y, &m).expanded(TEXT_COVER_BLEED_PT));
                        new_segs.push(PatchSegment {
                            text: prefix.to_string(),
                            font_family: target_seg.font_family,
                            font_size: target_seg.font_size,
                            fg_rgb: target_seg.fg_rgb,
                            x: prefix_x,
                            y: target_seg.y,
                            op_index: None,
                        });
                    }
                    let sel_metrics = measure_standard14_metrics(
                        pdfium,
                        new_font.pdf_name(),
                        new_size,
                        selection,
                    )?;
                    if !selection.is_empty() && !selection.trim().is_empty() {
                        cover_union = union_rect(
                            cover_union,
                            segment_bounds(sel_x, target_seg.y, &sel_metrics)
                                .expanded(TEXT_COVER_BLEED_PT),
                        );
                        new_segs.push(PatchSegment {
                            text: selection.to_string(),
                            font_family: new_font,
                            font_size: new_size,
                            fg_rgb: new_fg,
                            x: sel_x,
                            y: target_seg.y,
                            op_index: None,
                        });
                    }
                    if !suffix.is_empty() {
                        let suffix_x = if metrics_changed {
                            let adv = if suffix.starts_with(char::is_whitespace) {
                                sel_metrics.advance
                            } else {
                                sel_metrics.advance.max(sel_metrics.ink_right)
                            };
                            sel_x + adv
                        } else {
                            char_x_at(&measured, span.bbox, total_chars, sel_end)
                        };
                        let m = measure_standard14_metrics(
                            pdfium,
                            target_seg.font_family.pdf_name(),
                            target_seg.font_size,
                            suffix,
                        )?;
                        if !suffix.trim().is_empty() {
                            cover_union = union_rect(
                                cover_union,
                                segment_bounds(suffix_x, target_seg.y, &m)
                                    .expanded(TEXT_COVER_BLEED_PT),
                            );
                            new_segs.push(PatchSegment {
                                text: suffix.to_string(),
                                font_family: target_seg.font_family,
                                font_size: target_seg.font_size,
                                fg_rgb: target_seg.fg_rgb,
                                x: suffix_x,
                                y: target_seg.y,
                                op_index: None,
                            });
                        }
                        cursor_x = suffix_x + m.advance.max(m.ink_right);
                        shift_after = metrics_changed;
                    } else {
                        cursor_x = sel_x + sel_metrics.advance.max(sel_metrics.ink_right);
                        shift_after = metrics_changed;
                    }
                } else {
                    let metrics_changed = target_seg.text != new_text
                        || style_changes_font_metrics(
                            target_seg.font_family,
                            target_seg.font_size,
                            new_font,
                            new_size,
                        );
                    if !new_text.is_empty() {
                        let m = measure_standard14_metrics(
                            pdfium,
                            new_font.pdf_name(),
                            new_size,
                            new_text,
                        )?;
                        cover_union = union_rect(
                            cover_union,
                            segment_bounds(target_seg.x, target_seg.y, &m)
                                .expanded(TEXT_COVER_BLEED_PT),
                        );
                        new_segs.push(PatchSegment {
                            text: new_text.to_string(),
                            font_family: new_font,
                            font_size: new_size,
                            fg_rgb: new_fg,
                            x: target_seg.x,
                            y: target_seg.y,
                            op_index: None,
                        });
                        cursor_x = target_seg.x + m.advance.max(m.ink_right);
                    }
                    shift_after = metrics_changed;
                }

                // Preserve following sibling segments untouched; only shift X if metrics/text changed.
                let tail_start = seg_idx + 1;
                let tail: Vec<PatchSegment> = meta.segments[tail_start..].to_vec();
                let mut rebuilt = Vec::with_capacity(seg_idx + new_segs.len() + tail.len());
                rebuilt.extend_from_slice(&meta.segments[..seg_idx]);
                rebuilt.extend(new_segs);
                for mut sib in tail {
                    if shift_after {
                        let m = measure_standard14_metrics(
                            pdfium,
                            sib.font_family.pdf_name(),
                            sib.font_size,
                            &sib.text,
                        )?;
                        sib.x = cursor_x;
                        cover_union = union_rect(
                            cover_union,
                            segment_bounds(sib.x, sib.y, &m).expanded(TEXT_COVER_BLEED_PT),
                        );
                        cursor_x += m.advance.max(m.ink_right);
                    }
                    rebuilt.push(sib);
                }

                meta.cover_rect = cover_union;
                meta.segments = rebuilt;
                let lopdf_doc = ensure_lopdf_doc(entry)?;
                let patch = replace_text_patch(lopdf_doc, page_index, patch_id, &meta)?;
                return finish_ocr_patch(
                    pdfium_slot,
                    doc_id,
                    entry,
                    page_index,
                    patch,
                    page_cache,
                    thumb_cache,
                );
            }
        }
    }

    // Case B: Partial-run split on an unpatched span (3-segment Cover & Replace).
    if let Some((sel_start, sel_end)) = partial_range
        && let Some((prefix, selection, suffix)) = split_char_range(&span.text, sel_start, sel_end)
    {
        let bg_rgb = render_page_bgra_for_ocr(&entry.doc, &entry.meta, page_index)
            .map(|raster| sample_page_bg_from_raster(&raster, span.bbox))
            .unwrap_or([1.0, 1.0, 1.0]);
        let (_, orig_base_font) = resolve_fallback_standard_font(&span, None)?;
        let orig_font = Standard14Font::from_pdf_name(orig_base_font);
        let orig_size = span.font.size_pt.clamp(4.0, 200.0);
        let orig_fg = span.color_rgb.unwrap_or([0.0, 0.0, 0.0]);

        let (_, new_base_font) = resolve_fallback_standard_font(&span, style)?;
        let new_font = Standard14Font::from_pdf_name(new_base_font);
        let new_size = style
            .and_then(|s| s.font_size)
            .filter(|sz| sz.is_finite())
            .unwrap_or(orig_size)
            .clamp(4.0, 200.0);
        let new_fg = style.and_then(|s| s.color_rgb).unwrap_or(orig_fg);
        let metrics_changed = style_changes_font_metrics(orig_font, orig_size, new_font, new_size);

        let measured = measure_span_char_origins(entry, page_index, &span);
        let pdfium = (*pdfium_slot)
            .ok_or_else(|| AppError::Renderer("PDFium is not initialized".to_string()))?;

        let mut cover_rect = span.bbox.expanded(TEXT_COVER_BLEED_PT);
        let mut segments = Vec::with_capacity(3);
        let baseline_y = measured.baseline_y;

        if !prefix.is_empty() && !prefix.trim().is_empty() {
            let m = measure_standard14_metrics(pdfium, orig_font.pdf_name(), orig_size, prefix)?;
            cover_rect = union_rect(
                cover_rect,
                segment_bounds(measured.origin_x, baseline_y, &m).expanded(TEXT_COVER_BLEED_PT),
            );
            segments.push(PatchSegment {
                text: prefix.to_string(),
                font_family: orig_font,
                font_size: orig_size,
                fg_rgb: orig_fg,
                x: measured.origin_x,
                y: baseline_y,
                op_index: None,
            });
        }

        let sel_x = if prefix.is_empty() {
            measured.origin_x
        } else {
            char_x_at(&measured, span.bbox, total_chars, sel_start)
        };
        let sel_metrics = measure_standard14_metrics(pdfium, new_font.pdf_name(), new_size, selection)?;
        if !selection.is_empty() && !selection.trim().is_empty() {
            cover_rect = union_rect(
                cover_rect,
                segment_bounds(sel_x, baseline_y, &sel_metrics).expanded(TEXT_COVER_BLEED_PT),
            );
            segments.push(PatchSegment {
                text: selection.to_string(),
                font_family: new_font,
                font_size: new_size,
                fg_rgb: new_fg,
                x: sel_x,
                y: baseline_y,
                op_index: None,
            });
        }

        if !suffix.is_empty() && !suffix.trim().is_empty() {
            let suffix_x = if metrics_changed {
                let adv = if suffix.starts_with(char::is_whitespace) {
                    sel_metrics.advance
                } else {
                    sel_metrics.advance.max(sel_metrics.ink_right)
                };
                sel_x + adv
            } else {
                char_x_at(&measured, span.bbox, total_chars, sel_end)
            };
            let m = measure_standard14_metrics(pdfium, orig_font.pdf_name(), orig_size, suffix)?;
            cover_rect = union_rect(
                cover_rect,
                segment_bounds(suffix_x, baseline_y, &m).expanded(TEXT_COVER_BLEED_PT),
            );
            segments.push(PatchSegment {
                text: suffix.to_string(),
                font_family: orig_font,
                font_size: orig_size,
                fg_rgb: orig_fg,
                x: suffix_x,
                y: baseline_y,
                op_index: None,
            });
        }

        let mut candidate_ops = Vec::new();
        if span.id.stream_obj_id.is_none() && !span.is_ocr {
            if let Some(op) = span.id.stream_op_index {
                candidate_ops.push(op);
            }
            candidate_ops.extend_from_slice(&span.extra_stream_ops);
        }
        let lopdf_doc = ensure_lopdf_doc(entry)?;
        let blank_ops = find_safe_blank_ops(lopdf_doc, page_index, &candidate_ops, &span.text);
        let patch = cover_and_replace_text_segments(
            lopdf_doc,
            page_index,
            cover_rect,
            bg_rgb,
            (measured.origin_x, baseline_y),
            &segments,
            &blank_ops,
        )?;
        return finish_ocr_patch(
            pdfium_slot,
            doc_id,
            entry,
            page_index,
            patch,
            page_cache,
            thumb_cache,
        );
    }

    // Case C: Full-span edit on an unpatched span (direct edit when safe, else Cover & Replace).
    let direct = if span.id.stream_op_index.is_some()
        && !span.is_merged_line
        && !matches!(span.editability, Editability::Unsupported { .. })
    {
        let lopdf_doc = ensure_lopdf_doc(entry)?;
        apply_text_edit_styled(lopdf_doc, page_index, &span, new_text, style)
    } else {
        Err(AppError::InvalidInput(
            "text span requires Cover & Replace fallback".to_string(),
        ))
    };

    let patch = match direct {
        Ok(patch) => {
            if let Err(err) = reload_entry_from_lopdf(pdfium_slot, entry) {
                if let Some(doc) = entry.lopdf_doc.as_mut() {
                    let _ = replace_stream_content(
                        doc,
                        page_index,
                        patch.stream_obj_id,
                        patch.before_content,
                    );
                }
                return Err(err);
            }
            entry.history.push(patch);
            invalidate_page_caches(doc_id, page_index, page_cache, thumb_cache);
            return build_edit_result(entry, page_index);
        }
        Err(primary_err) => {
            // Unmapped / Unsupported / subsetted spans cannot be edited in place:
            // fall back to Cover & Replace, but keep validation errors intact.
            if matches!(primary_err, AppError::InvalidInput(ref msg)
                if msg.contains("not supported by WinAnsi") || msg.contains("unsupported font family"))
            {
                return Err(primary_err);
            }
            let bg_rgb = render_page_bgra_for_ocr(&entry.doc, &entry.meta, page_index)
                .map(|raster| sample_page_bg_from_raster(&raster, span.bbox))
                .unwrap_or([1.0, 1.0, 1.0]);
            let (_, base_font) = resolve_fallback_standard_font(&span, style)?;
            let font_size = style
                .and_then(|s| s.font_size)
                .filter(|size| size.is_finite())
                .unwrap_or(span.font.size_pt)
                .clamp(4.0, 200.0);
            let fg_rgb = style
                .and_then(|s| s.color_rgb)
                .or(span.color_rgb)
                .unwrap_or([0.0, 0.0, 0.0]);
            let measured = measure_span_char_origins(entry, page_index, &span);
            let font_family = Standard14Font::from_pdf_name(base_font);
            let mut cover_rect = span.bbox.expanded(TEXT_COVER_BLEED_PT);
            let segments = if new_text.is_empty() {
                Vec::new()
            } else {
                if let Some(pdfium) = *pdfium_slot
                    && let Ok(m) =
                        measure_standard14_metrics(pdfium, font_family.pdf_name(), font_size, new_text)
                {
                    cover_rect = union_rect(
                        cover_rect,
                        segment_bounds(measured.origin_x, measured.baseline_y, &m)
                            .expanded(TEXT_COVER_BLEED_PT),
                    );
                }
                vec![PatchSegment {
                    text: new_text.to_string(),
                    font_family,
                    font_size,
                    fg_rgb,
                    x: measured.origin_x,
                    y: measured.baseline_y,
                    op_index: None,
                }]
            };
            let mut candidate_ops = Vec::new();
            if span.id.stream_obj_id.is_none() && !span.is_ocr {
                if let Some(op) = span.id.stream_op_index {
                    candidate_ops.push(op);
                }
                candidate_ops.extend_from_slice(&span.extra_stream_ops);
            }
            let lopdf_doc = ensure_lopdf_doc(entry)?;
            let blank_ops = find_safe_blank_ops(lopdf_doc, page_index, &candidate_ops, &span.text);
            cover_and_replace_text_segments(
                lopdf_doc,
                page_index,
                cover_rect,
                bg_rgb,
                (measured.origin_x, measured.baseline_y),
                &segments,
                &blank_ops,
            )?
        }
    };

    finish_ocr_patch(
        pdfium_slot,
        doc_id,
        entry,
        page_index,
        patch,
        page_cache,
        thumb_cache,
    )
}

fn ocr_status_from_entry(
    entry: &mut OpenEntry,
    page_index: usize,
) -> Result<OcrPageStatus, AppError> {
    let lopdf_doc = ensure_lopdf_doc(entry)?;
    detect_scanned_page(lopdf_doc, page_index)
}

#[allow(clippy::too_many_arguments)]
fn apply_entry_ocr_layer(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    page_index: usize,
    words: &[OcrWord],
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) -> Result<OcrApplyResult, AppError> {
    let lopdf_doc = ensure_lopdf_doc(entry)?;
    let (layer, patch) = inject_ocr_text_layer_with_patch(lopdf_doc, page_index, words)?;
    if layer.words_added == 0 {
        let edit = build_edit_result(entry, page_index)?;
        return Ok(OcrApplyResult { layer, edit });
    }

    if let Err(err) = reload_entry_from_lopdf(pdfium_slot, entry) {
        if let Some(doc) = entry.lopdf_doc.as_mut() {
            let _ = replace_page_content(doc, page_index, patch.before_content.clone());
        }
        return Err(err);
    }

    entry.history.push_action(HistoryAction::Ocr(patch));
    invalidate_page_caches(doc_id, page_index, page_cache, thumb_cache);
    let edit = build_edit_result(entry, page_index)?;
    Ok(OcrApplyResult { layer, edit })
}

#[allow(clippy::too_many_arguments)]
fn cover_and_replace_entry_ocr_word(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    page_index: usize,
    target_rect: PdfRect,
    original_text: &str,
    new_text: &str,
    style: &OcrCoverStyle,
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) -> Result<EditResult, AppError> {
    let lopdf_doc = ensure_lopdf_doc(entry)?;
    let patch = cover_replace_ocr_word(
        lopdf_doc,
        page_index,
        target_rect,
        original_text,
        new_text,
        style,
    )?;

    if let Err(err) = reload_entry_from_lopdf(pdfium_slot, entry) {
        if let Some(doc) = entry.lopdf_doc.as_mut() {
            let _ = replace_page_content(doc, page_index, patch.before_content.clone());
        }
        return Err(err);
    }

    entry.history.push_action(HistoryAction::Ocr(patch));
    invalidate_page_caches(doc_id, page_index, page_cache, thumb_cache);
    build_edit_result(entry, page_index)
}

#[allow(clippy::too_many_arguments)]
fn add_entry_annotation(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    page_index: usize,
    kind: AnnotationKind,
    rects: Vec<PdfRect>,
    color_rgb: [f32; 3],
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) -> Result<AnnotationResult, AppError> {
    let lopdf_doc = ensure_lopdf_doc(entry)?;
    let (patch, annot_id) = add_markup_annotation(lopdf_doc, page_index, kind, rects, color_rgb)?;

    if let Err(err) = reload_entry_from_lopdf(pdfium_slot, entry) {
        if let Some(doc) = entry.lopdf_doc.as_mut() {
            let _ = apply_annotation_patch(doc, page_index, patch.before_annots);
        }
        return Err(err);
    }

    entry.history.push_action(HistoryAction::Annots(patch));
    invalidate_page_caches(doc_id, page_index, page_cache, thumb_cache);
    let edit = build_edit_result(entry, page_index)?;
    Ok(AnnotationResult { edit, annot_id })
}

#[allow(clippy::too_many_arguments)]
fn remove_entry_annotation(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    page_index: usize,
    annot_id: (u32, u16),
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) -> Result<EditResult, AppError> {
    let lopdf_doc = ensure_lopdf_doc(entry)?;
    let patch = remove_page_annotation(lopdf_doc, page_index, annot_id)?;

    if let Err(err) = reload_entry_from_lopdf(pdfium_slot, entry) {
        if let Some(doc) = entry.lopdf_doc.as_mut() {
            let _ = apply_annotation_patch(doc, page_index, patch.before_annots);
        }
        return Err(err);
    }

    entry.history.push_action(HistoryAction::Annots(patch));
    invalidate_page_caches(doc_id, page_index, page_cache, thumb_cache);
    build_edit_result(entry, page_index)
}

#[allow(clippy::too_many_arguments)]
fn add_entry_text_box(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    page_index: usize,
    x: f32,
    y: f32,
    text: &str,
    font_family: &str,
    font_size: f32,
    color_rgb: [f32; 3],
    bold: bool,
    italic: bool,
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) -> Result<EditResult, AppError> {
    let lopdf_doc = ensure_lopdf_doc(entry)?;
    let patch = add_page_text_box(
        lopdf_doc,
        page_index,
        x,
        y,
        text,
        font_family,
        font_size,
        color_rgb,
        bold,
        italic,
    )?;

    if let Err(err) = reload_entry_from_lopdf(pdfium_slot, entry) {
        if let Some(doc) = entry.lopdf_doc.as_mut() {
            let _ = replace_stream_content(doc, page_index, None, patch.before_content);
        }
        return Err(err);
    }

    entry.history.push(patch);
    invalidate_page_caches(doc_id, page_index, page_cache, thumb_cache);
    build_edit_result(entry, page_index)
}

fn rotate_entry_page(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    page_index: usize,
    degrees: i32,
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) -> Result<DocumentMeta, AppError> {
    if !matches!(degrees, 90 | 180 | 270) {
        return Err(AppError::InvalidInput(format!(
            "rotation must be 90, 180, or 270 degrees (got {degrees})"
        )));
    }
    let page_number = u32::try_from(page_index + 1)
        .map_err(|_| AppError::InvalidInput("page index overflow".to_string()))?;
    let lopdf_doc = ensure_lopdf_doc(entry)?;
    let page_id = lopdf_doc
        .get_pages()
        .get(&page_number)
        .copied()
        .ok_or_else(|| {
            AppError::InvalidInput(format!("page {} is out of range", page_index + 1))
        })?;

    let prev_rotate = lopdf_doc
        .get_dictionary(page_id)?
        .get(b"Rotate")
        .ok()
        .cloned();
    let current_deg = prev_rotate
        .as_ref()
        .and_then(|o| o.as_i64().ok())
        .unwrap_or(0);
    let next_deg = (current_deg + i64::from(degrees)).rem_euclid(360);
    lopdf_doc
        .get_dictionary_mut(page_id)?
        .set("Rotate", lopdf::Object::Integer(next_deg));

    if let Err(err) = reload_entry_from_lopdf(pdfium_slot, entry) {
        if let Some(doc) = entry.lopdf_doc.as_mut()
            && let Ok(dict) = doc.get_dictionary_mut(page_id)
        {
            match prev_rotate {
                Some(v) => dict.set("Rotate", v),
                None => {
                    dict.remove(b"Rotate");
                }
            }
        }
        return Err(err);
    }

    entry.history.mark_structural_change();
    // Surgically evict only the rotated page so unaffected page/thumbnail bitmaps stay warm.
    invalidate_page_caches(doc_id, page_index, page_cache, thumb_cache);
    Ok(entry.meta.clone())
}

fn delete_entry_pages(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    page_indices: &[usize],
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) -> Result<DocumentMeta, AppError> {
    let one_based: Vec<usize> = page_indices.iter().map(|i| i + 1).collect();
    let prev_bytes = serialize_lopdf_doc(entry)?;
    let next_bytes = remove(&prev_bytes, &one_based)?;
    replace_entry_from_bytes(
        pdfium_slot,
        doc_id,
        entry,
        next_bytes,
        page_cache,
        thumb_cache,
    )
}

fn reorder_entry_pages(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    new_order: &[usize],
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) -> Result<DocumentMeta, AppError> {
    let one_based: Vec<usize> = new_order.iter().map(|i| i + 1).collect();
    let prev_bytes = serialize_lopdf_doc(entry)?;
    let next_bytes = reorder(&prev_bytes, &one_based)?;
    replace_entry_from_bytes(
        pdfium_slot,
        doc_id,
        entry,
        next_bytes,
        page_cache,
        thumb_cache,
    )
}

fn replace_entry_from_bytes(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    next_bytes: Vec<u8>,
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) -> Result<DocumentMeta, AppError> {
    let next_lopdf = lopdf::Document::load_mem(&next_bytes)?;
    let (new_doc, new_meta, _) = load_document(pdfium_slot, next_bytes)?;
    entry.lopdf_doc = Some(next_lopdf);
    entry.doc = new_doc;
    entry.meta = new_meta;
    entry.history.mark_structural_change();
    invalidate_doc_caches(doc_id, page_cache, thumb_cache);
    Ok(entry.meta.clone())
}

fn split_entry_document(
    entry: &mut OpenEntry,
    range_spec: &str,
    output_path: &Path,
) -> Result<PathBuf, AppError> {
    let total = entry.meta.pages.len();
    let pages = parse_page_ranges(range_spec, total)?;
    let source_bytes = serialize_lopdf_doc(entry)?;
    let parts = split(&source_bytes, &SplitMode::Ranges(vec![pages]))?;
    let out_bytes = parts
        .into_iter()
        .next()
        .ok_or_else(|| AppError::InvalidRange("no pages selected for split".to_string()))?;
    write_file_atomically(output_path, &out_bytes)?;
    Ok(output_path.to_path_buf())
}

fn merge_path_documents(input_paths: &[PathBuf], output_path: &Path) -> Result<PathBuf, AppError> {
    if input_paths.len() < 2 {
        return Err(AppError::InvalidInput(
            "select at least two PDF files to merge".to_string(),
        ));
    }
    let mut buffers = Vec::with_capacity(input_paths.len());
    for path in input_paths {
        buffers.push(std::fs::read(path)?);
    }
    let sources: Vec<MergeSource<'_>> = buffers
        .iter()
        .map(|buf| MergeSource {
            bytes: buf.as_slice(),
            pages: None,
        })
        .collect();
    let merged = merge(&sources)?;
    write_file_atomically(output_path, &merged)?;
    Ok(output_path.to_path_buf())
}

fn extract_outline(doc: &PdfDocument<'_>) -> Vec<OutlineItem> {
    fn walk_siblings(node: Option<PdfBookmark<'_>>, depth: usize) -> Vec<OutlineItem> {
        if depth > 32 {
            return Vec::new();
        }
        let mut items = Vec::new();
        let mut current = node;
        while let Some(bookmark) = current {
            let title = bookmark.title().unwrap_or_default();
            let page_index = bookmark
                .destination()
                .and_then(|d| d.page_index().ok())
                .or_else(|| {
                    bookmark.action().and_then(|a| {
                        a.as_local_destination_action()
                            .and_then(|l| l.destination().ok())
                            .and_then(|d| d.page_index().ok())
                    })
                })
                .map(|i| i as usize);
            let children = walk_siblings(bookmark.first_child(), depth + 1);
            items.push(OutlineItem {
                title,
                page_index,
                children,
            });
            current = bookmark.next_sibling();
        }
        items
    }
    walk_siblings(doc.bookmarks().root(), 0)
}

fn export_entry_page_png(
    entry: &OpenEntry,
    page_index: usize,
    scale: f32,
    output_path: &Path,
) -> Result<PathBuf, AppError> {
    let page = entry.meta.pages.get(page_index).ok_or_else(|| {
        AppError::InvalidInput(format!("page {} is out of range", page_index + 1))
    })?;
    let safe_scale = if scale.is_finite() {
        scale.clamp(0.5, 6.0)
    } else {
        2.0
    };
    let width_px = target_width_from_scale_percent(
        page.geometry.display_width(),
        (safe_scale * 100.0).round() as u32,
    );
    let image = render_page(&entry.doc, page_index, width_px)?;
    let png_bytes = encode_png(&image)?;
    write_file_atomically(output_path, &png_bytes)?;
    Ok(output_path.to_path_buf())
}

fn invalidate_doc_caches(
    doc_id: DocId,
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) {
    if let Ok(mut cache) = page_cache.lock() {
        cache.remove_doc(doc_id);
    }
    if let Ok(mut cache) = thumb_cache.lock() {
        cache.remove_doc(doc_id);
    }
}

fn apply_history_step(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    is_undo: bool,
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) -> Result<EditResult, AppError> {
    let action = if is_undo {
        entry.history.pop_undo_action()
    } else {
        entry.history.pop_redo_action()
    }
    .ok_or_else(|| {
        let name = if is_undo { "undo" } else { "redo" };
        AppError::InvalidInput(format!("nothing to {name}"))
    })?;

    let page_index = action.page_index();
    let result = match &action {
        HistoryAction::Stream(patch) => {
            let target_bytes = if is_undo {
                patch.before_content.clone()
            } else {
                patch.after_content.clone()
            };
            ensure_lopdf_doc(entry)
                .and_then(|doc| {
                    replace_stream_content(doc, page_index, patch.stream_obj_id, target_bytes)
                })
                .and_then(|()| reload_entry_from_lopdf(pdfium_slot, entry))
        }
        HistoryAction::Annots(patch) => {
            let target_annots = if is_undo {
                patch.before_annots.clone()
            } else {
                patch.after_annots.clone()
            };
            ensure_lopdf_doc(entry)
                .and_then(|doc| apply_annotation_patch(doc, page_index, target_annots))
                .and_then(|()| reload_entry_from_lopdf(pdfium_slot, entry))
        }
        HistoryAction::Ocr(patch) => {
            let target_content = if is_undo {
                patch.before_content.clone()
            } else {
                patch.after_content.clone()
            };
            ensure_lopdf_doc(entry)
                .and_then(|doc| replace_page_content(doc, page_index, target_content))
                .and_then(|()| reload_entry_from_lopdf(pdfium_slot, entry))
        }
    };

    if let Err(err) = result {
        if let Some(doc) = entry.lopdf_doc.as_mut() {
            match action {
                HistoryAction::Stream(patch) => {
                    let rollback = if is_undo {
                        patch.after_content
                    } else {
                        patch.before_content
                    };
                    let _ = replace_stream_content(doc, page_index, patch.stream_obj_id, rollback);
                }
                HistoryAction::Annots(patch) => {
                    let rollback = if is_undo {
                        patch.after_annots
                    } else {
                        patch.before_annots
                    };
                    let _ = apply_annotation_patch(doc, page_index, rollback);
                }
                HistoryAction::Ocr(patch) => {
                    let rollback = if is_undo {
                        patch.after_content
                    } else {
                        patch.before_content
                    };
                    let _ = replace_page_content(doc, page_index, rollback);
                }
            }
        }
        if is_undo {
            let _ = entry.history.pop_redo_action();
        } else {
            let _ = entry.history.pop_undo_action();
        }
        return Err(err);
    }

    invalidate_page_caches(doc_id, page_index, page_cache, thumb_cache);
    build_edit_result(entry, page_index)
}

fn reload_entry_from_lopdf(
    pdfium_slot: &mut Option<&'static Pdfium>,
    entry: &mut OpenEntry,
) -> Result<(), AppError> {
    let bytes = serialize_lopdf_doc(entry)?;
    // `load_document` transfers ownership of `bytes` into `PdfDocument::set_source_byte_buffer`.
    let (new_doc, new_meta, _) = load_document(pdfium_slot, bytes)?;
    entry.doc = new_doc;
    entry.meta = new_meta;
    Ok(())
}

fn serialize_lopdf_doc(entry: &mut OpenEntry) -> Result<Vec<u8>, AppError> {
    let lopdf_doc = ensure_lopdf_doc(entry)?;
    let mut bytes = Vec::new();
    lopdf_doc.save_to(&mut bytes)?;
    Ok(bytes)
}

fn invalidate_page_caches(
    doc_id: DocId,
    page_index: usize,
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) {
    if let Ok(mut cache) = page_cache.lock() {
        cache.remove_page(doc_id, page_index);
    }
    if let Ok(mut cache) = thumb_cache.lock() {
        cache.remove_page(doc_id, page_index);
    }
}

fn build_edit_result(entry: &mut OpenEntry, page_index: usize) -> Result<EditResult, AppError> {
    let page_text = extract_text_from_entry(entry, page_index)?;
    Ok(EditResult {
        page_index,
        page_text,
        is_dirty: entry.history.is_dirty(),
        can_undo: entry.history.can_undo(),
        can_redo: entry.history.can_redo(),
    })
}

fn save_entry_document(
    entry: &mut OpenEntry,
    target_path: Option<PathBuf>,
) -> Result<PathBuf, AppError> {
    let destination = target_path
        .or_else(|| entry.path.clone())
        .ok_or_else(|| AppError::InvalidInput("document has no save path".to_string()))?;
    let bytes = serialize_lopdf_doc(entry)?;
    write_file_atomically(&destination, &bytes)?;
    entry.path = Some(destination.clone());
    entry.history.mark_saved();
    Ok(destination)
}

fn write_file_atomically(destination: &Path, bytes: &[u8]) -> Result<(), AppError> {
    let parent = destination
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = destination
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("document.pdf");

    let (tmp_path, mut tmp_file) = create_unique_sibling_file(parent, file_name, "tmp")?;
    if let Err(err) = tmp_file.write_all(bytes).and_then(|()| tmp_file.sync_all()) {
        drop(tmp_file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err.into());
    }
    drop(tmp_file);

    let replace_result = replace_destination(&tmp_path, destination, parent, file_name);
    if replace_result.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    replace_result
}

fn create_unique_sibling_file(
    parent: &Path,
    file_name: &str,
    tag: &str,
) -> Result<(PathBuf, std::fs::File), AppError> {
    let pid = std::process::id();
    for _ in 0..16 {
        let seq = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".{file_name}.{pid}.{seq}.{tag}"));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => return Ok((candidate, file)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err.into()),
        }
    }
    Err(AppError::Io(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "failed to create unique temporary file",
    )))
}

fn replace_destination(
    tmp_path: &Path,
    destination: &Path,
    parent: &Path,
    file_name: &str,
) -> Result<(), AppError> {
    #[cfg(windows)]
    {
        if !destination.exists() {
            return std::fs::rename(tmp_path, destination).map_err(AppError::from);
        }
        // `std::fs::rename` fails on Windows when the destination already exists.
        // Move the existing file aside so any failure restores the original file intact.
        let pid = std::process::id();
        let seq = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
        let backup_path = parent.join(format!(".{file_name}.{pid}.{seq}.bak"));
        std::fs::rename(destination, &backup_path)?;
        match std::fs::rename(tmp_path, destination) {
            Ok(()) => {
                let _ = std::fs::remove_file(&backup_path);
                Ok(())
            }
            Err(err) => {
                let _ = std::fs::rename(&backup_path, destination);
                Err(err.into())
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (parent, file_name);
        std::fs::rename(tmp_path, destination).map_err(AppError::from)
    }
}

fn ensure_pdfium(slot: &mut Option<&'static Pdfium>) -> Result<&'static Pdfium, AppError> {
    if let Some(pdfium) = *slot {
        return Ok(pdfium);
    }
    // pdfium-render binds once per process; share the leaked instance across workers.
    static PDFIUM: OnceLock<&'static Pdfium> = OnceLock::new();
    static INIT_LOCK: Mutex<()> = Mutex::new(());
    if let Some(pdfium) = PDFIUM.get() {
        *slot = Some(pdfium);
        return Ok(pdfium);
    }
    let _guard = INIT_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(pdfium) = PDFIUM.get() {
        *slot = Some(pdfium);
        return Ok(pdfium);
    }
    let library = crate::pdfium::locate_library()?;
    let bindings = Pdfium::bind_to_library(&library)?;
    // PDFium lives for the whole process; the worker may retry binding after an earlier failure.
    let pdfium: &'static Pdfium = Box::leak(Box::new(Pdfium::new(bindings)));
    let _ = PDFIUM.set(pdfium);
    *slot = Some(pdfium);
    Ok(pdfium)
}

fn load_document(
    pdfium_slot: &mut Option<&'static Pdfium>,
    bytes: Vec<u8>,
) -> Result<(PdfDocument<'static>, DocumentMeta, Vec<u8>), AppError> {
    let pdfium = ensure_pdfium(pdfium_slot)?;
    let source_bytes = bytes.clone();
    let document = pdfium.load_pdf_from_byte_vec(bytes, None)?;
    let page_count = usize::try_from(document.pages().len())
        .map_err(|_| AppError::Pdf("invalid page count".to_string()))?;
    if page_count == 0 {
        return Err(AppError::Pdf("document has no pages".to_string()));
    }

    let mut pages = Vec::with_capacity(page_count);
    for index in 0..page_count {
        let page = document.pages().get(index as PdfPageIndex)?;
        let geometry = read_page_geometry(&page, index)?;
        pages.push(PageMeta { geometry });
    }

    Ok((document, DocumentMeta { pages }, source_bytes))
}

fn read_page_geometry(page: &PdfPage<'_>, index: usize) -> Result<PageGeometry, AppError> {
    let rotation = match page.rotation()? {
        PdfPageRenderRotation::None => Rotation::None,
        PdfPageRenderRotation::Degrees90 => Rotation::Degrees90,
        PdfPageRenderRotation::Degrees180 => Rotation::Degrees180,
        PdfPageRenderRotation::Degrees270 => Rotation::Degrees270,
    };

    // PDFium's GetCropBox/GetMediaBox only read the page dictionary, so boxes inherited from
    // the page tree make them fail even though the page renders fine. Fall back to the page's
    // resolved display size, which accounts for inherited boxes and rotation.
    let bounds = page
        .boundaries()
        .crop()
        .or_else(|_| page.boundaries().media())
        .ok()
        .map(|boundary| boundary.bounds);
    let geometry = match bounds {
        Some(bounds) => PageGeometry::new(
            bounds.left().value,
            bounds.bottom().value,
            bounds.width().value,
            bounds.height().value,
            rotation,
        ),
        None => {
            // shortcut: inherited box origin is assumed (0,0); resolve the page tree if
            // offset inherited crop boxes need exact PDF-point mapping.
            let display_width = page.width().value;
            let display_height = page.height().value;
            let (crop_width, crop_height) = if rotation.swaps_axes() {
                (display_height, display_width)
            } else {
                (display_width, display_height)
            };
            PageGeometry::new(0.0, 0.0, crop_width, crop_height, rotation)
        }
    };
    geometry.ok_or_else(|| AppError::Pdfium(format!("page {} has invalid dimensions", index + 1)))
}

fn render_page(
    document: &PdfDocument<'static>,
    page_index: usize,
    target_width_px: u32,
) -> Result<RenderedImage, AppError> {
    let page_count = usize::try_from(document.pages().len())
        .map_err(|_| AppError::Pdf("invalid page count".to_string()))?;
    if page_index >= page_count {
        return Err(AppError::InvalidInput(format!(
            "page {} is out of range",
            page_index + 1
        )));
    }

    let page = document.pages().get(page_index as PdfPageIndex)?;
    let target_width = target_width_px.clamp(1, MAX_RENDER_WIDTH_PX) as i32;
    let config = PdfRenderConfig::new()
        .set_target_width(target_width)
        .set_clear_color(PdfColor::WHITE)
        .set_text_smoothing(true)
        .set_image_smoothing(true)
        .use_lcd_text_rendering(true);
    let bitmap = page.render_with_config(&config)?;

    let width = u32::try_from(bitmap.width())
        .map_err(|_| AppError::Pdfium("PDFium returned an invalid bitmap width".to_string()))?;
    let height = u32::try_from(bitmap.height())
        .map_err(|_| AppError::Pdfium("PDFium returned an invalid bitmap height".to_string()))?;
    if width == 0 || height == 0 {
        return Err(AppError::Pdfium(
            "PDFium rendered an empty page".to_string(),
        ));
    }

    let rgba = bitmap.as_rgba_bytes();
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| AppError::Pdfium("rendered bitmap is too large".to_string()))?;
    if rgba.len() != expected {
        return Err(AppError::Pdfium(format!(
            "rendered RGBA buffer has {} bytes, expected {expected}",
            rgba.len()
        )));
    }

    Ok(RenderedImage {
        width,
        height,
        rgba,
    })
}

/// Rasterizes a page to uncached BGRA for on-demand OCR (never touches display caches).
fn render_page_bgra_for_ocr(
    document: &PdfDocument<'static>,
    meta: &DocumentMeta,
    page_index: usize,
) -> Result<OcrPageRaster, AppError> {
    let geometry = meta
        .pages
        .get(page_index)
        .map(|page| page.geometry)
        .ok_or_else(|| {
            AppError::InvalidInput(format!("page {} is out of range", page_index + 1))
        })?;
    let target_width = ((geometry.display_width() / 72.0 * OCR_RENDER_DPI).round() as u32)
        .clamp(1, MAX_RENDER_WIDTH_PX);
    let rendered = render_page(document, page_index, target_width)?;
    let width = rendered.width;
    let height = rendered.height;
    let mut bgra = rendered.rgba;
    for px in bgra.as_chunks_mut::<4>().0 {
        px.swap(0, 2);
    }
    Ok(OcrPageRaster {
        width,
        height,
        bgra,
        geometry,
    })
}

fn sample_page_bg_from_raster(raster: &OcrPageRaster, rect: PdfRect) -> [f32; 3] {
    let rect = rect.normalized();
    let corners = [
        (rect.left, rect.bottom),
        (rect.right, rect.bottom),
        (rect.left, rect.top),
        (rect.right, rect.top),
    ];
    let mut min_u = f32::INFINITY;
    let mut min_v = f32::INFINITY;
    let mut max_u = f32::NEG_INFINITY;
    let mut max_v = f32::NEG_INFINITY;
    for (x, y) in corners {
        let (u, v) = raster.geometry.pdf_to_display_normalized(x, y);
        min_u = min_u.min(u);
        min_v = min_v.min(v);
        max_u = max_u.max(u);
        max_v = max_v.max(v);
    }
    let width = raster.width as f32;
    let height = raster.height as f32;
    sample_background_rgb(
        &raster.bgra,
        raster.width,
        raster.height,
        min_u * width,
        min_v * height,
        (max_u - min_u) * width,
        (max_v - min_v) * height,
    )
}

fn encode_png(image: &RenderedImage) -> Result<Vec<u8>, AppError> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, image.width, image.height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|err| AppError::Renderer(format!("PNG header error: {err}")))?;
        writer
            .write_image_data(&image.rgba)
            .map_err(|err| AppError::Renderer(format!("PNG encode error: {err}")))?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pdfium::locate_library;
    use lopdf::dictionary;

    fn blank_pdf() -> Result<Vec<u8>, Box<dyn std::error::Error>> {
        let mut doc = lopdf::Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 200.into(), 300.into()],
        });
        doc.objects.insert(
            pages_id,
            lopdf::Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => vec![lopdf::Object::Reference(page_id)],
                "Count" => 1,
            }),
        );
        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        doc.trailer.set("Root", catalog_id);
        let mut bytes = Vec::new();
        doc.save_to(&mut bytes)?;
        Ok(bytes)
    }

    #[test]
    fn urgent_commands_are_dequeued_before_background_commands() {
        let (bg_tx, bg_rx) = unbounded();
        let (urgent_tx, urgent_rx) = unbounded();
        let (bg_reply, _bg_rx) = bounded(1);
        let (urgent_reply, _urgent_rx) = bounded(1);
        bg_tx
            .send(WorkerCommand::GetDocumentInfo {
                doc_id: 1,
                reply: bg_reply,
            })
            .unwrap();
        urgent_tx
            .send(WorkerCommand::GetDocumentInfo {
                doc_id: 2,
                reply: urgent_reply,
            })
            .unwrap();

        match next_command(&urgent_rx, &bg_rx) {
            Some(WorkerCommand::GetDocumentInfo { doc_id, .. }) => assert_eq!(doc_id, 2),
            _ => panic!("expected urgent command first"),
        }
        match next_command(&urgent_rx, &bg_rx) {
            Some(WorkerCommand::GetDocumentInfo { doc_id, .. }) => assert_eq!(doc_id, 1),
            _ => panic!("expected background command second"),
        }
    }

    #[test]
    fn worker_recovers_after_command_panic_and_keeps_rendering()
    -> Result<(), Box<dyn std::error::Error>> {
        if locate_library().is_err() {
            if std::env::var_os("PDFIUM_REQUIRE").is_some() {
                return Err("PDFium is required but unavailable".into());
            }
            return Ok(());
        }

        let worker = RenderWorker::spawn()?;
        worker.open_document_bytes(1, blank_pdf()?)?;
        worker.panic_for_test()?;
        assert!(matches!(
            worker.render_page_png(1, 99, 100),
            Err(AppError::InvalidInput(_))
        ));
        let rendered = worker.render_page_rgba(1, 0, 90)?;
        assert_eq!(rendered.width, 90);
        assert_eq!(rendered.height, 135);
        worker.shutdown();
        Ok(())
    }

    #[test]
    fn rotate_page_invalidates_only_target_page_cache() -> Result<(), Box<dyn std::error::Error>> {
        if locate_library().is_err() {
            if std::env::var_os("PDFIUM_REQUIRE").is_some() {
                return Err("PDFium is required but unavailable".into());
            }
            return Ok(());
        }
        let mut doc = lopdf::Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let page1 = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 200.into(), 300.into()],
        });
        let page2 = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 200.into(), 300.into()],
        });
        doc.objects.insert(
            pages_id,
            lopdf::Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => vec![lopdf::Object::Reference(page1), lopdf::Object::Reference(page2)],
                "Count" => 2,
            }),
        );
        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        doc.trailer.set("Root", catalog_id);
        let mut bytes = Vec::new();
        doc.save_to(&mut bytes)?;

        let worker = RenderWorker::spawn()?;
        worker.open_document_bytes(1, bytes)?;
        worker.render_page_png_with_width(1, 0, 100, Some(600))?;
        worker.render_page_png_with_width(1, 1, 100, Some(600))?;
        assert!(worker.is_page_cached(1, 0, 600));
        assert!(worker.is_page_cached(1, 1, 600));

        // Coalesced 180-degree rotation invalidates only page 0.
        let meta = worker.rotate_page(1, 0, 180)?;
        assert_eq!(meta.pages[0].geometry.rotation().degrees(), 180);
        assert_eq!(meta.pages[1].geometry.rotation().degrees(), 0);
        assert!(!worker.is_page_cached(1, 0, 600));
        assert!(worker.is_page_cached(1, 1, 600));

        // Subsequent 90-degree rotation settles at 270 and still preserves page 1.
        let meta2 = worker.rotate_page(1, 0, 90)?;
        assert_eq!(meta2.pages[0].geometry.rotation().degrees(), 270);
        assert!(!worker.is_page_cached(1, 0, 600));
        assert!(worker.is_page_cached(1, 1, 600));
        worker.shutdown();
        Ok(())
    }
}
