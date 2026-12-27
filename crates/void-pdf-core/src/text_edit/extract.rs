//! Text extraction engine pairing PDFium page-object geometry with `lopdf`
//! content-stream operator inspection (including `/ToUnicode` CMap decoding,
//! normalized font/position matching, and Form XObject recursion).

use std::collections::{HashMap, HashSet};

use lopdf::content::Content;
use lopdf::{Dictionary, Document, Object, ObjectId};
use pdfium_render::prelude::{
    PdfPage, PdfPageObjectCommon, PdfPageObjectsCommon, PdfPageTextObject, PdfPageTextRenderMode,
};

use crate::error::AppError;

use super::model::{
    Editability, FontInfo, PageTextMap, PdfRect, TextSpan, TextSpanId, is_subset_font_name,
};

/// Bit 3 (1-based) in PDF `/FontDescriptor` `/Flags` indicates a symbolic font.
const FONT_FLAG_SYMBOLIC: i64 = 1 << 2;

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
}

#[derive(Clone, Debug)]
struct StreamTextOp {
    stream_obj_id: Option<(u32, u16)>,
    op_index: usize,
    font_resource: Option<String>,
    font_meta: Option<LopdfFontMeta>,
    raw_text_hint: Option<String>,
    pos_x: f32,
    pos_y: f32,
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
    base_font: String,
    size_pt: f32,
    is_embedded: Option<bool>,
    is_symbolic: bool,
    render_mode: PdfPageTextRenderMode,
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
    let stream_ops = lopdf_doc
        .and_then(|doc| inspect_page_stream_ops(doc, page_index))
        .unwrap_or_default();

    let mut pdfium_entries = Vec::new();
    let mut next_object_index = 0usize;
    collect_pdfium_text_objects(
        page.objects().iter(),
        &mut next_object_index,
        &mut pdfium_entries,
    );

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

        let font = FontInfo {
            resource_name,
            base_font,
            size_pt: entry.size_pt,
            is_subset,
            encoding,
            is_non_winansi,
            is_embedded,
        };

        let editability = classify_editability(entry.render_mode, stream_op_index, &font);

        spans.push(TextSpan {
            id: TextSpanId {
                page_index,
                object_index: entry.object_index,
                stream_op_index,
                stream_obj_id,
            },
            page_index,
            text: entry.text,
            bbox: entry.bbox,
            font,
            editability,
        });
    }

    Ok(PageTextMap::new(page_index, spans))
}

fn collect_pdfium_text_objects<'a>(
    iter: impl Iterator<Item = pdfium_render::prelude::PdfPageObject<'a>>,
    next_index: &mut usize,
    out: &mut Vec<PdfiumTextEntry>,
) {
    for object in iter {
        if let Some(text_obj) = object.as_text_object() {
            if let Some(entry) = read_pdfium_text_entry(text_obj, *next_index) {
                out.push(entry);
            }
            *next_index += 1;
        } else if let Some(form_obj) = object.as_x_object_form_object() {
            collect_pdfium_text_objects(form_obj.iter(), next_index, out);
        }
    }
}

fn read_pdfium_text_entry(
    text_obj: &PdfPageTextObject<'_>,
    object_index: usize,
) -> Option<PdfiumTextEntry> {
    let text = text_obj.text();
    if text.is_empty() {
        return None;
    }
    let quad = text_obj.bounds().ok()?;
    let bbox = PdfRect::new(
        quad.left().value,
        quad.bottom().value,
        quad.right().value,
        quad.top().value,
    )
    .normalized();
    if !bbox.is_finite() {
        return None;
    }
    let font = text_obj.font();
    Some(PdfiumTextEntry {
        object_index,
        text,
        bbox,
        base_font: font.name(),
        size_pt: text_obj.scaled_font_size().value,
        is_embedded: font.is_embedded().ok(),
        is_symbolic: font.is_symbolic(),
        render_mode: text_obj.render_mode(),
    })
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
            let op_font = op
                .font_meta
                .as_ref()
                .and_then(|meta| meta.base_font.as_deref())
                .map(normalize_font_name)
                .unwrap_or_default();
            if op_font.is_empty()
                || !(op_font == target_font
                    || op_font.contains(&target_font)
                    || target_font.contains(&op_font))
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
    for (idx, op) in ops.iter().enumerate() {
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

fn inspect_page_stream_ops(doc: &Document, page_index: usize) -> Option<Vec<StreamTextOp>> {
    let page_number = u32::try_from(page_index.checked_add(1)?).ok()?;
    let page_id = *doc.get_pages().get(&page_number)?;
    let content = doc.get_and_decode_page_content(page_id).ok()?;
    let resources = doc
        .get_page_resources(page_id)
        .ok()
        .and_then(|(dict, _)| dict);

    let mut ops = Vec::new();
    let mut visited = HashSet::new();
    inspect_content_stream(
        doc,
        &content,
        resources,
        None,
        IDENTITY_MATRIX,
        &mut visited,
        &mut ops,
    );
    Some(ops)
}

fn inspect_content_stream(
    doc: &Document,
    content: &Content,
    resources: Option<&Dictionary>,
    stream_obj_id: Option<(u32, u16)>,
    initial_ctm: [f32; 6],
    visited: &mut HashSet<ObjectId>,
    out: &mut Vec<StreamTextOp>,
) {
    let font_dicts = collect_font_dicts(doc, resources);
    let xobject_refs = collect_xobject_refs(doc, resources);

    let mut state = GraphicsState {
        ctm: initial_ctm,
        font_name: None,
        leading: 0.0,
    };
    let mut state_stack: Vec<GraphicsState> = Vec::new();
    let mut tm = IDENTITY_MATRIX;
    let mut tlm = IDENTITY_MATRIX;

    for (op_index, op) in content.operations.iter().enumerate() {
        match op.operator.as_str() {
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
                let font_dict = state
                    .font_name
                    .as_ref()
                    .and_then(|name| font_dicts.get(name).copied());
                let font_meta = font_dict.map(|dict| inspect_font_dict(doc, dict));
                let raw_text_hint =
                    extract_op_text_hint(doc, font_dict, &op.operator, &op.operands);
                let (pos_x, pos_y) = apply_matrix(state.ctm, tm[4], tm[5]);

                out.push(StreamTextOp {
                    stream_obj_id,
                    op_index,
                    font_resource,
                    font_meta,
                    raw_text_hint,
                    pos_x,
                    pos_y,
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
                        inspect_content_stream(
                            doc,
                            &form_content,
                            form_resources,
                            Some(xobj_id),
                            nested_ctm,
                            visited,
                            out,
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

    let (descriptor_embedded, descriptor_symbolic) = dict
        .get(b"FontDescriptor")
        .ok()
        .and_then(|obj| match deref(doc, obj) {
            Some(Object::Dictionary(desc)) => Some(desc),
            _ => None,
        })
        .map(|desc| {
            let embedded =
                desc.has(b"FontFile") || desc.has(b"FontFile2") || desc.has(b"FontFile3");
            let symbolic = desc
                .get(b"Flags")
                .ok()
                .and_then(|obj| deref(doc, obj))
                .and_then(|obj| obj.as_i64().ok())
                .is_some_and(|flags| (flags & FONT_FLAG_SYMBOLIC) != 0);
            (Some(embedded), symbolic)
        })
        .unwrap_or((None, false));

    let composite_or_custom = matches!(subtype.as_deref(), Some("Type0" | "Type3"));
    let symbolic_builtin = matches!(base_font.as_deref(), Some("Symbol" | "ZapfDingbats"));
    let is_non_winansi =
        encoding_non_winansi || composite_or_custom || descriptor_symbolic || symbolic_builtin;

    LopdfFontMeta {
        base_font,
        encoding,
        is_non_winansi,
        is_embedded: descriptor_embedded,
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
    doc: &Document,
    font_dict: Option<&Dictionary>,
    operator: &str,
    operands: &[Object],
) -> Option<String> {
    let font_encoding = font_dict.and_then(|dict| dict.get_font_encoding(doc).ok());
    let mut raw = String::new();
    match operator {
        "Tj" | "'" => {
            if let Some(Object::String(bytes, _)) = operands.first() {
                append_decoded_bytes(&mut raw, bytes, font_encoding.as_ref());
            }
        }
        "\"" => {
            if let Some(Object::String(bytes, _)) = operands.get(2) {
                append_decoded_bytes(&mut raw, bytes, font_encoding.as_ref());
            }
        }
        "TJ" => {
            if let Some(Object::Array(items)) = operands.first() {
                for item in items {
                    if let Object::String(bytes, _) = item {
                        append_decoded_bytes(&mut raw, bytes, font_encoding.as_ref());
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

fn number_value(obj: &Object) -> Option<f32> {
    match obj {
        Object::Integer(v) => Some(*v as f32),
        Object::Real(v) => Some(*v as f32),
        _ => None,
    }
}

fn parse_matrix_operands(operands: &[Object]) -> Option<[f32; 6]> {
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
fn multiply_matrix(a: [f32; 6], b: [f32; 6]) -> [f32; 6] {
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
}
