//! Permanent pixel & extraction invariant suite driven by `tests/fixtures/`.
//!
//! Renders saved PDFs back to RGBA bitmaps via PDFium and verifies:
//! - Double Cover & Replace color/font edits (`dark -> red -> black`, serif <-> sans)
//!   leave zero stray dark/red pixels peeking along the top/left/right bands.
//! - Partial-word 3-segment edits (color, Bold, Serif, and re-editing a split word)
//!   preserve prefix/suffix styles and never horizontally overlap.
//! - Reading Mode extraction on `mixed-style-unicode-ligatures.pdf` preserves exact
//!   visual order, ligatures (`fi`/`fl`), accents (`é`/`à`), arrows (`→`), and spaces.
//! - Tight-leading two-column layout never merges vertically adjacent rows.

use std::error::Error;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};

use void_pdf_core::pdfium::locate_library;
use void_pdf_core::renderer::{PageGeometry, RenderWorker, RenderedImage, TextStyleOverride};
use void_pdf_core::text_edit::{PdfRect, TextSpan};

type TestResult<T = ()> = Result<T, Box<dyn Error>>;

const CHROMIUM_FIXTURE: &str = "chromium-flipped-ctm.pdf";
const MIXED_UNICODE_FIXTURE: &str = "mixed-style-unicode-ligatures.pdf";
const TWO_COL_FIXTURE: &str = "two-column-tight-leading.pdf";

fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../tests/fixtures")
        .join(name)
}

fn temp_pdf_path(label: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "void-pdf-qa-{label}-{}.pdf",
        std::process::id()
    ))
}

fn pdfium_available() -> TestResult<bool> {
    match locate_library() {
        Ok(_) => Ok(true),
        Err(err) => {
            if std::env::var_os("PDFIUM_REQUIRE").is_some() {
                return Err(format!("PDFium is required but unavailable: {err}").into());
            }
            eprintln!("SKIP QA pixel/invariant checks: {err}");
            Ok(false)
        }
    }
}

fn pdfium_test_lock() -> MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Clone, Copy, Debug)]
struct PxRect {
    x0: u32,
    y0: u32,
    x1: u32,
    y1: u32,
}

fn pdf_to_px_rect(
    rect: PdfRect,
    geom: &PageGeometry,
    img_w: u32,
    img_h: u32,
) -> PxRect {
    let (u0, v0) = geom.pdf_to_display_normalized(rect.left, rect.top);
    let (u1, v1) = geom.pdf_to_display_normalized(rect.right, rect.bottom);
    let x0 = (u0.min(u1) * img_w as f32).floor().clamp(0.0, img_w as f32) as u32;
    let x1 = (u0.max(u1) * img_w as f32).ceil().clamp(0.0, img_w as f32) as u32;
    let y0 = (v0.min(v1) * img_h as f32).floor().clamp(0.0, img_h as f32) as u32;
    let y1 = (v0.max(v1) * img_h as f32).ceil().clamp(0.0, img_h as f32) as u32;
    PxRect { x0, y0, x1, y1 }
}

fn expand_px(r: PxRect, pad: u32, img_w: u32, img_h: u32) -> PxRect {
    PxRect {
        x0: r.x0.saturating_sub(pad),
        y0: r.y0.saturating_sub(pad),
        x1: (r.x1 + pad).min(img_w),
        y1: (r.y1 + pad).min(img_h),
    }
}

fn pixel_rgb(img: &RenderedImage, x: u32, y: u32) -> [u8; 3] {
    let idx = ((y * img.width + x) * 4) as usize;
    [img.rgba[idx], img.rgba[idx + 1], img.rgba[idx + 2]]
}

fn is_red(rgb: [u8; 3]) -> bool {
    rgb[0] > 150 && rgb[1] < 90 && rgb[2] < 90
}

fn is_dark_non_white(rgb: [u8; 3]) -> bool {
    rgb[0] < 180 && rgb[1] < 180 && rgb[2] < 180
}

fn count_matching(img: &RenderedImage, r: PxRect, pred: impl Fn([u8; 3]) -> bool) -> usize {
    let mut n = 0;
    for y in r.y0..r.y1 {
        for x in r.x0..r.x1 {
            if pred(pixel_rgb(img, x, y)) {
                n += 1;
            }
        }
    }
    n
}

fn ink_bbox(img: &RenderedImage, search: PxRect, pred: impl Fn([u8; 3]) -> bool) -> Option<PxRect> {
    let mut min_x = u32::MAX;
    let mut min_y = u32::MAX;
    let mut max_x = 0u32;
    let mut max_y = 0u32;
    let mut found = false;
    for y in search.y0..search.y1 {
        for x in search.x0..search.x1 {
            if pred(pixel_rgb(img, x, y)) {
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x + 1);
                max_y = max_y.max(y + 1);
                found = true;
            }
        }
    }
    found.then_some(PxRect {
        x0: min_x,
        y0: min_y,
        x1: max_x,
        y1: max_y,
    })
}

fn save_and_reopen(
    worker: &RenderWorker,
    doc_id: u64,
    new_doc_id: u64,
    out_path: &PathBuf,
) -> TestResult {
    worker.save_document(doc_id, Some(out_path.clone()))?;
    worker.close_document(doc_id)?;
    worker.open_document(new_doc_id, out_path.clone())?;
    Ok(())
}

fn find_span<'a>(spans: &'a [TextSpan], needle: &str) -> TestResult<&'a TextSpan> {
    spans
        .iter()
        .find(|s| s.text.contains(needle))
        .ok_or_else(|| format!("missing span containing {needle:?}; got {:?}", spans.iter().map(|s| &s.text).collect::<Vec<_>>()).into())
}

#[test]
fn reading_mode_mixed_style_unicode_ligatures_order_and_ink() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let _guard = pdfium_test_lock();
    let worker = RenderWorker::spawn()?;
    let meta = worker.open_document(100, fixture_path(MIXED_UNICODE_FIXTURE))?;
    let page = &meta.pages[0];

    let map = worker.extract_page_text(100, 0)?;
    let texts: Vec<&str> = map.spans.iter().map(|s| s.text.as_str()).collect();

    assert_eq!(
        texts,
        vec![
            "Conditions d'optimalité : (1) sous-structure optimale et (2) propriété du choix glouton optimal (le meilleur",
            "choix local appartient à une solution globale optimale).",
            "6 étapes → définir le critère d'optimisation puis identifier et vérifier la solution finale",
            "Contrôle de flux → réflexion globale et vérification complète.",
        ],
        "unexpected reading-order extraction: {texts:?}"
    );

    // Adjacent visual lines must never vertically overlap (prevents double-dark highlights).
    for pair in map.spans.windows(2) {
        let a = pair[0].bbox;
        let b = pair[1].bbox;
        let overlap_y = a.top.min(b.top) - a.bottom.max(b.bottom);
        assert!(
            overlap_y <= 0.0,
            "overlapping line bboxes between {:?} ({a:?}) and {:?} ({b:?})",
            pair[0].text,
            pair[1].text
        );
    }

    // Explicit newline separates wrapped lines; no dropped tokens, ligatures, or accents.
    let copied = texts.join("\n");
    for required in [
        "et (2) propriété du choix glouton optimal (le meilleur\nchoix local appartient à une solution globale optimale).",
        "identifier",
        "vérifier",
        "définir",
        "finale",
        "flux",
        "réflexion",
        "vérification",
        "→",
        "é",
        "à",
    ] {
        assert!(copied.contains(required), "missing {required:?} in:\n{copied}");
    }
    for forbidden in ["meilleurchoix", "olutioobale", "  ", "\u{FB01}", "\u{FB02}"] {
        assert!(!copied.contains(forbidden), "unexpected {forbidden:?} in:\n{copied}");
    }

    // Render to bitmap and assert each line actually drew dark ink pixels (no blank tofu).
    let img = worker.render_page_rgba(100, 0, 2000)?;
    for span in &map.spans {
        let r = pdf_to_px_rect(span.bbox, &page.geometry, img.width, img.height);
        let dark = count_matching(&img, r, is_dark_non_white);
        assert!(
            dark > 50,
            "expected visible ink for {:?}, found only {dark} dark pixels in {r:?}",
            span.text
        );
    }

    worker.close_document(100)?;
    worker.shutdown();
    Ok(())
}

#[test]
fn double_cover_and_replace_color_and_font_switch_leaves_no_stray_pixels() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let _guard = pdfium_test_lock();
    let worker = RenderWorker::spawn()?;
    let meta = worker.open_document(101, fixture_path(CHROMIUM_FIXTURE))?;
    let page = &meta.pages[0];
    let target_w = 1224; // 2 px/pt for 612pt Letter width

    let spans_initial = worker.extract_page_text(101, 0)?.spans;
    let heading_initial = find_span(&spans_initial, "Architecture Overview")?.clone();
    let initial_img = worker.render_page_rgba(101, 0, target_w)?;
    let heading_px = pdf_to_px_rect(
        heading_initial.bbox,
        &page.geometry,
        initial_img.width,
        initial_img.height,
    );
    let search_zone = expand_px(heading_px, 10, initial_img.width, initial_img.height);
    let orig_ink = ink_bbox(&initial_img, search_zone, is_dark_non_white)
        .ok_or("heading had no dark pixels before edit")?;

    // Pass 1: dark -> red + Times-Roman (serif)
    worker.edit_text_span_styled(
        101,
        0,
        heading_initial.id,
        heading_initial.text.clone(),
        Some(TextStyleOverride {
            font_family: Some("Times-Roman".to_string()),
            font_size: None,
            color_rgb: Some([1.0, 0.0, 0.0]),
            bold: Some(true),
            italic: None,
            selection_start: None,
            selection_end: None,
        }),
    )?;
    let out1 = temp_pdf_path("double-cr-1");
    save_and_reopen(&worker, 101, 102, &out1)?;

    let img1 = worker.render_page_rgba(102, 0, target_w)?;
    let red_count_pass1 = count_matching(&img1, search_zone, is_red);
    assert!(
        red_count_pass1 > 100,
        "pass 1 (dark -> red serif) produced only {red_count_pass1} red pixels"
    );

    // Ensure no dark pixels peek outside the red replacement glyphs along top/left/right bands.
    let red_ink = ink_bbox(&img1, search_zone, is_red).ok_or("pass 1 had no red ink bbox")?;
    let mut pass1_stray_dark = Vec::new();
    for y in orig_ink.y0.min(red_ink.y0)..orig_ink.y1.max(red_ink.y1) {
        for x in orig_ink.x0.min(red_ink.x0)..orig_ink.x1.max(red_ink.x1) {
            let in_top_band = y + 1 < red_ink.y0;
            let in_left_band = x + 1 < red_ink.x0;
            let in_right_band = x > red_ink.x1;
            if (in_top_band || in_left_band || in_right_band)
                && is_dark_non_white(pixel_rgb(&img1, x, y))
                && !is_red(pixel_rgb(&img1, x, y))
            {
                pass1_stray_dark.push((x, y, pixel_rgb(&img1, x, y)));
            }
        }
    }
    assert!(
        pass1_stray_dark.is_empty(),
        "pass 1 (dark -> red serif) left {} stray dark pixels in top/left/right band; sample: {:?}, orig_ink={orig_ink:?}, red_ink={red_ink:?}",
        pass1_stray_dark.len(),
        &pass1_stray_dark[..pass1_stray_dark.len().min(8)]
    );

    // Pass 2: red serif -> black Helvetica (sans)
    let spans_pass1 = worker.extract_page_text(102, 0)?.spans;
    let heading_pass1 = find_span(&spans_pass1, "Architecture Overview")?.clone();
    worker.edit_text_span_styled(
        102,
        0,
        heading_pass1.id,
        heading_pass1.text.clone(),
        Some(TextStyleOverride {
            font_family: Some("Helvetica".to_string()),
            font_size: None,
            color_rgb: Some([0.0, 0.0, 0.0]),
            bold: Some(true),
            italic: None,
            selection_start: None,
            selection_end: None,
        }),
    )?;
    let out2 = temp_pdf_path("double-cr-2");
    save_and_reopen(&worker, 102, 103, &out2)?;

    let img2 = worker.render_page_rgba(103, 0, target_w)?;
    let stray_red_pass2 = count_matching(&img2, search_zone, is_red);
    assert_eq!(
        stray_red_pass2, 0,
        "pass 2 (red serif -> black sans) left {stray_red_pass2} stray red pixels in heading zone {search_zone:?}"
    );

    let black_ink = ink_bbox(&img2, search_zone, |rgb| rgb[0] < 80 && rgb[1] < 80 && rgb[2] < 80)
        .ok_or("pass 2 had no black replacement ink")?;
    let mut pass2_stray_dark = Vec::new();
    let union_x0 = orig_ink.x0.min(red_ink.x0).min(black_ink.x0);
    let union_y0 = orig_ink.y0.min(red_ink.y0).min(black_ink.y0);
    let union_x1 = orig_ink.x1.max(red_ink.x1).max(black_ink.x1);
    let union_y1 = orig_ink.y1.max(red_ink.y1).max(black_ink.y1);
    for y in union_y0..union_y1 {
        for x in union_x0..union_x1 {
            let in_top_band = y + 1 < black_ink.y0;
            let in_left_band = x + 1 < black_ink.x0;
            let in_right_band = x > black_ink.x1;
            if (in_top_band || in_left_band || in_right_band)
                && is_dark_non_white(pixel_rgb(&img2, x, y))
            {
                pass2_stray_dark.push((x, y, pixel_rgb(&img2, x, y)));
            }
        }
    }
    assert!(
        pass2_stray_dark.is_empty(),
        "pass 2 (red serif -> black sans) left {} stray dark pixels in top/left/right band; sample: {:?}, orig_ink={orig_ink:?}, red_ink={red_ink:?}, black_ink={black_ink:?}",
        pass2_stray_dark.len(),
        &pass2_stray_dark[..pass2_stray_dark.len().min(8)]
    );

    let _ = std::fs::remove_file(&out1);
    let _ = std::fs::remove_file(&out2);
    worker.close_document(103)?;
    worker.shutdown();
    Ok(())
}

#[test]
fn partial_word_three_segment_edit_and_reedit_preserve_styles_and_no_overlap() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let _guard = pdfium_test_lock();
    let worker = RenderWorker::spawn()?;
    let meta = worker.open_document(110, fixture_path(CHROMIUM_FIXTURE))?;
    let page = &meta.pages[0];
    let target_w = 1224;

    let spans = worker.extract_page_text(110, 0)?.spans;
    let line = find_span(&spans, "Desktop rendering checks")?.clone();
    let start = line
        .text
        .find("der")
        .ok_or("missing 'der' in line")?;
    let start_chars = line.text[..start].chars().count();
    let end_chars = start_chars + 3;

    // First 3-segment edit: style "der" inside "rendering" as red + Bold + Times-Roman.
    worker.edit_text_span_styled(
        110,
        0,
        line.id,
        line.text.clone(),
        Some(TextStyleOverride {
            font_family: Some("Times-Roman".to_string()),
            font_size: None,
            color_rgb: Some([1.0, 0.0, 0.0]),
            bold: Some(true),
            italic: None,
            selection_start: Some(start_chars),
            selection_end: Some(end_chars),
        }),
    )?;

    let out1 = temp_pdf_path("partial-word-1");
    save_and_reopen(&worker, 110, 111, &out1)?;

    let spans1 = worker.extract_page_text(111, 0)?.spans;
    let row_y = line.baseline_y.unwrap_or(line.bbox.bottom);
    let row1: Vec<&TextSpan> = spans1
        .iter()
        .filter(|s| (s.baseline_y.unwrap_or(s.bbox.bottom) - row_y).abs() < 4.0)
        .collect();
    assert!(
        row1.len() >= 3,
        "expected >= 3 segments after partial-word edit, got {:?}",
        row1.iter().map(|s| (&s.text, &s.font.base_font, s.color_rgb, s.bbox)).collect::<Vec<_>>()
    );

    let prefix = row1.iter().find(|s| s.text.contains("ren") && !s.text.contains("der")).ok_or_else(|| {
        format!("missing prefix segment in {:?}", row1.iter().map(|s| &s.text).collect::<Vec<_>>())
    })?;
    let sel = row1.iter().find(|s| s.text.trim() == "der").ok_or_else(|| {
        format!("missing 'der' selection segment in {:?}", row1.iter().map(|s| &s.text).collect::<Vec<_>>())
    })?;
    let suffix = row1.iter().find(|s| s.text.contains("ing")).ok_or_else(|| {
        format!("missing suffix segment in {:?}", row1.iter().map(|s| &s.text).collect::<Vec<_>>())
    })?;

    // Prefix & suffix must retain original non-bold, non-red, non-Times style.
    assert_eq!(prefix.font.family, "Helvetica", "prefix font changed: {:?}", prefix.font);
    assert!(!prefix.font.is_bold, "prefix unexpectedly bold: {:?}", prefix.font);
    assert_eq!(suffix.font.family, "Helvetica", "suffix font changed: {:?}", suffix.font);
    assert!(!suffix.font.is_bold, "suffix unexpectedly bold: {:?}", suffix.font);
    if let Some(rgb) = prefix.color_rgb {
        assert!(rgb[0] < 0.5, "prefix unexpectedly red: {rgb:?}");
    }
    if let Some(rgb) = suffix.color_rgb {
        assert!(rgb[0] < 0.5, "suffix unexpectedly red: {rgb:?}");
    }

    // Selection must have new style: bold, Times-Roman, red.
    assert_eq!(sel.font.family, "Times-Roman", "selection font not serif: {:?}", sel.font);
    assert!(sel.font.is_bold, "selection not bold: {:?}", sel.font);
    let sel_rgb = sel.color_rgb.ok_or("selection missing color_rgb")?;
    assert!(sel_rgb[0] > 0.8 && sel_rgb[1] < 0.2, "selection not red: {sel_rgb:?}");

    // Strict horizontal non-overlap invariant.
    assert!(
        prefix.bbox.right <= sel.bbox.left + 0.01,
        "prefix overlaps selection: {:?} vs {:?}",
        prefix.bbox,
        sel.bbox
    );
    assert!(
        sel.bbox.right <= suffix.bbox.left + 0.01,
        "selection overlaps suffix: {:?} vs {:?}",
        sel.bbox,
        suffix.bbox
    );

    // Re-edit the already split "der" segment (red serif bold -> blue Helvetica non-bold).
    worker.edit_text_span_styled(
        111,
        0,
        sel.id,
        sel.text.clone(),
        Some(TextStyleOverride {
            font_family: Some("Helvetica".to_string()),
            font_size: None,
            color_rgb: Some([0.0, 0.0, 1.0]),
            bold: Some(false),
            italic: None,
            selection_start: None,
            selection_end: None,
        }),
    )?;

    let out2 = temp_pdf_path("partial-word-2");
    save_and_reopen(&worker, 111, 112, &out2)?;

    let spans2 = worker.extract_page_text(112, 0)?.spans;
    let row2: Vec<&TextSpan> = spans2
        .iter()
        .filter(|s| (s.baseline_y.unwrap_or(s.bbox.bottom) - row_y).abs() < 4.0)
        .collect();
    let sel2 = row2.iter().find(|s| s.text.trim() == "der").ok_or("missing re-edited 'der'")?;
    let suffix2 = row2.iter().find(|s| s.text.contains("ing")).ok_or("missing suffix after re-edit")?;
    let prefix2 = row2.iter().find(|s| s.text.contains("ren") && !s.text.contains("der")).ok_or("missing prefix after re-edit")?;

    let sel2_rgb = sel2.color_rgb.ok_or("re-edited selection missing color_rgb")?;
    assert!(sel2_rgb[2] > 0.8 && sel2_rgb[0] < 0.2, "re-edited selection not blue: {sel2_rgb:?}");
    assert_eq!(sel2.font.family, "Helvetica", "re-edited selection not sans: {:?}", sel2.font);
    assert!(!sel2.font.is_bold, "re-edited selection still bold: {:?}", sel2.font);
    assert_eq!(prefix2.font.family, "Helvetica");
    assert_eq!(suffix2.font.family, "Helvetica");
    assert!(
        sel2.bbox.right <= suffix2.bbox.left + 0.01,
        "selection overlaps suffix after re-edit: {:?} vs {:?}",
        sel2.bbox,
        suffix2.bbox
    );

    // Confirm rendered pixels reflect blue text where "der" sits and zero red left behind.
    let img2 = worker.render_page_rgba(112, 0, target_w)?;
    let sel2_px = expand_px(
        pdf_to_px_rect(sel2.bbox, &page.geometry, img2.width, img2.height),
        2,
        img2.width,
        img2.height,
    );
    assert_eq!(count_matching(&img2, sel2_px, is_red), 0, "stray red pixels left after re-editing split word");
    let blue_px = count_matching(&img2, sel2_px, |rgb| rgb[2] > 150 && rgb[0] < 90 && rgb[1] < 90);
    assert!(blue_px > 10, "expected blue pixels for re-edited 'der', got {blue_px}");

    let _ = std::fs::remove_file(&out1);
    let _ = std::fs::remove_file(&out2);
    worker.close_document(112)?;
    worker.shutdown();
    Ok(())
}

#[test]
fn two_column_tight_leading_never_collides_vertically() -> TestResult {
    if !pdfium_available()? {
        return Ok(());
    }
    let _guard = pdfium_test_lock();
    let worker = RenderWorker::spawn()?;
    worker.open_document(120, fixture_path(TWO_COL_FIXTURE))?;
    let map = worker.extract_page_text(120, 0)?;

    // All 16 column lines (8 left, 8 right) must stay distinct without merging vertically.
    let left_count = map.spans.iter().filter(|s| s.text.contains("Left column")).count();
    let right_count = map.spans.iter().filter(|s| s.text.contains("Right column")).count();
    assert_eq!(
        (left_count, right_count),
        (8, 8),
        "tight-leading lines merged or dropped: {:?}",
        map.spans.iter().map(|s| (&s.text, s.bbox)).collect::<Vec<_>>()
    );

    // Every pair of lines in the same column must be vertically separated (no bbox overlap).
    for col_prefix in ["Left column", "Right column"] {
        let col: Vec<&TextSpan> = map
            .spans
            .iter()
            .filter(|s| s.text.starts_with(col_prefix))
            .collect();
        for pair in col.windows(2) {
            let a = pair[0].bbox;
            let b = pair[1].bbox;
            let overlap_y = a.top.min(b.top) - a.bottom.max(b.bottom);
            assert!(
                overlap_y <= 0.0,
                "tight-leading vertical overlap in {col_prefix}: {:?} ({a:?}) vs {:?} ({b:?})",
                pair[0].text,
                pair[1].text
            );
        }
    }

    worker.close_document(120)?;
    worker.shutdown();
    Ok(())
}
