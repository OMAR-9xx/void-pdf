//! Content-stream mutation engine for Phase 4.2 in-place text editing
//! (supporting page `/Contents` streams, Form XObject streams, fallback fonts,
//! and empty-string deletion).

use lopdf::content::{Content, Operation};
use lopdf::{Dictionary, Document, Object, ObjectId, Stream, StringFormat, dictionary};

use crate::error::AppError;

use super::extract::{multiply_matrix, number_value, parse_matrix_operands};
use super::model::{
    Editability, TextSpan, TextStyleOverride, detect_font_family, detect_font_style_from_name,
};

/// Before/after decompressed content-stream bytes for one mutated page or Form XObject stream.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PageStreamPatch {
    pub page_index: usize,
    /// Form XObject object id `(obj_num, gen_num)`, or `None` for the page `/Contents` stream.
    pub stream_obj_id: Option<(u32, u16)>,
    pub before_content: Vec<u8>,
    pub after_content: Vec<u8>,
}

/// Encodes `text` using Windows-1252 (PDF `WinAnsiEncoding`).
///
/// Empty strings encode cleanly to `vec![]` so spans can be deleted in place.
/// Rejects any character that cannot be represented in Windows-1252 instead of
/// silently dropping or corrupting glyphs.
pub fn encode_winansi(text: &str) -> Result<Vec<u8>, AppError> {
    let mut out = Vec::with_capacity(text.len());
    for ch in text.chars() {
        let byte = match ch {
            '\u{0000}'..='\u{007F}' => ch as u8,
            '\u{00A0}'..='\u{00FF}' => ch as u8,
            '€' => 0x80,
            '‚' => 0x82,
            'ƒ' => 0x83,
            '„' => 0x84,
            '…' => 0x85,
            '†' => 0x86,
            '‡' => 0x87,
            'ˆ' => 0x88,
            '‰' => 0x89,
            'Š' => 0x8A,
            '‹' => 0x8B,
            'Œ' => 0x8C,
            'Ž' => 0x8E,
            '‘' => 0x91,
            '’' => 0x92,
            '“' => 0x93,
            '”' => 0x94,
            '•' => 0x95,
            '–' => 0x96,
            '—' => 0x97,
            '˜' => 0x98,
            '™' => 0x99,
            'š' => 0x9A,
            '›' => 0x9B,
            'œ' => 0x9C,
            'ž' => 0x9E,
            'Ÿ' => 0x9F,
            _ => {
                return Err(AppError::InvalidInput(format!(
                    "character {ch:?} (U+{:04X}) is not supported by WinAnsi encoding",
                    ch as u32
                )));
            }
        };
        out.push(byte);
    }
    Ok(out)
}

/// Decodes Windows-1252 (`WinAnsiEncoding`) bytes back into UTF-8 text.
pub fn decode_winansi(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    for &b in bytes {
        let ch = match b {
            0x80 => '€',
            0x82 => '‚',
            0x83 => 'ƒ',
            0x84 => '„',
            0x85 => '…',
            0x86 => '†',
            0x87 => '‡',
            0x88 => 'ˆ',
            0x89 => '‰',
            0x8A => 'Š',
            0x8B => '‹',
            0x8C => 'Œ',
            0x8E => 'Ž',
            0x91 => '‘',
            0x92 => '’',
            0x93 => '“',
            0x94 => '”',
            0x95 => '•',
            0x96 => '–',
            0x97 => '—',
            0x98 => '˜',
            0x99 => '™',
            0x9A => 'š',
            0x9B => '›',
            0x9C => 'œ',
            0x9E => 'ž',
            0x9F => 'Ÿ',
            other => char::from(other),
        };
        out.push(ch);
    }
    out
}

/// Applies an in-place text edit for `span` on `page_index` with optional styling overrides.
pub fn apply_text_edit(
    doc: &mut Document,
    page_index: usize,
    span: &TextSpan,
    new_text: &str,
) -> Result<PageStreamPatch, AppError> {
    apply_text_edit_styled(doc, page_index, span, new_text, None)
}

/// Applies an in-place text edit for `span` on `page_index` (either its page `/Contents`
/// stream or its Form XObject stream), optionally overriding Standard-14 font family,
/// font size, and non-stroking RGB fill color, and returns the reversible patch.
///
/// Passing `new_text = ""` writes an empty string operand, cleanly deleting the span.
/// Never inserts `q`/`Q` inside `BT ... ET`.
pub fn apply_text_edit_styled(
    doc: &mut Document,
    page_index: usize,
    span: &TextSpan,
    new_text: &str,
    style: Option<&TextStyleOverride>,
) -> Result<PageStreamPatch, AppError> {
    if let Editability::Unsupported { reason } = &span.editability {
        return Err(AppError::InvalidInput(format!(
            "cannot edit span: {reason}"
        )));
    }
    let op_index = span.id.stream_op_index.ok_or_else(|| {
        AppError::InvalidInput("text span has no mapped content-stream operator index".to_string())
    })?;
    let encoded = encode_winansi(new_text)?;
    let stream_obj_id = span.id.stream_obj_id;

    let style_font = resolve_style_font(span, style)?;
    let style_size = style.and_then(|s| s.font_size).map(|sz| {
        if sz.is_finite() {
            sz.clamp(4.0, 200.0)
        } else {
            span.font.size_pt.clamp(4.0, 200.0)
        }
    });
    let style_color = match style.and_then(|s| s.color_rgb) {
        Some(rgb) => Some(validate_rgb(rgb)?),
        None => None,
    };

    let (before_content, mut content, page_id) = match stream_obj_id {
        None => {
            let page_id = resolve_page_id(doc, page_index)?;
            let before = doc.get_page_content(page_id);
            let decoded = doc.get_and_decode_page_content(page_id)?;
            (before, decoded, Some(page_id))
        }
        Some(xobj_id) => {
            let stream = doc.get_object(xobj_id)?.as_stream()?;
            let before = stream.decompressed_content()?;
            let decoded = Content::decode(&before)?;
            (before, decoded, None)
        }
    };

    if op_index >= content.operations.len() {
        return Err(AppError::InvalidInput(format!(
            "content-stream operator index {op_index} is out of range (len {})",
            content.operations.len()
        )));
    }

    let needs_fallback = !encoded.is_empty()
        && style_font.is_none()
        && matches!(span.editability, Editability::RequiresFontFallback { .. });
    let wrap_font =
        !encoded.is_empty() && (needs_fallback || style_font.is_some() || style_size.is_some());
    let wrap_color = !encoded.is_empty() && style_color.is_some();

    let active_font = active_font_before_op(&content.operations, op_index);
    let active_color = active_color_before_op(&content.operations, op_index);
    let text_scale = effective_text_scale_before_op(&content.operations, op_index);
    mutate_text_operation(&mut content.operations[op_index], encoded)?;
    // Merged glyph runs collapse into the first operator; clear the rest so they don't ghost.
    for &extra in &span.extra_stream_ops {
        if extra != op_index {
            let op = content.operations.get_mut(extra).ok_or_else(|| {
                AppError::InvalidInput(format!(
                    "merged content-stream operator index {extra} is out of range"
                ))
            })?;
            mutate_text_operation(op, Vec::new())?;
        }
    }

    let mut before_ops: Vec<Operation> = Vec::new();
    let mut after_ops: Vec<Operation> = Vec::new();

    if wrap_font {
        let (orig_name, orig_size) = match active_font {
            Some((name, size)) => (Some(name), size),
            None => (
                span.font
                    .resource_name
                    .as_deref()
                    .map(|n| n.trim_start_matches('/').as_bytes().to_vec()),
                Object::Real(f64::from(span.font.size_pt.max(1.0))),
            ),
        };

        let target_font_name = if let Some((resource_key, base_font)) = style_font {
            ensure_font_on_target(
                doc,
                page_index,
                stream_obj_id,
                page_id,
                resource_key,
                base_font,
            )?;
            resource_key.as_bytes().to_vec()
        } else if needs_fallback {
            let (fallback_key, fallback_base_font) = select_fallback_font(span);
            ensure_font_on_target(
                doc,
                page_index,
                stream_obj_id,
                page_id,
                fallback_key,
                fallback_base_font,
            )?;
            fallback_key.as_bytes().to_vec()
        } else if let Some(ref name) = orig_name {
            name.clone()
        } else {
            let (fallback_key, fallback_base_font) = select_fallback_font(span);
            ensure_font_on_target(
                doc,
                page_index,
                stream_obj_id,
                page_id,
                fallback_key,
                fallback_base_font,
            )?;
            fallback_key.as_bytes().to_vec()
        };

        let target_size = match style_size {
            Some(sz) => Object::Real(f64::from(sz / text_scale)),
            None => orig_size.clone(),
        };

        before_ops.push(Operation::new(
            "Tf",
            vec![Object::Name(target_font_name), target_size],
        ));
        if let Some(orig_name) = orig_name {
            after_ops.push(Operation::new(
                "Tf",
                vec![Object::Name(orig_name), orig_size],
            ));
        }
    }

    if wrap_color && let Some(rgb) = style_color {
        before_ops.push(Operation::new(
            "rg",
            vec![
                Object::Real(f64::from(rgb[0])),
                Object::Real(f64::from(rgb[1])),
                Object::Real(f64::from(rgb[2])),
            ],
        ));
        let restore_rgb = active_color.unwrap_or([0.0, 0.0, 0.0]);
        after_ops.push(Operation::new(
            "rg",
            vec![
                Object::Real(f64::from(restore_rgb[0])),
                Object::Real(f64::from(restore_rgb[1])),
                Object::Real(f64::from(restore_rgb[2])),
            ],
        ));
    }

    if !before_ops.is_empty() || !after_ops.is_empty() {
        let mut insert_at = op_index;
        for op in before_ops {
            content.operations.insert(insert_at, op);
            insert_at += 1;
        }
        for (after_at, op) in (insert_at + 1..).zip(after_ops) {
            content.operations.insert(after_at, op);
        }
    }

    let after_content = content.encode()?;
    replace_stream_content(doc, page_index, stream_obj_id, after_content.clone())?;

    Ok(PageStreamPatch {
        page_index,
        stream_obj_id,
        before_content,
        after_content,
    })
}

/// Replaces either the page's `/Contents` stream (`stream_obj_id == None`) or a
/// Form XObject stream object (`Some(id)`) with raw decompressed content bytes.
pub fn replace_stream_content(
    doc: &mut Document,
    page_index: usize,
    stream_obj_id: Option<(u32, u16)>,
    content_bytes: Vec<u8>,
) -> Result<(), AppError> {
    match stream_obj_id {
        None => replace_page_content(doc, page_index, content_bytes),
        Some(xobj_id) => {
            let stream = doc.get_object_mut(xobj_id)?.as_stream_mut()?;
            stream.set_plain_content(content_bytes);
            Ok(())
        }
    }
}

/// Replaces a page's `/Contents` stream with raw decompressed content bytes.
pub fn replace_page_content(
    doc: &mut Document,
    page_index: usize,
    content_bytes: Vec<u8>,
) -> Result<(), AppError> {
    let page_id = resolve_page_id(doc, page_index)?;
    replace_page_content_by_id(doc, page_id, content_bytes)
}

fn replace_page_content_by_id(
    doc: &mut Document,
    page_id: ObjectId,
    content_bytes: Vec<u8>,
) -> Result<(), AppError> {
    // Always allocate a fresh stream object so shared streams or multi-stream arrays stay isolated.
    let stream_id = doc.add_object(Stream::new(Dictionary::new(), content_bytes));
    let page_dict = doc.get_dictionary_mut(page_id)?;
    page_dict.set("Contents", Object::Reference(stream_id));
    Ok(())
}

pub(crate) fn resolve_page_id(doc: &Document, page_index: usize) -> Result<ObjectId, AppError> {
    let page_number = u32::try_from(
        page_index
            .checked_add(1)
            .ok_or_else(|| AppError::InvalidInput("page index overflow".to_string()))?,
    )
    .map_err(|_| AppError::InvalidInput("page index overflow".to_string()))?;
    doc.get_pages()
        .get(&page_number)
        .copied()
        .ok_or_else(|| AppError::InvalidInput(format!("page {} is out of range", page_index + 1)))
}

fn mutate_text_operation(op: &mut Operation, encoded: Vec<u8>) -> Result<(), AppError> {
    let text_obj = Object::String(encoded, StringFormat::Literal);
    match op.operator.as_str() {
        "Tj" | "'" => {
            op.operands = vec![text_obj];
            Ok(())
        }
        "TJ" => {
            // Collapse kerning arrays to one string so stale fragments cannot leave ghost glyphs.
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

fn span_detected_family(span: &TextSpan) -> &'static str {
    match span.font.family.as_str() {
        "Courier" => "Courier",
        "Times-Roman" => "Times-Roman",
        "Helvetica" => "Helvetica",
        _ => detect_font_family(&span.font.base_font),
    }
}

fn span_detected_style(span: &TextSpan) -> (bool, bool) {
    let (name_bold, name_italic) = detect_font_style_from_name(&span.font.base_font);
    (span.font.is_bold || name_bold, span.font.is_italic || name_italic)
}

/// Resolves the requested Standard-14 face override for `span` (shared by direct
/// mutation and Cover & Replace fallback).
pub(crate) fn resolve_style_font(
    span: &TextSpan,
    style: Option<&TextStyleOverride>,
) -> Result<Option<(&'static str, &'static str)>, AppError> {
    let Some(s) = style else {
        return Ok(None);
    };
    let requested_family = s.font_family.as_deref();
    if requested_family.is_none() && s.bold.is_none() && s.italic.is_none() {
        return Ok(None);
    }
    let family = requested_family
        .map(str::to_string)
        .unwrap_or_else(|| span_detected_family(span).to_string());
    let (family_bold, family_italic) = requested_family
        .map(detect_font_style_from_name)
        .unwrap_or((false, false));
    let (span_bold, span_italic) = span_detected_style(span);
    // Explicit Some(false) must ALWAYS override bold/italic back to Regular/Normal.
    let bold = s.bold.unwrap_or(if requested_family.is_some() {
        family_bold
    } else {
        span_bold
    });
    let italic = s.italic.unwrap_or(if requested_family.is_some() {
        family_italic
    } else {
        span_italic
    });
    resolve_standard_font(&family, bold, italic).map(Some)
}

/// Resolves the Standard-14 face used by Cover & Replace fallback, preferring an
/// explicit style override and otherwise deriving it from the span's own font.
pub(crate) fn resolve_fallback_standard_font(
    span: &TextSpan,
    style: Option<&TextStyleOverride>,
) -> Result<(&'static str, &'static str), AppError> {
    if let Some(resolved) = resolve_style_font(span, style)? {
        return Ok(resolved);
    }
    let family = span_detected_family(span);
    let (bold, italic) = span_detected_style(span);
    resolve_standard_font(family, bold, italic)
}

pub(crate) fn validate_font_family(family: &str) -> Result<(&'static str, &'static str), AppError> {
    match family {
        "Helvetica" => Ok(("VoidFallbackHelv", "Helvetica")),
        "Helvetica-Bold" => Ok(("VoidFallbackHelvBold", "Helvetica-Bold")),
        "Helvetica-Oblique" => Ok(("VoidFallbackHelvOblique", "Helvetica-Oblique")),
        "Helvetica-BoldOblique" => Ok(("VoidFallbackHelvBoldOblique", "Helvetica-BoldOblique")),
        "Times-Roman" => Ok(("VoidFallbackTimes", "Times-Roman")),
        "Times-Bold" => Ok(("VoidFallbackTimesBold", "Times-Bold")),
        "Times-Italic" => Ok(("VoidFallbackTimesItalic", "Times-Italic")),
        "Times-BoldItalic" => Ok(("VoidFallbackTimesBoldItalic", "Times-BoldItalic")),
        "Courier" => Ok(("VoidFallbackCour", "Courier")),
        "Courier-Bold" => Ok(("VoidFallbackCourBold", "Courier-Bold")),
        "Courier-Oblique" => Ok(("VoidFallbackCourOblique", "Courier-Oblique")),
        "Courier-BoldOblique" => Ok(("VoidFallbackCourBoldOblique", "Courier-BoldOblique")),
        other => Err(AppError::InvalidInput(format!(
            "unsupported font family `{other}` (expected Helvetica, Times-Roman, or Courier)"
        ))),
    }
}

pub(crate) fn resolve_standard_font(
    family: &str,
    bold: bool,
    italic: bool,
) -> Result<(&'static str, &'static str), AppError> {
    let base = match family {
        "Helvetica" | "Helvetica-Bold" | "Helvetica-Oblique" | "Helvetica-BoldOblique" => {
            "Helvetica"
        }
        "Times-Roman" | "Times-Bold" | "Times-Italic" | "Times-BoldItalic" => "Times-Roman",
        "Courier" | "Courier-Bold" | "Courier-Oblique" | "Courier-BoldOblique" => "Courier",
        other => {
            return Err(AppError::InvalidInput(format!(
                "unsupported font family `{other}` (expected Helvetica, Times-Roman, or Courier)"
            )));
        }
    };
    let variant = match (base, bold, italic) {
        ("Helvetica", false, false) => "Helvetica",
        ("Helvetica", true, false) => "Helvetica-Bold",
        ("Helvetica", false, true) => "Helvetica-Oblique",
        ("Helvetica", true, true) => "Helvetica-BoldOblique",
        ("Times-Roman", false, false) => "Times-Roman",
        ("Times-Roman", true, false) => "Times-Bold",
        ("Times-Roman", false, true) => "Times-Italic",
        ("Times-Roman", true, true) => "Times-BoldItalic",
        ("Courier", false, false) => "Courier",
        ("Courier", true, false) => "Courier-Bold",
        ("Courier", false, true) => "Courier-Oblique",
        _ => "Courier-BoldOblique",
    };
    validate_font_family(variant)
}

pub(crate) fn validate_rgb(rgb: [f32; 3]) -> Result<[f32; 3], AppError> {
    for ch in rgb {
        if !ch.is_finite() || !(0.0..=1.0).contains(&ch) {
            return Err(AppError::InvalidInput(
                "RGB color channels must be finite values in 0.0..=1.0".to_string(),
            ));
        }
    }
    Ok(rgb)
}

fn ensure_font_on_target(
    doc: &mut Document,
    page_index: usize,
    stream_obj_id: Option<(u32, u16)>,
    page_id: Option<ObjectId>,
    resource_key: &str,
    base_font: &str,
) -> Result<(), AppError> {
    match (stream_obj_id, page_id) {
        (Some(xobj_id), _) => {
            ensure_fallback_font_on_xobject(doc, page_index, xobj_id, resource_key, base_font)
        }
        (None, Some(pid)) => ensure_standard_font_on_page(doc, pid, resource_key, base_font),
        (None, None) => unreachable!(),
    }
}

fn object_as_f32(obj: &Object) -> Option<f32> {
    match obj {
        Object::Real(v) => Some(*v as f32),
        Object::Integer(v) => Some(*v as f32),
        _ => None,
    }
}

fn active_color_before_op(ops: &[Operation], target_index: usize) -> Option<[f32; 3]> {
    let mut current: Option<[f32; 3]> = None;
    let mut stack: Vec<Option<[f32; 3]>> = Vec::new();
    for op in ops.iter().take(target_index) {
        match op.operator.as_str() {
            "q" => stack.push(current),
            "Q" => {
                if let Some(saved) = stack.pop() {
                    current = saved;
                }
            }
            "rg" if op.operands.len() >= 3 => {
                if let (Some(r), Some(g), Some(b)) = (
                    object_as_f32(&op.operands[0]),
                    object_as_f32(&op.operands[1]),
                    object_as_f32(&op.operands[2]),
                ) {
                    current = Some([r, g, b]);
                }
            }
            "g" if !op.operands.is_empty() => {
                if let Some(gray) = object_as_f32(&op.operands[0]) {
                    current = Some([gray, gray, gray]);
                }
            }
            _ => {}
        }
    }
    current
}

/// Effective glyph scale (CTM x Tm) at `target_index`; `Tf` is in glyph space,
/// so the emitted size must be divided by this to hit the requested visible size.
fn effective_text_scale_before_op(ops: &[Operation], target_index: usize) -> f32 {
    const IDENTITY: [f32; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
    let mut ctm = IDENTITY;
    let mut ctm_stack: Vec<[f32; 6]> = Vec::new();
    let mut tm = IDENTITY;
    let mut tlm = IDENTITY;
    let mut leading = 0.0_f32;

    for op in ops.iter().take(target_index) {
        match op.operator.as_str() {
            "q" => ctm_stack.push(ctm),
            "Q" => {
                if let Some(saved) = ctm_stack.pop() {
                    ctm = saved;
                }
            }
            "cm" => {
                if let Some(m) = parse_matrix_operands(&op.operands) {
                    ctm = multiply_matrix(m, ctm);
                }
            }
            "BT" => {
                tm = IDENTITY;
                tlm = IDENTITY;
            }
            "TL" => {
                if let Some(tl) = op.operands.first().and_then(number_value) {
                    leading = tl;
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
                    leading = -ty;
                }
                tlm = multiply_matrix([1.0, 0.0, 0.0, 1.0, tx, ty], tlm);
                tm = tlm;
            }
            "T*" => {
                tlm = multiply_matrix([1.0, 0.0, 0.0, 1.0, 0.0, -leading], tlm);
                tm = tlm;
            }
            _ => {}
        }
    }
    let effective = multiply_matrix(tm, ctm);
    let scale = effective[0].hypot(effective[1]);
    if scale.is_finite() && scale > 0.01 {
        scale
    } else {
        1.0
    }
}

fn active_font_before_op(ops: &[Operation], target_index: usize) -> Option<(Vec<u8>, Object)> {
    let mut current: Option<(Vec<u8>, Object)> = None;
    let mut stack: Vec<Option<(Vec<u8>, Object)>> = Vec::new();
    for op in ops.iter().take(target_index) {
        match op.operator.as_str() {
            "q" => stack.push(current.clone()),
            "Q" => {
                if let Some(saved) = stack.pop() {
                    current = saved;
                }
            }
            "Tf" => {
                if let (Some(Object::Name(name)), Some(size)) =
                    (op.operands.first(), op.operands.get(1))
                {
                    current = Some((name.clone(), size.clone()));
                }
            }
            _ => {}
        }
    }
    current
}

fn select_fallback_font(span: &TextSpan) -> (&'static str, &'static str) {
    let family = span_detected_family(span);
    let (bold, italic) = span_detected_style(span);
    resolve_standard_font(family, bold, italic).unwrap_or(("VoidFallbackHelv", "Helvetica"))
}

fn add_fallback_font_to_resources(
    doc: &mut Document,
    mut resources: Dictionary,
    resource_key: &str,
    base_font: &str,
) -> Result<Dictionary, AppError> {
    let mut fonts = match resources.get(b"Font").ok() {
        Some(Object::Dictionary(dict)) => dict.clone(),
        Some(Object::Reference(id)) => doc.get_dictionary(*id)?.clone(),
        _ => Dictionary::new(),
    };

    if fonts.has(resource_key.as_bytes()) {
        return Ok(resources);
    }

    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => base_font,
        "Encoding" => "WinAnsiEncoding",
    });
    fonts.set(resource_key, Object::Reference(font_id));
    resources.set("Font", Object::Dictionary(fonts));
    Ok(resources)
}

pub(crate) fn ensure_standard_font_on_page(
    doc: &mut Document,
    page_id: ObjectId,
    resource_key: &str,
    base_font: &str,
) -> Result<(), AppError> {
    // Resolve existing or inherited `/Resources` and clone so sibling pages are never mutated.
    let resources = doc
        .get_page_resources(page_id)
        .ok()
        .and_then(|(dict, _)| dict.cloned())
        .unwrap_or_default();
    let updated = add_fallback_font_to_resources(doc, resources, resource_key, base_font)?;
    let page_dict = doc.get_dictionary_mut(page_id)?;
    page_dict.set("Resources", Object::Dictionary(updated));
    Ok(())
}

fn ensure_fallback_font_on_xobject(
    doc: &mut Document,
    page_index: usize,
    xobj_id: ObjectId,
    resource_key: &str,
    base_font: &str,
) -> Result<(), AppError> {
    let page_id = resolve_page_id(doc, page_index).ok();
    let existing_xobj_res = doc
        .get_object(xobj_id)?
        .as_stream()?
        .dict
        .get(b"Resources")
        .ok()
        .and_then(|obj| match obj {
            Object::Dictionary(d) => Some(d.clone()),
            Object::Reference(id) => doc.get_dictionary(*id).ok().cloned(),
            _ => None,
        });
    let resources = existing_xobj_res
        .or_else(|| {
            page_id.and_then(|pid| {
                doc.get_page_resources(pid)
                    .ok()
                    .and_then(|(d, _)| d.cloned())
            })
        })
        .unwrap_or_default();
    let updated = add_fallback_font_to_resources(doc, resources, resource_key, base_font)?;
    let stream = doc.get_object_mut(xobj_id)?.as_stream_mut()?;
    stream.dict.set("Resources", Object::Dictionary(updated));
    Ok(())
}

#[cfg(test)]
mod tests {
    use lopdf::content::Content;

    use super::*;
    use crate::text_edit::model::{FontInfo, PdfRect, TextSpanId};

    type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

    fn single_page_doc(stream: &[u8], font_base: &str) -> TestResult<Document> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let f1_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => font_base,
            "Encoding" => "WinAnsiEncoding",
        });
        let content_id = doc.add_object(Stream::new(Dictionary::new(), stream.to_vec()));
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Resources" => dictionary! {
                "Font" => dictionary! { "F1" => f1_id },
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
        Ok(doc)
    }

    fn make_span(op_index: usize, base_font: &str, editability: Editability) -> TextSpan {
        TextSpan {
            id: TextSpanId {
                page_index: 0,
                object_index: 0,
                stream_op_index: Some(op_index),
                stream_obj_id: None,
            },
            page_index: 0,
            text: "Old".to_string(),
            bbox: PdfRect::new(10.0, 10.0, 50.0, 22.0),
            font: FontInfo {
                resource_name: Some("/F1".to_string()),
                base_font: base_font.to_string(),
                size_pt: 12.0,
                is_subset: matches!(editability, Editability::RequiresFontFallback { .. }),
                encoding: Some("WinAnsiEncoding".to_string()),
                is_non_winansi: false,
                is_embedded: Some(false),
                family: detect_font_family(base_font).to_string(),
                is_bold: detect_font_style_from_name(base_font).0,
                is_italic: detect_font_style_from_name(base_font).1,
                resolved_standard_font: None,
                font_match_status: None,
            },
            editability,
            is_ocr: false,
            extra_stream_ops: Vec::new(),
            is_merged_line: false,
            color_rgb: None,
            patch_id: None,
        }
    }

    #[test]
    fn winansi_encoder_handles_empty_ascii_cp1252_and_rejects_unrepresentable_chars() -> TestResult
    {
        assert_eq!(encode_winansi("")?, b"");
        assert_eq!(encode_winansi("Hello!")?, b"Hello!");
        assert_eq!(
            encode_winansi("€–—“”’é")?,
            &[0x80, 0x96, 0x97, 0x93, 0x94, 0x92, 0xE9]
        );
        assert!(encode_winansi("😀").is_err());
        assert!(encode_winansi("日本語").is_err());
        Ok(())
    }

    #[test]
    fn mutates_tj_array_quote_and_double_quote_operators() -> TestResult {
        let mut tj = Operation::new(
            "Tj",
            vec![Object::String(b"Old".to_vec(), StringFormat::Literal)],
        );
        mutate_text_operation(&mut tj, b"".to_vec())?;
        assert_eq!(
            tj.operands,
            vec![Object::String(b"".to_vec(), StringFormat::Literal)]
        );

        let mut tj_arr = Operation::new(
            "TJ",
            vec![Object::Array(vec![
                Object::String(b"O".to_vec(), StringFormat::Literal),
                Object::Integer(-120),
                Object::String(b"ld".to_vec(), StringFormat::Literal),
            ])],
        );
        mutate_text_operation(&mut tj_arr, b"Fresh".to_vec())?;
        assert_eq!(
            tj_arr.operands,
            vec![Object::Array(vec![Object::String(
                b"Fresh".to_vec(),
                StringFormat::Literal
            )])]
        );

        let mut single_quote = Operation::new(
            "'",
            vec![Object::String(b"A".to_vec(), StringFormat::Literal)],
        );
        mutate_text_operation(&mut single_quote, b"B".to_vec())?;
        assert_eq!(
            single_quote.operands,
            vec![Object::String(b"B".to_vec(), StringFormat::Literal)]
        );

        let mut double_quote = Operation::new(
            "\"",
            vec![
                Object::Real(1.5),
                Object::Real(0.25),
                Object::String(b"A".to_vec(), StringFormat::Literal),
            ],
        );
        mutate_text_operation(&mut double_quote, b"C".to_vec())?;
        assert_eq!(double_quote.operands.len(), 3);
        assert_eq!(double_quote.operands[0], Object::Real(1.5));
        assert_eq!(double_quote.operands[1], Object::Real(0.25));
        assert_eq!(
            double_quote.operands[2],
            Object::String(b"C".to_vec(), StringFormat::Literal)
        );
        Ok(())
    }

    #[test]
    fn fallback_edit_wraps_with_tf_without_q_inside_bt_et() -> TestResult {
        let mut doc = single_page_doc(b"BT /F1 12 Tf (Old) Tj (Keep) Tj ET", "ABCDEF+CourierNew")?;
        let span = make_span(
            2,
            "ABCDEF+CourierNew",
            Editability::RequiresFontFallback {
                reason: "subsetted".to_string(),
            },
        );
        let patch = apply_text_edit(&mut doc, 0, &span, "Updated")?;
        let decoded = Content::decode(&patch.after_content)?;
        let ops: Vec<&str> = decoded
            .operations
            .iter()
            .map(|o| o.operator.as_str())
            .collect();
        assert_eq!(ops, vec!["BT", "Tf", "Tf", "Tj", "Tf", "Tj", "ET"]);
        assert!(!ops.contains(&"q") && !ops.contains(&"Q"));
        assert_eq!(
            decoded.operations[2].operands[0],
            Object::Name(b"VoidFallbackCour".to_vec())
        );
        assert_eq!(
            decoded.operations[4].operands[0],
            Object::Name(b"F1".to_vec())
        );

        let page_id = resolve_page_id(&doc, 0)?;
        let fonts = doc.get_page_fonts(page_id)?;
        assert!(fonts.contains_key(b"VoidFallbackCour".as_slice()));
        Ok(())
    }

    #[test]
    fn editing_merged_span_clears_extra_stream_operators() -> TestResult {
        let mut doc = single_page_doc(b"BT /F1 12 Tf (Old) Tj (Keep) Tj ET", "Helvetica")?;
        let mut span = make_span(2, "Helvetica", Editability::Direct);
        span.extra_stream_ops = vec![3];
        let patch = apply_text_edit(&mut doc, 0, &span, "Merged")?;
        let decoded = Content::decode(&patch.after_content)?;
        assert_eq!(
            decoded.operations[2].operands,
            vec![Object::String(b"Merged".to_vec(), StringFormat::Literal)]
        );
        assert_eq!(
            decoded.operations[3].operands,
            vec![Object::String(b"".to_vec(), StringFormat::Literal)]
        );
        Ok(())
    }

    #[test]
    fn rejects_unsupported_editability() -> TestResult {
        let mut doc = single_page_doc(b"BT /F1 12 Tf (Old) Tj ET", "Helvetica")?;
        let span = make_span(
            2,
            "Helvetica",
            Editability::Unsupported {
                reason: "invisible OCR".to_string(),
            },
        );
        assert!(apply_text_edit(&mut doc, 0, &span, "New").is_err());
        Ok(())
    }

    #[test]
    fn resolves_all_twelve_standard_font_variants() -> TestResult {
        let cases: [(&str, bool, bool, &str, &str); 12] = [
            ("Helvetica", false, false, "VoidFallbackHelv", "Helvetica"),
            (
                "Helvetica",
                true,
                false,
                "VoidFallbackHelvBold",
                "Helvetica-Bold",
            ),
            (
                "Helvetica",
                false,
                true,
                "VoidFallbackHelvOblique",
                "Helvetica-Oblique",
            ),
            (
                "Helvetica",
                true,
                true,
                "VoidFallbackHelvBoldOblique",
                "Helvetica-BoldOblique",
            ),
            (
                "Times-Roman",
                false,
                false,
                "VoidFallbackTimes",
                "Times-Roman",
            ),
            (
                "Times-Roman",
                true,
                false,
                "VoidFallbackTimesBold",
                "Times-Bold",
            ),
            (
                "Times-Roman",
                false,
                true,
                "VoidFallbackTimesItalic",
                "Times-Italic",
            ),
            (
                "Times-Roman",
                true,
                true,
                "VoidFallbackTimesBoldItalic",
                "Times-BoldItalic",
            ),
            ("Courier", false, false, "VoidFallbackCour", "Courier"),
            (
                "Courier",
                true,
                false,
                "VoidFallbackCourBold",
                "Courier-Bold",
            ),
            (
                "Courier",
                false,
                true,
                "VoidFallbackCourOblique",
                "Courier-Oblique",
            ),
            (
                "Courier",
                true,
                true,
                "VoidFallbackCourBoldOblique",
                "Courier-BoldOblique",
            ),
        ];
        for (family, bold, italic, key, base) in cases {
            let (resolved_key, resolved_base) = resolve_standard_font(family, bold, italic)?;
            assert_eq!(
                resolved_key, key,
                "resource key for {family} b={bold} i={italic}"
            );
            assert_eq!(
                resolved_base, base,
                "base font for {family} b={bold} i={italic}"
            );
        }
        // Explicit variant names route through the same resolver.
        assert_eq!(
            resolve_standard_font("Times-BoldItalic", true, true)?,
            ("VoidFallbackTimesBoldItalic", "Times-BoldItalic")
        );
        assert!(resolve_standard_font("Comic-Sans", false, false).is_err());
        Ok(())
    }

    #[test]
    fn styled_size_is_divided_by_active_tm_scale() -> TestResult {
        // Tm scales glyphs 2x, so a requested visible 48 pt must be written as Tf 24.
        let mut doc = single_page_doc(b"BT /F1 12 Tf 2 0 0 2 10 20 Tm (Old) Tj ET", "Helvetica")?;
        let span = make_span(3, "Helvetica", Editability::Direct);
        let patch = apply_text_edit_styled(
            &mut doc,
            0,
            &span,
            "New",
            Some(&TextStyleOverride {
                font_size: Some(48.0),
                ..Default::default()
            }),
        )?;
        let decoded = Content::decode(&patch.after_content)?;
        let ops: Vec<&str> = decoded
            .operations
            .iter()
            .map(|o| o.operator.as_str())
            .collect();
        assert_eq!(ops, vec!["BT", "Tf", "Tm", "Tf", "Tj", "Tf", "ET"]);
        match &decoded.operations[3].operands[1] {
            Object::Real(v) => assert!(
                (v - 24.0).abs() < 1e-6,
                "expected Tf size 24 (48 / 2x Tm scale), got {v}"
            ),
            other => panic!("expected Real size operand, got {other:?}"),
        }
        Ok(())
    }

    #[test]
    fn styled_size_is_divided_by_ctm_scale_and_identity_stays_exact() -> TestResult {
        // `cm` inside BT scales the CTM; the emitted Tf must compensate as well.
        let mut doc = single_page_doc(b"BT 3 0 0 3 0 0 cm /F1 12 Tf (Old) Tj ET", "Helvetica")?;
        let span = make_span(3, "Helvetica", Editability::Direct);
        let patch = apply_text_edit_styled(
            &mut doc,
            0,
            &span,
            "New",
            Some(&TextStyleOverride {
                font_size: Some(36.0),
                ..Default::default()
            }),
        )?;
        let decoded = Content::decode(&patch.after_content)?;
        // Ops: BT(0) cm(1) Tf(2) Tf-new(3) Tj(4) Tf-restore(5) ET(6).
        match &decoded.operations[3].operands[1] {
            Object::Real(v) => assert!(
                (v - 12.0).abs() < 1e-6,
                "expected Tf size 12 (36 / 3x cm scale), got {v}"
            ),
            other => panic!("expected Real size operand, got {other:?}"),
        }

        // Identity transform keeps the requested size verbatim (never snapped to 60).
        let mut doc = single_page_doc(b"BT /F1 12 Tf (Old) Tj ET", "Helvetica")?;
        let span = make_span(2, "Helvetica", Editability::Direct);
        let patch = apply_text_edit_styled(
            &mut doc,
            0,
            &span,
            "New",
            Some(&TextStyleOverride {
                font_size: Some(61.0),
                ..Default::default()
            }),
        )?;
        let decoded = Content::decode(&patch.after_content)?;
        // Ops: BT(0) Tf(1) Tf-new(2) Tj(3) Tf-restore(4) ET(5).
        match &decoded.operations[2].operands[1] {
            Object::Real(v) => assert!(
                (v - 61.0).abs() < 1e-6,
                "expected exact Tf size 61, got {v}"
            ),
            other => panic!("expected Real size operand, got {other:?}"),
        }
        Ok(())
    }

    #[test]
    fn bold_only_override_resolves_family_from_span_font() -> TestResult {
        // No explicit family: bold must resolve against the span's Times base font.
        let mut doc = single_page_doc(b"BT /F1 12 Tf (Old) Tj ET", "TimesNewRomanPSMT")?;
        let span = make_span(2, "TimesNewRomanPSMT", Editability::Direct);
        let patch = apply_text_edit_styled(
            &mut doc,
            0,
            &span,
            "New",
            Some(&TextStyleOverride {
                bold: Some(true),
                ..Default::default()
            }),
        )?;
        let decoded = Content::decode(&patch.after_content)?;
        assert_eq!(
            decoded.operations[2].operands[0],
            Object::Name(b"VoidFallbackTimesBold".to_vec())
        );
        let page_id = resolve_page_id(&doc, 0)?;
        let fonts = doc.get_page_fonts(page_id)?;
        assert!(fonts.contains_key(b"VoidFallbackTimesBold".as_slice()));
        Ok(())
    }

    #[test]
    fn unrepresentable_chars_fail_cleanly_in_styled_edits() {
        let mut doc = single_page_doc(b"BT /F1 12 Tf (Old) Tj ET", "Helvetica").unwrap();
        let span = make_span(2, "Helvetica", Editability::Direct);
        let err = apply_text_edit_styled(
            &mut doc,
            0,
            &span,
            "caf\u{e9}\u{1f600}",
            Some(&TextStyleOverride {
                font_size: Some(14.0),
                ..Default::default()
            }),
        )
        .expect_err("emoji is not representable in WinAnsi");
        assert!(
            matches!(err, AppError::InvalidInput(_)),
            "expected InvalidInput, got {err:?}"
        );
    }
}
