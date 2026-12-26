//! Smoke test: binds PDFium, creates a one-page PDF, reloads it, and renders it.
//!
//! Run with: `cargo run --example pdfium_smoke`
//! PDFium lookup order: `PDFIUM_PATH` (library file or directory), then
//! `vendor/pdfium/bin/` inside the project.

use std::error::Error;
use std::path::PathBuf;

use pdfium_render::prelude::*;

fn find_pdfium() -> Result<PathBuf, Box<dyn Error>> {
    if let Ok(path) = std::env::var("PDFIUM_PATH") {
        let candidate = PathBuf::from(path);
        let library = if candidate.is_dir() {
            Pdfium::pdfium_platform_library_name_at_path(&candidate)
        } else {
            candidate
        };
        if library.is_file() {
            return Ok(library);
        }
        return Err(format!(
            "PDFIUM_PATH is set but no PDFium library exists at {}",
            library.display()
        )
        .into());
    }

    let bundled = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("vendor/pdfium/bin");
    let library = Pdfium::pdfium_platform_library_name_at_path(&bundled);
    if library.is_file() {
        return Ok(library);
    }

    Err(format!(
        "PDFium library not found at {}; set PDFIUM_PATH or follow README.md",
        library.display()
    )
    .into())
}

fn main() -> Result<(), Box<dyn Error>> {
    let library = find_pdfium()?;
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
