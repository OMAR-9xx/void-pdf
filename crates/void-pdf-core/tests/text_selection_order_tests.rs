//! Regression test for Reading Mode selection/copy order on glyph-positioned
//! PDFs with mixed bold/italic runs, French accents, and `fi` sequences.

use std::error::Error;

use lopdf::{Dictionary, Document, Object, Stream, dictionary};
use void_pdf_core::pdfium::locate_library;
use void_pdf_core::renderer::RenderWorker;

type TestResult<T = ()> = Result<T, Box<dyn Error>>;

fn pdfium_available() -> TestResult<bool> {
    match locate_library() {
        Ok(_) => Ok(true),
        Err(err) => {
            if std::env::var_os("PDFIUM_REQUIRE").is_some() {
                return Err(format!("PDFium is required but unavailable: {err}").into());
            }
            eprintln!("SKIP text selection order checks: {err}");
            Ok(false)
        }
    }
}

fn helvetica_width(ch: char) -> f32 {
    match ch {
        ' ' => 278.0,
        '\'' => 191.0,
        '(' | ')' | '-' => 333.0,
        '.' | ':' => 278.0,
        '0'..='9' => 556.0,
        'a'..='z' => match ch {
            'i' | 'l' => 222.0,
            'f' | 't' => 278.0,
            'j' => 222.0,
            'r' => 333.0,
            'c' | 's' | 'k' | 'v' | 'x' | 'y' | 'z' => 500.0,
            'm' => 833.0,
            'w' => 722.0,
            _ => 556.0,
        },
        'A'..='Z' => match ch {
            'I' => 278.0,
            'J' => 500.0,
            'L' => 556.0,
            'M' => 833.0,
            'W' => 944.0,
            'T' | 'F' => 611.0,
            'S' | 'Z' => 611.0,
            _ => 667.0,
        },
        // Accented French letters keep the base Latin glyph width.
        'é' | 'è' | 'à' | 'ô' | 'ê' => 556.0,
        'ç' => 500.0,
        _ => 556.0,
    }
}

fn winansi_bytes(word: &str) -> Vec<u8> {
    word.chars()
        .map(|c| match c {
            'é' => 0xE9,
            'è' => 0xE8,
            'à' => 0xE0,
            'ç' => 0xE7,
            'ô' => 0xF4,
            'ê' => 0xEA,
            c => c as u8,
        })
        .collect()
}

fn append_word_op(content: &mut Vec<u8>, font: &str, size: f32, x: f32, y: f32, word: &str) {
    content.extend_from_slice(format!("BT /{font} {size} Tf {x:.2} {y:.2} Td <").as_bytes());
    for byte in winansi_bytes(word) {
        content.extend_from_slice(format!("{byte:02x}").as_bytes());
    }
    content.extend_from_slice(b"> Tj ET\n");
}

fn append_line(content: &mut Vec<u8>, y: f32, words: &[(&str, &str)]) {
    let size = 12.0_f32;
    let mut x = 72.0_f32;
    for (font, word) in words {
        append_word_op(content, font, size, x, y, word);
        let mut width = word
            .chars()
            .map(|c| helvetica_width(c) / 1000.0 * size)
            .sum::<f32>();
        if *font == "F2" {
            width *= 1.08;
        }
        x += width + 4.0;
    }
}

fn mixed_font_fixture_pdf() -> TestResult<Vec<u8>> {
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
        "BaseFont" => "Helvetica-Bold",
        "Encoding" => "WinAnsiEncoding",
    });
    let f3_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica-Oblique",
        "Encoding" => "WinAnsiEncoding",
    });

    let mut content = Vec::new();
    append_line(
        &mut content,
        700.0,
        &[
            ("F2", "Conditions"),
            ("F3", "d'optimalité"),
            ("F1", ":"),
            ("F1", "(1)"),
            ("F2", "sous-structure"),
            ("F1", "optimale"),
            ("F1", "et"),
            ("F2", "(2)"),
            ("F3", "propriété"),
            ("F1", "du"),
            ("F2", "choix"),
            ("F3", "glouton"),
            ("F1", "optimal"),
            ("F1", "(le"),
            ("F2", "meilleur"),
        ],
    );
    append_line(
        &mut content,
        680.0,
        &[
            ("F1", "choix"),
            ("F3", "local"),
            ("F2", "appartient"),
            ("F1", "à"),
            ("F1", "une"),
            ("F2", "solution"),
            ("F3", "globale"),
            ("F1", "optimale)."),
        ],
    );
    append_line(
        &mut content,
        660.0,
        &[
            ("F1", "6"),
            ("F2", "étapes"),
            ("F1", "de"),
            ("F3", "conception"),
            ("F1", ":"),
            ("F2", "définir"),
            ("F1", "le"),
            ("F3", "critère"),
            ("F1", "d'optimisation"),
            ("F1", "puis"),
            ("F2", "identifier"),
            ("F1", "et"),
            ("F3", "vérifier"),
            ("F1", "la"),
            ("F1", "solution"),
            ("F2", "finale"),
        ],
    );

    let content_id = doc.add_object(Stream::new(Dictionary::new(), content));
    let page_id = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 1000.into(), 792.into()],
        "Resources" => dictionary! {
            "Font" => dictionary! { "F1" => f1_id, "F2" => f2_id, "F3" => f3_id },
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
fn mixed_font_lines_extract_in_reading_order_with_contiguous_copy() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }

    let worker = RenderWorker::spawn()?;
    worker.open_document_bytes(20, mixed_font_fixture_pdf()?)?;
    let map = worker.extract_page_text(20, 0)?;
    let texts: Vec<&str> = map.spans.iter().map(|s| s.text.as_str()).collect();

    assert_eq!(
        texts,
        vec![
            "Conditions d'optimalité : (1) sous-structure optimale et (2) propriété du choix glouton optimal (le meilleur",
            "choix local appartient à une solution globale optimale).",
            "6 étapes de conception : définir le critère d'optimisation puis identifier et vérifier la solution finale",
        ],
        "spans were reordered or split: {texts:?}"
    );

    // Adjacent visual lines must never have overlapping selection rects (double-dark highlight).
    for pair in map.spans.windows(2) {
        let a = pair[0].bbox;
        let b = pair[1].bbox;
        let overlap_y = a.top.min(b.top) - a.bottom.max(b.bottom);
        assert!(overlap_y <= 0.0, "overlapping line rects: {a:?} vs {b:?}");
    }

    // Copy output across line wraps keeps a newline between lines and normal spaces inside them.
    let copied = texts.join("\n");
    assert!(copied.contains("propriété du choix glouton optimal"));
    assert!(copied.contains("définir le critère d'optimisation puis identifier et vérifier"));
    assert!(!copied.contains("olutioobale"));
    assert!(!copied.contains("meilleurchoix"));
    assert!(!copied.contains("  "));

    worker.close_document(20)?;
    worker.shutdown();
    Ok(())
}
