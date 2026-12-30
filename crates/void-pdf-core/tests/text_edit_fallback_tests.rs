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

fn pdfium_test_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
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
    let _pdfium_guard = pdfium_test_lock();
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
            selection_start: None,
            selection_end: None,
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
    let _pdfium_guard = pdfium_test_lock();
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
            selection_start: None,
            selection_end: None,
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
    let _pdfium_guard = pdfium_test_lock();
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

fn build_chrome_ctm_invoice_doc() -> TestResult<Vec<u8>> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_bold = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "ABCDEF+Inter-Bold",
        "Encoding" => "WinAnsiEncoding",
    });
    let font_regular = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "ABCDEF+ArialMT",
        "Encoding" => "WinAnsiEncoding",
    });
    // Top-level scaled + Y-flipped CTM (like Chrome/Skia PDF exports) with balanced inner q..Q blocks.
    let stream = "0.25 0 0 -0.25 0 792 cm \
                  q 0.05 0.08 0.14 rg BT /F1 112 Tf 1 0 0 -1 288 320 Tm (Northstar Design Co.) Tj ET Q \
                  q 0.25 0.30 0.38 rg BT /F2 56 Tf 1 0 0 -1 288 420 Tm (Body copy) Tj ET Q";
    let content_id = doc.add_object(Stream::new(Dictionary::new(), stream.as_bytes().to_vec()));
    let page_id = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Resources" => dictionary! {
            "Font" => dictionary! { "F1" => font_bold, "F2" => font_regular }
        },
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
fn cover_patch_isolates_top_level_flipped_ctm_and_persists_bold_normal_toggles() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let _pdfium_guard = pdfium_test_lock();
    let worker = RenderWorker::spawn()?;
    worker.open_document_bytes(1, build_chrome_ctm_invoice_doc()?)?;

    let initial_spans = worker.extract_page_text(1, 0)?.spans;
    let heading = initial_spans
        .iter()
        .find(|s| s.text.contains("Northstar"))
        .ok_or("missing Northstar heading")?;
    let body = initial_spans
        .iter()
        .find(|s| s.text.contains("Body copy"))
        .ok_or("missing Body copy")?;

    eprintln!(
        "BEFORE heading: raw_font={} family={} bold={} italic={} size={:.2} bbox={:?} color={:?}",
        heading.font.base_font,
        heading.font.family,
        heading.font.is_bold,
        heading.font.is_italic,
        heading.font.size_pt,
        heading.bbox,
        heading.color_rgb
    );
    assert_eq!(heading.font.family, "Helvetica");
    assert_eq!(
        heading.font.font_match_status,
        Some(void_pdf_core::text_edit::FontMatchStatus::Mapped)
    );
    assert_eq!(
        heading.font.resolved_standard_font.as_deref(),
        Some("Helvetica-Bold")
    );
    assert!(heading.font.is_bold, "heading should detect Bold=ON");
    assert!(!heading.font.is_italic);
    assert!((heading.font.size_pt - 28.0).abs() < 1.0, "expected ~28pt, got {}", heading.font.size_pt);
    assert_eq!(body.font.family, "Helvetica");
    assert!(!body.font.is_bold, "body should detect Bold=OFF");
    assert!(!body.font.is_italic, "body should detect Italic=OFF");

    let orig_bbox = heading.bbox;
    // Edit heading with explicit Bold -> Normal toggle and orange color.
    // Even if forced through Cover & Replace on a flipped CTM, it must stay at ~28pt near original bbox.
    let edited = worker.edit_text_span_styled(
        1,
        0,
        heading.id,
        "Northstar Design Co",
        Some(TextStyleOverride {
            font_family: Some("Helvetica".to_string()),
            font_size: None,
            color_rgb: Some([0.96, 0.62, 0.04]),
            bold: Some(false),
            italic: Some(false),
            selection_start: None,
            selection_end: None,
        }),
    )?;
    let updated = edited
        .page_text
        .spans
        .iter()
        .find(|s| s.text.contains("Northstar Design Co"))
        .ok_or("missing edited heading")?;
    eprintln!(
        "AFTER Bold->Normal: raw_font={} family={} bold={} italic={} size={:.2} bbox={:?} color={:?}",
        updated.font.base_font,
        updated.font.family,
        updated.font.is_bold,
        updated.font.is_italic,
        updated.font.size_pt,
        updated.bbox,
        updated.color_rgb
    );
    assert!(!updated.font.is_bold, "Bold -> Normal must persist as Regular");
    assert!((updated.font.size_pt - 28.0).abs() < 1.5, "size shrank to {}", updated.font.size_pt);
    assert!(
        (updated.bbox.left - orig_bbox.left).abs() < 4.0
            && (updated.bbox.top - orig_bbox.top).abs() < 6.0,
        "heading displaced: before={orig_bbox:?} after={:?}",
        updated.bbox
    );

    // Toggle Normal -> Italic, save, close, reopen and verify persistence on disk.
    let italic_edit = worker.edit_text_span_styled(
        1,
        0,
        updated.id,
        "Northstar Design Co",
        Some(TextStyleOverride {
            font_family: Some("Helvetica".to_string()),
            font_size: None,
            color_rgb: Some([0.96, 0.62, 0.04]),
            bold: Some(true),
            italic: Some(true),
            selection_start: None,
            selection_end: None,
        }),
    )?;
    let bold_italic = italic_edit
        .page_text
        .spans
        .iter()
        .find(|s| s.text.contains("Northstar Design Co"))
        .ok_or("missing bold+italic heading")?;
    assert!(bold_italic.font.is_bold && bold_italic.font.is_italic);

    let saved =
        std::env::temp_dir().join(format!("void-pdf-ctm-persist-{}.pdf", std::process::id()));
    worker.save_document(1, Some(saved.clone()))?;
    worker.close_document(1)?;
    worker.open_document(2, saved.clone())?;
    let reopened_spans = worker.extract_page_text(2, 0)?.spans;
    let persisted = reopened_spans
        .iter()
        .find(|s| s.text.contains("Northstar Design Co"))
        .ok_or("missing persisted heading after reopen")?;
    assert_eq!(persisted.font.base_font, "Helvetica-BoldOblique");
    assert!(persisted.font.is_bold && persisted.font.is_italic);
    assert!((persisted.font.size_pt - 28.0).abs() < 1.5);
    assert!((persisted.bbox.top - orig_bbox.top).abs() < 6.0);
    let _ = std::fs::remove_file(saved);
    Ok(())
}

fn count_patch_markers(pdf_bytes: &[u8]) -> TestResult<usize> {
    let doc = Document::load_mem(pdf_bytes)?;
    let page_id = *doc.get_pages().get(&1).ok_or("no page 1")?;
    let raw = doc.get_page_content(page_id);
    let content = Content::decode(&raw)?;
    Ok(content
        .operations
        .iter()
        .filter(|op| {
            op.operator == "BDC"
                && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"VoidTextPatch")
        })
        .count())
}

#[test]
fn partial_word_color_splits_into_prefix_selection_suffix() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let _pdfium_guard = pdfium_test_lock();
    let worker = RenderWorker::spawn()?;
    worker.open_document_bytes(1, build_chrome_ctm_invoice_doc()?)?;
    let heading = worker
        .extract_page_text(1, 0)?
        .spans
        .into_iter()
        .find(|s| s.text.contains("Northstar Design Co."))
        .ok_or("missing heading")?;
    let original_color = heading.color_rgb.unwrap_or([0.0, 0.0, 0.0]);

    let edited = worker.edit_text_span_styled(
        1,
        0,
        heading.id,
        heading.text.clone(),
        Some(TextStyleOverride {
            color_rgb: Some([0.9, 0.1, 0.1]),
            selection_start: Some(0),
            selection_end: Some(9), // "Northstar"
            ..Default::default()
        }),
    )?;
    let spans = &edited.page_text.spans;
    let sel = spans
        .iter()
        .find(|s| s.text.trim() == "Northstar")
        .ok_or("missing styled selection span")?;
    let suffix = spans
        .iter()
        .find(|s| s.text.contains("Design Co."))
        .ok_or("missing suffix span")?;
    assert_eq!(sel.color_rgb.map(|c| c[0] > 0.8), Some(true));
    assert_eq!(
        sel.font.resolved_standard_font.as_deref(),
        suffix.font.resolved_standard_font.as_deref(),
        "split segments should report a consistent fallback font badge"
    );
    let suffix_color = suffix.color_rgb.ok_or("suffix missing color")?;
    assert!(
        (suffix_color[0] - original_color[0]).abs() < 0.08
            && (suffix_color[1] - original_color[1]).abs() < 0.08
            && (suffix_color[2] - original_color[2]).abs() < 0.08,
        "suffix color drifted: orig={original_color:?} got={suffix_color:?}"
    );
    assert!(
        sel.bbox.right <= suffix.bbox.left + 4.0,
        "selection overlaps suffix: sel={:?} suffix={:?}",
        sel.bbox,
        suffix.bbox
    );
    Ok(())
}

#[test]
fn partial_word_font_and_bold_split_keeps_suffix_position() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let _pdfium_guard = pdfium_test_lock();
    let worker = RenderWorker::spawn()?;
    worker.open_document_bytes(1, build_chrome_ctm_invoice_doc()?)?;
    let heading = worker
        .extract_page_text(1, 0)?
        .spans
        .into_iter()
        .find(|s| s.text.contains("Northstar Design Co."))
        .ok_or("missing heading")?;

    let edited = worker.edit_text_span_styled(
        1,
        0,
        heading.id,
        heading.text.clone(),
        Some(TextStyleOverride {
            font_family: Some("Times-Roman".to_string()),
            bold: Some(true),
            selection_start: Some(0),
            selection_end: Some(9),
            ..Default::default()
        }),
    )?;
    let spans = &edited.page_text.spans;
    let sel = spans
        .iter()
        .find(|s| s.text.trim() == "Northstar")
        .ok_or("missing styled selection span")?;
    let suffix = spans
        .iter()
        .find(|s| s.text.contains("Design Co."))
        .ok_or("missing suffix span")?;
    assert_eq!(sel.font.family, "Times-Roman");
    assert!(sel.font.is_bold);
    assert_eq!(suffix.font.family, "Helvetica");
    assert!(suffix.font.is_bold, "original Inter-Bold suffix should stay bold");
    assert_eq!(
        sel.font.resolved_standard_font.as_deref(),
        Some("Times-Bold"),
        "selection fallback font badge"
    );
    assert_eq!(
        suffix.font.resolved_standard_font.as_deref(),
        Some("Helvetica-Bold"),
        "suffix fallback font badge"
    );
    assert!(sel.font.font_match_status.is_some());
    assert!(suffix.font.font_match_status.is_some());
    assert!(
        sel.bbox.right <= suffix.bbox.left + 2.0,
        "selection overlaps suffix: sel={:?} suffix={:?}",
        sel.bbox,
        suffix.bbox
    );
    Ok(())
}

#[test]
fn re_editing_split_segment_replaces_patch_without_dark_leak_or_shift() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let _pdfium_guard = pdfium_test_lock();
    let worker = RenderWorker::spawn()?;
    worker.open_document_bytes(1, build_chrome_ctm_invoice_doc()?)?;
    let heading = worker
        .extract_page_text(1, 0)?
        .spans
        .into_iter()
        .find(|s| s.text.contains("Northstar Design Co."))
        .ok_or("missing heading")?;

    let first = worker.edit_text_span_styled(
        1,
        0,
        heading.id,
        heading.text.clone(),
        Some(TextStyleOverride {
            color_rgb: Some([0.9, 0.1, 0.1]),
            selection_start: Some(0),
            selection_end: Some(9),
            ..Default::default()
        }),
    )?;
    let first_sel = first
        .page_text
        .spans
        .iter()
        .find(|s| s.text.trim() == "Northstar")
        .ok_or("missing first selection")?
        .clone();
    let first_suffix = first
        .page_text
        .spans
        .iter()
        .find(|s| s.text.contains("Design Co."))
        .ok_or("missing first suffix")?
        .clone();

    let second = worker.edit_text_span_styled(
        1,
        0,
        first_sel.id,
        first_sel.text.clone(),
        Some(TextStyleOverride {
            color_rgb: Some([0.1, 0.2, 0.9]),
            ..Default::default()
        }),
    )?;
    let second_sel = second
        .page_text
        .spans
        .iter()
        .find(|s| s.text.trim() == "Northstar")
        .ok_or("missing second selection")?;
    let second_suffix = second
        .page_text
        .spans
        .iter()
        .find(|s| s.text.contains("Design Co."))
        .ok_or("missing second suffix")?;
    assert_eq!(second_sel.color_rgb.map(|c| c[2] > 0.8), Some(true));
    assert!(
        (second_suffix.bbox.left - first_suffix.bbox.left).abs() < 0.5,
        "suffix shifted after re-edit: before={:?} after={:?}",
        first_suffix.bbox,
        second_suffix.bbox
    );

    let img = worker.render_page_rgba(1, 0, 1224)?;
    let scale = img.width as f32 / 612.0;
    let page_h = 792.0f32;
    let scan_left = ((second_sel.bbox.left - 4.0) * scale).max(0.0) as u32;
    let scan_right = ((first_suffix.bbox.left - 1.0) * scale).min(img.width as f32) as u32;
    let scan_top = ((page_h - second_sel.bbox.top - 4.0) * scale).max(0.0) as u32;
    let scan_bottom = ((page_h - second_sel.bbox.bottom + 4.0) * scale).min(img.height as f32) as u32;
    let mut dark_slate = 0usize;
    for y in scan_top..=scan_bottom.min(img.height - 1) {
        for x in scan_left..=scan_right.min(img.width - 1) {
            let i = ((y * img.width + x) * 4) as usize;
            let (r, g, b) = (img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]);
            if b < 100 && r < 80 && g < 80 {
                dark_slate += 1;
            }
        }
    }
    assert_eq!(dark_slate, 0, "dark slate ghost pixels leaked after re-edit");

    let saved = std::env::temp_dir().join(format!("void-pdf-split-reedit-{}.pdf", std::process::id()));
    worker.save_document(1, Some(saved.clone()))?;
    let saved_bytes = std::fs::read(&saved)?;
    assert_eq!(count_patch_markers(&saved_bytes)?, 1);
    let _ = std::fs::remove_file(saved);
    Ok(())
}

fn build_merged_invoice_doc() -> TestResult<Vec<u8>> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_bold = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "ABCDEF+Inter-Bold",
        "Encoding" => "WinAnsiEncoding",
    });
    // Dark slate #1e293b, split into two Tj ops so the extracted span is a merged line
    // and always takes the Cover & Replace path.
    let stream = "0.25 0 0 -0.25 0 792 cm \
                  q 0.118 0.161 0.231 rg BT /F1 112 Tf 1 0 0 -1 288 320 Tm (INVOICE ) Tj 1 0 0 -1 740 320 Tm (#2048) Tj ET Q";
    let content_id = doc.add_object(Stream::new(Dictionary::new(), stream.as_bytes().to_vec()));
    let page_id = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Resources" => dictionary! { "Font" => dictionary! { "F1" => font_bold } },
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
fn double_color_edit_has_no_dark_slivers_and_handles_serif_sans_switch() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let _pdfium_guard = pdfium_test_lock();
    let worker = RenderWorker::spawn()?;
    worker.open_document_bytes(1, build_merged_invoice_doc()?)?;
    let heading = worker
        .extract_page_text(1, 0)?
        .spans
        .into_iter()
        .find(|s| s.text.contains("INVOICE"))
        .ok_or("missing invoice span")?;

    // Edit 1: dark slate -> red, sans -> serif.
    let edit1 = worker.edit_text_span_styled(
        1,
        0,
        heading.id,
        heading.text.clone(),
        Some(TextStyleOverride {
            color_rgb: Some([0.9, 0.1, 0.1]),
            font_family: Some("Times-Roman".to_string()),
            ..Default::default()
        }),
    )?;
    let img1 = worker.render_page_rgba(1, 0, 1224)?;
    let mut slate1 = 0usize;
    let mut red1 = 0usize;
    for y in 0..img1.height {
        for x in 0..img1.width {
            let i = ((y * img1.width + x) * 4) as usize;
            let (r, g, b) = (img1.rgba[i], img1.rgba[i + 1], img1.rgba[i + 2]);
            if b > r.saturating_add(8) && r < 200 && g < 220 {
                slate1 += 1;
            }
            if r > 150 && g < 100 && b < 100 {
                red1 += 1;
            }
        }
    }
    assert_eq!(slate1, 0, "dark slate slivers leaked after first color edit");
    assert!(red1 > 100, "expected red glyph pixels after first edit, got {red1}");
    let selected1 = edit1
        .page_text
        .spans
        .iter()
        .find(|s| s.text.contains("INVOICE"))
        .ok_or("missing edited invoice")?;
    assert_eq!(selected1.font.family, "Times-Roman");

    // Edit 2: red -> black, serif -> sans.
    let edit2 = worker.edit_text_span_styled(
        1,
        0,
        selected1.id,
        selected1.text.clone(),
        Some(TextStyleOverride {
            color_rgb: Some([0.0, 0.0, 0.0]),
            font_family: Some("Helvetica".to_string()),
            ..Default::default()
        }),
    )?;
    let img2 = worker.render_page_rgba(1, 0, 1224)?;
    let mut slate2 = 0usize;
    let mut red2 = 0usize;
    let mut black2 = 0usize;
    for y in 0..img2.height {
        for x in 0..img2.width {
            let i = ((y * img2.width + x) * 4) as usize;
            let (r, g, b) = (img2.rgba[i], img2.rgba[i + 1], img2.rgba[i + 2]);
            if b > r.saturating_add(8) && r < 200 && g < 220 {
                slate2 += 1;
            }
            if r > 150 && g < 100 && b < 100 {
                red2 += 1;
            }
            if r < 60 && g < 60 && b < 60 {
                black2 += 1;
            }
        }
    }
    assert_eq!(slate2, 0, "dark slate slivers leaked outside black glyph band");
    assert_eq!(red2, 0, "stale red glyph pixels leaked after second edit");
    assert!(black2 > 100, "expected black glyph pixels, got {black2}");
    let selected2 = edit2
        .page_text
        .spans
        .iter()
        .find(|s| s.text.contains("INVOICE"))
        .ok_or("missing re-edited invoice")?;
    assert_eq!(selected2.font.family, "Helvetica");

    let saved = std::env::temp_dir().join(format!("void-pdf-double-color-{}.pdf", std::process::id()));
    worker.save_document(1, Some(saved.clone()))?;
    let bytes = std::fs::read(&saved)?;
    assert_eq!(count_patch_markers(&bytes)?, 1, "duplicate patch stacked after double edit");
    let _ = std::fs::remove_file(saved);
    Ok(())
}

fn build_unicode_doc() -> TestResult<Vec<u8>> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });
    // WinAnsi bytes: é=0xE9, em dash=0x97, è=0xE8.
    let stream = b"BT /F1 16 Tf 72 700 Td (Caf\xe9 \x97 Cr\xe8me) Tj ET".to_vec();
    let content_id = doc.add_object(Stream::new(Dictionary::new(), stream));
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

fn build_unicode_minus_doc(base_font: &str) -> TestResult<Vec<u8>> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let cmap = b"/CIDInit /ProcSet findresource begin\n\
12 dict begin\nbegincmap\n\
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n\
/CMapName /Adobe-Identity-UCS def /CMapType 2 def\n\
1 begincodespacerange\n<00> <FF>\nendcodespacerange\n\
2 beginbfchar\n<2D> <2212>\n<80> <2264>\nendbfchar\n\
endcmap CMapName currentdict /CMap defineresource pop end end\n"
        .to_vec();
    let cmap_id = doc.add_object(Stream::new(Dictionary::new(), cmap));
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => base_font,
        "Encoding" => "WinAnsiEncoding",
        "ToUnicode" => cmap_id,
    });
    let stream = b"BT /F1 16 Tf 72 700 Td (k - j \x80 2) Tj ET".to_vec();
    let content_id = doc.add_object(Stream::new(Dictionary::new(), stream));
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
fn editing_number_in_line_with_extracted_unicode_symbols_maps_to_winansi() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let _pdfium_guard = pdfium_test_lock();
    let worker = RenderWorker::spawn()?;

    // Direct WinAnsi font plus a subsetted font routed through Cover & Replace fallback.
    for (doc_id, base_font, expected_symbols) in [
        (1u64, "Helvetica", "k − j <= 3"),
        (2, "ABCDEF+Helvetica", "k - j <= 3"),
    ] {
        worker.open_document_bytes(doc_id, build_unicode_minus_doc(base_font)?)?;
        let span = worker
            .extract_page_text(doc_id, 0)?
            .spans
            .into_iter()
            .find(|s| s.text.contains("≤ 2"))
            .ok_or("missing unicode symbol span")?;
        assert_eq!(span.text, "k − j ≤ 2");

        let edit = worker.edit_text_span_styled(doc_id, 0, span.id, "k − j ≤ 3", None)?;
        assert!(
            edit.page_text
                .spans
                .iter()
                .any(|s| s.text == expected_symbols),
            "missing edited span after {base_font}: {:?}",
            edit.page_text
                .spans
                .iter()
                .map(|s| s.text.as_str())
                .collect::<Vec<_>>()
        );
    }
    Ok(())
}

fn edit_unicode_selection(
    worker: &RenderWorker,
    doc_id: u64,
    start: usize,
    end: usize,
    color: [f32; 3],
) -> TestResult<void_pdf_core::renderer::EditResult> {
    let span = worker
        .extract_page_text(doc_id, 0)?
        .spans
        .into_iter()
        .find(|s| s.text.contains("Caf"))
        .ok_or("missing unicode span")?;
    Ok(worker.edit_text_span_styled(
        doc_id,
        0,
        span.id,
        span.text.clone(),
        Some(TextStyleOverride {
            color_rgb: Some(color),
            selection_start: Some(start),
            selection_end: Some(end),
            ..Default::default()
        }),
    )?)
}

#[test]
fn partial_split_boundary_and_unicode_cases() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let _pdfium_guard = pdfium_test_lock();
    let worker = RenderWorker::spawn()?;

    // Full-range selection is indistinguishable from a full-span edit.
    worker.open_document_bytes(1, build_unicode_doc()?)?;
    let full = edit_unicode_selection(&worker, 1, 0, 12, [0.9, 0.1, 0.1])?;
    let full_span = full
        .page_text
        .spans
        .iter()
        .find(|s| s.text.contains("Café — Crème"))
        .ok_or("missing full edited span")?;
    assert_eq!(full_span.color_rgb.map(|c| c[0] > 0.8), Some(true));
    let saved = std::env::temp_dir().join(format!("void-pdf-unicode-full-{}.pdf", std::process::id()));
    worker.save_document(1, Some(saved.clone()))?;
    assert_eq!(count_patch_markers(&std::fs::read(&saved)?)?, 0);
    let _ = std::fs::remove_file(saved);

    // Start boundary: "Caf".
    worker.open_document_bytes(2, build_unicode_doc()?)?;
    let start_edit = edit_unicode_selection(&worker, 2, 0, 3, [0.9, 0.1, 0.1])?;
    let start_red: Vec<_> = start_edit
        .page_text
        .spans
        .iter()
        .filter(|s| s.color_rgb.is_some_and(|c| c[0] > 0.8 && c[1] < 0.3))
        .collect();
    assert_eq!(start_red.len(), 1, "expected exactly one styled span");
    assert_eq!(start_red[0].text.trim(), "Caf");
    assert!(start_edit
        .page_text
        .spans
        .iter()
        .any(|s| s.text.contains("— Crème")));

    // End boundary: "Crème".
    worker.open_document_bytes(3, build_unicode_doc()?)?;
    let end_edit = edit_unicode_selection(&worker, 3, 7, 12, [0.9, 0.1, 0.1])?;
    let end_red: Vec<_> = end_edit
        .page_text
        .spans
        .iter()
        .filter(|s| s.color_rgb.is_some_and(|c| c[0] > 0.8 && c[1] < 0.3))
        .collect();
    assert_eq!(end_red.len(), 1);
    assert_eq!(end_red[0].text.trim(), "Crème");
    assert!(end_edit
        .page_text
        .spans
        .iter()
        .any(|s| s.text.contains("Café")));

    // Em dash selection (index 5..6).
    worker.open_document_bytes(4, build_unicode_doc()?)?;
    let dash_edit = edit_unicode_selection(&worker, 4, 5, 6, [0.1, 0.2, 0.9])?;
    let dash_blue: Vec<_> = dash_edit
        .page_text
        .spans
        .iter()
        .filter(|s| s.color_rgb.is_some_and(|c| c[2] > 0.8 && c[0] < 0.3))
        .collect();
    assert_eq!(dash_blue.len(), 1);
    assert_eq!(dash_blue[0].text.trim(), "—");
    assert!(dash_edit.page_text.spans.iter().any(|s| s.text.contains("Café")));
    assert!(dash_edit.page_text.spans.iter().any(|s| s.text.contains("Crème")));

    // Accented é selection (index 3..4).
    worker.open_document_bytes(5, build_unicode_doc()?)?;
    let e_edit = edit_unicode_selection(&worker, 5, 3, 4, [0.9, 0.1, 0.1])?;
    let e_red: Vec<_> = e_edit
        .page_text
        .spans
        .iter()
        .filter(|s| s.color_rgb.is_some_and(|c| c[0] > 0.8 && c[1] < 0.3))
        .collect();
    assert_eq!(e_red.len(), 1);
    assert_eq!(e_red[0].text.trim(), "é");
    assert!(e_edit.page_text.spans.iter().any(|s| s.text.contains("Caf")));
    assert!(e_edit
        .page_text
        .spans
        .iter()
        .any(|s| s.text.contains("Crème")));
    Ok(())
}

#[test]
fn cover_patch_with_unwrapped_flipped_ctm_renders_upright_at_original_bbox() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let _pdfium_guard = pdfium_test_lock();
    let mut doc = Document::load_mem(&build_chrome_ctm_invoice_doc()?)?;
    // Simulate Cover & Replace directly on top of an unbalanced/top-level flipped CTM stream.
    let style = void_pdf_core::ocr::OcrCoverStyle {
        bg_rgb: [1.0, 1.0, 1.0],
        fg_rgb: [0.96, 0.62, 0.04],
        font_family: void_pdf_core::ocr::Standard14Font::HelveticaBold,
        font_size: 28.0,
    };
    let target = void_pdf_core::text_edit::PdfRect::new(72.0, 704.0, 340.0, 736.0);
    void_pdf_core::ocr::cover_and_replace_text(&mut doc, 0, target, "Patched Title", &style)?;

    let mut out = Vec::new();
    doc.save_to(&mut out)?;
    let worker = RenderWorker::spawn()?;
    worker.open_document_bytes(1, out)?;
    let spans = worker.extract_page_text(1, 0)?.spans;
    let patched = spans
        .iter()
        .find(|s| s.text.contains("Patched Title"))
        .ok_or("missing Patched Title")?;
    assert!(
        (patched.font.size_pt - 28.0).abs() < 1.0,
        "cover patch shrunk to {}pt under flipped CTM",
        patched.font.size_pt
    );
    assert!(
        (patched.bbox.left - 72.0).abs() < 4.0 && (patched.bbox.bottom - 704.0).abs() < 10.0,
        "cover patch displaced to {:?}",
        patched.bbox
    );
    assert!(patched.font.is_bold);
    Ok(())
}

#[test]
fn undo_and_redo_survive_save_with_standard_fonts() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let _pdfium_guard = pdfium_test_lock();
    let worker = RenderWorker::spawn()?;
    worker.open_document_bytes(1, build_two_page_merged_line_doc()?)?;
    let line = worker
        .extract_page_text(1, 0)?
        .spans
        .into_iter()
        .find(|s| s.text.contains("Hello") && s.text.contains("World"))
        .ok_or("missing merged line")?;
    worker.edit_text_span_styled(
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
            selection_start: None,
            selection_end: None,
        }),
    )?;
    let after_edit_png = worker.render_page_png(1, 0, 100)?.png_bytes;
    let saved = std::env::temp_dir().join(format!("void-pdf-undo-save-{}.pdf", std::process::id()));
    worker.save_document(1, Some(saved.clone()))?;
    // Saving must NOT discard the undo stack: undo reverts to the pre-edit render,
    // and redo re-applies the edit render.
    let undo = worker.undo(1)?;
    assert!(undo.can_redo, "undo after save must keep redo history");
    let undone_png = worker.render_page_png(1, 0, 100)?.png_bytes;
    assert_ne!(undone_png, after_edit_png, "undo after save did not revert");
    let redo = worker.redo(1)?;
    assert!(!redo.can_redo || redo.can_undo, "redo after undo must restore undo history");
    let redone_png = worker.render_page_png(1, 0, 100)?.png_bytes;
    assert_eq!(redone_png, after_edit_png, "redo after save did not reapply");
    let _ = std::fs::remove_file(saved);
    Ok(())
}
