//! Integration test: every `pdf_ops` output is loaded back into PDFium and checked for page
//! count and page dimensions, and each page is rendered once.
//!
//! PDFium is not thread-safe, so all checks run sequentially in one `#[test]`.
//! Locate PDFium through `PDFIUM_PATH` or `vendor/pdfium/bin/`. When the library is missing the
//! test prints a notice and passes, unless `PDFIUM_REQUIRE=1` is set (used by CI).

use std::error::Error;

use pdfium_render::prelude::*;
use rust_pdf_studio::pdf_ops::{self, MergeSource, SplitMode};
use rust_pdf_studio::pdfium::locate_library;

mod common;

use common::{inherited_pdf, simple_pdf};

type TestResult<T = ()> = Result<T, Box<dyn Error>>;

const A: (f32, f32) = (200.0, 300.0);
const B: (f32, f32) = (210.0, 310.0);
const C: (f32, f32) = (220.0, 320.0);
const D: (f32, f32) = (230.0, 330.0);
const E: (f32, f32) = (240.0, 340.0);

fn bind_pdfium() -> TestResult<Option<Pdfium>> {
    match locate_library() {
        Ok(library) => Ok(Some(Pdfium::new(Pdfium::bind_to_library(library)?))),
        Err(err) => {
            if std::env::var_os("PDFIUM_REQUIRE").is_some() {
                return Err(format!("PDFium is required but unavailable: {err}").into());
            }
            eprintln!("SKIP PDFium round-trip checks: {err}");
            Ok(None)
        }
    }
}

/// Load `bytes` in PDFium, check page count and page sizes, and render each page once.
fn assert_pdfium_pages(
    pdfium: &Pdfium,
    bytes: &[u8],
    expected: &[(f32, f32)],
    operation: &str,
) -> TestResult {
    let document = pdfium
        .load_pdf_from_byte_vec(bytes.to_vec(), None)
        .map_err(|err| format!("{operation}: PDFium rejected the output: {err}"))?;
    let pages = document.pages();
    if pages.len() as usize != expected.len() {
        return Err(format!(
            "{operation}: expected {} page(s), PDFium found {}",
            expected.len(),
            pages.len()
        )
        .into());
    }

    for (index, page) in pages.iter().enumerate() {
        let (expected_width, expected_height) = expected[index];
        let width = page.width().value;
        let height = page.height().value;
        if (width - expected_width).abs() > 0.5 || (height - expected_height).abs() > 0.5 {
            return Err(format!(
                "{operation}: page {} is {width}x{height} pt, expected {expected_width}x{expected_height} pt",
                index + 1
            )
            .into());
        }

        let bitmap = page.render_with_config(&PdfRenderConfig::new().set_target_width(64))?;
        if bitmap.width() == 0 || bitmap.height() == 0 || bitmap.as_rgba_bytes().is_empty() {
            return Err(format!("{operation}: page {} rendered empty", index + 1).into());
        }
    }
    Ok(())
}

/// Extract the text PDFium finds on a 0-based page.
fn page_text(pdfium: &Pdfium, bytes: &[u8], index: usize) -> TestResult<String> {
    let document = pdfium.load_pdf_from_byte_vec(bytes.to_vec(), None)?;
    let page = document.pages().get(index as i32)?;
    Ok(page.text()?.all())
}

#[test]
fn pdfium_roundtrip_all_page_operations() -> TestResult {
    let Some(pdfium) = bind_pdfium()? else {
        return Ok(());
    };

    let simple = simple_pdf(&[A, B, C])?;
    let second = simple_pdf(&[D, E])?;
    let inherited = inherited_pdf()?;
    let inherited_sizes = [(300.0, 400.0), (300.0, 400.0), (500.0, 600.0)];

    // Merge: plain sources.
    let merged = pdf_ops::merge(&[
        MergeSource {
            bytes: &simple,
            pages: None,
        },
        MergeSource {
            bytes: &second,
            pages: None,
        },
    ])?;
    assert_pdfium_pages(&pdfium, &merged, &[A, B, C, D, E], "merge")?;
    // Page content (and the resources it uses) survives the merge: page 4 comes from the
    // second source and was labelled "Page 1" there.
    let text = page_text(&pdfium, &merged, 3)?;
    if !text.contains("Page 1") {
        return Err(format!("merge: page 4 lost its content, text was {text:?}").into());
    }

    // Merge: per-file ranges and order, including inherited page attributes.
    let merged_ranges = pdf_ops::merge(&[
        MergeSource {
            bytes: &inherited,
            pages: Some(&[3, 1]),
        },
        MergeSource {
            bytes: &second,
            pages: Some(&[2]),
        },
    ])?;
    assert_pdfium_pages(
        &pdfium,
        &merged_ranges,
        &[inherited_sizes[2], inherited_sizes[0], E],
        "merge with ranges and inheritance",
    )?;
    // The Helvetica font is inherited from an intermediate /Pages node in the fixture; the text
    // layer only exists if the inherited /Resources were copied onto the page.
    let inherited_text = page_text(&pdfium, &merged_ranges, 0)?;
    if !inherited_text.contains("Page 3") {
        return Err(format!(
            "merge with inheritance: first page lost its text, got {inherited_text:?}"
        )
        .into());
    }

    // Split: every N pages.
    let parts = pdf_ops::split(&simple, &SplitMode::EveryN(2))?;
    assert_eq!(parts.len(), 2);
    assert_pdfium_pages(&pdfium, &parts[0], &[A, B], "split every N (part 1)")?;
    assert_pdfium_pages(&pdfium, &parts[1], &[C], "split every N (part 2)")?;

    // Split: custom ranges.
    let groups = pdf_ops::parse_range_groups("1-2, 3", 3)?;
    let parts = pdf_ops::split(&simple, &SplitMode::Ranges(groups))?;
    assert_eq!(parts.len(), 2);
    assert_pdfium_pages(&pdfium, &parts[0], &[A, B], "split ranges (part 1)")?;
    assert_pdfium_pages(&pdfium, &parts[1], &[C], "split ranges (part 2)")?;

    // Split: burst, one PDF per page.
    let parts = pdf_ops::split(&simple, &SplitMode::Burst)?;
    assert_eq!(parts.len(), 3);
    for (part, expected) in parts.iter().zip([A, B, C]) {
        assert_pdfium_pages(&pdfium, part, &[expected], "burst split")?;
    }

    // Remove pages.
    let removed = pdf_ops::remove(&simple, &[2])?;
    assert_pdfium_pages(&pdfium, &removed, &[A, C], "remove")?;

    // Extract pages.
    let extracted = pdf_ops::extract(&simple, &[3, 1])?;
    assert_pdfium_pages(&pdfium, &extracted, &[C, A], "extract")?;

    // Reorder pages.
    let reordered = pdf_ops::reorder(&simple, &[2, 3, 1])?;
    assert_pdfium_pages(&pdfium, &reordered, &[B, C, A], "reorder")?;

    // Duplicate pages.
    let duplicated = pdf_ops::duplicate(&simple, &[1, 3])?;
    assert_pdfium_pages(&pdfium, &duplicated, &[A, A, B, C, C], "duplicate")?;

    // Insert blank page using the previous page's dimensions.
    let blank = pdf_ops::insert_blank_page(&simple, 1, None)?;
    assert_pdfium_pages(&pdfium, &blank, &[A, A, B, C], "blank page (default size)")?;

    // Insert blank page with explicit dimensions at the end.
    let blank_custom = pdf_ops::insert_blank_page(&simple, 3, Some((150.0, 250.0)))?;
    assert_pdfium_pages(
        &pdfium,
        &blank_custom,
        &[A, B, C, (150.0, 250.0)],
        "blank page (custom size)",
    )?;

    // Blank page default size resolves inherited geometry from /Pages ancestors.
    let blank_inherited = pdf_ops::insert_blank_page(&inherited, 1, None)?;
    assert_pdfium_pages(
        &pdfium,
        &blank_inherited,
        &[
            inherited_sizes[0],
            inherited_sizes[0],
            inherited_sizes[1],
            inherited_sizes[2],
        ],
        "blank page (inherited size)",
    )?;

    Ok(())
}
