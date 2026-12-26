//! lopdf-level tests for `pdf_ops`: page order, sizes, inheritance and validation errors.
//! PDFium validation of the same operations lives in `pdfium_roundtrip_tests.rs`.

mod common;

use common::{
    distinct_page_objects, explicit_inheritable_keys, inherited_pdf, page_sizes, simple_pdf,
};
use rust_pdf_studio::error::AppError;
use rust_pdf_studio::pdf_ops::{self, MergeSource, SplitMode};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

const A: (f32, f32) = (200.0, 300.0);
const B: (f32, f32) = (210.0, 310.0);
const C: (f32, f32) = (220.0, 320.0);
const D: (f32, f32) = (230.0, 330.0);
const E: (f32, f32) = (240.0, 340.0);

#[test]
fn page_count_reports_pages_in_document_order() -> TestResult {
    let doc = simple_pdf(&[A, B, C])?;
    assert_eq!(pdf_ops::page_count(&doc)?, 3);
    assert_eq!(pdf_ops::page_count(&inherited_pdf()?)?, 3);
    Ok(())
}

#[test]
fn merge_concatenates_all_pages_in_source_order() -> TestResult {
    let first = simple_pdf(&[A, B])?;
    let second = simple_pdf(&[C, D, E])?;
    let first_before = first.clone();
    let second_before = second.clone();

    let merged = pdf_ops::merge(&[
        MergeSource {
            bytes: &first,
            pages: None,
        },
        MergeSource {
            bytes: &second,
            pages: None,
        },
    ])?;

    assert_eq!(page_sizes(&merged)?, vec![A, B, C, D, E]);
    assert_eq!(page_sizes(&merged)?[0], A);
    assert!(distinct_page_objects(&merged)?);
    assert_eq!(first, first_before);
    assert_eq!(second, second_before);
    Ok(())
}

#[test]
fn merge_applies_per_file_ranges_and_file_order() -> TestResult {
    let first = simple_pdf(&[A, B, C])?;
    let second = simple_pdf(&[D, E])?;

    let merged = pdf_ops::merge(&[
        MergeSource {
            bytes: &second,
            pages: Some(&[2, 1]),
        },
        MergeSource {
            bytes: &first,
            pages: Some(&[3]),
        },
    ])?;

    assert_eq!(page_sizes(&merged)?, vec![E, D, C]);
    Ok(())
}

#[test]
fn merge_resolves_inherited_attributes_onto_pages() -> TestResult {
    let plain = simple_pdf(&[D])?;
    let inherited = inherited_pdf()?;

    let merged = pdf_ops::merge(&[
        MergeSource {
            bytes: &plain,
            pages: None,
        },
        MergeSource {
            bytes: &inherited,
            pages: Some(&[3, 1]),
        },
    ])?;

    // Page 3 of the inherited fixture overrides MediaBox/CropBox to 500x600; page 1 is 300x400
    // inherited from both ancestor /Pages nodes.
    assert_eq!(
        page_sizes(&merged)?,
        vec![D, (500.0, 600.0), (300.0, 400.0)]
    );

    let keys = explicit_inheritable_keys(&merged)?;
    assert_eq!(
        keys[1],
        [true, true, true, true],
        "page from inherited tree"
    );
    assert_eq!(
        keys[2],
        [true, true, true, true],
        "page from inherited tree"
    );
    assert_eq!(keys[0], [true, true, false, false], "plain page unchanged");
    Ok(())
}

#[test]
fn merge_rejects_bad_sources_and_selections() -> TestResult {
    let doc = simple_pdf(&[A, B])?;
    let one = [MergeSource {
        bytes: &doc,
        pages: None,
    }];

    assert!(matches!(
        pdf_ops::merge(&[]),
        Err(AppError::InvalidInput(_))
    ));
    assert!(matches!(
        pdf_ops::merge(&one),
        Err(AppError::InvalidInput(_))
    ));
    assert!(matches!(
        pdf_ops::merge(&[
            MergeSource {
                bytes: &doc,
                pages: Some(&[3]),
            },
            MergeSource {
                bytes: &doc,
                pages: None,
            },
        ]),
        Err(AppError::InvalidRange(_))
    ));
    assert!(matches!(
        pdf_ops::merge(&[
            MergeSource {
                bytes: &doc,
                pages: Some(&[]),
            },
            MergeSource {
                bytes: &doc,
                pages: None,
            },
        ]),
        Err(AppError::InvalidRange(_))
    ));
    Ok(())
}

#[test]
fn extract_keeps_requested_pages_in_requested_order() -> TestResult {
    let doc = simple_pdf(&[A, B, C])?;
    let extracted = pdf_ops::extract(&doc, &[3, 1])?;
    assert_eq!(page_sizes(&extracted)?, vec![C, A]);
    assert!(distinct_page_objects(&extracted)?);

    // The same page can be extracted twice; copies are distinct page objects.
    let doubled = pdf_ops::extract(&doc, &[2, 2])?;
    assert_eq!(page_sizes(&doubled)?, vec![B, B]);
    assert!(distinct_page_objects(&doubled)?);

    // Typed ranges feed extract directly.
    let typed = pdf_ops::parse_page_ranges("2, 3-3", 3)?;
    assert_eq!(page_sizes(&pdf_ops::extract(&doc, &typed)?)?, vec![B, C]);

    assert!(matches!(
        pdf_ops::extract(&doc, &[]),
        Err(AppError::InvalidRange(_))
    ));
    assert!(matches!(
        pdf_ops::extract(&doc, &[4]),
        Err(AppError::InvalidRange(_))
    ));
    assert!(matches!(
        pdf_ops::extract(&doc, &[0]),
        Err(AppError::InvalidRange(_))
    ));
    Ok(())
}

#[test]
fn remove_drops_pages_and_renumbers_the_rest() -> TestResult {
    let doc = simple_pdf(&[A, B, C, D])?;
    let removed = pdf_ops::remove(&doc, &[2, 4])?;
    assert_eq!(page_sizes(&removed)?, vec![A, C]);
    assert_eq!(pdf_ops::page_count(&removed)?, 2);

    // Unsorted input with duplicates removes each selected page once.
    let single = pdf_ops::remove(&doc, &[3, 1, 3])?;
    assert_eq!(page_sizes(&single)?, vec![B, D]);

    // Removing nothing is a no-op.
    assert_eq!(page_sizes(&pdf_ops::remove(&doc, &[])?)?, vec![A, B, C, D]);

    assert!(matches!(
        pdf_ops::remove(&doc, &[1, 2, 3, 4]),
        Err(AppError::InvalidInput(_))
    ));
    assert!(matches!(
        pdf_ops::remove(&doc, &[5]),
        Err(AppError::InvalidRange(_))
    ));
    Ok(())
}

#[test]
fn reorder_requires_a_full_permutation() -> TestResult {
    let doc = simple_pdf(&[A, B, C])?;
    let reordered = pdf_ops::reorder(&doc, &[3, 1, 2])?;
    assert_eq!(page_sizes(&reordered)?, vec![C, A, B]);

    for bad in [vec![1, 2], vec![1, 1, 2], vec![1, 2, 4], vec![0, 1, 2]] {
        assert!(
            pdf_ops::reorder(&doc, &bad).is_err(),
            "order {bad:?} should be rejected"
        );
    }
    assert!(matches!(
        pdf_ops::reorder(&doc, &[1, 2]),
        Err(AppError::InvalidInput(_))
    ));
    Ok(())
}

#[test]
fn duplicate_inserts_copies_right_after_each_original() -> TestResult {
    let doc = simple_pdf(&[A, B, C])?;
    let duplicated = pdf_ops::duplicate(&doc, &[1, 3])?;
    assert_eq!(page_sizes(&duplicated)?, vec![A, A, B, C, C]);
    assert!(distinct_page_objects(&duplicated)?);

    assert_eq!(page_sizes(&pdf_ops::duplicate(&doc, &[])?)?, vec![A, B, C]);
    assert!(matches!(
        pdf_ops::duplicate(&doc, &[4]),
        Err(AppError::InvalidRange(_))
    ));
    Ok(())
}

#[test]
fn blank_page_matches_the_page_before_the_insertion_point() -> TestResult {
    let doc = simple_pdf(&[A, D])?;

    // Insert after page 1 -> same size as page 1.
    let after_first = pdf_ops::insert_blank_page(&doc, 1, None)?;
    assert_eq!(page_sizes(&after_first)?, vec![A, A, D]);

    // Append at the end -> same size as the last page.
    let appended = pdf_ops::insert_blank_page(&doc, 2, None)?;
    assert_eq!(page_sizes(&appended)?, vec![A, D, D]);

    // Insert at the front -> same size as the first page.
    let prepended = pdf_ops::insert_blank_page(&doc, 0, None)?;
    assert_eq!(page_sizes(&prepended)?, vec![A, A, D]);

    // Explicit size wins.
    let custom = pdf_ops::insert_blank_page(&doc, 1, Some((150.0, 250.0)))?;
    assert_eq!(page_sizes(&custom)?, vec![A, (150.0, 250.0), D]);

    // Default size resolves geometry inherited from /Pages ancestors.
    let inherited = inherited_pdf()?;
    let blank_inherited = pdf_ops::insert_blank_page(&inherited, 1, None)?;
    assert_eq!(
        page_sizes(&blank_inherited)?,
        vec![
            (300.0, 400.0),
            (300.0, 400.0),
            (300.0, 400.0),
            (500.0, 600.0)
        ]
    );

    // A page rotated by 90 degrees displays as height x width; the blank default follows the
    // visible dimensions.
    let mut rotated_doc = lopdf::Document::load_mem(&simple_pdf(&[A])?)?;
    let page_id = rotated_doc
        .get_pages()
        .get(&1)
        .copied()
        .ok_or("fixture has no page 1")?;
    rotated_doc
        .get_dictionary_mut(page_id)?
        .set("Rotate", 90i64);
    let mut rotated = Vec::new();
    rotated_doc.save_to(&mut rotated)?;
    let blank_rotated = pdf_ops::insert_blank_page(&rotated, 1, None)?;
    assert_eq!(page_sizes(&blank_rotated)?, vec![A, (300.0, 200.0)]);

    assert!(matches!(
        pdf_ops::insert_blank_page(&doc, 3, None),
        Err(AppError::InvalidInput(_))
    ));
    assert!(matches!(
        pdf_ops::insert_blank_page(&doc, 0, Some((0.0, 100.0))),
        Err(AppError::InvalidInput(_))
    ));
    assert!(matches!(
        pdf_ops::insert_blank_page(&doc, 0, Some((100.0, f32::NAN))),
        Err(AppError::InvalidInput(_))
    ));
    Ok(())
}

#[test]
fn split_supports_every_n_burst_and_custom_ranges() -> TestResult {
    let doc = simple_pdf(&[A, B, C, D, E])?;

    let chunks = pdf_ops::split(&doc, &SplitMode::EveryN(2))?;
    assert_eq!(chunks.len(), 3);
    assert_eq!(page_sizes(&chunks[0])?, vec![A, B]);
    assert_eq!(page_sizes(&chunks[1])?, vec![C, D]);
    assert_eq!(page_sizes(&chunks[2])?, vec![E]);

    let whole = pdf_ops::split(&doc, &SplitMode::EveryN(5))?;
    assert_eq!(whole.len(), 1);
    assert_eq!(page_sizes(&whole[0])?, vec![A, B, C, D, E]);

    let burst = pdf_ops::split(&doc, &SplitMode::Burst)?;
    assert_eq!(burst.len(), 5);
    for (part, expected) in burst.iter().zip([A, B, C, D, E]) {
        assert_eq!(page_sizes(part)?, vec![expected]);
    }

    let groups = pdf_ops::parse_range_groups("1-2, 4, 5-5", 5)?;
    let parts = pdf_ops::split(&doc, &SplitMode::Ranges(groups))?;
    assert_eq!(parts.len(), 3);
    assert_eq!(page_sizes(&parts[0])?, vec![A, B]);
    assert_eq!(page_sizes(&parts[1])?, vec![D]);
    assert_eq!(page_sizes(&parts[2])?, vec![E]);

    assert!(matches!(
        pdf_ops::split(&doc, &SplitMode::EveryN(0)),
        Err(AppError::InvalidInput(_))
    ));
    assert!(matches!(
        pdf_ops::split(&doc, &SplitMode::Ranges(vec![])),
        Err(AppError::InvalidRange(_))
    ));
    assert!(matches!(
        pdf_ops::split(&doc, &SplitMode::Ranges(vec![vec![1], vec![]])),
        Err(AppError::InvalidRange(_))
    ));
    assert!(matches!(
        pdf_ops::split(&doc, &SplitMode::Ranges(vec![vec![1], vec![6]])),
        Err(AppError::InvalidRange(_))
    ));
    Ok(())
}

#[test]
fn invalid_pdf_bytes_return_readable_errors() -> TestResult {
    let garbage = b"this is definitely not a pdf";
    assert!(matches!(
        pdf_ops::page_count(garbage),
        Err(AppError::Pdf(_))
    ));
    assert!(matches!(
        pdf_ops::extract(garbage, &[1]),
        Err(AppError::Pdf(_))
    ));
    assert!(matches!(
        pdf_ops::merge(&[
            MergeSource {
                bytes: garbage,
                pages: None,
            },
            MergeSource {
                bytes: garbage,
                pages: None,
            },
        ]),
        Err(AppError::Pdf(_))
    ));
    Ok(())
}
