//! Text extraction engine pairing PDFium page-object geometry with `lopdf`
//! content-stream operator inspection (including `/ToUnicode` CMap decoding,
//! normalized font/position matching, and Form XObject recursion).

use std::collections::{HashMap, HashSet};

use lopdf::content::Content;
use lopdf::{Dictionary, Document, Object, ObjectId};
use pdfium_render::prelude::{
    PdfFontWeight, PdfPage, PdfPageObjectCommon, PdfPageObjectsCommon, PdfPageText,
    PdfPageTextRenderMode,
};

use crate::error::AppError;

use super::model::{
    Editability, FontInfo, PageTextMap, PdfRect, TextSpan, TextSpanId, baseline_tolerance,
    classify_font_match, detect_font_style_from_name, is_subset_font_name,
    standard_14_base_font,
};

/// Bit 3 (1-based) in PDF `/FontDescriptor` `/Flags` indicates a symbolic font.
const FONT_FLAG_SYMBOLIC: i64 = 1 << 2;
/// Bit 7 (1-based) in PDF `/FontDescriptor` `/Flags` indicates an italic font.
const FONT_FLAG_ITALIC: i64 = 1 << 6;
/// Bit 19 (1-based) in PDF `/FontDescriptor` `/Flags` indicates ForceBold.
const FONT_FLAG_FORCE_BOLD: i64 = 1 << 18;

/// Maximum lookahead window when aligning PDFium text objects to `lopdf` content-stream ops.
const OP_MATCH_WINDOW: usize = 48;

/// Maximum PDF-point distance for font-matched positional fallback alignment.
const POS_MATCH_SAME_FONT_PT: f32 = 36.0;

/// Maximum PDF-point distance for font-agnostic positional fallback alignment.
const POS_MATCH_ANY_FONT_PT: f32 = 24.0;

const IDENTITY_MATRIX: [f32; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

#[derive(Clone, Debug)]
struct LopdfFontMeta {
    base_font: Option<String>,
    encoding: Option<String>,
    is_non_winansi: bool,
    is_embedded: Option<bool>,
    is_bold: bool,
    is_italic: bool,
}

#[derive(Clone, Debug)]
struct StreamTextOp {
    stream_obj_id: Option<(u32, u16)>,
    op_index: usize,
    font_resource: Option<String>,
    font_meta: Option<LopdfFontMeta>,
    normalized_font: String,
    raw_text_hint: Option<String>,
    pos_x: f32,
    pos_y: f32,
    is_ocr: bool,
    is_skewed_italic: bool,
    patch_id: Option<i64>,
}

#[derive(Clone, Debug)]
struct GraphicsState {
    ctm: [f32; 6],
    font_name: Option<Vec<u8>>,
    leading: f32,
}

struct PdfiumTextEntry {
    object_index: usize,
    text: String,
    bbox: PdfRect,
    baseline_y: f32,
    base_font: String,
    size_pt: f32,
    is_embedded: Option<bool>,
    is_symbolic: bool,
    is_bold: bool,
    is_italic: bool,
    render_mode: PdfPageTextRenderMode,
    color_rgb: Option<[f32; 3]>,
}

/// Extracts all text spans from `page` into a reading-order-sorted [`PageTextMap`].
///
/// When `lopdf_doc` is supplied, each PDFium text object (including those inside Form XObjects)
/// is paired with its content-stream operator index, optional XObject stream id, and `/Font`
/// dictionary metadata (`/F1`, `/Encoding`, `/Subtype`, embedding) so Phase 4.2 knows upfront
/// whether and where the span can be mutated in place.
pub fn extract_page_text(
    page: &PdfPage<'_>,
    page_index: usize,
    lopdf_doc: Option<&Document>,
) -> Result<PageTextMap, AppError> {
    let (stream_ops, patch_cover_rects) = lopdf_doc
        .and_then(|doc| inspect_page_stream_ops_with_patches(doc, page_index))
        .unwrap_or_default();

    // Read text from the shared text page: `PdfPageText::for_object` / `PdfPageTextObject::text`
    // scan the page's entire char list per call, which is quadratic on glyph-per-object PDFs.
    let text_page = page.text().ok();
    let mut pdfium_entries = Vec::new();
    collect_pdfium_text_entries(page, text_page.as_ref(), &mut pdfium_entries);

    let mut spans = Vec::with_capacity(pdfium_entries.len());
    let mut stream_cursor = 0usize;

    for entry in pdfium_entries {
        let matched_op = match_stream_op(
            &stream_ops,
            &mut stream_cursor,
            &entry.text,
            &entry.base_font,
            entry.bbox,
        );
        let stream_op_index = matched_op.map(|op| op.op_index);
        let stream_obj_id = matched_op.and_then(|op| op.stream_obj_id);
        let is_ocr = matched_op.is_some_and(|op| op.is_ocr);
        let patch_id = matched_op.and_then(|op| op.patch_id);

        let base_font = matched_op
            .and_then(|op| op.font_meta.as_ref())
            .and_then(|meta| meta.base_font.clone())
            .filter(|name| !name.is_empty())
            .unwrap_or(entry.base_font);

        let resource_name = matched_op.and_then(|op| op.font_resource.clone());
        let encoding = matched_op
            .and_then(|op| op.font_meta.as_ref())
            .and_then(|meta| meta.encoding.clone());
        let is_embedded = matched_op
            .and_then(|op| op.font_meta.as_ref())
            .and_then(|meta| meta.is_embedded)
            .or(entry.is_embedded);
        let is_non_winansi = matched_op
            .and_then(|op| op.font_meta.as_ref())
            .map(|meta| meta.is_non_winansi)
            .unwrap_or(entry.is_symbolic);
        let is_subset = is_subset_font_name(&base_font);
        let (name_bold, name_italic) = detect_font_style_from_name(&base_font);
        let lopdf_meta = matched_op.and_then(|op| op.font_meta.as_ref());
        let is_bold = name_bold
            || entry.is_bold
            || lopdf_meta.is_some_and(|m| m.is_bold);
        let is_italic = name_italic
            || entry.is_italic
            || lopdf_meta.is_some_and(|m| m.is_italic)
            || matched_op.is_some_and(|op| op.is_skewed_italic);
        let (detected_family, font_match_status) = classify_font_match(&base_font);
        let resolved_standard_font = standard_14_base_font(detected_family, is_bold, is_italic);
        let family = detected_family.to_string();

        let font = FontInfo {
            resource_name,
            base_font,
            size_pt: entry.size_pt,
            is_subset,
            encoding,
            is_non_winansi,
            is_embedded,
            family,
            is_bold,
            is_italic,
            resolved_standard_font: Some(resolved_standard_font.to_string()),
            font_match_status: Some(font_match_status),
        };

        let editability = classify_editability(entry.render_mode, stream_op_index, &font);

        let span = TextSpan {
            id: TextSpanId {
                page_index,
                object_index: entry.object_index,
                stream_op_index,
                stream_obj_id,
            },
            page_index,
            text: entry.text,
            bbox: entry.bbox,
            baseline_y: Some(entry.baseline_y),
            font,
            editability,
            is_ocr,
            extra_stream_ops: Vec::new(),
            is_merged_line: false,
            color_rgb: entry.color_rgb,
            patch_id,
        };
        if span.patch_id.is_none() && is_rect_mostly_covered(span.bbox, &patch_cover_rects) {
            continue;
        }
        push_merged_span(&mut spans, span);
    }

    let sorted = PageTextMap::new(page_index, spans);
    Ok(PageTextMap::new(page_index, group_line_spans(sorted.spans)))
}

/// Second pass after reading-order sort: groups adjacent non-OCR spans on the same
/// baseline with compatible font sizes and normal word-spacing gaps into logical
/// full-line editable spans while keeping multi-column layouts separated.
pub fn group_line_spans(spans: Vec<TextSpan>) -> Vec<TextSpan> {
    let mut out: Vec<TextSpan> = Vec::with_capacity(spans.len());
    for next in spans {
        let Some(prev) = out.last_mut() else {
            out.push(next);
            continue;
        };
        let Some(insert_space) = mergeable_line_gap(prev, &next) else {
            out.push(next);
            continue;
        };
        if let Some(op) = next.id.stream_op_index
            && Some(op) != prev.id.stream_op_index
            && !prev.extra_stream_ops.contains(&op)
        {
            prev.extra_stream_ops.push(op);
        }
        for op in next.extra_stream_ops {
            if Some(op) != prev.id.stream_op_index && !prev.extra_stream_ops.contains(&op) {
                prev.extra_stream_ops.push(op);
            }
        }
        if insert_space {
            prev.text.push(' ');
        }
        prev.text.push_str(&next.text);
        prev.bbox = PdfRect::new(
            prev.bbox.left.min(next.bbox.left),
            prev.bbox.bottom.min(next.bbox.bottom),
            prev.bbox.right.max(next.bbox.right),
            prev.bbox.top.max(next.bbox.top),
        );
        if prev.baseline_y.is_none() {
            prev.baseline_y = next.baseline_y;
        }
        // Any merged multi-span line routes through Cover & Replace over the union bbox.
        prev.is_merged_line = true;
        if matches!(prev.editability, Editability::Unsupported { .. })
            && !matches!(next.editability, Editability::Unsupported { .. })
        {
            prev.editability = next.editability;
        }
    }
    out
}

fn mergeable_line_gap(prev: &TextSpan, next: &TextSpan) -> Option<bool> {
    if prev.is_ocr || next.is_ocr || prev.id.stream_obj_id != next.id.stream_obj_id {
        return None;
    }
    if (prev.patch_id.is_some() || next.patch_id.is_some())
        && (prev.patch_id != next.patch_id || prev.id.stream_op_index != next.id.stream_op_index)
    {
        return None;
    }
    let size = prev.font.size_pt.max(next.font.size_pt).max(1.0);
    if (prev.font.size_pt - next.font.size_pt).abs() > 0.15 * size {
        return None;
    }
    if !same_visual_line(prev, next) {
        return None;
    }
    let gap = next.bbox.left - prev.bbox.right;
    if gap < -0.35 * size || gap > (1.5 * size).max(4.0) {
        return None;
    }
    let boundary_has_space = prev
        .text
        .chars()
        .next_back()
        .is_some_and(|c| c.is_whitespace())
        || next.text.chars().next().is_some_and(|c| c.is_whitespace());
    Some(gap > 0.25 * size && !boundary_has_space)
}

/// Merges `next` into the preceding span when both are adjacent same-style glyph/word
/// runs on the same visual row in the same content stream; otherwise pushes it.
fn push_merged_span(spans: &mut Vec<TextSpan>, next: TextSpan) {
    let Some(prev) = spans.last_mut() else {
        spans.push(next);
        return;
    };
    let Some(insert_space) = mergeable_row_gap(prev, &next) else {
        spans.push(next);
        return;
    };
    let extra_op = next.id.stream_op_index;
    if let Some(extra_op) = extra_op
        && Some(extra_op) != prev.id.stream_op_index
        && !prev.extra_stream_ops.contains(&extra_op)
    {
        prev.extra_stream_ops.push(extra_op);
    }
    if insert_space {
        prev.text.push(' ');
    }
    prev.text.push_str(&next.text);
    prev.bbox = PdfRect::new(
        prev.bbox.left.min(next.bbox.left),
        prev.bbox.bottom.min(next.bbox.bottom),
        prev.bbox.right.max(next.bbox.right),
        prev.bbox.top.max(next.bbox.top),
    );
    if prev.baseline_y.is_none() {
        prev.baseline_y = next.baseline_y;
    }
    prev.is_merged_line = true;
}

/// True when both spans sit on the same visual line. Prefers the PDFium character
/// baseline (stable across glyphs) and falls back to bbox geometry when unavailable.
fn same_visual_line(prev: &TextSpan, next: &TextSpan) -> bool {
    if let (Some(a), Some(b)) = (prev.baseline_y, next.baseline_y) {
        return (a - b).abs() <= baseline_tolerance(prev, next);
    }
    let size = prev.font.size_pt.max(next.font.size_pt).max(1.0);
    let max_h = prev.bbox.height().max(next.bbox.height()).max(size);
    let cy_prev = (prev.bbox.bottom + prev.bbox.top) * 0.5;
    let cy_next = (next.bbox.bottom + next.bbox.top) * 0.5;
    let vertical_overlap =
        prev.bbox.top.min(next.bbox.top) - prev.bbox.bottom.max(next.bbox.bottom);
    let min_h = prev.bbox.height().min(next.bbox.height());
    (cy_prev - cy_next).abs() <= 0.6 * max_h
        || (vertical_overlap > 0.0 && vertical_overlap >= 0.5 * min_h)
}

/// Returns `Some(insert_space)` when `next` sits immediately to the right of `prev` on
/// the same row with matching stream/font/editing style.
fn mergeable_row_gap(prev: &TextSpan, next: &TextSpan) -> Option<bool> {
    if prev.id.stream_obj_id != next.id.stream_obj_id
        || prev.is_ocr != next.is_ocr
        || prev.patch_id != next.patch_id
        || (prev.patch_id.is_some() && prev.id.stream_op_index != next.id.stream_op_index)
        || prev.editability != next.editability
        || prev.font.base_font != next.font.base_font
        || prev.font.resource_name != next.font.resource_name
        || prev.font.encoding != next.font.encoding
        || prev.font.is_non_winansi != next.font.is_non_winansi
        || prev.font.is_subset != next.font.is_subset
    {
        return None;
    }
    let size = prev.font.size_pt.max(next.font.size_pt).max(1.0);
    if (prev.font.size_pt - next.font.size_pt).abs() > 0.05 * size {
        return None;
    }
    if !same_visual_line(prev, next) {
        return None;
    }
    let gap = next.bbox.left - prev.bbox.right;
    if gap < -0.35 * size || gap > (0.65 * size).max(2.0) {
        return None;
    }
    let boundary_has_space = prev
        .text
        .chars()
        .next_back()
        .is_some_and(|c| c.is_whitespace())
        || next.text.chars().next().is_some_and(|c| c.is_whitespace());
    Some(gap > 0.28 * size && !boundary_has_space)
}

/// Expands Latin presentation-form ligatures (e.g. `ﬁ`, `ﬂ`) into plain letters so
/// selection, search, and copy-paste operate on normal text.
fn push_unicode_char(out: &mut String, c: char) {
    match c {
        '\u{FB00}' => out.push_str("ff"),
        '\u{FB01}' => out.push_str("fi"),
        '\u{FB02}' => out.push_str("fl"),
        '\u{FB03}' => out.push_str("ffi"),
        '\u{FB04}' => out.push_str("ffl"),
        _ => out.push(c),
    }
}

/// Groups the page's characters into one entry per PDFium text object.
fn extract_fill_rgb(text_obj: &pdfium_render::prelude::PdfPageTextObject<'_>) -> Option<[f32; 3]> {
    let color = text_obj.fill_color().ok()?;
    if color.alpha() == 0 {
        return None;
    }
    Some([
        f32::from(color.red()) / 255.0,
        f32::from(color.green()) / 255.0,
        f32::from(color.blue()) / 255.0,
    ])
}

fn font_weight_is_bold(weight: PdfFontWeight) -> bool {
    match weight {
        PdfFontWeight::Weight600
        | PdfFontWeight::Weight700Bold
        | PdfFontWeight::Weight800
        | PdfFontWeight::Weight900 => true,
        PdfFontWeight::Custom(w) => w >= 600,
        _ => false,
    }
}

fn inspect_pdfium_font_flags(
    font: &pdfium_render::prelude::PdfFont<'_>,
) -> (Option<bool>, bool, bool, bool) {
    let embedded = font.is_embedded().ok();
    let symbolic = font.is_symbolic();
    let bold = font.weight().ok().is_some_and(font_weight_is_bold);
    let italic = font.is_italic() || font.italic_angle().ok().is_some_and(|a| a != 0);
    (embedded, symbolic, bold, italic)
}

fn collect_pdfium_text_entries(
    page: &PdfPage<'_>,
    text_page: Option<&PdfPageText<'_>>,
    out: &mut Vec<PdfiumTextEntry>,
) {
    let Some(text_page) = text_page else {
        let mut font_cache = HashMap::new();
        let mut next_index = 0usize;
        collect_pdfium_text_objects(page.objects().iter(), &mut next_index, &mut font_cache, out);
        return;
    };

    let mut font_cache: HashMap<String, (Option<bool>, bool, bool, bool)> = HashMap::new();
    let mut current: Option<PdfiumTextEntry> = None;

    for ch in text_page.chars().iter() {
        let Some(c) = ch.unicode_char() else {
            continue;
        };
        let Ok(text_obj) = ch.text_object() else {
            // PDFium synthesizes space characters between text objects without assigning
            // them to one; keep them so merged word runs render with real spaces.
            // Line breaks are synthetic too and must not leak into the span text.
            if c == ' '
                && let Some(entry) = current.as_mut()
                && !entry
                    .text
                    .chars()
                    .next_back()
                    .is_some_and(|prev| prev.is_whitespace())
            {
                entry.text.push(c);
            }
            continue;
        };
        let Ok(quad) = text_obj.bounds() else {
            continue;
        };
        let bbox = PdfRect::new(
            quad.left().value,
            quad.bottom().value,
            quad.right().value,
            quad.top().value,
        )
        .normalized();
        if !bbox.is_finite() {
            continue;
        }
        if let Some(entry) = current.as_mut()
            && entry.bbox == bbox
        {
            push_unicode_char(&mut entry.text, c);
            continue;
        }
        if let Some(entry) = current.take() {
            out.push(entry);
        }
        let object_index = out.len();
        let font = text_obj.font();
        let base_font = font.name();
        let (is_embedded, is_symbolic, is_bold, is_italic) = *font_cache
            .entry(base_font.clone())
            .or_insert_with(|| inspect_pdfium_font_flags(&font));
        let baseline_y = ch
            .origin_y()
            .map(|y| y.value)
            .ok()
            .filter(|y| y.is_finite())
            .unwrap_or(bbox.bottom);
        let mut text = String::new();
        push_unicode_char(&mut text, c);
        current = Some(PdfiumTextEntry {
            object_index,
            text,
            bbox,
            baseline_y,
            base_font,
            size_pt: text_obj.scaled_font_size().value,
            is_embedded,
            is_symbolic,
            is_bold,
            is_italic,
            render_mode: text_obj.render_mode(),
            color_rgb: extract_fill_rgb(&text_obj),
        });
    }
    if let Some(entry) = current {
        out.push(entry);
    }
}

fn collect_pdfium_text_objects<'a>(
    iter: impl Iterator<Item = pdfium_render::prelude::PdfPageObject<'a>>,
    next_index: &mut usize,
    font_cache: &mut HashMap<String, (Option<bool>, bool, bool, bool)>,
    out: &mut Vec<PdfiumTextEntry>,
) {
    for object in iter {
        if let Some(text_obj) = object.as_text_object() {
            let mut text = String::new();
            for c in text_obj.text().chars() {
                push_unicode_char(&mut text, c);
            }
            let quad = text_obj.bounds().ok();
            if let (Some(quad), false) = (quad, text.is_empty()) {
                let bbox = PdfRect::new(
                    quad.left().value,
                    quad.bottom().value,
                    quad.right().value,
                    quad.top().value,
                )
                .normalized();
                if bbox.is_finite() {
                    let font = text_obj.font();
                    let base_font = font.name();
                    let (is_embedded, is_symbolic, is_bold, is_italic) = *font_cache
                        .entry(base_font.clone())
                        .or_insert_with(|| inspect_pdfium_font_flags(&font));
                    out.push(PdfiumTextEntry {
                        object_index: *next_index,
                        text,
                        bbox,
                        baseline_y: bbox.bottom,
                        base_font,
                        size_pt: text_obj.scaled_font_size().value,
                        is_embedded,
                        is_symbolic,
                        is_bold,
                        is_italic,
                        render_mode: text_obj.render_mode(),
                        color_rgb: extract_fill_rgb(&text_obj),
                    });
                }
            }
            *next_index += 1;
        } else if let Some(form_obj) = object.as_x_object_form_object() {
            collect_pdfium_text_objects(form_obj.iter(), next_index, font_cache, out);
        }
    }
}

fn classify_editability(
    render_mode: PdfPageTextRenderMode,
    stream_op_index: Option<usize>,
    font: &FontInfo,
) -> Editability {
    if render_mode == PdfPageTextRenderMode::Invisible {
        return Editability::Unsupported {
            reason: "Invisible text object (e.g. OCR layer)".to_string(),
        };
    }
    if stream_op_index.is_none() {
        return Editability::Unsupported {
            reason: "Text object could not be mapped to a content-stream operator".to_string(),
        };
    }
    if font.is_subset {
        return Editability::RequiresFontFallback {
            reason: format!(
                "Subsetted font ({}) may lack required glyphs",
                font.base_font
            ),
        };
    }
    if font.is_non_winansi {
        let encoding = font.encoding.as_deref().unwrap_or("symbolic/CID");
        return Editability::RequiresFontFallback {
            reason: format!("Font uses non-WinAnsi encoding ({encoding})"),
        };
    }
    Editability::Direct
}

/// Normalizes a font name for resilient matching across PDFium and `lopdf`
/// (strips `ABCDEF+` subset tag, ignores case and punctuation/separators).
pub(crate) fn normalize_font_name(name: &str) -> String {
    let trimmed = if is_subset_font_name(name) {
        &name[7..]
    } else {
        name
    };
    trimmed
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

fn match_stream_op<'a>(
    ops: &'a [StreamTextOp],
    cursor: &mut usize,
    text: &str,
    pdfium_base_font: &str,
    bbox: PdfRect,
) -> Option<&'a StreamTextOp> {
    if ops.is_empty() {
        return None;
    }

    let search_start = cursor.saturating_sub(1).min(ops.len().saturating_sub(1));
    let window_end = (*cursor + OP_MATCH_WINDOW).min(ops.len());
    let needle = normalize_hint(text);
    let target_font = normalize_font_name(pdfium_base_font);

    // 0. Sequential fast path: glyph-per-object PDFs emit text ops in the same order
    // PDFium exposes objects, so the next exact match is almost always at the cursor.
    if !needle.is_empty()
        && let Some(op) = ops.get(*cursor)
        && op.raw_text_hint.as_deref() == Some(needle.as_str())
    {
        *cursor += 1;
        return Some(op);
    }

    // 1. Exact or substring text match (allowing re-match of previous op when PDFium splits a TJ run).
    if !needle.is_empty() {
        let mut best: Option<(usize, &StreamTextOp, bool, f32)> = None;
        for (idx, op) in ops.iter().enumerate().take(window_end).skip(search_start) {
            let Some(hint) = op.raw_text_hint.as_deref() else {
                continue;
            };
            let is_exact = hint == needle;
            let is_partial = !is_exact && (hint.contains(&needle) || needle.contains(hint));
            if !is_exact && !is_partial {
                continue;
            }
            let dist = pos_distance(op, bbox);
            let is_better = match best {
                None => true,
                Some((_, _, prev_exact, prev_dist)) => {
                    (is_exact && !prev_exact) || (is_exact == prev_exact && dist + 1.0 < prev_dist)
                }
            };
            if is_better {
                best = Some((idx, op, is_exact, dist));
            }
        }
        if let Some((idx, op, _, _)) = best {
            if idx >= *cursor {
                *cursor = idx + 1;
            }
            return Some(op);
        }
    }

    // 2. Normalized font name + positional proximity fallback.
    if !target_font.is_empty() {
        let mut best: Option<(usize, &StreamTextOp, f32)> = None;
        for (idx, op) in ops.iter().enumerate().take(window_end).skip(search_start) {
            let op_font = op.normalized_font.as_str();
            if op_font.is_empty()
                || !(op_font == target_font
                    || op_font.contains(&target_font)
                    || target_font.contains(op_font))
            {
                continue;
            }
            let dist = pos_distance(op, bbox);
            if dist <= POS_MATCH_SAME_FONT_PT && best.is_none_or(|(_, _, pd)| dist < pd) {
                best = Some((idx, op, dist));
            }
        }
        if let Some((idx, op, _)) = best {
            if idx >= *cursor {
                *cursor = idx + 1;
            }
            return Some(op);
        }
    }

    // 3. Font-agnostic positional proximity fallback (handles synthesized/aliased font names).
    let mut best_pos: Option<(usize, &StreamTextOp, f32)> = None;
    for (idx, op) in ops.iter().enumerate().take(window_end).skip(search_start) {
        let dist = pos_distance(op, bbox);
        if dist <= POS_MATCH_ANY_FONT_PT && best_pos.is_none_or(|(_, _, pd)| dist < pd) {
            best_pos = Some((idx, op, dist));
        }
    }
    if let Some((idx, op, _)) = best_pos {
        if idx >= *cursor {
            *cursor = idx + 1;
        }
        return Some(op);
    }

    None
}

fn pos_distance(op: &StreamTextOp, bbox: PdfRect) -> f32 {
    (op.pos_x - bbox.left).hypot(op.pos_y - bbox.bottom)
}

fn is_rect_mostly_covered(rect: PdfRect, cover_rects: &[PdfRect]) -> bool {
    if cover_rects.is_empty() {
        return false;
    }
    let r = rect.normalized();
    let area = r.area();
    if area <= 0.0 || !area.is_finite() {
        return false;
    }
    for cov in cover_rects {
        let c = cov.normalized();
        let ox = (r.right.min(c.right) - r.left.max(c.left)).max(0.0);
        let oy = (r.top.min(c.top) - r.bottom.max(c.bottom)).max(0.0);
        if (ox * oy) / area >= 0.75 {
            return true;
        }
    }
    false
}

#[cfg(test)]
fn inspect_page_stream_ops(doc: &Document, page_index: usize) -> Option<Vec<StreamTextOp>> {
    inspect_page_stream_ops_with_patches(doc, page_index).map(|(ops, _)| ops)
}

fn inspect_page_stream_ops_with_patches(
    doc: &Document,
    page_index: usize,
) -> Option<(Vec<StreamTextOp>, Vec<PdfRect>)> {
    let page_number = u32::try_from(page_index.checked_add(1)?).ok()?;
    let page_id = *doc.get_pages().get(&page_number)?;
    let content = doc.get_and_decode_page_content(page_id).ok()?;
    let resources = doc
        .get_page_resources(page_id)
        .ok()
        .and_then(|(dict, _)| dict);

    let mut ops = Vec::new();
    let mut cover_rects = Vec::new();
    let mut visited = HashSet::new();
    inspect_content_stream(
        doc,
        &content,
        resources,
        None,
        IDENTITY_MATRIX,
        false,
        None,
        &mut visited,
        &mut ops,
        &mut cover_rects,
    );
    Some((ops, cover_rects))
}

#[allow(clippy::too_many_arguments)]
fn inspect_content_stream(
    doc: &Document,
    content: &Content,
    resources: Option<&Dictionary>,
    stream_obj_id: Option<(u32, u16)>,
    initial_ctm: [f32; 6],
    initial_is_ocr: bool,
    initial_patch_id: Option<i64>,
    visited: &mut HashSet<ObjectId>,
    out: &mut Vec<StreamTextOp>,
    cover_rects: &mut Vec<PdfRect>,
) {
    let font_dicts = collect_font_dicts(doc, resources);
    // Cache per-resource font inspection and encoding decoding: glyph-per-object PDFs
    // reference the same few fonts across thousands of text operators.
    let font_metas: HashMap<Vec<u8>, LopdfFontMeta> = font_dicts
        .iter()
        .map(|(name, dict)| (name.clone(), inspect_font_dict(doc, dict)))
        .collect();
    let font_encodings: HashMap<Vec<u8>, Option<lopdf::Encoding<'_>>> = font_dicts
        .iter()
        .map(|(name, dict)| (name.clone(), dict.get_font_encoding(doc).ok()))
        .collect();
    let xobject_refs = collect_xobject_refs(doc, resources);

    let mut state = GraphicsState {
        ctm: initial_ctm,
        font_name: None,
        leading: 0.0,
    };
    let mut state_stack: Vec<GraphicsState> = Vec::new();
    let mut marked_ocr_stack: Vec<bool> = vec![initial_is_ocr];
    let mut marked_patch_stack: Vec<Option<i64>> = vec![initial_patch_id];
    let mut tm = IDENTITY_MATRIX;
    let mut tlm = IDENTITY_MATRIX;

    for (op_index, op) in content.operations.iter().enumerate() {
        match op.operator.as_str() {
            "BDC" | "BMC" => {
                let is_void_ocr = op.operator == "BDC"
                    && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"VoidOcr");
                marked_ocr_stack.push(is_void_ocr);
                let patch_id = if op.operator == "BDC"
                    && matches!(op.operands.first(), Some(Object::Name(n)) if n == b"VoidTextPatch")
                    && let Some(Object::Dictionary(dict)) = op.operands.get(1)
                {
                    if let Ok(Object::Array(arr)) = dict.get(b"CoverRect")
                        && arr.len() >= 4
                        && let (Some(l), Some(b), Some(r), Some(t)) = (
                            number_value(&arr[0]),
                            number_value(&arr[1]),
                            number_value(&arr[2]),
                            number_value(&arr[3]),
                        )
                    {
                        cover_rects.push(PdfRect::new(l, b, r, t).normalized());
                    }
                    dict.get(b"Id").ok().and_then(|o| o.as_i64().ok())
                } else {
                    None
                };
                marked_patch_stack.push(patch_id);
            }
            "EMC" => {
                if marked_ocr_stack.len() > 1 {
                    marked_ocr_stack.pop();
                }
                if marked_patch_stack.len() > 1 {
                    marked_patch_stack.pop();
                }
            }
            "q" => state_stack.push(state.clone()),
            "Q" => {
                if let Some(saved) = state_stack.pop() {
                    state = saved;
                }
            }
            "cm" => {
                if let Some(m) = parse_matrix_operands(&op.operands) {
                    state.ctm = multiply_matrix(m, state.ctm);
                }
            }
            "BT" => {
                tm = IDENTITY_MATRIX;
                tlm = IDENTITY_MATRIX;
            }
            "TL" => {
                if let Some(tl) = op.operands.first().and_then(number_value) {
                    state.leading = tl;
                }
            }
            "Tm" => {
                if let Some(m) = parse_matrix_operands(&op.operands) {
                    tm = m;
                    tlm = m;
                }
            }
            "Td" | "TD" => {
                let tx = op.operands.first().and_then(number_value).unwrap_or(0.0);
                let ty = op.operands.get(1).and_then(number_value).unwrap_or(0.0);
                if op.operator == "TD" {
                    state.leading = -ty;
                }
                let shift = [1.0, 0.0, 0.0, 1.0, tx, ty];
                tlm = multiply_matrix(shift, tlm);
                tm = tlm;
            }
            "T*" => {
                let shift = [1.0, 0.0, 0.0, 1.0, 0.0, -state.leading];
                tlm = multiply_matrix(shift, tlm);
                tm = tlm;
            }
            "Tf" => {
                if let Some(Object::Name(name)) = op.operands.first() {
                    state.font_name = Some(name.clone());
                }
            }
            "Tj" | "TJ" | "'" | "\"" => {
                if op.operator == "'" || op.operator == "\"" {
                    let shift = [1.0, 0.0, 0.0, 1.0, 0.0, -state.leading];
                    tlm = multiply_matrix(shift, tlm);
                    tm = tlm;
                }

                let font_resource = state
                    .font_name
                    .as_ref()
                    .map(|name| format!("/{}", String::from_utf8_lossy(name)));
                let font_meta = state
                    .font_name
                    .as_ref()
                    .and_then(|name| font_metas.get(name).cloned());
                let normalized_font = font_meta
                    .as_ref()
                    .and_then(|meta| meta.base_font.as_deref())
                    .map(normalize_font_name)
                    .unwrap_or_default();
                let font_encoding = state
                    .font_name
                    .as_ref()
                    .and_then(|name| font_encodings.get(name))
                    .and_then(|encoding| encoding.as_ref());
                let raw_text_hint = extract_op_text_hint(font_encoding, &op.operator, &op.operands);
                let (pos_x, pos_y) = apply_matrix(state.ctm, tm[4], tm[5]);
                let eff = multiply_matrix(tm, state.ctm);
                let is_skewed_italic =
                    eff[3].abs() > 0.01 && (eff[2] / eff[3].abs()).abs() > 0.05;

                out.push(StreamTextOp {
                    stream_obj_id,
                    op_index,
                    font_resource,
                    font_meta,
                    normalized_font,
                    raw_text_hint,
                    pos_x,
                    pos_y,
                    is_ocr: marked_ocr_stack.iter().any(|v| *v),
                    is_skewed_italic,
                    patch_id: marked_patch_stack.iter().rev().copied().flatten().next(),
                });
            }
            "Do" => {
                let Some(Object::Name(name)) = op.operands.first() else {
                    continue;
                };
                let Some(&xobj_id) = xobject_refs.get(name) else {
                    continue;
                };
                if !visited.insert(xobj_id) {
                    continue;
                }
                if let Ok(Object::Stream(stream)) = doc.get_object(xobj_id) {
                    let is_form = stream
                        .dict
                        .get(b"Subtype")
                        .ok()
                        .and_then(|obj| resolve_name(doc, obj))
                        .is_some_and(|s| s == "Form");
                    if is_form
                        && let Ok(bytes) = stream.decompressed_content()
                        && let Ok(form_content) = Content::decode(&bytes)
                    {
                        let form_matrix = stream
                            .dict
                            .get(b"Matrix")
                            .ok()
                            .and_then(|obj| deref(doc, obj))
                            .and_then(|obj| match obj {
                                Object::Array(items) => parse_matrix_operands(items),
                                _ => None,
                            })
                            .unwrap_or(IDENTITY_MATRIX);
                        let nested_ctm = multiply_matrix(form_matrix, state.ctm);
                        let form_resources = stream
                            .dict
                            .get(b"Resources")
                            .ok()
                            .and_then(|obj| deref(doc, obj))
                            .and_then(|obj| match obj {
                                Object::Dictionary(dict) => Some(dict),
                                _ => None,
                            })
                            .or(resources);
                        let inherited_ocr = marked_ocr_stack.iter().any(|v| *v);
                        let inherited_patch = marked_patch_stack.iter().rev().copied().flatten().next();
                        inspect_content_stream(
                            doc,
                            &form_content,
                            form_resources,
                            Some(xobj_id),
                            nested_ctm,
                            inherited_ocr,
                            inherited_patch,
                            visited,
                            out,
                            cover_rects,
                        );
                    }
                }
                visited.remove(&xobj_id);
            }
            _ => {}
        }
    }
}

fn collect_font_dicts<'a>(
    doc: &'a Document,
    resources: Option<&'a Dictionary>,
) -> HashMap<Vec<u8>, &'a Dictionary> {
    let mut map = HashMap::new();
    let Some(res) = resources else {
        return map;
    };
    let Some(fonts_obj) = res.get(b"Font").ok().and_then(|obj| deref(doc, obj)) else {
        return map;
    };
    let Object::Dictionary(fonts) = fonts_obj else {
        return map;
    };
    for (name, val) in fonts.iter() {
        if let Some(Object::Dictionary(dict)) = deref(doc, val) {
            map.insert(name.clone(), dict);
        }
    }
    map
}

fn collect_xobject_refs(
    doc: &Document,
    resources: Option<&Dictionary>,
) -> HashMap<Vec<u8>, ObjectId> {
    let mut map = HashMap::new();
    let Some(res) = resources else {
        return map;
    };
    let Some(xobjs_obj) = res.get(b"XObject").ok().and_then(|obj| deref(doc, obj)) else {
        return map;
    };
    let Object::Dictionary(xobjs) = xobjs_obj else {
        return map;
    };
    for (name, val) in xobjs.iter() {
        if let Object::Reference(id) = val {
            map.insert(name.clone(), *id);
        }
    }
    map
}

fn inspect_font_dict(doc: &Document, dict: &Dictionary) -> LopdfFontMeta {
    let subtype = dict
        .get(b"Subtype")
        .ok()
        .and_then(|obj| resolve_name(doc, obj));
    let base_font = dict
        .get(b"BaseFont")
        .ok()
        .and_then(|obj| resolve_name(doc, obj));

    let (encoding, encoding_non_winansi) = match dict.get(b"Encoding").ok() {
        Some(obj) => match deref(doc, obj) {
            Some(Object::Name(name)) => {
                let enc = String::from_utf8_lossy(name).into_owned();
                let non_winansi = !matches!(enc.as_str(), "WinAnsiEncoding" | "StandardEncoding");
                (Some(enc), non_winansi)
            }
            Some(Object::Dictionary(enc_dict)) => {
                let base = enc_dict
                    .get(b"BaseEncoding")
                    .ok()
                    .and_then(|v| resolve_name(doc, v));
                let has_diffs = enc_dict.has(b"Differences");
                let label = match (base, has_diffs) {
                    (Some(b), true) => format!("{b}+Differences"),
                    (Some(b), false) => b,
                    (None, true) => "CustomDifferences".to_string(),
                    (None, false) => "Custom".to_string(),
                };
                let non_winansi =
                    has_diffs || !matches!(label.as_str(), "WinAnsiEncoding" | "StandardEncoding");
                (Some(label), non_winansi)
            }
            _ => (None, false),
        },
        None => (None, false),
    };

    let (descriptor_embedded, descriptor_symbolic, descriptor_bold, descriptor_italic) = dict
        .get(b"FontDescriptor")
        .ok()
        .and_then(|obj| match deref(doc, obj) {
            Some(Object::Dictionary(desc)) => Some(desc),
            _ => None,
        })
        .map(|desc| {
            let embedded =
                desc.has(b"FontFile") || desc.has(b"FontFile2") || desc.has(b"FontFile3");
            let flags = desc
                .get(b"Flags")
                .ok()
                .and_then(|obj| deref(doc, obj))
                .and_then(|obj| obj.as_i64().ok())
                .unwrap_or(0);
            let symbolic = (flags & FONT_FLAG_SYMBOLIC) != 0;
            let flag_italic = (flags & FONT_FLAG_ITALIC) != 0;
            let flag_bold = (flags & FONT_FLAG_FORCE_BOLD) != 0;
            let weight_bold = desc
                .get(b"FontWeight")
                .ok()
                .and_then(|obj| deref(doc, obj))
                .and_then(number_value)
                .is_some_and(|w| w >= 600.0);
            let angle_italic = desc
                .get(b"ItalicAngle")
                .ok()
                .and_then(|obj| deref(doc, obj))
                .and_then(number_value)
                .is_some_and(|a| a.abs() > 0.5);
            (
                Some(embedded),
                symbolic,
                flag_bold || weight_bold,
                flag_italic || angle_italic,
            )
        })
        .unwrap_or((None, false, false, false));

    let composite_or_custom = matches!(subtype.as_deref(), Some("Type0" | "Type3"));
    let symbolic_builtin = matches!(base_font.as_deref(), Some("Symbol" | "ZapfDingbats"));
    let is_non_winansi =
        encoding_non_winansi || composite_or_custom || descriptor_symbolic || symbolic_builtin;

    LopdfFontMeta {
        base_font,
        encoding,
        is_non_winansi,
        is_embedded: descriptor_embedded,
        is_bold: descriptor_bold,
        is_italic: descriptor_italic,
    }
}

fn deref<'a>(doc: &'a Document, obj: &'a Object) -> Option<&'a Object> {
    match obj {
        Object::Reference(id) => doc.get_object(*id).ok(),
        other => Some(other),
    }
}

fn resolve_name(doc: &Document, obj: &Object) -> Option<String> {
    match deref(doc, obj) {
        Some(Object::Name(name)) => Some(String::from_utf8_lossy(name).into_owned()),
        _ => None,
    }
}

fn extract_op_text_hint(
    font_encoding: Option<&lopdf::Encoding<'_>>,
    operator: &str,
    operands: &[Object],
) -> Option<String> {
    let mut raw = String::new();
    match operator {
        "Tj" | "'" => {
            if let Some(Object::String(bytes, _)) = operands.first() {
                append_decoded_bytes(&mut raw, bytes, font_encoding);
            }
        }
        "\"" => {
            if let Some(Object::String(bytes, _)) = operands.get(2) {
                append_decoded_bytes(&mut raw, bytes, font_encoding);
            }
        }
        "TJ" => {
            if let Some(Object::Array(items)) = operands.first() {
                for item in items {
                    if let Object::String(bytes, _) = item {
                        append_decoded_bytes(&mut raw, bytes, font_encoding);
                    }
                }
            }
        }
        _ => return None,
    }
    let normalized = normalize_hint(&raw);
    (!normalized.is_empty()).then_some(normalized)
}

fn append_decoded_bytes(
    out: &mut String,
    bytes: &[u8],
    font_encoding: Option<&lopdf::Encoding<'_>>,
) {
    if let Some(encoding) = font_encoding
        && let Ok(decoded) = Document::decode_text(encoding, bytes)
        && !decoded.is_empty()
    {
        out.push_str(&decoded);
        return;
    }
    // Fallback: UTF-16BE with BOM.
    if bytes.len() >= 2 && bytes.len().is_multiple_of(2) && bytes[0] == 0xFE && bytes[1] == 0xFF {
        let units: Vec<u16> = bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_be_bytes(*c))
            .collect();
        out.push_str(&String::from_utf16_lossy(&units));
        return;
    }
    for &b in bytes {
        if (0x20..=0x7E).contains(&b) {
            out.push(char::from(b));
        }
    }
}

fn normalize_hint(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

pub(crate) fn number_value(obj: &Object) -> Option<f32> {
    match obj {
        Object::Integer(v) => Some(*v as f32),
        Object::Real(v) => Some(*v as f32),
        _ => None,
    }
}

pub(crate) fn parse_matrix_operands(operands: &[Object]) -> Option<[f32; 6]> {
    if operands.len() < 6 {
        return None;
    }
    Some([
        number_value(&operands[0])?,
        number_value(&operands[1])?,
        number_value(&operands[2])?,
        number_value(&operands[3])?,
        number_value(&operands[4])?,
        number_value(&operands[5])?,
    ])
}

/// Multiplies PDF row-vector transformation matrices `a * b` (apply `a` then `b`).
pub(crate) fn multiply_matrix(a: [f32; 6], b: [f32; 6]) -> [f32; 6] {
    [
        a[0] * b[0] + a[1] * b[2],
        a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2],
        a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4],
        a[4] * b[1] + a[5] * b[3] + b[5],
    ]
}

fn apply_matrix(m: [f32; 6], x: f32, y: f32) -> (f32, f32) {
    (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5])
}

#[cfg(test)]
mod tests {
    use lopdf::{Stream, dictionary};

    use super::*;

    type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

    #[test]
    fn normalize_font_name_strips_subset_and_punctuation() {
        assert_eq!(normalize_font_name("ABCDEF+Calibri-Bold"), "calibribold");
        assert_eq!(normalize_font_name("calibri,bold"), "calibribold");
        assert_eq!(normalize_font_name("Times_New_Roman"), "timesnewroman");
    }

    #[test]
    fn inspect_stream_ops_tracks_font_stack_and_encodings() -> TestResult {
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
            "Subtype" => "Type0",
            "BaseFont" => "ABCDEF+Inter-Regular",
            "Encoding" => "Identity-H",
        });
        let content_id = doc.add_object(Stream::new(
            Dictionary::new(),
            b"BT /F1 12 Tf (Hello) Tj q /F2 10 Tf [(Wor) -20 (ld)] TJ Q (Again) Tj ET".to_vec(),
        ));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => dictionary! {
                "Font" => dictionary! { "F1" => f1_id, "F2" => f2_id },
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

        let ops = inspect_page_stream_ops(&doc, 0).ok_or("expected stream ops")?;
        assert_eq!(ops.len(), 3);
        assert_eq!(ops[0].font_resource.as_deref(), Some("/F1"));
        assert_eq!(ops[0].raw_text_hint.as_deref(), Some("Hello"));
        assert!(ops[0].font_meta.as_ref().is_some_and(|m| !m.is_non_winansi));

        assert_eq!(ops[1].font_resource.as_deref(), Some("/F2"));
        assert_eq!(ops[1].raw_text_hint.as_deref(), Some("World"));
        assert!(
            ops[1]
                .font_meta
                .as_ref()
                .is_some_and(|m| m.is_non_winansi && m.encoding.as_deref() == Some("Identity-H"))
        );

        // `Q` restored `/F1`.
        assert_eq!(ops[2].font_resource.as_deref(), Some("/F1"));
        assert_eq!(ops[2].raw_text_hint.as_deref(), Some("Again"));
        Ok(())
    }

    fn span_at(
        op_index: usize,
        text: &str,
        left: f32,
        bottom: f32,
        right: f32,
        top: f32,
    ) -> TextSpan {
        TextSpan {
            id: TextSpanId {
                page_index: 0,
                object_index: op_index,
                stream_op_index: Some(op_index),
                stream_obj_id: None,
            },
            page_index: 0,
            text: text.to_string(),
            bbox: PdfRect::new(left, bottom, right, top),
            baseline_y: None,
            font: FontInfo {
                resource_name: Some("/F1".to_string()),
                base_font: "Helvetica".to_string(),
                size_pt: 10.0,
                is_subset: false,
                encoding: Some("WinAnsiEncoding".to_string()),
                is_non_winansi: false,
                is_embedded: Some(false),
                family: "Helvetica".to_string(),
                is_bold: false,
                is_italic: false,
                resolved_standard_font: None,
                font_match_status: None,
            },
            editability: Editability::Direct,
            is_ocr: false,
            extra_stream_ops: Vec::new(),
            is_merged_line: false,
            color_rgb: None,
            patch_id: None,
        }
    }

    #[test]
    fn merges_adjacent_glyphs_into_rows_but_keeps_columns_and_lines_separate() {
        let mut spans = Vec::new();
        push_merged_span(&mut spans, span_at(1, "V", 10.0, 700.0, 16.0, 710.0));
        push_merged_span(&mut spans, span_at(2, "o", 16.5, 700.0, 22.0, 710.0));
        push_merged_span(&mut spans, span_at(3, "id", 22.5, 700.0, 29.0, 710.0));
        push_merged_span(&mut spans, span_at(4, "PDF", 33.5, 700.0, 45.0, 710.0));
        // New visual row stays separate.
        push_merged_span(&mut spans, span_at(5, "Next", 10.0, 685.0, 34.0, 695.0));
        // Nearby column jump stays separate.
        push_merged_span(&mut spans, span_at(6, "Col", 70.0, 700.0, 90.0, 710.0));

        assert_eq!(spans.len(), 3);
        assert_eq!(spans[0].text, "Void PDF");
        assert_eq!(spans[0].extra_stream_ops, vec![2, 3, 4]);
        assert_eq!(spans[0].bbox, PdfRect::new(10.0, 700.0, 45.0, 710.0));
        assert_eq!(spans[1].text, "Next");
        assert_eq!(spans[2].text, "Col");
    }

    #[test]
    fn classify_editability_distinguishes_all_variants() {
        let direct = FontInfo {
            resource_name: Some("/F1".to_string()),
            base_font: "Helvetica".to_string(),
            size_pt: 12.0,
            is_subset: false,
            encoding: Some("WinAnsiEncoding".to_string()),
            is_non_winansi: false,
            is_embedded: Some(false),
            family: "Helvetica".to_string(),
            is_bold: false,
            is_italic: false,
            resolved_standard_font: None,
            font_match_status: None,
        };
        assert_eq!(
            classify_editability(PdfPageTextRenderMode::FilledUnstroked, Some(2), &direct),
            Editability::Direct
        );

        let subset = FontInfo {
            is_subset: true,
            base_font: "ABCDEF+Inter".to_string(),
            ..direct.clone()
        };
        assert!(matches!(
            classify_editability(PdfPageTextRenderMode::FilledUnstroked, Some(2), &subset),
            Editability::RequiresFontFallback { .. }
        ));

        let identity = FontInfo {
            is_non_winansi: true,
            encoding: Some("Identity-H".to_string()),
            ..direct.clone()
        };
        assert!(matches!(
            classify_editability(PdfPageTextRenderMode::FilledUnstroked, Some(2), &identity),
            Editability::RequiresFontFallback { .. }
        ));

        assert!(matches!(
            classify_editability(PdfPageTextRenderMode::Invisible, Some(2), &direct),
            Editability::Unsupported { .. }
        ));
        assert!(matches!(
            classify_editability(PdfPageTextRenderMode::FilledUnstroked, None, &direct),
            Editability::Unsupported { .. }
        ));
    }

    #[test]
    fn expands_latin_ligatures_to_plain_letters() {
        let mut out = String::new();
        for c in [
            '\u{FB00}', '\u{FB01}', '\u{FB02}', '\u{FB03}', '\u{FB04}', 'a',
        ] {
            push_unicode_char(&mut out, c);
        }
        assert_eq!(out, "fffiflffiffla");
    }
}
