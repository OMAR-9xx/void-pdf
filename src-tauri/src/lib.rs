//! Thin Tauri 2 application shell for Void PDF.
//!
//! All PDF parsing, rendering, LRU caching, and geometry logic live in
//! `void-pdf-core`. This crate exposes typed IPC commands, native dialogs,
//! drag-and-drop paths, and the binary `voidpdf://` page protocol.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::http::{HeaderValue, Response, StatusCode, header};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State};
use tauri_plugin_dialog::DialogExt;
use void_pdf_core::ocr::{OcrPageStatus, OcrWord};
use void_pdf_core::pdfium::set_resource_dir;
use void_pdf_core::renderer::{
    AnnotationKind, AnnotationResult, DocId, DocumentMeta, EditResult, OcrApplyResult, OutlineItem,
    PageAnnotation, RenderWorker, TextStyleOverride,
};
use void_pdf_core::text_edit::{PageTextMap, PdfRect, SearchMatch, TextSpanId};

mod ocr;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct OcrProgressPayload {
    doc_id: DocId,
    current: usize,
    total: usize,
    page_index: usize,
    words_added: usize,
    skipped_non_winansi: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageInfoDto {
    pub width_pt: f32,
    pub height_pt: f32,
    pub rotation: i32,
    pub crop_left_pt: f32,
    pub crop_bottom_pt: f32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentInfoDto {
    pub doc_id: DocId,
    pub path: String,
    pub title: String,
    pub pages: Vec<PageInfoDto>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResultDto {
    pub path: String,
    pub title: String,
}

struct OpenDocumentRecord {
    canonical_key: String,
    info: DocumentInfoDto,
}

pub struct AppState {
    worker: RenderWorker,
    next_doc_id: Arc<AtomicU64>,
    open_docs: Arc<Mutex<HashMap<DocId, OpenDocumentRecord>>>,
    ocr_cancellations: Arc<Mutex<HashMap<DocId, Arc<AtomicBool>>>>,
}

impl AppState {
    fn new() -> Result<Self, String> {
        let worker = RenderWorker::spawn().map_err(|err| err.to_string())?;
        Ok(Self {
            worker,
            next_doc_id: Arc::new(AtomicU64::new(1)),
            open_docs: Arc::new(Mutex::new(HashMap::new())),
            ocr_cancellations: Arc::new(Mutex::new(HashMap::new())),
        })
    }
}

/// Runs a blocking PDF/file/OCR task off the Tauri main thread.
async fn run_blocking<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|err| format!("Background task failed: {err}"))
}

fn meta_to_pages_dto(meta: &DocumentMeta) -> Vec<PageInfoDto> {
    meta.pages
        .iter()
        .map(|page| PageInfoDto {
            width_pt: page.geometry.display_width(),
            height_pt: page.geometry.display_height(),
            rotation: page.geometry.rotation().degrees(),
            crop_left_pt: page.geometry.crop_left(),
            crop_bottom_pt: page.geometry.crop_bottom(),
        })
        .collect()
}

fn to_dto(doc_id: DocId, path: &Path, meta: &DocumentMeta) -> DocumentInfoDto {
    let title = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string());
    DocumentInfoDto {
        doc_id,
        path: path.display().to_string(),
        title,
        pages: meta_to_pages_dto(meta),
    }
}

fn sync_open_doc_pages(
    open_docs: &Mutex<HashMap<DocId, OpenDocumentRecord>>,
    doc_id: DocId,
    meta: &DocumentMeta,
) -> Vec<PageInfoDto> {
    let pages = meta_to_pages_dto(meta);
    if let Ok(mut guard) = open_docs.lock()
        && let Some(record) = guard.get_mut(&doc_id)
    {
        record.info.pages = pages.clone();
    }
    pages
}

fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy().into_owned();
    // Windows `canonicalize` prepends `\\?\`; strip it so UI paths and tab tooltips stay clean.
    if cfg!(windows) {
        text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
    } else {
        text
    }
}

fn canonical_key(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = resolved.to_string_lossy().into_owned();
    if cfg!(windows) {
        text.to_ascii_lowercase()
    } else {
        text
    }
}

#[tauri::command]
async fn open_document(
    path: String,
    state: State<'_, AppState>,
) -> Result<DocumentInfoDto, String> {
    let path_buf = PathBuf::from(&path);
    let extension_ok = path_buf
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
    if !extension_ok {
        return Err(format!("Not a PDF file: {path}"));
    }

    let worker = state.worker.clone();
    let next_doc_id = Arc::clone(&state.next_doc_id);
    let open_docs = Arc::clone(&state.open_docs);
    run_blocking(move || -> Result<DocumentInfoDto, String> {
        let key = canonical_key(&path_buf);
        if let Ok(guard) = open_docs.lock()
            && let Some(existing) = guard.values().find(|rec| rec.canonical_key == key)
        {
            return Ok(existing.info.clone());
        }

        let doc_id = next_doc_id.fetch_add(1, Ordering::Relaxed);
        let meta = worker
            .open_document(doc_id, path_buf.clone())
            .map_err(|err| format!("Could not open {}: {err}", path_buf.display()))?;
        let info = to_dto(doc_id, &path_buf, &meta);

        if let Ok(mut guard) = open_docs.lock() {
            guard.insert(
                doc_id,
                OpenDocumentRecord {
                    canonical_key: key,
                    info: info.clone(),
                },
            );
        }
        Ok(info)
    })
    .await?
}

#[tauri::command]
async fn close_document(doc_id: DocId, state: State<'_, AppState>) -> Result<(), String> {
    let worker = state.worker.clone();
    let open_docs = Arc::clone(&state.open_docs);
    run_blocking(move || {
        if let Ok(mut guard) = open_docs.lock() {
            guard.remove(&doc_id);
        }
        worker.close_document(doc_id).map_err(|err| err.to_string())
    })
    .await?
}

#[tauri::command]
async fn get_document_info(
    doc_id: DocId,
    state: State<'_, AppState>,
) -> Result<DocumentInfoDto, String> {
    let open_docs = Arc::clone(&state.open_docs);
    run_blocking(move || {
        let guard = open_docs
            .lock()
            .map_err(|_| "Document registry unavailable".to_string())?;
        guard
            .get(&doc_id)
            .map(|rec| rec.info.clone())
            .ok_or_else(|| format!("Document {doc_id} is not open"))
    })
    .await?
}

#[tauri::command]
async fn extract_page_text(
    doc_id: DocId,
    page_index: usize,
    state: State<'_, AppState>,
) -> Result<PageTextMap, String> {
    let worker = state.worker.clone();
    run_blocking(move || worker.extract_page_text(doc_id, page_index))
        .await?
        .map_err(|err| err.to_string())
}

#[tauri::command]
async fn get_ocr_languages() -> Result<Vec<ocr::OcrLanguageDto>, String> {
    run_blocking(ocr::list_languages).await?
}

#[tauri::command]
async fn detect_page_ocr_status(
    doc_id: DocId,
    page_index: usize,
    state: State<'_, AppState>,
) -> Result<OcrPageStatus, String> {
    let worker = state.worker.clone();
    run_blocking(move || worker.detect_page_ocr_status(doc_id, page_index))
        .await?
        .map_err(|err| err.to_string())
}

#[tauri::command]
async fn run_ocr_on_pages(
    doc_id: DocId,
    page_indices: Vec<usize>,
    language_tag: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<OcrApplyResult>, String> {
    let worker = state.worker.clone();
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut guard) = state.ocr_cancellations.lock()
        && let Some(previous) = guard.insert(doc_id, cancel.clone())
    {
        previous.store(true, Ordering::Relaxed);
    }
    let total = page_indices.len();
    let cancel_task = cancel.clone();
    let result =
        tauri::async_runtime::spawn_blocking(move || -> Result<Vec<OcrApplyResult>, String> {
            let cancel = cancel_task;
            let mut results = Vec::new();
            for (position, page_index) in page_indices.into_iter().enumerate() {
                if cancel.load(Ordering::Relaxed) {
                    break;
                }
                let raster = worker
                    .render_page_bgra_for_ocr(doc_id, page_index)
                    .map_err(|err| format!("Page {}: {err}", page_index + 1))?;
                let raw_words = ocr::run_ocr(
                    &raster.bgra,
                    raster.width,
                    raster.height,
                    language_tag.as_deref(),
                )
                .map_err(|err| format!("Page {}: {err}", page_index + 1))?;
                if cancel.load(Ordering::Relaxed) {
                    break;
                }
                let words: Vec<OcrWord> = raw_words
                    .into_iter()
                    .filter_map(|raw| {
                        let bbox = void_pdf_core::ocr::ocr_pixel_rect_to_pdf_rect(
                            raw.x,
                            raw.y,
                            raw.width,
                            raw.height,
                            raster.width,
                            raster.height,
                            &raster.geometry,
                        )?;
                        Some(OcrWord {
                            text: raw.text,
                            bbox,
                            confidence: 1.0,
                            line_index: raw.line_index,
                        })
                    })
                    .collect();
                let applied = worker
                    .apply_ocr_layer(doc_id, page_index, words)
                    .map_err(|err| format!("Page {}: {err}", page_index + 1))?;
                let _ = app.emit(
                    "void-pdf://ocr-progress",
                    OcrProgressPayload {
                        doc_id,
                        current: position + 1,
                        total,
                        page_index,
                        words_added: applied.layer.words_added,
                        skipped_non_winansi: applied.layer.skipped_non_winansi,
                    },
                );
                results.push(applied);
            }
            Ok(results)
        })
        .await
        .map_err(|err| format!("OCR task failed: {err}"))?;

    if let Ok(mut guard) = state.ocr_cancellations.lock()
        && let Some(current) = guard.get(&doc_id)
        && Arc::ptr_eq(current, &cancel)
    {
        guard.remove(&doc_id);
    }
    result
}

#[tauri::command]
async fn cancel_ocr(doc_id: DocId, state: State<'_, AppState>) -> Result<(), String> {
    let cancellations = Arc::clone(&state.ocr_cancellations);
    run_blocking(move || {
        if let Ok(guard) = cancellations.lock()
            && let Some(flag) = guard.get(&doc_id)
        {
            flag.store(true, Ordering::Relaxed);
        }
        Ok(())
    })
    .await?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn cover_and_replace_text(
    doc_id: DocId,
    page_index: usize,
    target_rect: PdfRect,
    original_text: String,
    new_text: String,
    style: ocr::OcrCoverStyleInput,
    state: State<'_, AppState>,
) -> Result<EditResult, String> {
    let style = style.into_style()?;
    let worker = state.worker.clone();
    run_blocking(move || {
        worker
            .cover_and_replace_ocr_word(
                doc_id,
                page_index,
                target_rect,
                original_text,
                new_text,
                style,
            )
            .map_err(|err| err.to_string())
    })
    .await?
}

#[tauri::command]
async fn sample_page_bg_color(
    doc_id: DocId,
    page_index: usize,
    rect: PdfRect,
    state: State<'_, AppState>,
) -> Result<[f32; 3], String> {
    let worker = state.worker.clone();
    run_blocking(move || {
        worker
            .sample_page_bg_color(doc_id, page_index, rect)
            .map_err(|err| err.to_string())
    })
    .await?
}

#[tauri::command]
async fn open_windows_ocr_settings() -> Result<(), String> {
    run_blocking(ocr::open_settings).await?
}

#[tauri::command]
async fn list_page_annotations(
    doc_id: DocId,
    page_index: usize,
    state: State<'_, AppState>,
) -> Result<Vec<PageAnnotation>, String> {
    let worker = state.worker.clone();
    run_blocking(move || {
        worker
            .list_page_annotations(doc_id, page_index)
            .map_err(|err| err.to_string())
    })
    .await?
}

#[tauri::command]
async fn search_document(
    doc_id: DocId,
    query: String,
    case_sensitive: bool,
    state: State<'_, AppState>,
) -> Result<Vec<SearchMatch>, String> {
    let worker = state.worker.clone();
    run_blocking(move || {
        worker
            .search_document(doc_id, query, case_sensitive)
            .map_err(|err| err.to_string())
    })
    .await?
}

#[tauri::command]
async fn edit_text_span(
    doc_id: DocId,
    page_index: usize,
    span_id: TextSpanId,
    new_text: String,
    style: Option<TextStyleOverride>,
    state: State<'_, AppState>,
) -> Result<EditResult, String> {
    let worker = state.worker.clone();
    run_blocking(move || {
        worker
            .edit_text_span_styled(doc_id, page_index, span_id, new_text, style)
            .map_err(|err| err.to_string())
    })
    .await?
}

#[tauri::command]
async fn add_annotation(
    doc_id: DocId,
    page_index: usize,
    kind: AnnotationKind,
    rects: Vec<PdfRect>,
    color_rgb: [f32; 3],
    state: State<'_, AppState>,
) -> Result<AnnotationResult, String> {
    let worker = state.worker.clone();
    run_blocking(move || {
        worker
            .add_annotation(doc_id, page_index, kind, rects, color_rgb)
            .map_err(|err| err.to_string())
    })
    .await?
}

#[tauri::command]
async fn remove_annotation(
    doc_id: DocId,
    page_index: usize,
    annot_id: (u32, u16),
    state: State<'_, AppState>,
) -> Result<EditResult, String> {
    let worker = state.worker.clone();
    run_blocking(move || {
        worker
            .remove_annotation(doc_id, page_index, annot_id)
            .map_err(|err| err.to_string())
    })
    .await?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn add_text_box(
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
    state: State<'_, AppState>,
) -> Result<EditResult, String> {
    let worker = state.worker.clone();
    run_blocking(move || {
        worker
            .add_text_box(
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
            )
            .map_err(|err| err.to_string())
    })
    .await?
}

#[tauri::command]
async fn rotate_page(
    doc_id: DocId,
    page_index: usize,
    degrees: i32,
    state: State<'_, AppState>,
) -> Result<Vec<PageInfoDto>, String> {
    let worker = state.worker.clone();
    let open_docs = Arc::clone(&state.open_docs);
    run_blocking(move || {
        let meta = worker
            .rotate_page(doc_id, page_index, degrees)
            .map_err(|err| err.to_string())?;
        Ok(sync_open_doc_pages(open_docs.as_ref(), doc_id, &meta))
    })
    .await?
}

#[tauri::command]
async fn delete_pages(
    doc_id: DocId,
    page_indices: Vec<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<PageInfoDto>, String> {
    let worker = state.worker.clone();
    let open_docs = Arc::clone(&state.open_docs);
    run_blocking(move || {
        let meta = worker
            .delete_pages(doc_id, page_indices)
            .map_err(|err| err.to_string())?;
        Ok(sync_open_doc_pages(open_docs.as_ref(), doc_id, &meta))
    })
    .await?
}

#[tauri::command]
async fn reorder_pages(
    doc_id: DocId,
    new_order: Vec<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<PageInfoDto>, String> {
    let worker = state.worker.clone();
    let open_docs = Arc::clone(&state.open_docs);
    run_blocking(move || {
        let meta = worker
            .reorder_pages(doc_id, new_order)
            .map_err(|err| err.to_string())?;
        Ok(sync_open_doc_pages(open_docs.as_ref(), doc_id, &meta))
    })
    .await?
}

#[tauri::command]
async fn split_document(
    doc_id: DocId,
    range_spec: String,
    output_path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let worker = state.worker.clone();
    run_blocking(move || {
        let out = worker
            .split_document(doc_id, range_spec, PathBuf::from(output_path))
            .map_err(|err| err.to_string())?;
        Ok(display_path(&out))
    })
    .await?
}

#[tauri::command]
async fn merge_documents(
    input_paths: Vec<String>,
    output_path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let worker = state.worker.clone();
    let paths: Vec<PathBuf> = input_paths.into_iter().map(PathBuf::from).collect();
    run_blocking(move || {
        let out = worker
            .merge_documents(paths, PathBuf::from(output_path))
            .map_err(|err| err.to_string())?;
        Ok(display_path(&out))
    })
    .await?
}

#[tauri::command]
async fn get_outline(
    doc_id: DocId,
    state: State<'_, AppState>,
) -> Result<Vec<OutlineItem>, String> {
    let worker = state.worker.clone();
    run_blocking(move || worker.get_outline(doc_id).map_err(|err| err.to_string())).await?
}

#[tauri::command]
async fn export_page_png(
    doc_id: DocId,
    page_index: usize,
    scale: f32,
    output_path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let worker = state.worker.clone();
    run_blocking(move || {
        let out = worker
            .export_page_png(doc_id, page_index, scale, PathBuf::from(output_path))
            .map_err(|err| err.to_string())?;
        Ok(display_path(&out))
    })
    .await?
}

#[tauri::command]
async fn pick_save_png_path(
    app: AppHandle,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app.dialog().file().add_filter("PNG image", &["png"]);
        if let Some(name) = default_name.filter(|n| !n.trim().is_empty()) {
            dialog = dialog.set_file_name(&name);
        }
        dialog.blocking_save_file()
    })
    .await
    .map_err(|err| format!("Save dialog failed: {err}"))?;

    let Some(file) = picked else {
        return Ok(None);
    };
    let path = file
        .into_path()
        .map_err(|err| format!("Invalid save path: {err}"))?;
    Ok(Some(path.display().to_string()))
}

#[tauri::command]
async fn undo_document(doc_id: DocId, state: State<'_, AppState>) -> Result<EditResult, String> {
    let worker = state.worker.clone();
    run_blocking(move || worker.undo(doc_id).map_err(|err| err.to_string())).await?
}

#[tauri::command]
async fn redo_document(doc_id: DocId, state: State<'_, AppState>) -> Result<EditResult, String> {
    let worker = state.worker.clone();
    run_blocking(move || worker.redo(doc_id).map_err(|err| err.to_string())).await?
}

#[tauri::command]
async fn save_document(
    doc_id: DocId,
    target_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<SaveResultDto, String> {
    let worker = state.worker.clone();
    let open_docs = Arc::clone(&state.open_docs);
    let target = target_path.map(PathBuf::from);
    run_blocking(move || {
        let saved_path = worker
            .save_document(doc_id, target)
            .map_err(|err| err.to_string())?;

        let canonical = std::fs::canonicalize(&saved_path).unwrap_or_else(|_| saved_path.clone());
        let new_key = canonical_key(&canonical);
        let clean_path = display_path(&canonical);
        let title = saved_path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| clean_path.clone());

        if let Ok(mut guard) = open_docs.lock() {
            // Remove any previous entry holding the old canonical key for this doc (or colliding with the new one).
            let old_key = guard.get(&doc_id).map(|rec| rec.canonical_key.clone());
            if let Some(prev) = old_key
                && prev != new_key
            {
                guard.retain(|id, rec| *id == doc_id || rec.canonical_key != prev);
            }
            guard.retain(|id, rec| *id == doc_id || rec.canonical_key != new_key);
            if let Some(record) = guard.get_mut(&doc_id) {
                record.canonical_key = new_key;
                record.info.path = clean_path.clone();
                record.info.title = title.clone();
            }
        }

        Ok(SaveResultDto {
            path: clean_path,
            title,
        })
    })
    .await?
}

#[tauri::command]
async fn pick_save_pdf_path(
    app: AppHandle,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app.dialog().file().add_filter("PDF documents", &["pdf"]);
        if let Some(name) = default_name.filter(|n| !n.trim().is_empty()) {
            dialog = dialog.set_file_name(&name);
        }
        dialog.blocking_save_file()
    })
    .await
    .map_err(|err| format!("Save dialog failed: {err}"))?;

    let Some(file) = picked else {
        return Ok(None);
    };
    let path = file
        .into_path()
        .map_err(|err| format!("Invalid save path: {err}"))?;
    Ok(Some(path.display().to_string()))
}

/// Returns `.pdf` paths passed on the command line (Explorer double-click / "Open with"),
/// preserving spaces, `#`, `%`, and Unicode via `OsString` -> `PathBuf`.
#[tauri::command]
fn get_startup_paths() -> Vec<String> {
    std::env::args_os()
        .skip(1)
        .filter_map(|arg| {
            let path = PathBuf::from(arg);
            let is_pdf = path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
            (is_pdf && path.is_file()).then(|| display_path(&path))
        })
        .collect()
}

#[tauri::command]
async fn pick_pdf_files(app: AppHandle) -> Result<Vec<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .add_filter("PDF documents", &["pdf"])
            .blocking_pick_files()
    })
    .await
    .map_err(|err| format!("File dialog failed: {err}"))?;

    let Some(files) = picked else {
        return Ok(Vec::new());
    };
    let paths = files
        .into_iter()
        .filter_map(|file| file.into_path().ok())
        .map(|path| path.display().to_string())
        .collect();
    Ok(paths)
}

/// Parses `/page/{doc_id}/{page_index}/{scale_percent}` from a `voidpdf://` request path.
fn parse_page_route(path: &str) -> Option<(DocId, usize, u32)> {
    let trimmed = path.trim_matches('/');
    let mut parts = trimmed.split('/');
    let kind = parts.next()?;
    if kind != "page" {
        return None;
    }
    let doc_id = parts.next()?.parse::<DocId>().ok()?;
    let page_index = parts.next()?.parse::<usize>().ok()?;
    let scale_percent = parts.next()?.parse::<u32>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((doc_id, page_index, scale_percent))
}

/// Parses an optional `w={width_px}` query parameter for exact 1:1 physical pixel rendering.
fn parse_width_query(query: Option<&str>) -> Option<u32> {
    query?.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=')?;
        (key == "w").then(|| value.parse::<u32>().ok()).flatten()
    })
}

fn error_response(status: StatusCode, message: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/plain; charset=utf-8"),
        )
        .header(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))
        .header(
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            HeaderValue::from_static("*"),
        )
        .body(message.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(message.as_bytes().to_vec()))
}

fn clamp_window_bounds(
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    work_position: PhysicalPosition<i32>,
    work_size: PhysicalSize<u32>,
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let width = size.width.min(work_size.width);
    let height = size.height.min(work_size.height);
    let max_x = work_position.x + work_size.width as i32 - width as i32;
    let max_y = work_position.y + work_size.height as i32 - height as i32;
    let x = position.x.clamp(work_position.x, max_x);
    let y = position.y.clamp(work_position.y, max_y);
    (
        PhysicalPosition::new(x, y),
        PhysicalSize::new(width, height),
    )
}

pub fn run() {
    let state = match AppState::new() {
        Ok(state) => state,
        Err(err) => {
            eprintln!("Failed to initialize Void PDF backend: {err}");
            return;
        }
    };

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            if let Ok(resource_dir) = app.path().resource_dir() {
                set_resource_dir(resource_dir);
            }
            // Clamp the initial window into the monitor work area (excludes the taskbar)
            // so high-DPI Windows setups never push the bottom chrome off-screen.
            if let Some(window) = app.get_webview_window("main") {
                let monitor = window
                    .current_monitor()
                    .ok()
                    .flatten()
                    .or_else(|| window.primary_monitor().ok().flatten());
                if let Some(monitor) = monitor {
                    let work = monitor.work_area();
                    if work.size.width > 0
                        && work.size.height > 0
                        && let (Ok(position), Ok(size)) =
                            (window.outer_position(), window.outer_size())
                    {
                        let (clamped_position, clamped_size) =
                            clamp_window_bounds(position, size, work.position, work.size);
                        if clamped_size.width != size.width || clamped_size.height != size.height {
                            let _ = window.set_size(clamped_size);
                        }
                        if clamped_position.x != position.x || clamped_position.y != position.y {
                            let _ = window.set_position(clamped_position);
                        }
                    }
                }
            }
            Ok(())
        })
        .manage(state)
        .register_asynchronous_uri_scheme_protocol("voidpdf", |ctx, request, responder| {
            let route = request.uri().path().to_string();
            let exact_width = parse_width_query(request.uri().query());
            let Some((doc_id, page_index, scale_percent)) = parse_page_route(&route) else {
                responder.respond(error_response(
                    StatusCode::NOT_FOUND,
                    "Expected /page/{doc_id}/{page_index}/{scale_percent}",
                ));
                return;
            };
            let worker = ctx.app_handle().state::<AppState>().worker.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let response = match worker.render_page_png_with_width(
                    doc_id,
                    page_index,
                    scale_percent,
                    exact_width,
                ) {
                    Ok(rendered) => Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, HeaderValue::from_static("image/png"))
                        .header(
                            header::CACHE_CONTROL,
                            HeaderValue::from_static("private, max-age=300"),
                        )
                        .header(
                            header::ACCESS_CONTROL_ALLOW_ORIGIN,
                            HeaderValue::from_static("*"),
                        )
                        .body(rendered.png_bytes.to_vec())
                        .unwrap_or_else(|_| {
                            error_response(
                                StatusCode::INTERNAL_SERVER_ERROR,
                                "Failed to build PNG response",
                            )
                        }),
                    Err(void_pdf_core::error::AppError::InvalidInput(message))
                        if message == "render superseded" =>
                    {
                        Response::builder()
                            .status(StatusCode::NO_CONTENT)
                            .header(header::CACHE_CONTROL, HeaderValue::from_static("no-store"))
                            .header(
                                header::ACCESS_CONTROL_ALLOW_ORIGIN,
                                HeaderValue::from_static("*"),
                            )
                            .body(Vec::new())
                            .unwrap_or_else(|_| {
                                error_response(
                                    StatusCode::INTERNAL_SERVER_ERROR,
                                    "Failed to build superseded response",
                                )
                            })
                    }
                    Err(void_pdf_core::error::AppError::InvalidInput(message)) => {
                        error_response(StatusCode::NOT_FOUND, &message)
                    }
                    Err(err) => error_response(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        &format!("Page render failed: {err}"),
                    ),
                };
                responder.respond(response);
            });
        })
        .invoke_handler(tauri::generate_handler![
            open_document,
            close_document,
            get_document_info,
            get_startup_paths,
            pick_pdf_files,
            extract_page_text,
            get_ocr_languages,
            detect_page_ocr_status,
            run_ocr_on_pages,
            cancel_ocr,
            cover_and_replace_text,
            sample_page_bg_color,
            open_windows_ocr_settings,
            list_page_annotations,
            search_document,
            edit_text_span,
            add_annotation,
            remove_annotation,
            add_text_box,
            rotate_page,
            delete_pages,
            reorder_pages,
            split_document,
            merge_documents,
            get_outline,
            export_page_png,
            undo_document,
            redo_document,
            save_document,
            pick_save_pdf_path,
            pick_save_png_path,
        ]);

    if let Err(err) = builder.run(tauri::generate_context!()) {
        eprintln!("Error running Void PDF: {err}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_page_route_accepts_valid_and_rejects_malformed() {
        assert_eq!(parse_page_route("/page/1/0/100"), Some((1, 0, 100)));
        assert_eq!(parse_page_route("page/42/7/250/"), Some((42, 7, 250)));
        assert_eq!(parse_page_route("/page/0/0/100/extra"), None);
        assert_eq!(parse_page_route("/other/1/0/100"), None);
        assert_eq!(parse_page_route("/page/abc/0/100"), None);
        assert_eq!(parse_page_route("/page/1/-1/100"), None);
        assert_eq!(parse_width_query(Some("w=1048")), Some(1048));
        assert_eq!(parse_width_query(Some("foo=1&w=765")), Some(765));
        assert_eq!(parse_width_query(Some("w=bad")), None);
        assert_eq!(parse_width_query(None), None);
    }

    #[test]
    fn clamp_window_bounds_keeps_window_inside_work_area() {
        // 150%-scaled 1080p monitor centered window taller than the work area.
        let work_pos = PhysicalPosition::new(0, 0);
        let work_size = PhysicalSize::new(1920, 1040);
        let (clamped_pos, clamped_size) = clamp_window_bounds(
            PhysicalPosition::new(75, -30),
            PhysicalSize::new(1770, 1140),
            work_pos,
            work_size,
        );
        assert_eq!(clamped_size, PhysicalSize::new(1770, 1040));
        assert_eq!(clamped_pos, PhysicalPosition::new(75, 0));

        // Secondary monitor with negative coordinates: clamp width, height, and position.
        let (clamped_pos, clamped_size) = clamp_window_bounds(
            PhysicalPosition::new(-300, 10),
            PhysicalSize::new(2400, 900),
            PhysicalPosition::new(-1920, 40),
            PhysicalSize::new(1920, 1000),
        );
        assert_eq!(clamped_size, PhysicalSize::new(1920, 900));
        assert_eq!(clamped_pos, PhysicalPosition::new(-1920, 40));
    }

    #[test]
    fn error_response_disables_caching() {
        let resp = error_response(StatusCode::NOT_FOUND, "missing");
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            resp.headers().get(header::CACHE_CONTROL),
            Some(&HeaderValue::from_static("no-store")),
        );
    }
}
