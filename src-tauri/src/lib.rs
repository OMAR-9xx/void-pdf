//! Thin Tauri 2 application shell for Void PDF.
//!
//! All PDF parsing, rendering, LRU caching, and geometry logic live in
//! `void-pdf-core`. This crate exposes typed IPC commands, native dialogs,
//! drag-and-drop paths, and the binary `voidpdf://` page protocol.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Serialize;
use tauri::http::{HeaderValue, Response, StatusCode, header};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use void_pdf_core::renderer::{DocId, DocumentMeta, EditResult, RenderWorker};
use void_pdf_core::text_edit::{PageTextMap, SearchMatch, TextSpanId};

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
    next_doc_id: AtomicU64,
    open_docs: Mutex<HashMap<DocId, OpenDocumentRecord>>,
}

impl AppState {
    fn new() -> Result<Self, String> {
        let worker = RenderWorker::spawn().map_err(|err| err.to_string())?;
        Ok(Self {
            worker,
            next_doc_id: AtomicU64::new(1),
            open_docs: Mutex::new(HashMap::new()),
        })
    }
}

fn to_dto(doc_id: DocId, path: &Path, meta: &DocumentMeta) -> DocumentInfoDto {
    let title = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string());
    let pages = meta
        .pages
        .iter()
        .map(|page| PageInfoDto {
            width_pt: page.geometry.display_width(),
            height_pt: page.geometry.display_height(),
            rotation: page.geometry.rotation().degrees(),
            crop_left_pt: page.geometry.crop_left(),
            crop_bottom_pt: page.geometry.crop_bottom(),
        })
        .collect();
    DocumentInfoDto {
        doc_id,
        path: path.display().to_string(),
        title,
        pages,
    }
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
fn open_document(path: String, state: State<'_, AppState>) -> Result<DocumentInfoDto, String> {
    let path_buf = PathBuf::from(&path);
    let extension_ok = path_buf
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
    if !extension_ok {
        return Err(format!("Not a PDF file: {path}"));
    }

    let key = canonical_key(&path_buf);
    if let Ok(guard) = state.open_docs.lock()
        && let Some(existing) = guard.values().find(|rec| rec.canonical_key == key)
    {
        return Ok(existing.info.clone());
    }

    let doc_id = state.next_doc_id.fetch_add(1, Ordering::Relaxed);
    let meta = state
        .worker
        .open_document(doc_id, path_buf.clone())
        .map_err(|err| format!("Could not open {}: {err}", path_buf.display()))?;
    let info = to_dto(doc_id, &path_buf, &meta);

    if let Ok(mut guard) = state.open_docs.lock() {
        guard.insert(
            doc_id,
            OpenDocumentRecord {
                canonical_key: key,
                info: info.clone(),
            },
        );
    }
    Ok(info)
}

#[tauri::command]
fn close_document(doc_id: DocId, state: State<'_, AppState>) -> Result<(), String> {
    if let Ok(mut guard) = state.open_docs.lock() {
        guard.remove(&doc_id);
    }
    state
        .worker
        .close_document(doc_id)
        .map_err(|err| err.to_string())
}

#[tauri::command]
fn get_document_info(doc_id: DocId, state: State<'_, AppState>) -> Result<DocumentInfoDto, String> {
    let guard = state
        .open_docs
        .lock()
        .map_err(|_| "Document registry unavailable".to_string())?;
    guard
        .get(&doc_id)
        .map(|rec| rec.info.clone())
        .ok_or_else(|| format!("Document {doc_id} is not open"))
}

#[tauri::command]
fn extract_page_text(
    doc_id: DocId,
    page_index: usize,
    state: State<'_, AppState>,
) -> Result<PageTextMap, String> {
    state
        .worker
        .extract_page_text(doc_id, page_index)
        .map_err(|err| err.to_string())
}

#[tauri::command]
fn search_document(
    doc_id: DocId,
    query: String,
    case_sensitive: bool,
    state: State<'_, AppState>,
) -> Result<Vec<SearchMatch>, String> {
    state
        .worker
        .search_document(doc_id, query, case_sensitive)
        .map_err(|err| err.to_string())
}

#[tauri::command]
fn edit_text_span(
    doc_id: DocId,
    page_index: usize,
    span_id: TextSpanId,
    new_text: String,
    state: State<'_, AppState>,
) -> Result<EditResult, String> {
    state
        .worker
        .edit_text_span(doc_id, page_index, span_id, new_text)
        .map_err(|err| err.to_string())
}

#[tauri::command]
fn undo_document(doc_id: DocId, state: State<'_, AppState>) -> Result<EditResult, String> {
    state.worker.undo(doc_id).map_err(|err| err.to_string())
}

#[tauri::command]
fn redo_document(doc_id: DocId, state: State<'_, AppState>) -> Result<EditResult, String> {
    state.worker.redo(doc_id).map_err(|err| err.to_string())
}

#[tauri::command]
fn save_document(
    doc_id: DocId,
    target_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<SaveResultDto, String> {
    let target = target_path.map(PathBuf::from);
    let saved_path = state
        .worker
        .save_document(doc_id, target)
        .map_err(|err| err.to_string())?;

    let canonical = std::fs::canonicalize(&saved_path).unwrap_or_else(|_| saved_path.clone());
    let new_key = canonical_key(&canonical);
    let clean_path = display_path(&canonical);
    let title = saved_path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| clean_path.clone());

    if let Ok(mut guard) = state.open_docs.lock() {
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
        .header(
            header::ACCESS_CONTROL_ALLOW_ORIGIN,
            HeaderValue::from_static("*"),
        )
        .body(message.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(message.as_bytes().to_vec()))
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
        .manage(state)
        .register_asynchronous_uri_scheme_protocol("voidpdf", |ctx, request, responder| {
            let route = request.uri().path().to_string();
            let exact_width = parse_width_query(request.uri().query());
            let Some((doc_id, page_index, scale_percent)) = parse_page_route(&route) else {
                responder.respond(error_response(
                    StatusCode::BAD_REQUEST,
                    "Expected /page/{doc_id}/{page_index}/{scale_percent}",
                ));
                return;
            };
            let worker = ctx.app_handle().state::<AppState>().worker.clone();
            std::thread::spawn(move || {
                match worker.render_page_png_with_width(
                    doc_id,
                    page_index,
                    scale_percent,
                    exact_width,
                ) {
                    Ok(rendered) => {
                        let response = Response::builder()
                            .status(StatusCode::OK)
                            .header(header::CONTENT_TYPE, HeaderValue::from_static("image/png"))
                            .header(
                                header::CACHE_CONTROL,
                                HeaderValue::from_static("public, max-age=31536000, immutable"),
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
                            });
                        responder.respond(response);
                    }
                    Err(err) => {
                        responder.respond(error_response(StatusCode::NOT_FOUND, &err.to_string()));
                    }
                }
            });
        })
        .invoke_handler(tauri::generate_handler![
            open_document,
            close_document,
            get_document_info,
            pick_pdf_files,
            extract_page_text,
            search_document,
            edit_text_span,
            undo_document,
            redo_document,
            save_document,
            pick_save_pdf_path,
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
}
