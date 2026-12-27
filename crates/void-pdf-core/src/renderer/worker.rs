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
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use crossbeam_channel::{Receiver, Sender, bounded, unbounded};
use pdfium_render::prelude::{
    PdfColor, PdfDocument, PdfPage, PdfPageIndex, PdfPageRenderRotation, PdfRenderConfig,
    PdfSearchDirection, PdfSearchOptions, Pdfium,
};
use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::text_edit::{
    EditHistory, PageTextMap, PdfRect, SearchMatch, TextSpanId, apply_text_edit,
    extract_page_text as extract_page_text_map, merge_same_line_rects, replace_stream_content,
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

/// Refreshed page text and history state returned after an edit, undo, or redo.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EditResult {
    pub page_index: usize,
    pub page_text: PageTextMap,
    pub is_dirty: bool,
    pub can_undo: bool,
    pub can_redo: bool,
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
        reply: Sender<Result<EditResult, AppError>>,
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
    page_cache: Arc<Mutex<BitmapCache>>,
    thumb_cache: Arc<Mutex<BitmapCache>>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl RenderWorker {
    /// Spawns the dedicated PDFium worker thread. PDFium itself is bound lazily
    /// on the first document open so a missing library returns a normal error.
    pub fn spawn() -> Result<Self, AppError> {
        let (command_tx, command_rx) = unbounded();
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

        let thread = std::thread::Builder::new()
            .name("pdfium-worker".to_string())
            .spawn(move || worker_main(command_rx, page_cache_worker, thumb_cache_worker))?;

        Ok(Self {
            inner: Arc::new(RenderWorkerInner {
                commands: command_tx,
                page_cache,
                thumb_cache,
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

        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::RenderPagePng {
            doc_id,
            page_index,
            scale_bucket: bucket,
            target_width_px: width_override,
            reply: tx,
        })?;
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
        self.send(WorkerCommand::RenderPageRgba {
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
        let (tx, rx) = bounded(1);
        self.send(WorkerCommand::EditTextSpan {
            doc_id,
            page_index,
            span_id,
            new_text: new_text.into(),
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

    pub fn shutdown(&self) {
        let _ = self.inner.commands.send(WorkerCommand::Shutdown);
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

    fn recv<T>(&self, rx: Receiver<T>) -> Result<T, AppError> {
        rx.recv()
            .map_err(|_| AppError::Renderer("PDF renderer worker dropped reply".to_string()))
    }
}

impl Drop for RenderWorkerInner {
    fn drop(&mut self) {
        let _ = self.commands.send(WorkerCommand::Shutdown);
        if let Ok(mut slot) = self.thread.lock()
            && let Some(handle) = slot.take()
        {
            let _ = handle.join();
        }
    }
}

fn worker_main(
    commands: Receiver<WorkerCommand>,
    page_cache: Arc<Mutex<BitmapCache>>,
    thumb_cache: Arc<Mutex<BitmapCache>>,
) {
    let mut pdfium: Option<&'static Pdfium> = None;
    let mut documents: HashMap<DocId, OpenEntry> = HashMap::new();

    while let Ok(command) = commands.recv() {
        match command {
            WorkerCommand::Shutdown => break,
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
                let _ = reply.send(());
            }
            WorkerCommand::RenderPagePng {
                doc_id,
                page_index,
                scale_bucket: bucket,
                target_width_px,
                reply,
            } => {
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
                        &page_cache,
                        &thumb_cache,
                    ),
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

#[allow(clippy::too_many_arguments)]
fn edit_entry_text_span(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    page_index: usize,
    span_id: TextSpanId,
    new_text: &str,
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

    let lopdf_doc = ensure_lopdf_doc(entry)?;
    let patch = apply_text_edit(lopdf_doc, page_index, &span, new_text)?;

    if let Err(err) = reload_entry_from_lopdf(pdfium_slot, entry) {
        if let Some(doc) = entry.lopdf_doc.as_mut() {
            let _ =
                replace_stream_content(doc, page_index, patch.stream_obj_id, patch.before_content);
        }
        return Err(err);
    }

    entry.history.push(patch);
    invalidate_page_caches(doc_id, page_index, page_cache, thumb_cache);
    build_edit_result(entry, page_index)
}

fn apply_history_step(
    pdfium_slot: &mut Option<&'static Pdfium>,
    doc_id: DocId,
    entry: &mut OpenEntry,
    is_undo: bool,
    page_cache: &Arc<Mutex<BitmapCache>>,
    thumb_cache: &Arc<Mutex<BitmapCache>>,
) -> Result<EditResult, AppError> {
    let patch = if is_undo {
        entry.history.pop_undo()
    } else {
        entry.history.pop_redo()
    }
    .ok_or_else(|| {
        let action = if is_undo { "undo" } else { "redo" };
        AppError::InvalidInput(format!("nothing to {action}"))
    })?;

    let (target_bytes, rollback_bytes) = if is_undo {
        (patch.before_content.clone(), patch.after_content.clone())
    } else {
        (patch.after_content.clone(), patch.before_content.clone())
    };
    let page_index = patch.page_index;
    let stream_obj_id = patch.stream_obj_id;

    let result = ensure_lopdf_doc(entry)
        .and_then(|doc| replace_stream_content(doc, page_index, stream_obj_id, target_bytes))
        .and_then(|()| reload_entry_from_lopdf(pdfium_slot, entry));

    if let Err(err) = result {
        if let Some(doc) = entry.lopdf_doc.as_mut() {
            let _ = replace_stream_content(doc, page_index, stream_obj_id, rollback_bytes);
        }
        if is_undo {
            let _ = entry.history.pop_redo();
        } else {
            let _ = entry.history.pop_undo();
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
    let library = crate::pdfium::locate_library()?;
    let bindings = Pdfium::bind_to_library(&library)?;
    // PDFium lives for the whole process; the worker may retry binding after an earlier failure.
    let pdfium: &'static Pdfium = Box::leak(Box::new(Pdfium::new(bindings)));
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
