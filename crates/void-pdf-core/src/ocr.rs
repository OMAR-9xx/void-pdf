//! Pure, cross-platform OCR support: scanned-page detection, coordinate mapping,
//! invisible `3 Tr` text-layer injection, background sampling, and Cover & Replace.
//!
//! No WinRT/Tauri dependencies live here. The Windows runner feeds raw words in
//! display pixel coordinates; everything in this module operates on PDF geometry
//! and `lopdf` content streams.

use std::sync::atomic::{AtomicU64, Ordering};

use lopdf::content::{Content, Operation};
use lopdf::{Document, Object, ObjectId, StringFormat, dictionary};
use serde::{Deserialize, Serialize};

use crate::error::AppError;
use crate::renderer::coords::PageGeometry;
use crate::text_edit::model::PdfRect;
use crate::text_edit::mutate::{
    decode_winansi, encode_winansi, ensure_standard_font_on_page, replace_page_content,
    resolve_page_id, validate_font_family, validate_rgb,
};

/// Minimum trimmed text characters below which a page with a raster image is treated as scanned.
const SCANNED_TEXT_CHAR_THRESHOLD: usize = 15;
/// Minimum raster image dimensions counted as a meaningful page scan (ignores tiny logos/icons).
const MIN_SCAN_IMAGE_DIMENSION: i64 = 48;
const MIN_SCAN_IMAGE_PIXELS: i64 = 4096;
/// OCR layer font resource key registered on page `/Resources`.
const OCR_FONT_KEY: &str = "VoidOcrHelv";
const OCR_FONT_BASE: &str = "Helvetica";
/// Default approximate descender offset as a fraction of font size (Helvetica).
const DESCENDER_FRACTION: f32 = 0.21;
/// Cover & Replace background bleed in PDF points for OCR word patches.
const COVER_BLEED_PT: f32 = 1.0;
/// Cover & Replace outward safety bleed in PDF points for text-edit patches.
pub const TEXT_COVER_BLEED_PT: f32 = 1.5;

static OCR_PATCH_ID: AtomicU64 = AtomicU64::new(1);

/// One recognized word with its bounding box in raw unrotated PDF user space.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct OcrWord {
    pub text: String,
    pub bbox: PdfRect,
    pub confidence: f32,
    pub line_index: usize,
}

/// Scan/OCR-layer diagnostics for one page.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OcrPageStatus {
    pub is_likely_scanned: bool,
    pub has_ocr_layer: bool,
    pub image_object_count: usize,
    pub text_char_count: usize,
}

/// Result of injecting an invisible OCR text layer on one page.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OcrLayerResult {
    pub page_index: usize,
    pub words_added: usize,
    pub skipped_non_winansi: usize,
}

/// Standard-14 font families supported for Cover & Replace rendering.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Standard14Font {
    Helvetica,
    HelveticaBold,
    HelveticaOblique,
    HelveticaBoldOblique,
    TimesRoman,
    TimesBold,
    TimesItalic,
    TimesBoldItalic,
    Courier,
    CourierBold,
    CourierOblique,
    CourierBoldOblique,
}

impl Standard14Font {
    /// Returns the exact PDF `/BaseFont` name for this Standard-14 face.
    pub const fn pdf_name(self) -> &'static str {
        match self {
            Self::Helvetica => "Helvetica",
            Self::HelveticaBold => "Helvetica-Bold",
            Self::HelveticaOblique => "Helvetica-Oblique",
            Self::HelveticaBoldOblique => "Helvetica-BoldOblique",
            Self::TimesRoman => "Times-Roman",
            Self::TimesBold => "Times-Bold",
            Self::TimesItalic => "Times-Italic",
            Self::TimesBoldItalic => "Times-BoldItalic",
            Self::Courier => "Courier",
            Self::CourierBold => "Courier-Bold",
            Self::CourierOblique => "Courier-Oblique",
            Self::CourierBoldOblique => "Courier-BoldOblique",
        }
    }

    /// Parses a PDF `/BaseFont` name into a Standard-14 face (defaults to Helvetica).
    pub fn from_pdf_name(name: &str) -> Self {
        match name {
            "Helvetica-Bold" => Self::HelveticaBold,
            "Helvetica-Oblique" => Self::HelveticaOblique,
            "Helvetica-BoldOblique" => Self::HelveticaBoldOblique,
            "Times-Roman" => Self::TimesRoman,
            "Times-Bold" => Self::TimesBold,
            "Times-Italic" => Self::TimesItalic,
            "Times-BoldItalic" => Self::TimesBoldItalic,
            "Courier" => Self::Courier,
            "Courier-Bold" => Self::CourierBold,
            "Courier-Oblique" => Self::CourierOblique,
            "Courier-BoldOblique" => Self::CourierBoldOblique,
            _ => Self::Helvetica,
        }
    }
}

/// Visual style used to paint the opaque cover and replacement text for scanned words.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct OcrCoverStyle {
    pub bg_rgb: [f32; 3],
    pub fg_rgb: [f32; 3],
    pub font_family: Standard14Font,
    pub font_size: f32,
}

/// Reversible full-page content patch for OCR injection or Cover & Replace.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OcrPatch {
    pub page_index: usize,
    pub before_content: Vec<u8>,
    pub after_content: Vec<u8>,
}

/// Returns diagnostic scan/OCR-layer status for `page_index`.
pub fn detect_scanned_page(doc: &Document, page_index: usize) -> Result<OcrPageStatus, AppError> {
    let page_id = resolve_page_id(doc, page_index)?;
    let content = doc.get_and_decode_page_content(page_id)?;

    let mut text_char_count = 0usize;
    let mut has_ocr_layer = false;
    let mut marked_stack: Vec<bool> = Vec::new();
    let mut inline_image_count = 0usize;

    for op in &content.operations {
        match op.operator.as_str() {
            "BDC" | "BMC" => {
                let is_void_ocr = op.operator == "BDC"
                    && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"VoidOcr");
                if is_void_ocr {
                    has_ocr_layer = true;
                }
                marked_stack.push(is_void_ocr);
            }
            "EMC" => {
                marked_stack.pop();
            }
            "Tj" | "'" => {
                if let Some(Object::String(bytes, _)) = op.operands.first() {
                    text_char_count += count_pdf_text_chars(bytes);
                }
            }
            "\"" => {
                if let Some(Object::String(bytes, _)) = op.operands.get(2) {
                    text_char_count += count_pdf_text_chars(bytes);
                }
            }
            "TJ" => {
                if let Some(Object::Array(items)) = op.operands.first() {
                    for item in items {
                        if let Object::String(bytes, _) = item {
                            text_char_count += count_pdf_text_chars(bytes);
                        }
                    }
                }
            }
            "BI" => inline_image_count += 1,
            _ => {}
        }
    }

    let image_object_count = count_meaningful_images(doc, page_id)? + inline_image_count;
    let is_likely_scanned =
        image_object_count > 0 && text_char_count < SCANNED_TEXT_CHAR_THRESHOLD && !has_ocr_layer;

    Ok(OcrPageStatus {
        is_likely_scanned,
        has_ocr_layer,
        image_object_count,
        text_char_count,
    })
}

fn count_pdf_text_chars(bytes: &[u8]) -> usize {
    bytes.iter().filter(|b| **b >= 0x20 && **b != 0x7F).count()
}

fn count_meaningful_images(doc: &Document, page_id: lopdf::ObjectId) -> Result<usize, AppError> {
    let Some(resources) = doc
        .get_page_resources(page_id)
        .ok()
        .and_then(|(dict, _)| dict)
    else {
        return Ok(0);
    };
    let Some(Object::Dictionary(xobjects)) = resources
        .get(b"XObject")
        .ok()
        .and_then(|obj| deref_obj(doc, obj))
    else {
        return Ok(0);
    };
    let mut count = 0usize;
    for (_, value) in xobjects.iter() {
        let Some(Object::Stream(stream)) = deref_obj_owned(doc, value) else {
            continue;
        };
        let subtype = stream
            .dict
            .get(b"Subtype")
            .ok()
            .and_then(|obj| resolve_name_obj(doc, obj));
        if subtype.as_deref() != Some("Image") {
            continue;
        }
        let width = stream
            .dict
            .get(b"Width")
            .ok()
            .and_then(|obj| deref_obj(doc, obj))
            .and_then(|obj| obj.as_i64().ok())
            .unwrap_or(0);
        let height = stream
            .dict
            .get(b"Height")
            .ok()
            .and_then(|obj| deref_obj(doc, obj))
            .and_then(|obj| obj.as_i64().ok())
            .unwrap_or(0);
        if width >= MIN_SCAN_IMAGE_DIMENSION
            && height >= MIN_SCAN_IMAGE_DIMENSION
            && width.saturating_mul(height) >= MIN_SCAN_IMAGE_PIXELS
        {
            count += 1;
        }
    }
    Ok(count)
}

/// Converts a WinRT top-left pixel bounding box into raw unrotated PDF user space.
///
/// `geometry` accounts for non-zero `/CropBox` origin and `/Rotate` 0/90/180/270.
/// Returns `None` when inputs are non-finite or the image has zero dimensions.
pub fn ocr_pixel_rect_to_pdf_rect(
    x_px: f32,
    y_px: f32,
    width_px: f32,
    height_px: f32,
    image_width_px: u32,
    image_height_px: u32,
    geometry: &PageGeometry,
) -> Option<PdfRect> {
    if image_width_px == 0
        || image_height_px == 0
        || !x_px.is_finite()
        || !y_px.is_finite()
        || !width_px.is_finite()
        || !height_px.is_finite()
        || width_px <= 0.0
        || height_px <= 0.0
    {
        return None;
    }
    let img_w = image_width_px as f32;
    let img_h = image_height_px as f32;
    let u0 = x_px / img_w;
    let v0 = y_px / img_h;
    let u1 = (x_px + width_px) / img_w;
    let v1 = (y_px + height_px) / img_h;
    let corners = [(u0, v0), (u1, v0), (u0, v1), (u1, v1)];
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for (u, v) in corners {
        let (px, py) = geometry.display_normalized_to_pdf(u, v);
        min_x = min_x.min(px);
        min_y = min_y.min(py);
        max_x = max_x.max(px);
        max_y = max_y.max(py);
    }
    let rect = PdfRect::new(min_x, min_y, max_x, max_y).normalized();
    rect.is_finite().then_some(rect)
}

/// Injects an invisible `3 Tr` OCR text layer for `words` on `page_index`.
pub fn inject_ocr_text_layer(
    doc: &mut Document,
    page_index: usize,
    words: &[OcrWord],
) -> Result<OcrLayerResult, AppError> {
    let (result, _) = inject_ocr_text_layer_with_patch(doc, page_index, words)?;
    Ok(result)
}

/// Same as [`inject_ocr_text_layer`] but also returns the reversible page patch.
pub fn inject_ocr_text_layer_with_patch(
    doc: &mut Document,
    page_index: usize,
    words: &[OcrWord],
) -> Result<(OcrLayerResult, OcrPatch), AppError> {
    let page_id = resolve_page_id(doc, page_index)?;
    let before_content = doc.get_page_content(page_id);

    let mut skipped_non_winansi = 0usize;
    let mut usable: Vec<(Vec<u8>, PdfRect)> = Vec::new();
    for word in words {
        let cleaned = normalize_word_text(&word.text);
        if cleaned.is_empty() {
            continue;
        }
        let rect = word.bbox.normalized();
        if !rect.is_finite() || rect.width() <= 0.0 || rect.height() <= 0.0 {
            continue;
        }
        match encode_winansi(&cleaned) {
            Ok(encoded) => usable.push((encoded, rect)),
            Err(_) => skipped_non_winansi += 1,
        }
    }
    if usable.is_empty() {
        let result = OcrLayerResult {
            page_index,
            words_added: 0,
            skipped_non_winansi,
        };
        let patch = OcrPatch {
            page_index,
            before_content: before_content.clone(),
            after_content: before_content,
        };
        return Ok((result, patch));
    }

    let existing = doc.get_and_decode_page_content(page_id)?;
    let stripped = strip_void_ocr_ops(&existing.operations);

    ensure_standard_font_on_page(doc, page_id, OCR_FONT_KEY, OCR_FONT_BASE)?;

    // Isolate the existing stream inside `q ... Q` unless it is already safely wrapped.
    let mut combined = if stripped.operations.is_empty() {
        Vec::new()
    } else {
        let encoded = Content {
            operations: stripped.operations.clone(),
        }
        .encode()?;
        if is_single_q_wrapped(&stripped.operations) {
            encoded
        } else {
            wrap_q_q(&encoded)
        }
    };
    if !combined.is_empty() && !combined.ends_with(b"\n") {
        combined.push(b'\n');
    }

    let mut ocr_ops: Vec<Operation> = Vec::new();
    let mut words_added = 0usize;

    for (encoded, rect) in usable {
        let font_size = (rect.height() * 0.85).clamp(4.0, 200.0);
        let baseline_y = rect.bottom + font_size * DESCENDER_FRACTION;
        let estimated: f32 = encoded
            .iter()
            .map(|b| helvetica_char_width_em(*b as char) * font_size)
            .sum();
        let tz = if estimated > 0.01 {
            (rect.width() / estimated * 100.0).clamp(25.0, 400.0)
        } else {
            100.0
        };
        if ocr_ops.is_empty() {
            ocr_ops.push(Operation::new("q", vec![]));
            ocr_ops.push(Operation::new(
                "BDC",
                vec![
                    Object::Name(b"VoidOcr".to_vec()),
                    Object::Dictionary(dictionary! { "Version" => 1i64 }),
                ],
            ));
            ocr_ops.push(Operation::new("BT", vec![]));
            ocr_ops.push(Operation::new("Tr", vec![Object::Integer(3)]));
        }
        ocr_ops.push(Operation::new(
            "Tf",
            vec![
                Object::Name(OCR_FONT_KEY.as_bytes().to_vec()),
                Object::Real(f64::from(font_size)),
            ],
        ));
        ocr_ops.push(Operation::new(
            "Tm",
            vec![
                Object::Real(1.0),
                Object::Real(0.0),
                Object::Real(0.0),
                Object::Real(1.0),
                Object::Real(f64::from(rect.left)),
                Object::Real(f64::from(baseline_y)),
            ],
        ));
        ocr_ops.push(Operation::new("Tz", vec![Object::Real(f64::from(tz))]));
        ocr_ops.push(Operation::new(
            "Tj",
            vec![Object::String(encoded, StringFormat::Literal)],
        ));
        words_added += 1;
    }

    if words_added > 0 {
        ocr_ops.push(Operation::new("ET", vec![]));
        ocr_ops.push(Operation::new("EMC", vec![]));
        ocr_ops.push(Operation::new("Q", vec![]));
        let ocr_bytes = Content {
            operations: ocr_ops,
        }
        .encode()?;
        combined.extend_from_slice(&ocr_bytes);
        replace_page_content(doc, page_index, combined.clone())?;
    }

    let result = OcrLayerResult {
        page_index,
        words_added,
        skipped_non_winansi,
    };
    let patch = OcrPatch {
        page_index,
        before_content,
        after_content: combined,
    };
    Ok((result, patch))
}

/// Samples a 2–4 px outer ring around a word rect in a BGRA bitmap, excluding dark ink
/// strokes, and returns median RGB channels normalized to `0.0..=1.0` (fallback white).
pub fn sample_background_rgb(
    bgra: &[u8],
    width: u32,
    height: u32,
    rect_x: f32,
    rect_y: f32,
    rect_w: f32,
    rect_h: f32,
) -> [f32; 3] {
    if width == 0 || height == 0 || !rect_x.is_finite() || !rect_y.is_finite() {
        return [1.0, 1.0, 1.0];
    }
    let expected = (width as usize)
        .saturating_mul(height as usize)
        .saturating_mul(4);
    if bgra.len() < expected || rect_w <= 0.0 || rect_h <= 0.0 {
        return [1.0, 1.0, 1.0];
    }
    let ring: i32 = 3;
    let w = width as i32;
    let h = height as i32;
    let x0 = rect_x.floor() as i32;
    let y0 = rect_y.floor() as i32;
    let x1 = (rect_x + rect_w).ceil() as i32;
    let y1 = (rect_y + rect_h).ceil() as i32;

    let mut samples: Vec<[u8; 3]> = Vec::new();
    let mut push_pixel = |px: i32, py: i32| {
        if px < 0 || py < 0 || px >= w || py >= h {
            return;
        }
        let idx = ((py as usize) * (width as usize) + (px as usize)) * 4;
        let b = bgra[idx] as f32;
        let g = bgra[idx + 1] as f32;
        let r = bgra[idx + 2] as f32;
        let luma = 0.299 * r + 0.587 * g + 0.114 * b;
        if luma >= 96.0 {
            samples.push([r as u8, g as u8, b as u8]);
        }
    };

    for py in (y0 - ring)..y0 {
        for px in (x0 - ring)..(x1 + ring) {
            push_pixel(px, py);
        }
    }
    for py in y1..(y1 + ring) {
        for px in (x0 - ring)..(x1 + ring) {
            push_pixel(px, py);
        }
    }
    for py in y0..y1 {
        for px in (x0 - ring)..x0 {
            push_pixel(px, py);
        }
        for px in x1..(x1 + ring) {
            push_pixel(px, py);
        }
    }

    if samples.is_empty() {
        return [1.0, 1.0, 1.0];
    }
    let mid = samples.len() / 2;
    let median = |channel: usize| -> f32 {
        let mut values: Vec<u8> = samples.iter().map(|s| s[channel]).collect();
        values.sort_unstable();
        values[mid] as f32 / 255.0
    };
    [median(0), median(1), median(2)]
}

/// Replaces a scanned word: blanks/updates the matching invisible `/VoidOcr` word and
/// appends an isolated `/VoidOcrPatch` cover + visible replacement text block.
pub fn cover_and_replace_ocr_word(
    doc: &mut Document,
    page_index: usize,
    target_rect: PdfRect,
    original_text: &str,
    new_text: &str,
    style: &OcrCoverStyle,
) -> Result<OcrPatch, AppError> {
    let bg = validate_rgb(style.bg_rgb)?;
    let fg = validate_rgb(style.fg_rgb)?;
    let font_name = style.font_family.pdf_name();
    let (font_key, font_base) = validate_font_family(font_name)?;
    let rect = target_rect.normalized();
    if !rect.is_finite() || rect.width() <= 0.0 || rect.height() <= 0.0 {
        return Err(AppError::InvalidInput(
            "cover & replace requires a non-empty target rectangle".to_string(),
        ));
    }

    let page_id = resolve_page_id(doc, page_index)?;
    let before_content = doc.get_page_content(page_id);
    let mut content = doc.get_and_decode_page_content(page_id)?;

    let cleaned_original = normalize_word_text(original_text);
    if !cleaned_original.is_empty() {
        let matched = find_void_ocr_word_op(&content.operations, &cleaned_original, rect)
            .ok_or_else(|| {
                AppError::InvalidInput(format!(
                    "OCR word \"{cleaned_original}\" was not found in the page OCR layer"
                ))
            })?;
        let encoded_new = encode_winansi(new_text)?;
        mutate_text_operation(&mut content.operations[matched], encoded_new)?;
    }

    append_cover_patch(
        doc,
        page_id,
        page_index,
        before_content,
        content,
        rect,
        new_text,
        style,
        bg,
        fg,
        font_key,
        font_base,
        b"VoidOcrPatch",
    )
}

/// One emitted text run inside a `/VoidTextPatch` marked-content block.
#[derive(Clone, Debug, PartialEq)]
pub struct PatchSegment {
    pub text: String,
    pub font_family: Standard14Font,
    pub font_size: f32,
    pub fg_rgb: [f32; 3],
    pub x: f32,
    pub y: f32,
    pub op_index: Option<usize>,
}

/// Parsed metadata and segments for an existing `/VoidTextPatch` block.
#[derive(Clone, Debug, PartialEq)]
pub struct TextPatchMeta {
    pub id: i64,
    pub cover_rect: PdfRect,
    pub origin_x: f32,
    pub origin_y: f32,
    pub bg_rgb: [f32; 3],
    pub segments: Vec<PatchSegment>,
}

fn standard_14_from_resource_key(key: &str) -> Standard14Font {
    match key {
        "VoidFallbackHelvBold" => Standard14Font::HelveticaBold,
        "VoidFallbackHelvOblique" => Standard14Font::HelveticaOblique,
        "VoidFallbackHelvBoldOblique" => Standard14Font::HelveticaBoldOblique,
        "VoidFallbackTimes" => Standard14Font::TimesRoman,
        "VoidFallbackTimesBold" => Standard14Font::TimesBold,
        "VoidFallbackTimesItalic" => Standard14Font::TimesItalic,
        "VoidFallbackTimesBoldItalic" => Standard14Font::TimesBoldItalic,
        "VoidFallbackCour" => Standard14Font::Courier,
        "VoidFallbackCourBold" => Standard14Font::CourierBold,
        "VoidFallbackCourOblique" => Standard14Font::CourierOblique,
        "VoidFallbackCourBoldOblique" => Standard14Font::CourierBoldOblique,
        _ => Standard14Font::Helvetica,
    }
}

/// Replaces any editable span (unmapped, subsetted/CID, Form XObject, glyph-per-object):
/// leaves the original content untouched (wrapped in `q ... Q`) and appends an opaque
/// cover rectangle plus visible Standard-14 replacement text as an undoable patch.
pub fn cover_and_replace_text(
    doc: &mut Document,
    page_index: usize,
    target_rect: PdfRect,
    new_text: &str,
    style: &OcrCoverStyle,
) -> Result<OcrPatch, AppError> {
    let font_size = if style.font_size.is_finite() {
        style.font_size.clamp(4.0, 200.0)
    } else {
        12.0
    };
    let rect = target_rect.normalized();
    let baseline_y = rect.bottom + font_size * DESCENDER_FRACTION;
    let segments = if new_text.is_empty() {
        Vec::new()
    } else {
        vec![PatchSegment {
            text: new_text.to_string(),
            font_family: style.font_family,
            font_size,
            fg_rgb: style.fg_rgb,
            x: rect.left,
            y: baseline_y,
            op_index: None,
        }]
    };
    cover_and_replace_text_segments(
        doc,
        page_index,
        rect.expanded(TEXT_COVER_BLEED_PT),
        style.bg_rgb,
        (rect.left, baseline_y),
        &segments,
        &[],
    )
}

/// Returns the subset of `candidate_ops` on `page_index`'s `/Contents` stream that are
/// safe to blank before drawing a `/VoidTextPatch` (top-level text-showing ops outside
/// `/VoidOcr` and `/VoidTextPatch` whose decoded text matches a subset of `span_text`).
pub fn find_safe_blank_ops(
    doc: &Document,
    page_index: usize,
    candidate_ops: &[usize],
    span_text: &str,
) -> Vec<usize> {
    if candidate_ops.is_empty() {
        return Vec::new();
    }
    let Ok(page_id) = resolve_page_id(doc, page_index) else {
        return Vec::new();
    };
    let Ok(content) = doc.get_and_decode_page_content(page_id) else {
        return Vec::new();
    };
    let span_compact: String = span_text.chars().filter(|c| !c.is_whitespace()).collect();
    if span_compact.is_empty() {
        return Vec::new();
    }

    let mut marked_protected = vec![false];
    let mut protected_at = vec![false; content.operations.len()];
    for (idx, op) in content.operations.iter().enumerate() {
        match op.operator.as_str() {
            "BDC" | "BMC" => {
                let is_protected = op.operator == "BDC"
                    && matches!(
                        op.operands.first(),
                        Some(Object::Name(n)) if n == b"VoidOcr" || n == b"VoidTextPatch"
                    );
                marked_protected.push(is_protected || *marked_protected.last().unwrap_or(&false));
            }
            "EMC" => {
                if marked_protected.len() > 1 {
                    marked_protected.pop();
                }
            }
            _ => {}
        }
        protected_at[idx] = *marked_protected.last().unwrap_or(&false);
    }

    let mut safe = Vec::new();
    for &idx in candidate_ops {
        let Some(op) = content.operations.get(idx) else {
            continue;
        };
        if protected_at[idx] || !matches!(op.operator.as_str(), "Tj" | "TJ" | "'" | "\"") {
            continue;
        }
        let raw = decode_text_op(op);
        let raw_compact: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
        // Only blank when the decoded text is non-empty and belongs to this span,
        // avoiding accidental removal of unrelated text sharing a Tj operator.
        if !raw_compact.is_empty() && span_compact.contains(&raw_compact) {
            safe.push(idx);
        }
    }
    safe.sort_unstable();
    safe.dedup();
    safe
}

/// Emits one CTM-isolated `/VoidTextPatch` covering `cover_rect` with zero or more
/// independently styled `BT ... ET` segments, optionally blanking matched original ops.
pub fn cover_and_replace_text_segments(
    doc: &mut Document,
    page_index: usize,
    cover_rect: PdfRect,
    bg_rgb: [f32; 3],
    origin: (f32, f32),
    segments: &[PatchSegment],
    blank_ops: &[usize],
) -> Result<OcrPatch, AppError> {
    let bg = validate_rgb(bg_rgb)?;
    let cover = cover_rect.normalized();
    if !cover.is_finite() || cover.width() <= 0.0 || cover.height() <= 0.0 {
        return Err(AppError::InvalidInput(
            "cover & replace requires a non-empty target rectangle".to_string(),
        ));
    }

    let page_id = resolve_page_id(doc, page_index)?;
    let before_content = doc.get_page_content(page_id);
    let mut content = doc.get_and_decode_page_content(page_id)?;

    for &idx in blank_ops {
        if let Some(op) = content.operations.get_mut(idx)
            && matches!(op.operator.as_str(), "Tj" | "TJ" | "'" | "\"")
        {
            let _ = mutate_text_operation(op, Vec::new());
        }
    }

    for seg in segments {
        if !seg.text.is_empty() {
            let (font_key, font_base) = validate_font_family(seg.font_family.pdf_name())?;
            ensure_standard_font_on_page(doc, page_id, font_key, font_base)?;
        }
    }

    let mut content_bytes = Content {
        operations: content.operations.clone(),
    }
    .encode()?;
    if !content_bytes.is_empty() && !is_single_q_wrapped(&content.operations) {
        content_bytes = wrap_q_q(&content_bytes);
    }
    if !content_bytes.is_empty() && !content_bytes.ends_with(b"\n") {
        content_bytes.push(b'\n');
    }

    let meta = TextPatchMeta {
        id: OCR_PATCH_ID.fetch_add(1, Ordering::Relaxed) as i64,
        cover_rect: cover,
        origin_x: origin.0,
        origin_y: origin.1,
        bg_rgb: bg,
        segments: segments.to_vec(),
    };
    let patch_bytes = Content {
        operations: encode_text_patch_ops(&meta)?,
    }
    .encode()?;
    content_bytes.extend_from_slice(&patch_bytes);
    replace_page_content(doc, page_index, content_bytes.clone())?;

    Ok(OcrPatch {
        page_index,
        before_content,
        after_content: content_bytes,
    })
}

/// Locates and parses an existing `/VoidTextPatch` block by `/Id` on `page_index`.
pub fn parse_text_patch(
    doc: &Document,
    page_index: usize,
    patch_id: i64,
) -> Result<Option<(usize, usize, TextPatchMeta)>, AppError> {
    let page_id = resolve_page_id(doc, page_index)?;
    let content = doc.get_and_decode_page_content(page_id)?;
    let ops = &content.operations;

    let mut bdc_idx: Option<usize> = None;
    let mut dict_ref: Option<&lopdf::Dictionary> = None;
    let mut depth = 0i32;
    let mut emc_idx: Option<usize> = None;

    for (i, op) in ops.iter().enumerate() {
        match op.operator.as_str() {
            "BDC" | "BMC" => {
                if bdc_idx.is_none() {
                    if op.operator == "BDC"
                        && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"VoidTextPatch")
                        && let Some(Object::Dictionary(dict)) = op.operands.get(1)
                        && dict.get(b"Id").ok().and_then(|o| o.as_i64().ok()) == Some(patch_id)
                    {
                        bdc_idx = Some(i);
                        dict_ref = Some(dict);
                        depth = 1;
                    }
                } else {
                    depth += 1;
                }
            }
            "EMC" => {
                if bdc_idx.is_some() {
                    depth -= 1;
                    if depth == 0 {
                        emc_idx = Some(i);
                        break;
                    }
                }
            }
            _ => {}
        }
    }

    let (Some(bdc_i), Some(emc_i), Some(dict)) = (bdc_idx, emc_idx, dict_ref) else {
        return Ok(None);
    };

    let start_idx = if bdc_i > 0 && ops[bdc_i - 1].operator == "q" {
        bdc_i - 1
    } else {
        bdc_i
    };
    let end_idx = if emc_i + 1 < ops.len() && ops[emc_i + 1].operator == "Q" {
        emc_i + 1
    } else {
        emc_i
    };

    let mut cover_rect = dict
        .get(b"CoverRect")
        .ok()
        .and_then(|o| o.as_array().ok())
        .filter(|arr| arr.len() >= 4)
        .and_then(|arr| {
            Some(
                PdfRect::new(
                    number_f32(&arr[0])?,
                    number_f32(&arr[1])?,
                    number_f32(&arr[2])?,
                    number_f32(&arr[3])?,
                )
                .normalized(),
            )
        });
    let mut bg_rgb = match (
        dict.get(b"BgR").ok().and_then(number_f32),
        dict.get(b"BgG").ok().and_then(number_f32),
        dict.get(b"BgB").ok().and_then(number_f32),
    ) {
        (Some(r), Some(g), Some(b)) => Some([r, g, b]),
        _ => None,
    };

    let mut in_bt = false;
    let mut cur_font = Standard14Font::Helvetica;
    let mut cur_size = 12.0f32;
    let mut cur_fg = [0.0f32, 0.0, 0.0];
    let mut cur_x = 0.0f32;
    let mut cur_y = 0.0f32;
    let mut segments = Vec::new();

    for (i, op) in ops.iter().enumerate().take(emc_i).skip(bdc_i + 1) {
        match op.operator.as_str() {
            "rg" if op.operands.len() >= 3 => {
                if let (Some(r), Some(g), Some(b)) = (
                    number_f32(&op.operands[0]),
                    number_f32(&op.operands[1]),
                    number_f32(&op.operands[2]),
                ) {
                    if in_bt {
                        cur_fg = [r, g, b];
                    } else if bg_rgb.is_none() {
                        bg_rgb = Some([r, g, b]);
                    }
                }
            }
            "re" if !in_bt && op.operands.len() >= 4 => {
                if cover_rect.is_none()
                    && let (Some(x), Some(y), Some(w), Some(h)) = (
                        number_f32(&op.operands[0]),
                        number_f32(&op.operands[1]),
                        number_f32(&op.operands[2]),
                        number_f32(&op.operands[3]),
                    )
                {
                    cover_rect = Some(PdfRect::new(x, y, x + w, y + h).normalized());
                }
            }
            "BT" => in_bt = true,
            "ET" => in_bt = false,
            "Tf" if in_bt => {
                if let (Some(Object::Name(name)), Some(size)) =
                    (op.operands.first(), op.operands.get(1).and_then(number_f32))
                {
                    cur_font = standard_14_from_resource_key(&String::from_utf8_lossy(name));
                    cur_size = size;
                }
            }
            "Tm" if in_bt => {
                if let Some(m) = parse_matrix(&op.operands) {
                    cur_x = m[4];
                    cur_y = m[5];
                }
            }
            "Tj" if in_bt => {
                if let Some(Object::String(bytes, _)) = op.operands.first() {
                    segments.push(PatchSegment {
                        text: decode_winansi(bytes),
                        font_family: cur_font,
                        font_size: cur_size,
                        fg_rgb: cur_fg,
                        x: cur_x,
                        y: cur_y,
                        op_index: Some(i),
                    });
                }
            }
            _ => {}
        }
    }

    let cover = cover_rect.ok_or_else(|| {
        AppError::InvalidInput(format!("VoidTextPatch {patch_id} is missing cover rect"))
    })?;
    let origin_x = dict
        .get(b"OriginX")
        .ok()
        .and_then(number_f32)
        .or_else(|| segments.first().map(|s| s.x))
        .unwrap_or(cover.left);
    let origin_y = dict
        .get(b"OriginY")
        .ok()
        .and_then(number_f32)
        .or_else(|| segments.first().map(|s| s.y))
        .unwrap_or(cover.bottom);

    Ok(Some((
        start_idx,
        end_idx,
        TextPatchMeta {
            id: patch_id,
            cover_rect: cover,
            origin_x,
            origin_y,
            bg_rgb: bg_rgb.unwrap_or([1.0, 1.0, 1.0]),
            segments,
        },
    )))
}

/// Replaces an existing `/VoidTextPatch` block in place without stacking duplicate patches.
pub fn replace_text_patch(
    doc: &mut Document,
    page_index: usize,
    patch_id: i64,
    updated: &TextPatchMeta,
) -> Result<OcrPatch, AppError> {
    let page_id = resolve_page_id(doc, page_index)?;
    let before_content = doc.get_page_content(page_id);
    let Some((start_idx, end_idx, _)) = parse_text_patch(doc, page_index, patch_id)? else {
        return Err(AppError::InvalidInput(format!(
            "VoidTextPatch {patch_id} not found on page {}",
            page_index + 1
        )));
    };
    for seg in &updated.segments {
        if !seg.text.is_empty() {
            let (font_key, font_base) = validate_font_family(seg.font_family.pdf_name())?;
            ensure_standard_font_on_page(doc, page_id, font_key, font_base)?;
        }
    }
    let mut content = doc.get_and_decode_page_content(page_id)?;
    let replacement = encode_text_patch_ops(updated)?;
    content.operations.splice(start_idx..=end_idx, replacement);
    let after_content = content.encode()?;
    replace_page_content(doc, page_index, after_content.clone())?;
    Ok(OcrPatch {
        page_index,
        before_content,
        after_content,
    })
}

fn encode_text_patch_ops(meta: &TextPatchMeta) -> Result<Vec<Operation>, AppError> {
    let bg = validate_rgb(meta.bg_rgb)?;
    let cover = meta.cover_rect.normalized();
    if !cover.is_finite() || cover.width() <= 0.0 || cover.height() <= 0.0 {
        return Err(AppError::InvalidInput(
            "cover & replace requires a non-empty target rectangle".to_string(),
        ));
    }

    let mut ops = vec![
        Operation::new("q", vec![]),
        Operation::new(
            "BDC",
            vec![
                Object::Name(b"VoidTextPatch".to_vec()),
                Object::Dictionary(dictionary! {
                    "Id" => meta.id,
                    "CoverRect" => vec![
                        Object::Real(f64::from(cover.left)),
                        Object::Real(f64::from(cover.bottom)),
                        Object::Real(f64::from(cover.right)),
                        Object::Real(f64::from(cover.top)),
                    ],
                    "OriginX" => Object::Real(f64::from(meta.origin_x)),
                    "OriginY" => Object::Real(f64::from(meta.origin_y)),
                    "BgR" => Object::Real(f64::from(bg[0])),
                    "BgG" => Object::Real(f64::from(bg[1])),
                    "BgB" => Object::Real(f64::from(bg[2])),
                }),
            ],
        ),
        Operation::new(
            "rg",
            vec![
                Object::Real(f64::from(bg[0])),
                Object::Real(f64::from(bg[1])),
                Object::Real(f64::from(bg[2])),
            ],
        ),
        Operation::new(
            "re",
            vec![
                Object::Real(f64::from(cover.left)),
                Object::Real(f64::from(cover.bottom)),
                Object::Real(f64::from(cover.width())),
                Object::Real(f64::from(cover.height())),
            ],
        ),
        Operation::new("f", vec![]),
    ];

    for seg in &meta.segments {
        let encoded = encode_winansi(&seg.text)?;
        if encoded.is_empty() {
            continue;
        }
        let fg = validate_rgb(seg.fg_rgb)?;
        let (font_key, _) = validate_font_family(seg.font_family.pdf_name())?;
        let font_size = if seg.font_size.is_finite() {
            seg.font_size.clamp(4.0, 200.0)
        } else {
            12.0
        };
        ops.extend([
            Operation::new("BT", vec![]),
            Operation::new(
                "Tf",
                vec![
                    Object::Name(font_key.as_bytes().to_vec()),
                    Object::Real(f64::from(font_size)),
                ],
            ),
            Operation::new(
                "rg",
                vec![
                    Object::Real(f64::from(fg[0])),
                    Object::Real(f64::from(fg[1])),
                    Object::Real(f64::from(fg[2])),
                ],
            ),
            Operation::new("Tr", vec![Object::Integer(0)]),
            Operation::new(
                "Tm",
                vec![
                    Object::Real(1.0),
                    Object::Real(0.0),
                    Object::Real(0.0),
                    Object::Real(1.0),
                    Object::Real(f64::from(seg.x)),
                    Object::Real(f64::from(seg.y)),
                ],
            ),
            Operation::new("Tj", vec![Object::String(encoded, StringFormat::Literal)]),
            Operation::new("ET", vec![]),
        ]);
    }

    ops.push(Operation::new("EMC", vec![]));
    ops.push(Operation::new("Q", vec![]));
    Ok(ops)
}

#[allow(clippy::too_many_arguments)]
fn append_cover_patch(
    doc: &mut Document,
    page_id: ObjectId,
    page_index: usize,
    before_content: Vec<u8>,
    content: Content,
    rect: PdfRect,
    new_text: &str,
    style: &OcrCoverStyle,
    bg: [f32; 3],
    fg: [f32; 3],
    font_key: &str,
    font_base: &str,
    marker: &[u8],
) -> Result<OcrPatch, AppError> {
    ensure_standard_font_on_page(doc, page_id, font_key, font_base)?;

    let mut content_bytes = Content {
        operations: content.operations.clone(),
    }
    .encode()?;
    if !content_bytes.is_empty() && !is_single_q_wrapped(&content.operations) {
        content_bytes = wrap_q_q(&content_bytes);
    }
    if !content_bytes.is_empty() && !content_bytes.ends_with(b"\n") {
        content_bytes.push(b'\n');
    }

    let font_size = if style.font_size.is_finite() {
        style.font_size.clamp(4.0, 200.0)
    } else {
        12.0
    };
    let cover = rect.expanded(COVER_BLEED_PT);
    let patch_id = OCR_PATCH_ID.fetch_add(1, Ordering::Relaxed) as i64;
    let encoded_new = encode_winansi(new_text)?;

    let mut patch_ops: Vec<Operation> = vec![
        Operation::new("q", vec![]),
        Operation::new(
            "BDC",
            vec![
                Object::Name(marker.to_vec()),
                Object::Dictionary(dictionary! { "Id" => patch_id }),
            ],
        ),
        Operation::new(
            "rg",
            vec![
                Object::Real(f64::from(bg[0])),
                Object::Real(f64::from(bg[1])),
                Object::Real(f64::from(bg[2])),
            ],
        ),
        Operation::new(
            "re",
            vec![
                Object::Real(f64::from(cover.left)),
                Object::Real(f64::from(cover.bottom)),
                Object::Real(f64::from(cover.width())),
                Object::Real(f64::from(cover.height())),
            ],
        ),
        Operation::new("f", vec![]),
    ];
    if !encoded_new.is_empty() {
        let baseline_y = rect.bottom + font_size * DESCENDER_FRACTION;
        patch_ops.extend([
            Operation::new("BT", vec![]),
            Operation::new(
                "Tf",
                vec![
                    Object::Name(font_key.as_bytes().to_vec()),
                    Object::Real(f64::from(font_size)),
                ],
            ),
            Operation::new(
                "rg",
                vec![
                    Object::Real(f64::from(fg[0])),
                    Object::Real(f64::from(fg[1])),
                    Object::Real(f64::from(fg[2])),
                ],
            ),
            Operation::new("Tr", vec![Object::Integer(0)]),
            Operation::new(
                "Tm",
                vec![
                    Object::Real(1.0),
                    Object::Real(0.0),
                    Object::Real(0.0),
                    Object::Real(1.0),
                    Object::Real(f64::from(rect.left)),
                    Object::Real(f64::from(baseline_y)),
                ],
            ),
            Operation::new(
                "Tj",
                vec![Object::String(encoded_new, StringFormat::Literal)],
            ),
            Operation::new("ET", vec![]),
        ]);
    }
    patch_ops.push(Operation::new("EMC", vec![]));
    patch_ops.push(Operation::new("Q", vec![]));

    let patch_bytes = Content {
        operations: patch_ops,
    }
    .encode()?;
    content_bytes.extend_from_slice(&patch_bytes);
    replace_page_content(doc, page_index, content_bytes.clone())?;

    Ok(OcrPatch {
        page_index,
        before_content,
        after_content: content_bytes,
    })
}

fn find_void_ocr_word_op(
    ops: &[Operation],
    target_text: &str,
    target_rect: PdfRect,
) -> Option<usize> {
    let mut ocr_stack: Vec<bool> = Vec::new();
    let mut in_ocr = false;
    let mut tm_x = 0.0f32;
    let mut tm_y = 0.0f32;
    let mut best: Option<(usize, f32)> = None;

    for (idx, op) in ops.iter().enumerate() {
        match op.operator.as_str() {
            "BDC" | "BMC" => {
                let is_ocr = op.operator == "BDC"
                    && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"VoidOcr");
                ocr_stack.push(is_ocr);
                in_ocr = ocr_stack.iter().any(|v| *v);
            }
            "EMC" => {
                ocr_stack.pop();
                in_ocr = ocr_stack.iter().any(|v| *v);
            }
            "BT" => {
                tm_x = 0.0;
                tm_y = 0.0;
            }
            "Tm" => {
                if let Some(m) = parse_matrix(&op.operands) {
                    tm_x = m[4];
                    tm_y = m[5];
                }
            }
            "Td" | "TD" => {
                tm_x += op.operands.first().and_then(number_f32).unwrap_or(0.0);
                tm_y += op.operands.get(1).and_then(number_f32).unwrap_or(0.0);
            }
            "Tj" | "'" | "\"" | "TJ" => {
                if !in_ocr {
                    continue;
                }
                let text = decode_text_op(op);
                if normalize_word_text(&text) != target_text {
                    continue;
                }
                let dist = (tm_x - target_rect.left).hypot(tm_y - target_rect.bottom);
                if best.is_none_or(|(_, d)| dist < d) {
                    best = Some((idx, dist));
                }
            }
            _ => {}
        }
    }
    best.map(|(idx, _)| idx)
}

fn decode_text_op(op: &Operation) -> String {
    let mut bytes: Vec<u8> = Vec::new();
    match op.operator.as_str() {
        "Tj" | "'" => {
            if let Some(Object::String(s, _)) = op.operands.first() {
                bytes.extend_from_slice(s);
            }
        }
        "\"" => {
            if let Some(Object::String(s, _)) = op.operands.get(2) {
                bytes.extend_from_slice(s);
            }
        }
        "TJ" => {
            if let Some(Object::Array(items)) = op.operands.first() {
                for item in items {
                    if let Object::String(s, _) = item {
                        bytes.extend_from_slice(s);
                    }
                }
            }
        }
        _ => {}
    }
    bytes.iter().map(|b| *b as char).collect()
}

fn mutate_text_operation(op: &mut Operation, encoded: Vec<u8>) -> Result<(), AppError> {
    let text_obj = Object::String(encoded, StringFormat::Literal);
    match op.operator.as_str() {
        "Tj" | "'" => {
            op.operands = vec![text_obj];
            Ok(())
        }
        "TJ" => {
            op.operands = vec![Object::Array(vec![text_obj])];
            Ok(())
        }
        "\"" => {
            if op.operands.len() < 3 {
                return Err(AppError::InvalidInput(
                    "malformed `\"` text operator (expected 3 operands)".to_string(),
                ));
            }
            op.operands[2] = text_obj;
            op.operands.truncate(3);
            Ok(())
        }
        other => Err(AppError::InvalidInput(format!(
            "expected text-showing operator (Tj/TJ/'/\"), found `{other}`"
        ))),
    }
}

fn strip_void_ocr_ops(ops: &[Operation]) -> Content {
    let mut out = Vec::with_capacity(ops.len());
    let mut skip_depth = 0usize;
    for op in ops {
        match op.operator.as_str() {
            "BDC" | "BMC" => {
                let is_ocr = op.operator == "BDC"
                    && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"VoidOcr");
                if skip_depth > 0 {
                    skip_depth += 1;
                } else if is_ocr {
                    skip_depth = 1;
                    continue;
                } else {
                    out.push(op.clone());
                }
            }
            "EMC" => {
                if skip_depth > 0 {
                    skip_depth -= 1;
                } else {
                    out.push(op.clone());
                }
            }
            _ => {
                if skip_depth == 0 {
                    out.push(op.clone());
                }
            }
        }
    }
    Content { operations: out }
}

pub(crate) fn is_single_q_wrapped(ops: &[Operation]) -> bool {
    let Some(first) = ops.first() else {
        return false;
    };
    let Some(last) = ops.last() else {
        return false;
    };
    if first.operator != "q" || last.operator != "Q" {
        return false;
    }
    let mut depth = 0i32;
    for (idx, op) in ops.iter().enumerate() {
        match op.operator.as_str() {
            "q" => depth += 1,
            "Q" => {
                depth -= 1;
                if depth < 0 {
                    return false;
                }
                if depth == 0 && idx + 1 != ops.len() {
                    return false;
                }
            }
            _ => {}
        }
    }
    depth == 0
}

#[allow(dead_code)]
fn q_q_balanced(ops: &[Operation]) -> bool {
    let mut depth = 0i32;
    for op in ops {
        match op.operator.as_str() {
            "q" => depth += 1,
            "Q" => {
                depth -= 1;
                if depth < 0 {
                    return false;
                }
            }
            _ => {}
        }
    }
    depth == 0
}

fn wrap_q_q(content: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(content.len() + 4);
    out.extend_from_slice(b"q\n");
    out.extend_from_slice(content);
    if !out.ends_with(b"\n") {
        out.push(b'\n');
    }
    out.extend_from_slice(b"Q\n");
    out
}

fn normalize_word_text(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn helvetica_char_width_em(ch: char) -> f32 {
    match ch {
        ' ' => 0.278,
        'i' | 'l' | 'j' | '.' | ',' | '\'' | '`' | '!' | '|' | ':' | ';' => 0.278,
        'f' | 't' | 'I' => 0.333,
        'r' => 0.389,
        'm' | 'M' | 'W' => 0.833,
        'w' => 0.722,
        's' | 'z' => 0.5,
        'c' | 'e' | 'k' | 'v' | 'x' | 'y' | 'J' => 0.5,
        'a' | 'b' | 'd' | 'g' | 'h' | 'n' | 'o' | 'p' | 'q' | 'u' => 0.556,
        'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'K' | 'L' | 'N' | 'O' | 'P' | 'Q' | 'R'
        | 'S' | 'T' | 'U' | 'V' | 'X' | 'Y' | 'Z' => 0.667,
        '0'..='9' => 0.556,
        _ => 0.556,
    }
}

fn parse_matrix(operands: &[Object]) -> Option<[f32; 6]> {
    if operands.len() < 6 {
        return None;
    }
    let mut m = [0.0f32; 6];
    for (i, slot) in m.iter_mut().enumerate() {
        *slot = number_f32(&operands[i])?;
    }
    Some(m)
}

fn number_f32(obj: &Object) -> Option<f32> {
    match obj {
        Object::Real(v) => Some(*v as f32),
        Object::Integer(v) => Some(*v as f32),
        _ => None,
    }
}

fn deref_obj<'a>(doc: &'a Document, obj: &'a Object) -> Option<&'a Object> {
    match obj {
        Object::Reference(id) => doc.get_object(*id).ok(),
        other => Some(other),
    }
}

fn deref_obj_owned(doc: &Document, obj: &Object) -> Option<Object> {
    match obj {
        Object::Reference(id) => doc.get_object(*id).ok().cloned(),
        other => Some(other.clone()),
    }
}

fn resolve_name_obj(doc: &Document, obj: &Object) -> Option<String> {
    match deref_obj(doc, obj) {
        Some(Object::Name(name)) => Some(String::from_utf8_lossy(name).into_owned()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use lopdf::Dictionary;

    use super::*;

    fn simple_doc(content: &str) -> Document {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let content_id = doc.add_object(lopdf::Stream::new(
            Dictionary::new(),
            content.as_bytes().to_vec(),
        ));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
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
        doc
    }

    #[test]
    fn detects_scanned_page_with_large_image_and_no_text() {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let image_bytes = vec![0u8; 64 * 64 * 3];
        let image_id = doc.add_object(lopdf::Stream::new(
            dictionary! {
                "Type" => "XObject",
                "Subtype" => "Image",
                "Width" => 64,
                "Height" => 64,
                "ColorSpace" => "DeviceRGB",
                "BitsPerComponent" => 8,
            },
            image_bytes,
        ));
        let mut xobjects = Dictionary::new();
        xobjects.set("Im0", Object::Reference(image_id));
        let mut resources = Dictionary::new();
        resources.set("XObject", Object::Dictionary(xobjects));
        let content_id = doc.add_object(lopdf::Stream::new(
            Dictionary::new(),
            b"q 100 0 0 100 0 0 cm /Im0 Do Q".to_vec(),
        ));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => resources,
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

        let status = detect_scanned_page(&doc, 0).expect("status");
        assert!(status.is_likely_scanned);
        assert!(!status.has_ocr_layer);
        assert_eq!(status.image_object_count, 1);
        assert_eq!(status.text_char_count, 0);
    }

    #[test]
    fn skips_blank_and_vector_only_pages() {
        let doc = simple_doc("0 0 100 100 re f");
        let status = detect_scanned_page(&doc, 0).expect("status");
        assert!(!status.is_likely_scanned);
        assert_eq!(status.image_object_count, 0);
    }

    #[test]
    fn maps_pixel_rect_through_rotation_and_cropbox() {
        use crate::renderer::coords::Rotation;
        let geo = PageGeometry::new(50.0, 60.0, 200.0, 300.0, Rotation::None).unwrap();
        // Top-left pixel quarter of the displayed page.
        let rect = ocr_pixel_rect_to_pdf_rect(0.0, 0.0, 100.0, 150.0, 200, 300, &geo).unwrap();
        assert!((rect.left - 50.0).abs() < 0.01);
        assert!((rect.right - 150.0).abs() < 0.01);
        assert!((rect.bottom - 210.0).abs() < 0.01);
        assert!((rect.top - 360.0).abs() < 0.01);

        let geo90 = PageGeometry::new(50.0, 60.0, 200.0, 300.0, Rotation::Degrees90).unwrap();
        let rect90 = ocr_pixel_rect_to_pdf_rect(0.0, 0.0, 150.0, 100.0, 300, 200, &geo90).unwrap();
        assert!((rect90.left - 50.0).abs() < 0.01);
        assert!((rect90.right - 150.0).abs() < 0.01);
        assert!((rect90.bottom - 60.0).abs() < 0.01);
        assert!((rect90.top - 210.0).abs() < 0.01);
    }

    #[test]
    fn injection_is_idempotent_and_skips_non_winansi() {
        let mut doc = simple_doc("0 0 10 10 re f");
        let words = vec![
            OcrWord {
                text: "Hello".to_string(),
                bbox: PdfRect::new(100.0, 600.0, 160.0, 618.0),
                confidence: 1.0,
                line_index: 0,
            },
            OcrWord {
                text: "世界".to_string(),
                bbox: PdfRect::new(100.0, 570.0, 160.0, 588.0),
                confidence: 1.0,
                line_index: 1,
            },
        ];
        let first = inject_ocr_text_layer(&mut doc, 0, &words).expect("inject");
        assert_eq!(first.words_added, 1);
        assert_eq!(first.skipped_non_winansi, 1);

        let status = detect_scanned_page(&doc, 0).expect("status");
        assert!(status.has_ocr_layer);

        let second = inject_ocr_text_layer(&mut doc, 0, &words).expect("reinject");
        assert_eq!(second.words_added, 1);
        assert_eq!(second.skipped_non_winansi, 1);
        let page_id = resolve_page_id(&doc, 0).unwrap();
        let content = doc.get_and_decode_page_content(page_id).unwrap();
        let ocr_count = content
            .operations
            .iter()
            .filter(|op| {
                op.operator == "BDC"
                    && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"VoidOcr")
            })
            .count();
        assert_eq!(ocr_count, 1, "prior /VoidOcr block must be replaced");
    }

    #[test]
    fn samples_ring_color_excluding_dark_ink() {
        // 20x20 white BGRA with a dark rectangle inside.
        let mut bgra = vec![255u8; 20 * 20 * 4];
        for y in 5..15 {
            for x in 5..15 {
                let idx = (y * 20 + x) * 4;
                bgra[idx] = 0;
                bgra[idx + 1] = 0;
                bgra[idx + 2] = 0;
            }
        }
        // Sample a rect inside the dark area; the outer ring outside the rect is dark,
        // but the ring around a small inner rect hits dark only -> fallback white.
        let fallback = sample_background_rgb(&bgra, 20, 20, 7.0, 7.0, 6.0, 6.0);
        assert_eq!(fallback, [1.0, 1.0, 1.0]);

        // Rect near edge: ring extends onto white background.
        let bg = sample_background_rgb(&bgra, 20, 20, 13.0, 7.0, 4.0, 4.0);
        assert!(bg[0] > 0.9 && bg[1] > 0.9 && bg[2] > 0.9);
    }

    #[test]
    fn cover_and_replace_updates_ocr_word_and_adds_isolated_patch() {
        let mut doc = simple_doc("0 0 10 10 re f");
        let words = vec![OcrWord {
            text: "Hello".to_string(),
            bbox: PdfRect::new(100.0, 600.0, 160.0, 618.0),
            confidence: 1.0,
            line_index: 0,
        }];
        inject_ocr_text_layer(&mut doc, 0, &words).expect("inject");
        let style = OcrCoverStyle {
            bg_rgb: [1.0, 1.0, 1.0],
            fg_rgb: [0.0, 0.0, 0.0],
            font_family: Standard14Font::Helvetica,
            font_size: 14.0,
        };
        let patch = cover_and_replace_ocr_word(
            &mut doc,
            0,
            PdfRect::new(100.0, 600.0, 160.0, 618.0),
            "Hello",
            "World",
            &style,
        )
        .expect("cover replace");
        assert_ne!(patch.before_content, patch.after_content);

        let page_id = resolve_page_id(&doc, 0).unwrap();
        let content = doc.get_and_decode_page_content(page_id).unwrap();
        let has_patch_marker = content.operations.iter().any(|op| {
            op.operator == "BDC"
                && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"VoidOcrPatch")
        });
        assert!(has_patch_marker);
        let strings: Vec<String> = content
            .operations
            .iter()
            .filter(|op| op.operator == "Tj")
            .filter_map(|op| match op.operands.first() {
                Some(Object::String(bytes, _)) => Some(String::from_utf8_lossy(bytes).into_owned()),
                _ => None,
            })
            .collect();
        assert!(strings.iter().any(|s| s == "World"));

        // Undo by restoring the original page content bytes.
        replace_page_content(&mut doc, 0, patch.before_content.clone()).unwrap();
        let content = doc.get_and_decode_page_content(page_id).unwrap();
        let has_patch_marker = content.operations.iter().any(|op| {
            op.operator == "BDC"
                && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"VoidOcrPatch")
        });
        assert!(!has_patch_marker);
    }
}
