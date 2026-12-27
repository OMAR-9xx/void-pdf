//! Integration tests for the dedicated multi-document PDFium render worker:
//! opening multiple documents simultaneously, reading rotated/cropped/inherited
//! geometry, PNG encoding + LRU cache hits, and closing one document while
//! another continues rendering cleanly.
//!
//! PDFium is not thread-safe, so all checks run sequentially in one `#[test]`
//! using a single worker. When PDFium is missing the test prints a notice and
//! passes, unless `PDFIUM_REQUIRE=1` is set.

use std::error::Error;

use void_pdf_core::error::AppError;
use void_pdf_core::pdfium::locate_library;
use void_pdf_core::renderer::{RenderWorker, Rotation};

mod common;

use common::{inherited_pdf, simple_pdf};

type TestResult<T = ()> = Result<T, Box<dyn Error>>;

fn pdfium_available() -> TestResult<bool> {
    match locate_library() {
        Ok(_) => Ok(true),
        Err(err) => {
            if std::env::var_os("PDFIUM_REQUIRE").is_some() {
                return Err(format!("PDFium is required but unavailable: {err}").into());
            }
            eprintln!("SKIP renderer worker checks: {err}");
            Ok(false)
        }
    }
}

/// A one-page PDF whose visible crop box is 200x300 pt (origin at 50,60) rotated 90 degrees.
fn rotated_cropped_pdf() -> TestResult<Vec<u8>> {
    let base = simple_pdf(&[(300.0, 400.0)])?;
    let mut doc = lopdf::Document::load_mem(&base)?;
    let page_id = doc
        .get_pages()
        .into_values()
        .next()
        .ok_or("fixture has no page")?;
    let page = doc.get_dictionary_mut(page_id)?;
    page.set("Rotate", 90i64);
    page.set(
        "CropBox",
        lopdf::Object::Array(vec![
            lopdf::Object::Integer(50),
            lopdf::Object::Integer(60),
            lopdf::Object::Integer(250),
            lopdf::Object::Integer(360),
        ]),
    );
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes)?;
    Ok(bytes)
}

#[test]
fn renderer_worker_multi_document_lifecycle_and_png_cache() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }

    let worker = RenderWorker::spawn()?;

    // Open doc 1 (rotated, cropped) and verify displayed geometry.
    let meta1 = worker.open_document_bytes(1, rotated_cropped_pdf()?)?;
    assert_eq!(meta1.pages.len(), 1);
    let geometry = meta1.pages[0].geometry;
    assert_eq!(geometry.rotation(), Rotation::Degrees90);
    assert_eq!(geometry.crop_left(), 50.0);
    assert_eq!(geometry.crop_bottom(), 60.0);
    assert_eq!(geometry.unrotated_width(), 200.0);
    assert_eq!(geometry.unrotated_height(), 300.0);
    assert_eq!(geometry.display_width(), 300.0);
    assert_eq!(geometry.display_height(), 200.0);

    // Open doc 2 (inherited page-tree boxes) while doc 1 remains open.
    let meta2 = worker.open_document_bytes(2, inherited_pdf()?)?;
    let sizes: Vec<(f32, f32)> = meta2
        .pages
        .iter()
        .map(|page| {
            (
                page.geometry.display_width(),
                page.geometry.display_height(),
            )
        })
        .collect();
    assert_eq!(sizes, vec![(300.0, 400.0), (300.0, 400.0), (500.0, 600.0)]);
    assert_eq!(worker.get_document_info(1)?, meta1);
    assert_eq!(worker.get_document_info(2)?, meta2);

    // Render pages from both documents to PNG (served by voidpdf:// protocol).
    let png1 = worker.render_page_png(1, 0, 50)?;
    assert_eq!(png1.width, 150);
    assert!((png1.height as f32 - 100.0).abs() <= 1.0);
    assert!(png1.png_bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

    // Repeating the same scale or exact pixel width hits the LRU cache.
    let png1_cached = worker.render_page_png(1, 0, 50)?;
    assert!(std::sync::Arc::ptr_eq(
        &png1.png_bytes,
        &png1_cached.png_bytes
    ));
    let png1_exact = worker.render_page_png_with_width(1, 0, 50, Some(150))?;
    assert!(std::sync::Arc::ptr_eq(
        &png1.png_bytes,
        &png1_exact.png_bytes
    ));

    let png2 = worker.render_page_png(2, 2, 100)?;
    assert_eq!(png2.width, 500);
    assert!((png2.height as f32 - 600.0).abs() <= 1.0);
    assert!(png2.png_bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

    // Out-of-range page returns a structured error without poisoning the worker.
    assert!(matches!(
        worker.render_page_png(1, 99, 100),
        Err(AppError::InvalidInput(_))
    ));

    // Close doc 1: its metadata and renders fail cleanly while doc 2 keeps working.
    worker.close_document(1)?;
    assert!(matches!(
        worker.get_document_info(1),
        Err(AppError::InvalidInput(_))
    ));
    assert!(matches!(
        worker.render_page_png(1, 0, 50),
        Err(AppError::InvalidInput(_))
    ));
    let rgba2 = worker.render_page_rgba(2, 0, 120)?;
    assert_eq!(rgba2.width, 120);
    assert!((rgba2.height as f32 - 160.0).abs() <= 1.0);

    worker.shutdown();
    Ok(())
}
