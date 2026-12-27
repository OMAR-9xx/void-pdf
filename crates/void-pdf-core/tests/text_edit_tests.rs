//! Integration tests for Phase 4.1 text extraction and hit-testing via `RenderWorker`.
//!
//! PDFium is not thread-safe, so all PDFium checks run sequentially in one `#[test]`
//! using a single worker. When PDFium is missing the test prints a notice and passes,
//! unless `PDFIUM_REQUIRE=1` is set.

use std::error::Error;

use lopdf::{Dictionary, Document, Object, Stream, dictionary};
use void_pdf_core::error::AppError;
use void_pdf_core::pdfium::locate_library;
use void_pdf_core::renderer::{Point, RenderWorker, ScreenRect};
use void_pdf_core::text_edit::{Editability, PdfRect};

type TestResult<T = ()> = Result<T, Box<dyn Error>>;

fn pdfium_available() -> TestResult<bool> {
    match locate_library() {
        Ok(_) => Ok(true),
        Err(err) => {
            if std::env::var_os("PDFIUM_REQUIRE").is_some() {
                return Err(format!("PDFium is required but unavailable: {err}").into());
            }
            eprintln!("SKIP text edit extraction checks: {err}");
            Ok(false)
        }
    }
}

/// Builds a 3-page PDF fixture:
/// - page 0: multi-line text with a multi-span line and a second font (`/F2`)
/// - page 1: rotated 90 degrees with a text span
/// - page 2: empty page with no content stream
fn text_fixture_pdf() -> TestResult<Vec<u8>> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();

    let f1_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });
    let f2_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "ABCDEF+Courier",
        "Encoding" => "WinAnsiEncoding",
    });

    let p0_content = doc.add_object(Stream::new(
        Dictionary::new(),
        b"BT /F1 16 Tf 72 700 Td (Heading Line) Tj ET\n\
          BT /F1 12 Tf 72 650 Td (First ) Tj ET\n\
          BT /F1 12 Tf 115 650 Td (Second) Tj ET\n\
          BT /F2 11 Tf 72 600 Td (Subsetted Run) Tj ET"
            .to_vec(),
    ));
    let p0 = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Resources" => dictionary! {
            "Font" => dictionary! { "F1" => f1_id, "F2" => f2_id },
        },
        "Contents" => p0_content,
    });

    let p1_content = doc.add_object(Stream::new(
        Dictionary::new(),
        b"BT /F1 14 Tf 100 300 Td (Rotated Span) Tj ET".to_vec(),
    ));
    let p1 = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 400.into(), 600.into()],
        "Rotate" => 90i64,
        "Resources" => dictionary! {
            "Font" => dictionary! { "F1" => f1_id },
        },
        "Contents" => p1_content,
    });

    let p2 = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 300.into(), 400.into()],
    });

    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![Object::Reference(p0), Object::Reference(p1), Object::Reference(p2)],
            "Count" => 3i64,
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
fn render_worker_extracts_multiline_rotated_and_empty_pages() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }

    let worker = RenderWorker::spawn()?;
    let meta = worker.open_document_bytes(10, text_fixture_pdf()?)?;
    assert_eq!(meta.pages.len(), 3);

    // Page 0: multi-line + multi-span line + subsetted font fallback classification.
    let map0 = worker.extract_page_text(10, 0)?;
    assert_eq!(map0.page_index, 0);
    let texts: Vec<&str> = map0.spans.iter().map(|s| s.text.as_str()).collect();
    assert_eq!(texts.len(), 4, "unexpected spans: {texts:?}");
    assert_eq!(texts[0], "Heading Line");
    assert_eq!(texts[1].trim(), "First");
    assert_eq!(texts[2], "Second");
    assert_eq!(texts[3], "Subsetted Run");

    for span in &map0.spans {
        assert!(span.bbox.width() > 0.0, "zero width on {:?}", span.text);
        assert!(span.bbox.height() > 0.0, "zero height on {:?}", span.text);
        assert!(
            span.id.stream_op_index.is_some(),
            "missing stream_op_index on {:?}",
            span.text
        );
    }

    // Standard non-subset WinAnsi font is directly editable; subsetted font requests fallback.
    assert_eq!(map0.spans[0].font.resource_name.as_deref(), Some("/F1"));
    assert_eq!(map0.spans[0].font.base_font, "Helvetica");
    assert_eq!(map0.spans[0].editability, Editability::Direct);
    assert!(map0.spans[3].font.is_subset);
    assert_eq!(map0.spans[3].font.resource_name.as_deref(), Some("/F2"));
    assert!(matches!(
        map0.spans[3].editability,
        Editability::RequiresFontFallback { .. }
    ));

    // Hit-test the center of "Second" and miss far away.
    let target = &map0.spans[2];
    let center = Point::new(
        (target.bbox.left + target.bbox.right) * 0.5,
        (target.bbox.bottom + target.bbox.top) * 0.5,
    );
    let hit = map0.hit_test(center, 2.0).ok_or("expected hit on Second")?;
    assert_eq!(hit.id, target.id);
    assert!(map0.hit_test(Point::new(590.0, 50.0), 2.0).is_none());

    // Page 1: rotated 90 degrees still extracts PDF-space bbox and round-trips screen coords.
    let map1 = worker.extract_page_text(10, 1)?;
    assert_eq!(map1.spans.len(), 1);
    assert_eq!(map1.spans[0].text, "Rotated Span");
    assert!(map1.spans[0].bbox.width() > 0.0 && map1.spans[0].bbox.height() > 0.0);
    let g1 = meta.pages[1].geometry;
    let screen_page = ScreenRect::new(0.0, 0.0, g1.display_width(), g1.display_height());
    let screen_box = map1.spans[0].bbox.to_screen_rect(&g1, screen_page);
    let back = PdfRect::from_screen_rect(screen_box, &g1, screen_page);
    assert!((back.left - map1.spans[0].bbox.left).abs() < 1e-2);
    assert!((back.bottom - map1.spans[0].bbox.bottom).abs() < 1e-2);
    assert!((back.right - map1.spans[0].bbox.right).abs() < 1e-2);
    assert!((back.top - map1.spans[0].bbox.top).abs() < 1e-2);

    // Page 2: empty page returns empty map cleanly.
    let map2 = worker.extract_page_text(10, 2)?;
    assert_eq!(map2.page_index, 2);
    assert!(map2.spans.is_empty());

    // Out-of-range page and closed document return structured errors.
    assert!(matches!(
        worker.extract_page_text(10, 99),
        Err(AppError::InvalidInput(_))
    ));
    worker.close_document(10)?;
    assert!(matches!(
        worker.extract_page_text(10, 0),
        Err(AppError::InvalidInput(_))
    ));

    // Phase 4.2: direct edit + pixel diff, subsetted fallback, undo/redo, atomic save & overwrite.
    let mut doc_bytes_source = Document::with_version("1.5");
    let pages_id = doc_bytes_source.new_object_id();
    let f1_id = doc_bytes_source.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });
    let f2_id = doc_bytes_source.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "ABCDEF+Courier",
        "Encoding" => "WinAnsiEncoding",
    });
    let p0_content = doc_bytes_source.add_object(Stream::new(
        Dictionary::new(),
        b"BT /F1 16 Tf 72 700 Td (Heading Line) Tj ET\n\
          BT /F2 12 Tf 72 640 Td (Subset First) Tj ET\n\
          BT /F1 12 Tf 72 600 Td (Second Intact) Tj ET"
            .to_vec(),
    ));
    let p0 = doc_bytes_source.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Resources" => dictionary! {
            "Font" => dictionary! { "F1" => f1_id, "F2" => f2_id },
        },
        "Contents" => p0_content,
    });
    doc_bytes_source.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![Object::Reference(p0)],
            "Count" => 1i64,
        }),
    );
    let catalog_id = doc_bytes_source.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    doc_bytes_source.trailer.set("Root", catalog_id);
    let mut edit_fixture = Vec::new();
    doc_bytes_source.save_to(&mut edit_fixture)?;

    worker.open_document_bytes(20, edit_fixture)?;
    let png_before = worker.render_page_png(20, 0, 100)?;
    let before_map = worker.extract_page_text(20, 0)?;
    assert_eq!(before_map.spans.len(), 3);

    // 1. Direct edit + PNG pixel diff.
    let direct_id = before_map.spans[0].id;
    let direct_res = worker.edit_text_span(20, 0, direct_id, "Edited Title!")?;
    assert!(direct_res.is_dirty);
    assert!(direct_res.can_undo);
    assert!(!direct_res.can_redo);
    let direct_texts: Vec<&str> = direct_res
        .page_text
        .spans
        .iter()
        .map(|s| s.text.as_str())
        .collect();
    assert!(direct_texts.contains(&"Edited Title!"));
    assert!(!direct_texts.contains(&"Heading Line"));

    let png_after = worker.render_page_png(20, 0, 100)?;
    assert_ne!(
        png_before.png_bytes.as_ref(),
        png_after.png_bytes.as_ref(),
        "re-rendered PNG bytes should differ after edit"
    );

    // 2. Undo & Redo roundtrip on the direct edit.
    let undone = worker.undo(20)?;
    assert!(!undone.is_dirty);
    assert!(!undone.can_undo);
    assert!(undone.can_redo);
    assert_eq!(undone.page_text.spans[0].text, "Heading Line");

    let redone = worker.redo(20)?;
    assert!(redone.is_dirty);
    assert!(redone.can_undo);
    assert!(!redone.can_redo);
    assert_eq!(redone.page_text.spans[0].text, "Edited Title!");

    // 3. Subsetted font fallback keeps sibling span intact.
    let subset_span = redone
        .page_text
        .spans
        .iter()
        .find(|s| s.text == "Subset First")
        .ok_or("missing subset span")?;
    assert!(matches!(
        subset_span.editability,
        Editability::RequiresFontFallback { .. }
    ));
    let fallback_res = worker.edit_text_span(20, 0, subset_span.id, "Fallback Updated")?;
    let fallback_texts: Vec<&str> = fallback_res
        .page_text
        .spans
        .iter()
        .map(|s| s.text.as_str())
        .collect();
    assert!(
        fallback_texts.contains(&"Fallback Updated"),
        "missing updated fallback text: {fallback_texts:?}"
    );
    assert!(
        fallback_texts.contains(&"Second Intact"),
        "sibling span was corrupted: {fallback_texts:?}"
    );
    assert!(fallback_texts.contains(&"Edited Title!"));

    // 4. Atomic Save & Reopen + overwrite existing file on Windows.
    let temp_dir = std::env::temp_dir().join(format!("void-pdf-phase42-{}", std::process::id()));
    std::fs::create_dir_all(&temp_dir)?;
    let save_path = temp_dir.join("edited.pdf");

    let saved = worker.save_document(20, Some(save_path.clone()))?;
    assert_eq!(saved, save_path);
    assert!(save_path.is_file());

    // Reopen as a fresh doc_id and verify edits persisted.
    worker.open_document(21, save_path.clone())?;
    let reopened = worker.extract_page_text(21, 0)?;
    let reopened_texts: Vec<&str> = reopened.spans.iter().map(|s| s.text.as_str()).collect();
    assert!(reopened_texts.contains(&"Edited Title!"));
    assert!(reopened_texts.contains(&"Fallback Updated"));
    assert!(reopened_texts.contains(&"Second Intact"));
    worker.close_document(21)?;

    // Edit again and overwrite the existing file via save_document(doc_id, None).
    let target_again = fallback_res
        .page_text
        .spans
        .iter()
        .find(|s| s.text == "Second Intact")
        .ok_or("missing Second Intact span")?
        .id;
    let overwrite_edit = worker.edit_text_span(20, 0, target_again, "Overwritten OK")?;
    assert!(overwrite_edit.is_dirty);
    let overwritten_path = worker.save_document(20, None)?;
    assert_eq!(overwritten_path, save_path);

    // Undoing after save must now report dirty because saved_state_id moved forward.
    let post_save_undo = worker.undo(20)?;
    assert!(post_save_undo.is_dirty);
    // Redoing back to the saved state clears dirty.
    let post_save_redo = worker.redo(20)?;
    assert!(!post_save_redo.is_dirty);

    worker.open_document(22, save_path.clone())?;
    let reopened2 = worker.extract_page_text(22, 0)?;
    let reopened2_texts: Vec<&str> = reopened2.spans.iter().map(|s| s.text.as_str()).collect();
    assert!(reopened2_texts.contains(&"Overwritten OK"));
    worker.close_document(22)?;
    worker.close_document(20)?;

    let _ = std::fs::remove_file(&save_path);
    let _ = std::fs::remove_dir(&temp_dir);

    // 5. CID/Identity-H hex-encoded text span with `/ToUnicode` CMap: extract, edit, and delete ("").
    let mut cid_doc = Document::with_version("1.5");
    let cid_pages_id = cid_doc.new_object_id();
    let tounicode_cmap = br#"/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CMapName /VoidTest def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
5 beginbfchar
<0001> <0048>
<0002> <0065>
<0003> <006C>
<0004> <006F>
<0005> <00E9>
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end"#;
    let tounicode_id = cid_doc.add_object(Stream::new(Dictionary::new(), tounicode_cmap.to_vec()));
    let cid_font_id = cid_doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "CIDFontType2",
        "BaseFont" => "ABCDEF+HelvCID",
        "CIDSystemInfo" => dictionary! {
            "Registry" => Object::string_literal("Adobe"),
            "Ordering" => Object::string_literal("Identity"),
            "Supplement" => 0i64,
        },
        "DW" => 600i64,
    });
    let type0_id = cid_doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type0",
        "BaseFont" => "ABCDEF+HelvCID",
        "Encoding" => "Identity-H",
        "DescendantFonts" => vec![Object::Reference(cid_font_id)],
        "ToUnicode" => tounicode_id,
    });
    let f_std_id = cid_doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });
    // `<000100020003000300040005>` decodes via `/ToUnicode` to "Helloé".
    let cid_content = cid_doc.add_object(Stream::new(
        Dictionary::new(),
        b"BT /F0 14 Tf 72 700 Td <000100020003000300040005> Tj ET\n\
          BT /F1 12 Tf 72 650 Td (Sibling OK) Tj ET"
            .to_vec(),
    ));
    let cid_page = cid_doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => cid_pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Resources" => dictionary! {
            "Font" => dictionary! { "F0" => type0_id, "F1" => f_std_id },
        },
        "Contents" => cid_content,
    });
    cid_doc.objects.insert(
        cid_pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![Object::Reference(cid_page)],
            "Count" => 1i64,
        }),
    );
    let cid_catalog = cid_doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => cid_pages_id,
    });
    cid_doc.trailer.set("Root", cid_catalog);
    let mut cid_bytes = Vec::new();
    cid_doc.save_to(&mut cid_bytes)?;

    worker.open_document_bytes(30, cid_bytes)?;
    let cid_map = worker.extract_page_text(30, 0)?;
    let cid_span = cid_map
        .spans
        .iter()
        .find(|s| s.font.encoding.as_deref() == Some("Identity-H"))
        .ok_or("expected mapped Identity-H span")?;
    assert!(
        cid_span.id.stream_op_index.is_some(),
        "CID/ToUnicode span should map to a stream operator"
    );
    assert!(matches!(
        cid_span.editability,
        Editability::RequiresFontFallback { .. }
    ));

    let cid_edited = worker.edit_text_span(30, 0, cid_span.id, "Bonjour")?;
    let cid_texts: Vec<&str> = cid_edited
        .page_text
        .spans
        .iter()
        .map(|s| s.text.as_str())
        .collect();
    assert!(
        cid_texts.contains(&"Bonjour"),
        "expected Bonjour after CID edit: {cid_texts:?}"
    );
    assert!(
        cid_texts.contains(&"Sibling OK"),
        "sibling span missing after CID edit: {cid_texts:?}"
    );

    // Delete the edited span with empty string `""`.
    let bonjour_id = cid_edited
        .page_text
        .spans
        .iter()
        .find(|s| s.text == "Bonjour")
        .ok_or("missing Bonjour span")?
        .id;
    let cid_deleted = worker.edit_text_span(30, 0, bonjour_id, "")?;
    let deleted_texts: Vec<&str> = cid_deleted
        .page_text
        .spans
        .iter()
        .map(|s| s.text.as_str())
        .collect();
    assert!(
        !deleted_texts.contains(&"Bonjour"),
        "deleted span still present: {deleted_texts:?}"
    );
    assert!(deleted_texts.contains(&"Sibling OK"));
    worker.close_document(30)?;

    // 6. Form XObject (`/Do`): extract, edit, and undo inside nested Form stream.
    let mut xobj_doc = Document::with_version("1.5");
    let xobj_pages_id = xobj_doc.new_object_id();
    let xf1_id = xobj_doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });
    let form_stream_id = xobj_doc.add_object(Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Form",
            "BBox" => vec![0.into(), 0.into(), 400.into(), 200.into()],
            "Resources" => dictionary! {
                "Font" => dictionary! { "F1" => xf1_id },
            },
        },
        b"BT /F1 14 Tf 20 80 Td (Inside XObject) Tj ET".to_vec(),
    ));
    let xobj_page_content = xobj_doc.add_object(Stream::new(
        Dictionary::new(),
        b"q 1 0 0 1 50 500 cm /Fm0 Do Q\nBT /F1 12 Tf 72 400 Td (Outer Page) Tj ET".to_vec(),
    ));
    let xobj_page = xobj_doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => xobj_pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Resources" => dictionary! {
            "Font" => dictionary! { "F1" => xf1_id },
            "XObject" => dictionary! { "Fm0" => form_stream_id },
        },
        "Contents" => xobj_page_content,
    });
    xobj_doc.objects.insert(
        xobj_pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![Object::Reference(xobj_page)],
            "Count" => 1i64,
        }),
    );
    let xobj_catalog = xobj_doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => xobj_pages_id,
    });
    xobj_doc.trailer.set("Root", xobj_catalog);
    let mut xobj_bytes = Vec::new();
    xobj_doc.save_to(&mut xobj_bytes)?;

    worker.open_document_bytes(40, xobj_bytes)?;
    let xobj_map = worker.extract_page_text(40, 0)?;
    let inner_span = xobj_map
        .spans
        .iter()
        .find(|s| s.text == "Inside XObject")
        .ok_or("missing Form XObject span")?;
    assert!(
        inner_span.id.stream_obj_id.is_some(),
        "expected Form XObject stream_obj_id to be set"
    );
    assert_eq!(inner_span.editability, Editability::Direct);

    let xobj_edited = worker.edit_text_span(40, 0, inner_span.id, "XObject Updated")?;
    let xobj_texts: Vec<&str> = xobj_edited
        .page_text
        .spans
        .iter()
        .map(|s| s.text.as_str())
        .collect();
    assert!(xobj_texts.contains(&"XObject Updated"));
    assert!(xobj_texts.contains(&"Outer Page"));

    let xobj_undone = worker.undo(40)?;
    let undone_texts: Vec<&str> = xobj_undone
        .page_text
        .spans
        .iter()
        .map(|s| s.text.as_str())
        .collect();
    assert!(undone_texts.contains(&"Inside XObject"));
    assert!(undone_texts.contains(&"Outer Page"));
    worker.close_document(40)?;

    // 7. Native PDFium word-level search (including accented Latin characters and case sensitivity).
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let f1_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
        "Encoding" => "WinAnsiEncoding",
    });
    // `è` is 0xE8 in WinAnsiEncoding.
    let mut stream_bytes = b"BT /F1 12 Tf 72 700 Td (".to_vec();
    stream_bytes.extend_from_slice(b"Le syst\xe8me g\xe8re chaque Syst\xe8me et syst\xe8me actif.");
    stream_bytes.extend_from_slice(b") Tj ET");

    let content_id = doc.add_object(Stream::new(Dictionary::new(), stream_bytes));
    let page_id = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Resources" => dictionary! { "Font" => dictionary! { "F1" => f1_id } },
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
    let catalog_id = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    doc.trailer.set("Root", catalog_id);

    let mut bytes = Vec::new();
    doc.save_to(&mut bytes)?;

    worker.open_document_bytes(50, bytes)?;

    // Empty and whitespace-only queries return immediately with no matches.
    assert!(worker.search_document(50, String::new(), false)?.is_empty());
    assert!(
        worker
            .search_document(50, "   ".to_string(), false)?
            .is_empty()
    );

    let line_width = worker
        .extract_page_text(50, 0)?
        .spans
        .first()
        .ok_or("expected full line span")?
        .bbox
        .width();

    let insensitive = worker.search_document(50, "système".to_string(), false)?;
    assert_eq!(insensitive.len(), 3, "expected 3 matches: {insensitive:?}");
    for (idx, m) in insensitive.iter().enumerate() {
        assert_eq!(m.page_index, 0);
        assert_eq!(m.match_index, idx);
        assert!(!m.rects.is_empty());
        let w: f32 = m.rects.iter().map(|r| r.width()).sum();
        assert!(
            w > 5.0 && w < line_width * 0.5,
            "expected tight word rect width ({w}) < half line width ({line_width})"
        );
    }

    let sensitive = worker.search_document(50, "Système".to_string(), true)?;
    assert_eq!(sensitive.len(), 1, "expected 1 case-sensitive match");

    worker.close_document(50)?;
    worker.shutdown();
    Ok(())
}
