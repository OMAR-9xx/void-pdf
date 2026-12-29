//! Integration test for the Cover & Replace fallback used when a span cannot be
//! mutated in place (unmapped / invisible / subsetted / Form XObject text).

use std::error::Error;

use lopdf::content::Content;
use lopdf::{Dictionary, Document, Object, Stream, dictionary};
use void_pdf_core::pdfium::locate_library;
use void_pdf_core::renderer::{RenderWorker, TextStyleOverride};
use void_pdf_core::text_edit::Editability;

type TestResult<T = ()> = Result<T, Box<dyn Error>>;

fn pdfium_available() -> TestResult<bool> {
    match locate_library() {
        Ok(_) => Ok(true),
        Err(err) => {
            if std::env::var_os("PDFIUM_REQUIRE").is_some() {
                return Err(format!("PDFium is required but unavailable: {err}").into());
            }
            eprintln!("SKIP fallback PDFium checks: {err}");
            Ok(false)
        }
    }
}

fn build_doc_with_invisible_span() -> TestResult<Vec<u8>> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });
    let stream = "BT /F1 16 Tf 72 700 Td (Hello) Tj ET \
                  BT /F1 16 Tf 3 Tr 72 650 Td (Hidden) Tj ET";
    let content_id = doc.add_object(Stream::new(Dictionary::new(), stream.as_bytes().to_vec()));
    let page_id = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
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
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes)?;
    Ok(bytes)
}

#[test]
fn unmapped_invisible_span_falls_back_to_cover_and_replace_with_undo_redo() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let worker = RenderWorker::spawn()?;
    worker.open_document_bytes(1, build_doc_with_invisible_span()?)?;

    let before_png = worker.render_page_png(1, 0, 100)?.png_bytes;
    let spans = worker.extract_page_text(1, 0)?.spans;
    let direct = spans
        .iter()
        .find(|s| s.text.contains("Hello"))
        .ok_or("missing direct span")?;
    assert_eq!(direct.editability, Editability::Direct);
    let invisible = spans
        .iter()
        .find(|s| s.text.contains("Hidden"))
        .ok_or("missing invisible span")?;
    assert!(matches!(
        invisible.editability,
        Editability::Unsupported { .. }
    ));

    let result = worker.edit_text_span_styled(
        1,
        0,
        invisible.id,
        "Replaced",
        Some(TextStyleOverride {
            font_family: Some("Times-Roman".to_string()),
            font_size: Some(18.0),
            color_rgb: Some([0.85, 0.1, 0.1]),
            bold: Some(true),
            italic: None,
        }),
    )?;
    assert!(result.is_dirty);
    assert!(result.can_undo);
    let after_png = worker.render_page_png(1, 0, 100)?.png_bytes;
    assert_ne!(
        before_png, after_png,
        "fallback edit must change rendered page"
    );

    let saved = std::env::temp_dir().join(format!("void-pdf-fallback-{}.pdf", std::process::id()));
    worker.save_document(1, Some(saved.clone()))?;
    let saved_doc = Document::load(&saved)?;
    let page_id = *saved_doc.get_pages().get(&1).ok_or("missing saved page")?;
    let raw = saved_doc.get_page_content(page_id);
    let decoded = Content::decode(&raw)?;
    assert!(
        decoded.operations.iter().any(|op| op.operator == "BDC"
            && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"VoidTextPatch")),
        "saved stream must contain the marked Cover & Replace patch block"
    );
    let rebuilt_bytes = decoded.encode()?;
    let rebuilt = String::from_utf8_lossy(&rebuilt_bytes);
    assert!(rebuilt.contains("Replaced"));

    worker.undo(1)?;
    let undone_png = worker.render_page_png(1, 0, 100)?.png_bytes;
    assert_eq!(
        undone_png, before_png,
        "undo must restore original rendering"
    );
    worker.redo(1)?;
    let redone_png = worker.render_page_png(1, 0, 100)?.png_bytes;
    assert_eq!(
        redone_png, after_png,
        "redo must reapply fallback rendering"
    );
    let _ = std::fs::remove_file(saved);
    Ok(())
}

fn build_two_page_merged_line_doc() -> TestResult<Vec<u8>> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_regular = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });
    let font_bold = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica-Bold",
        "Encoding" => "WinAnsiEncoding",
    });
    // Two adjacent runs with different fonts on the exact same baseline -> grouped full-line span.
    let stream_p1 = "BT /F1 14 Tf 72 700 Td (Hello ) Tj /F2 14 Tf (World) Tj ET";
    let content_p1 = doc.add_object(Stream::new(
        Dictionary::new(),
        stream_p1.as_bytes().to_vec(),
    ));
    let page1 = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Resources" => dictionary! {
            "Font" => dictionary! { "F1" => font_regular, "F2" => font_bold }
        },
        "Contents" => content_p1,
    });
    let content_p2 = doc.add_object(Stream::new(
        Dictionary::new(),
        b"BT /F1 14 Tf 72 700 Td (Page Two) Tj ET".to_vec(),
    ));
    let page2 = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Resources" => dictionary! { "Font" => dictionary! { "F1" => font_regular } },
        "Contents" => content_p2,
    });
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![Object::Reference(page1), Object::Reference(page2)],
            "Count" => 2i64,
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
fn merged_line_uses_cover_and_replace_with_color_undo_and_save_reopen() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let worker = RenderWorker::spawn()?;
    worker.open_document_bytes(1, build_two_page_merged_line_doc()?)?;

    let before_png = worker.render_page_png(1, 0, 100)?.png_bytes;
    let spans = worker.extract_page_text(1, 0)?.spans;
    let line = spans
        .iter()
        .find(|s| s.text.contains("Hello") && s.text.contains("World"))
        .ok_or("expected adjacent mixed-font runs to group into one logical line")?;
    assert!(line.is_merged_line);

    let edit = worker.edit_text_span_styled(
        1,
        0,
        line.id,
        "Updated Line",
        Some(TextStyleOverride {
            font_family: Some("Times-Roman".to_string()),
            font_size: Some(16.0),
            color_rgb: Some([0.1, 0.4, 0.9]),
            bold: Some(true),
            italic: None,
        }),
    )?;
    assert!(edit.is_dirty);
    assert!(edit.can_undo);
    let after_png = worker.render_page_png(1, 0, 100)?.png_bytes;
    assert_ne!(before_png, after_png);

    let saved =
        std::env::temp_dir().join(format!("void-pdf-merged-line-{}.pdf", std::process::id()));
    worker.save_document(1, Some(saved.clone()))?;
    let reopened = Document::load(&saved)?;
    let page_id = *reopened.get_pages().get(&1).ok_or("missing saved page")?;
    let decoded = Content::decode(&reopened.get_page_content(page_id))?;
    assert!(decoded.operations.iter().any(|op| {
        op.operator == "BDC"
            && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"VoidTextPatch")
    }));
    let encoded = decoded.encode()?;
    assert!(String::from_utf8_lossy(&encoded).contains("Updated Line"));

    worker.undo(1)?;
    let undone_png = worker.render_page_png(1, 0, 100)?.png_bytes;
    assert_eq!(undone_png, before_png);

    let _ = std::fs::remove_file(saved);
    Ok(())
}

#[test]
fn malformed_and_out_of_range_page_ops_return_err_without_panic() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let worker = RenderWorker::spawn()?;
    worker.open_document_bytes(1, build_two_page_merged_line_doc()?)?;

    assert!(worker.rotate_page(1, 0, 45).is_err());
    assert!(worker.rotate_page(1, 99, 90).is_err());
    assert!(worker.delete_pages(1, vec![0, 1]).is_err());
    assert!(worker.delete_pages(1, vec![99]).is_err());
    assert!(worker.reorder_pages(1, vec![0]).is_err());
    assert!(worker.reorder_pages(1, vec![0, 0]).is_err());
    assert!(worker.extract_page_text(1, 99).is_err());
    assert!(worker.render_page_png(1, 99, 100).is_err());
    assert!(
        worker
            .open_document_bytes(2, b"not a valid pdf".to_vec())
            .is_err()
    );
    Ok(())
}
