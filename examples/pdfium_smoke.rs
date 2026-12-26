//! Smoke test: binds PDFium, creates a one-page PDF, reloads it, and renders it.
//!
//! Run with: `cargo run --example pdfium_smoke`
//! PDFium lookup order: `PDFIUM_PATH` (library file or directory), then
//! `vendor/pdfium/bin/` inside the project.

use std::error::Error;

use pdfium_render::prelude::*;
use rust_pdf_studio::pdfium::locate_library;

fn main() -> Result<(), Box<dyn Error>> {
    let library = locate_library()?;
    let pdfium = Pdfium::new(Pdfium::bind_to_library(&library)?);

    let mut document = pdfium.create_new_pdf()?;
    document
        .pages_mut()
        .create_page_at_end(PdfPagePaperSize::a4())?;
    let bytes = document.save_to_bytes()?;
    drop(document);

    let document = pdfium.load_pdf_from_byte_vec(bytes, None)?;
    let page = document.pages().get(0)?;
    let bitmap = page.render_with_config(&PdfRenderConfig::new().set_target_width(300))?;
    let rgba = bitmap.as_rgba_bytes();
    if bitmap.width() == 0 || bitmap.height() == 0 || rgba.is_empty() {
        return Err("PDFium rendered an empty bitmap".into());
    }

    println!("PDFium loaded from {}", library.display());
    println!(
        "pages={} page_size_pt={:.1}x{:.1} bitmap={}x{} rgba_bytes={}",
        document.pages().len(),
        page.width().value,
        page.height().value,
        bitmap.width(),
        bitmap.height(),
        rgba.len()
    );
    Ok(())
}
