//! Unified application error type shared by all modules.

use std::path::PathBuf;

/// Errors surfaced to the user in the UI error banner.
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("PDFium library not found (looked for {0}); set PDFIUM_PATH or see README.md")]
    PdfiumNotFound(PathBuf),

    #[error("PDFium error: {0}")]
    Pdfium(String),

    #[error("PDF error: {0}")]
    Pdf(String),

    #[error("Invalid page range: {0}")]
    InvalidRange(String),

    #[error("Invalid input: {0}")]
    InvalidInput(String),

    #[error("Renderer error: {0}")]
    Renderer(String),
}

impl From<pdfium_render::prelude::PdfiumError> for AppError {
    fn from(err: pdfium_render::prelude::PdfiumError) -> Self {
        Self::Pdfium(err.to_string())
    }
}

impl From<lopdf::Error> for AppError {
    fn from(err: lopdf::Error) -> Self {
        Self::Pdf(err.to_string())
    }
}
