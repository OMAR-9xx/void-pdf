//! Pure-Rust core library for Void PDF.
//!
//! Contains no Tauri, WebView, or GUI dependencies.

pub mod error;
pub mod ocr;
pub mod pdf_ops;
pub mod pdfium;
pub mod renderer;
pub mod state;
pub mod text_edit;
pub mod zoom;
