//! Phase 5 integration tests via `RenderWorker` (page organizer, split/merge,
//! markup annotations, text styling, text boxes, outline extraction, and PNG export).
//!
//! Runs sequentially in one `#[test]` because PDFium is not thread-safe.

use std::error::Error;

use lopdf::content::Content;
use lopdf::{Dictionary, Document, Object, Stream, dictionary};
use void_pdf_core::pdfium::locate_library;
use void_pdf_core::renderer::{AnnotationKind, RenderWorker, TextStyleOverride};
use void_pdf_core::text_edit::PdfRect;

type TestResult<T = ()> = Result<T, Box<dyn Error>>;

fn pdfium_available() -> TestResult<bool> {
    match locate_library() {
        Ok(_) => Ok(true),
        Err(err) => {
            if std::env::var_os("PDFIUM_REQUIRE").is_some() {
                return Err(format!("PDFium is required but unavailable: {err}").into());
            }
            eprintln!("SKIP phase 5 PDFium checks: {err}");
            Ok(false)
        }
    }
}

fn build_doc_with_pages(labels: &[&str], with_outline: bool) -> TestResult<Vec<u8>> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });

    let mut page_ids = Vec::with_capacity(labels.len());
    for label in labels {
        let stream = format!("BT /F1 16 Tf 72 700 Td ({label}) Tj ET");
        let content_id = doc.add_object(Stream::new(Dictionary::new(), stream.into_bytes()));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => dictionary! { "Font" => dictionary! { "F1" => font_id } },
            "Contents" => content_id,
        });
        page_ids.push(page_id);
    }

    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => page_ids.iter().copied().map(Object::Reference).collect::<Vec<_>>(),
            "Count" => page_ids.len() as i64,
        }),
    );

    let mut catalog = dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    };

    if with_outline && page_ids.len() >= 2 {
        let outlines_id = doc.new_object_id();
        let top1_id = doc.new_object_id();
        let child_id = doc.new_object_id();
        let top2_id = doc.new_object_id();

        doc.objects.insert(
            child_id,
            Object::Dictionary(dictionary! {
                "Title" => Object::string_literal("Section 1.1"),
                "Parent" => top1_id,
                "Dest" => vec![Object::Reference(page_ids[1]), Object::Name(b"Fit".to_vec())],
            }),
        );
        doc.objects.insert(
            top1_id,
            Object::Dictionary(dictionary! {
                "Title" => Object::string_literal("Chapter 1"),
                "Parent" => outlines_id,
                "Next" => top2_id,
                "First" => child_id,
                "Last" => child_id,
                "Count" => 1i64,
                "Dest" => vec![Object::Reference(page_ids[0]), Object::Name(b"Fit".to_vec())],
            }),
        );
        doc.objects.insert(
            top2_id,
            Object::Dictionary(dictionary! {
                "Title" => Object::string_literal("Chapter 2"),
                "Parent" => outlines_id,
                "Prev" => top1_id,
                "Dest" => vec![Object::Reference(page_ids[page_ids.len() - 1]), Object::Name(b"Fit".to_vec())],
            }),
        );
        doc.objects.insert(
            outlines_id,
            Object::Dictionary(dictionary! {
                "Type" => "Outlines",
                "First" => top1_id,
                "Last" => top2_id,
                "Count" => 2i64,
            }),
        );
        catalog.set("Outlines", outlines_id);
    }

    let catalog_id = doc.add_object(catalog);
    doc.trailer.set("Root", catalog_id);

    let mut bytes = Vec::new();
    doc.save_to(&mut bytes)?;
    Ok(bytes)
}

#[test]
fn phase5_organizer_annotations_styling_outline_and_export() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }

    let worker = RenderWorker::spawn()?;
    let temp_dir = std::env::temp_dir().join(format!("void-pdf-phase5-{}", std::process::id()));
    std::fs::create_dir_all(&temp_dir)?;

    // 1. Page organizer: rotate, reorder, delete, and last-page rejection.
    let bytes3 = build_doc_with_pages(&["Page One", "Page Two", "Page Three"], false)?;
    worker.open_document_bytes(1, bytes3)?;
    assert!(worker.get_outline(1)?.is_empty());

    let rot_meta = worker.rotate_page(1, 0, 90)?;
    assert_eq!(rot_meta.pages[0].geometry.rotation().degrees(), 90);

    let reordered = worker.reorder_pages(1, vec![2, 0, 1])?;
    assert_eq!(reordered.pages.len(), 3);
    let p0_text = worker.extract_page_text(1, 0)?;
    assert!(p0_text.spans.iter().any(|s| s.text == "Page Three"));

    let deleted = worker.delete_pages(1, vec![1, 2])?;
    assert_eq!(deleted.pages.len(), 1);
    assert!(worker.delete_pages(1, vec![0]).is_err());

    // Split & merge on disk.
    let split_src = build_doc_with_pages(&["Split A", "Split B", "Split C"], true)?;
    worker.open_document_bytes(2, split_src)?;
    let outline = worker.get_outline(2)?;
    assert_eq!(outline.len(), 2);
    assert_eq!(outline[0].title, "Chapter 1");
    assert_eq!(outline[0].page_index, Some(0));
    assert_eq!(outline[0].children.len(), 1);
    assert_eq!(outline[0].children[0].title, "Section 1.1");
    assert_eq!(outline[0].children[0].page_index, Some(1));
    assert_eq!(outline[1].title, "Chapter 2");
    assert_eq!(outline[1].page_index, Some(2));

    let split_out = temp_dir.join("split.pdf");
    worker.split_document(2, "1, 3".to_string(), split_out.clone())?;
    assert!(split_out.is_file());
    let split_meta = worker.open_document(3, split_out.clone())?;
    assert_eq!(split_meta.pages.len(), 2);
    worker.close_document(3)?;

    let merge_src_b = build_doc_with_pages(&["Merge Tail"], false)?;
    let merge_b_path = temp_dir.join("merge_b.pdf");
    std::fs::write(&merge_b_path, &merge_src_b)?;
    let merged_out = temp_dir.join("merged.pdf");
    worker.merge_documents(
        vec![split_out.clone(), merge_b_path.clone()],
        merged_out.clone(),
    )?;
    let merged_meta = worker.open_document(4, merged_out.clone())?;
    assert_eq!(merged_meta.pages.len(), 3);
    worker.close_document(4)?;
    worker.close_document(1)?;

    // 2. Markup annotations: Highlight, Underline, StrikeOut + Save/Reopen + Undo.
    let annot_pdf = temp_dir.join("annots.pdf");
    let before_annot_png = worker.render_page_png(2, 0, 100)?.png_bytes;
    let rect = PdfRect::new(72.0, 696.0, 140.0, 714.0);
    let hi = worker.add_annotation(2, 0, AnnotationKind::Highlight, vec![rect], [1.0, 0.9, 0.2])?;
    assert!(hi.edit.is_dirty);
    let ul = worker.add_annotation(2, 0, AnnotationKind::Underline, vec![rect], [0.2, 0.5, 1.0])?;
    let st = worker.add_annotation(2, 0, AnnotationKind::StrikeOut, vec![rect], [0.9, 0.2, 0.2])?;
    let after_annot_png = worker.render_page_png(2, 0, 100)?.png_bytes;
    assert_ne!(before_annot_png, after_annot_png);

    // Listing returns existing indirect markup annotations in document order.
    let listed = worker.list_page_annotations(2, 0)?;
    assert_eq!(listed.len(), 3);
    assert_eq!(
        listed.iter().map(|a| a.kind).collect::<Vec<_>>(),
        vec![
            AnnotationKind::Highlight,
            AnnotationKind::Underline,
            AnnotationKind::StrikeOut,
        ]
    );
    assert_eq!(listed[0].annot_id, hi.annot_id);
    assert_eq!(listed[1].annot_id, ul.annot_id);
    assert_eq!(listed[2].annot_id, st.annot_id);
    assert_eq!(listed[0].rects, vec![rect]);
    assert!(worker.list_page_annotations(2, 99).is_err());

    worker.save_document(2, Some(annot_pdf.clone()))?;
    let reopened_lopdf = lopdf::Document::load(&annot_pdf)?;
    let page_id = *reopened_lopdf.get_pages().get(&1).ok_or("missing page 1")?;
    let annots_arr = reopened_lopdf
        .get_dictionary(page_id)?
        .get(b"Annots")?
        .as_array()?;
    assert_eq!(annots_arr.len(), 3);
    let subtypes: Vec<&str> = annots_arr
        .iter()
        .filter_map(|o| o.as_reference().ok())
        .filter_map(|id| reopened_lopdf.get_dictionary(id).ok())
        .filter_map(|d| d.get(b"Subtype").ok()?.as_name().ok())
        .filter_map(|n| std::str::from_utf8(n).ok())
        .collect();
    assert_eq!(subtypes, vec!["Highlight", "Underline", "StrikeOut"]);

    // Undo reverses the last annotation cleanly.
    let undone_annot = worker.undo(2)?;
    assert!(undone_annot.is_dirty);
    let after_undo = worker.list_page_annotations(2, 0)?;
    assert_eq!(after_undo.len(), 2);
    assert_eq!(after_undo[1].annot_id, ul.annot_id);

    // Remove an annotation by id, then verify Undo/Redo restore and re-remove it.
    let removed = worker.remove_annotation(2, 0, ul.annot_id)?;
    assert!(removed.is_dirty);
    let after_remove = worker.list_page_annotations(2, 0)?;
    assert_eq!(after_remove.len(), 1);
    assert_eq!(after_remove[0].annot_id, hi.annot_id);

    worker.undo(2)?;
    let after_remove_undo = worker.list_page_annotations(2, 0)?;
    assert_eq!(after_remove_undo.len(), 2);
    assert_eq!(after_remove_undo[1].annot_id, ul.annot_id);
    assert_eq!(after_remove_undo[1].kind, AnnotationKind::Underline);
    assert_eq!(after_remove_undo[1].rects, vec![rect]);

    worker.redo(2)?;
    let after_remove_redo = worker.list_page_annotations(2, 0)?;
    assert_eq!(after_remove_redo.len(), 1);
    assert_eq!(after_remove_redo[0].kind, AnnotationKind::Highlight);

    worker.save_document(2, Some(annot_pdf.clone()))?;
    let removed_lopdf = lopdf::Document::load(&annot_pdf)?;
    let removed_page_id = *removed_lopdf
        .get_pages()
        .get(&1)
        .ok_or("missing page 1 after removal")?;
    let remaining = removed_lopdf
        .get_dictionary(removed_page_id)?
        .get(b"Annots")?
        .as_array()?;
    assert_eq!(remaining.len(), 1);
    let remaining_subtype = remaining[0]
        .as_reference()
        .ok()
        .and_then(|id| removed_lopdf.get_dictionary(id).ok())
        .and_then(|d| d.get(b"Subtype").ok()?.as_name().ok())
        .and_then(|n| std::str::from_utf8(n).ok());
    assert_eq!(remaining_subtype, Some("Highlight"));

    // 3. Text style override (color_rgb + font_family + font_size) + no q/Q inside BT...ET.
    let style_src = build_doc_with_pages(&["Hello Style"], false)?;
    worker.open_document_bytes(5, style_src)?;
    let before_style_png = worker.render_page_png(5, 0, 100)?.png_bytes;
    let span = worker.extract_page_text(5, 0)?.spans.remove(0);
    let styled_res = worker.edit_text_span_styled(
        5,
        0,
        span.id,
        "Styled Text",
        Some(TextStyleOverride {
            font_family: Some("Times-Roman".to_string()),
            font_size: Some(22.0),
            color_rgb: Some([0.85, 0.1, 0.1]),
            ..Default::default()
        }),
    )?;
    assert!(styled_res.is_dirty);
    let after_style_png = worker.render_page_png(5, 0, 100)?.png_bytes;
    assert_ne!(before_style_png, after_style_png);

    // Verify no `q`/`Q` operators were inserted inside `BT...ET`.
    let styled_path = temp_dir.join("styled.pdf");
    worker.save_document(5, Some(styled_path.clone()))?;
    let styled_doc = lopdf::Document::load(&styled_path)?;
    let spid = *styled_doc
        .get_pages()
        .get(&1)
        .ok_or("missing styled page")?;
    let raw_stream = styled_doc.get_page_content(spid);
    let decoded = Content::decode(&raw_stream)?;
    let mut in_bt = false;
    for op in &decoded.operations {
        if op.operator == "BT" {
            in_bt = true;
        } else if op.operator == "ET" {
            in_bt = false;
        } else if in_bt {
            assert!(
                op.operator != "q" && op.operator != "Q",
                "found q/Q inside BT...ET"
            );
        }
    }

    // 4. Add text box: searchable and survives Save & Reopen.
    let added = worker.add_text_box(
        5,
        0,
        72.0,
        500.0,
        "Added Note",
        "Courier",
        14.0,
        [0.0, 0.35, 0.8],
        false,
        false,
    )?;
    assert!(
        added
            .page_text
            .spans
            .iter()
            .any(|s| s.text.contains("Added Note"))
    );
    let hits = worker.search_document(5, "Added Note".to_string(), false)?;
    assert_eq!(hits.len(), 1);

    // Bold + italic text box uses the BoldOblique Standard-14 variant.
    let added_bi = worker.add_text_box(
        5,
        0,
        72.0,
        460.0,
        "Bold Italic Note",
        "Courier",
        12.0,
        [0.1, 0.1, 0.1],
        true,
        true,
    )?;
    assert!(added_bi.is_dirty);
    let hits_bi = worker.search_document(5, "Bold Italic Note".to_string(), false)?;
    assert_eq!(hits_bi.len(), 1);
    worker.save_document(5, Some(styled_path.clone()))?;
    worker.save_document(5, Some(styled_path.clone()))?;
    worker.open_document(6, styled_path.clone())?;
    let hits_reopened = worker.search_document(6, "Added Note".to_string(), false)?;
    assert_eq!(hits_reopened.len(), 1);
    worker.close_document(6)?;

    // 5. Export page as PNG.
    let png_out = temp_dir.join("page0.png");
    worker.export_page_png(5, 0, 2.0, png_out.clone())?;
    let png_bytes = std::fs::read(&png_out)?;
    assert!(png_bytes.len() > 100);
    assert_eq!(&png_bytes[..8], b"\x89PNG\r\n\x1a\n");

    worker.close_document(2)?;
    worker.close_document(5)?;
    worker.shutdown();

    let _ = std::fs::remove_dir_all(&temp_dir);
    Ok(())
}
