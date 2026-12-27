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
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use crossbeam_channel::{Receiver, Sender, bounded, unbounded};
use pdfium_render::prelude::{
    PdfColor, PdfDocument, PdfPage, PdfPageIndex, PdfPageRenderRotation, PdfRenderConfig, Pdfium,
};
use serde::{Deserialize, Serialize};

use crate::error::AppError;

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
    Shutdown,
}

struct OpenEntry {
    doc: PdfDocument<'static>,
    meta: DocumentMeta,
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
                let out = store_document(doc_id, result, &mut documents);
                let _ = reply.send(out);
            }
            WorkerCommand::OpenDocumentBytes {
                doc_id,
                bytes,
                reply,
            } => {
                let result = load_document(&mut pdfium, bytes);
                let out = store_document(doc_id, result, &mut documents);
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
        }
    }

    // Explicitly drop documents while the leaked PDFium instance is still alive.
    documents.clear();
}

fn store_document(
    doc_id: DocId,
    result: Result<(PdfDocument<'static>, DocumentMeta), AppError>,
    documents: &mut HashMap<DocId, OpenEntry>,
) -> Result<DocumentMeta, AppError> {
    match result {
        Ok((doc, meta)) => {
            let returned = meta.clone();
            documents.insert(doc_id, OpenEntry { doc, meta });
            Ok(returned)
        }
        Err(err) => {
            documents.remove(&doc_id);
            Err(err)
        }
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
) -> Result<(PdfDocument<'static>, DocumentMeta), AppError> {
    let pdfium = ensure_pdfium(pdfium_slot)?;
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

    Ok((document, DocumentMeta { pages }))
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
