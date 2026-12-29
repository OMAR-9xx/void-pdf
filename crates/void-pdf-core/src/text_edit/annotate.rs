//! ISO 32000-1 markup annotations (`/Annots`) and new text-box insertion (`BT ... ET`).

use lopdf::content::{Content, Operation};
use lopdf::{Document, Object, ObjectId, StringFormat, dictionary};

use crate::error::AppError;

use super::model::{AnnotationKind, PageAnnotation, PdfRect, merge_same_line_rects};
use super::mutate::{
    PageStreamPatch, encode_winansi, ensure_standard_font_on_page, replace_page_content,
    resolve_page_id, resolve_standard_font, validate_rgb,
};

/// Reversible change to a single page's `/Annots` array.
#[derive(Clone, Debug, PartialEq)]
pub struct AnnotationPatch {
    pub page_index: usize,
    pub before_annots: Option<Object>,
    pub after_annots: Option<Object>,
}

/// Adds a real ISO markup annotation (`Highlight`, `Underline`, or `StrikeOut`)
/// with `QuadPoints` derived from same-line merged rects, `/F 4` (Print), and `/C [r g b]`.
pub fn add_markup_annotation(
    doc: &mut Document,
    page_index: usize,
    kind: AnnotationKind,
    rects: Vec<PdfRect>,
    color_rgb: [f32; 3],
) -> Result<(AnnotationPatch, (u32, u16)), AppError> {
    let color = validate_rgb(color_rgb)?;
    let merged = merge_same_line_rects(rects);
    if merged.is_empty() {
        return Err(AppError::InvalidInput(
            "annotation requires at least one non-empty rectangle".to_string(),
        ));
    }

    let mut llx = f32::INFINITY;
    let mut lly = f32::INFINITY;
    let mut urx = f32::NEG_INFINITY;
    let mut ury = f32::NEG_INFINITY;
    let mut quad_points: Vec<Object> = Vec::with_capacity(merged.len() * 8);

    for r in &merged {
        llx = llx.min(r.left);
        lly = lly.min(r.bottom);
        urx = urx.max(r.right);
        ury = ury.max(r.top);
        // ISO 32000-1 Table 179: top-left, top-right, bottom-left, bottom-right.
        quad_points.extend([
            Object::Real(f64::from(r.left)),
            Object::Real(f64::from(r.top)),
            Object::Real(f64::from(r.right)),
            Object::Real(f64::from(r.top)),
            Object::Real(f64::from(r.left)),
            Object::Real(f64::from(r.bottom)),
            Object::Real(f64::from(r.right)),
            Object::Real(f64::from(r.bottom)),
        ]);
    }

    let page_id = resolve_page_id(doc, page_index)?;
    let before_annots = doc.get_dictionary(page_id)?.get(b"Annots").ok().cloned();
    let mut annots_vec = resolve_annots_vec(doc, page_id)?;

    let annot_dict = dictionary! {
        "Type" => "Annot",
        "Subtype" => kind.pdf_subtype(),
        "Rect" => vec![
            Object::Real(f64::from(llx)),
            Object::Real(f64::from(lly)),
            Object::Real(f64::from(urx)),
            Object::Real(f64::from(ury)),
        ],
        "QuadPoints" => quad_points,
        "F" => 4i64,
        "C" => vec![
            Object::Real(f64::from(color[0])),
            Object::Real(f64::from(color[1])),
            Object::Real(f64::from(color[2])),
        ],
        "P" => Object::Reference(page_id),
    };
    let annot_id = doc.add_object(Object::Dictionary(annot_dict));
    annots_vec.push(Object::Reference(annot_id));

    let after_annots = Object::Array(annots_vec);
    doc.get_dictionary_mut(page_id)?
        .set("Annots", after_annots.clone());

    Ok((
        AnnotationPatch {
            page_index,
            before_annots,
            after_annots: Some(after_annots),
        },
        annot_id,
    ))
}

/// Removes an indirect annotation reference from `page_index`'s `/Annots` array.
pub fn remove_annotation(
    doc: &mut Document,
    page_index: usize,
    annot_id: (u32, u16),
) -> Result<AnnotationPatch, AppError> {
    let page_id = resolve_page_id(doc, page_index)?;
    let before_annots = doc.get_dictionary(page_id)?.get(b"Annots").ok().cloned();
    let mut annots_vec = resolve_annots_vec(doc, page_id)?;
    let prev_len = annots_vec.len();
    annots_vec.retain(|item| !matches!(item, Object::Reference(id) if *id == annot_id));

    if annots_vec.len() == prev_len {
        return Err(AppError::InvalidInput(format!(
            "annotation ({}, {}) not found on page {}",
            annot_id.0,
            annot_id.1,
            page_index + 1
        )));
    }

    let after_annots = if annots_vec.is_empty() {
        doc.get_dictionary_mut(page_id)?.remove(b"Annots");
        None
    } else {
        let obj = Object::Array(annots_vec);
        doc.get_dictionary_mut(page_id)?.set("Annots", obj.clone());
        Some(obj)
    };

    Ok(AnnotationPatch {
        page_index,
        before_annots,
        after_annots,
    })
}

/// Lists indirect `Highlight`, `Underline`, and `StrikeOut` annotations on `page_index`.
pub fn list_markup_annotations(
    doc: &Document,
    page_index: usize,
) -> Result<Vec<PageAnnotation>, AppError> {
    let page_id = resolve_page_id(doc, page_index)?;
    let annots = resolve_annots_vec(doc, page_id)?;
    let mut listed = Vec::new();
    for item in annots {
        let Object::Reference(annot_id) = item else {
            continue;
        };
        let Ok(obj) = doc.get_object(annot_id) else {
            continue;
        };
        let Object::Dictionary(dict) = obj else {
            continue;
        };
        let Ok(Object::Name(subtype)) = dict.get(b"Subtype") else {
            continue;
        };
        let kind = match subtype.as_slice() {
            b"Highlight" => AnnotationKind::Highlight,
            b"Underline" => AnnotationKind::Underline,
            b"StrikeOut" => AnnotationKind::StrikeOut,
            _ => continue,
        };
        let rects = annotation_rects(dict);
        if rects.is_empty() {
            continue;
        }
        listed.push(PageAnnotation {
            annot_id,
            kind,
            rects,
        });
    }
    Ok(listed)
}

fn annotation_rects(dict: &lopdf::Dictionary) -> Vec<PdfRect> {
    if let Ok(Object::Array(points)) = dict.get(b"QuadPoints") {
        let nums: Vec<Option<f32>> = points.iter().map(annotation_number).collect();
        let mut rects = Vec::new();
        for chunk in nums.as_chunks::<8>().0 {
            let [
                Some(a),
                Some(b),
                Some(c),
                Some(d),
                Some(e),
                Some(f),
                Some(g),
                Some(h),
            ] = chunk
            else {
                continue;
            };
            let rect = PdfRect::new(
                (*a).min(*c).min(*e).min(*g),
                (*b).min(*d).min(*f).min(*h),
                (*a).max(*c).max(*e).max(*g),
                (*b).max(*d).max(*f).max(*h),
            )
            .normalized();
            if rect.is_finite() && rect.width() > 0.0 && rect.height() > 0.0 {
                rects.push(rect);
            }
        }
        if !rects.is_empty() {
            return rects;
        }
    }
    if let Ok(Object::Array(rect)) = dict.get(b"Rect") {
        let nums: Vec<Option<f32>> = rect.iter().map(annotation_number).collect();
        if let [Some(llx), Some(lly), Some(urx), Some(ury)] = nums.as_slice() {
            let rect = PdfRect::new(*llx, *lly, *urx, *ury).normalized();
            if rect.is_finite() && rect.width() > 0.0 && rect.height() > 0.0 {
                return vec![rect];
            }
        }
    }
    Vec::new()
}

fn annotation_number(obj: &Object) -> Option<f32> {
    match obj {
        Object::Real(v) => Some(*v as f32),
        Object::Integer(v) => Some(*v as f32),
        _ => None,
    }
}

/// Restores a page's `/Annots` entry during undo, redo, or rollback.
pub fn apply_annotation_patch(
    doc: &mut Document,
    page_index: usize,
    annots: Option<Object>,
) -> Result<(), AppError> {
    let page_id = resolve_page_id(doc, page_index)?;
    let dict = doc.get_dictionary_mut(page_id)?;
    match annots {
        Some(obj) => dict.set("Annots", obj),
        None => {
            dict.remove(b"Annots");
        }
    }
    Ok(())
}

/// Appends a standalone WinAnsi `BT ... ET` text block onto `page_index` at `(x, y)` PDF points.
#[allow(clippy::too_many_arguments)]
pub fn add_text_box(
    doc: &mut Document,
    page_index: usize,
    x: f32,
    y: f32,
    text: &str,
    font_family: &str,
    font_size: f32,
    color_rgb: [f32; 3],
    bold: bool,
    italic: bool,
) -> Result<PageStreamPatch, AppError> {
    if !x.is_finite() || !y.is_finite() {
        return Err(AppError::InvalidInput(
            "text box coordinates must be finite".to_string(),
        ));
    }
    if text.is_empty() {
        return Err(AppError::InvalidInput(
            "text box content cannot be empty".to_string(),
        ));
    }
    let (resource_key, base_font) = resolve_standard_font(font_family, bold, italic)?;
    let color = validate_rgb(color_rgb)?;
    let size = if font_size.is_finite() {
        font_size.clamp(4.0, 200.0)
    } else {
        12.0
    };
    let encoded = encode_winansi(text)?;

    let page_id = resolve_page_id(doc, page_index)?;
    ensure_standard_font_on_page(doc, page_id, resource_key, base_font)?;

    let before_content = doc.get_page_content(page_id);
    let mut ops = if before_content.is_empty() {
        Vec::new()
    } else {
        Content::decode(&before_content)
            .map(|c| c.operations)
            .unwrap_or_default()
    };

    if !ops.is_empty() && !crate::ocr::is_single_q_wrapped(&ops) {
        ops.insert(0, Operation::new("q", vec![]));
        ops.push(Operation::new("Q", vec![]));
    }

    ops.push(Operation::new("q", vec![]));
    ops.push(Operation::new("BT", vec![]));
    ops.push(Operation::new(
        "Tf",
        vec![
            Object::Name(resource_key.as_bytes().to_vec()),
            Object::Real(f64::from(size)),
        ],
    ));
    ops.push(Operation::new(
        "rg",
        vec![
            Object::Real(f64::from(color[0])),
            Object::Real(f64::from(color[1])),
            Object::Real(f64::from(color[2])),
        ],
    ));
    ops.push(Operation::new(
        "Tm",
        vec![
            Object::Integer(1),
            Object::Integer(0),
            Object::Integer(0),
            Object::Integer(1),
            Object::Real(f64::from(x)),
            Object::Real(f64::from(y)),
        ],
    ));
    ops.push(Operation::new(
        "Tj",
        vec![Object::String(encoded, StringFormat::Literal)],
    ));
    ops.push(Operation::new("ET", vec![]));
    ops.push(Operation::new("Q", vec![]));

    let after_content = Content { operations: ops }.encode()?;
    replace_page_content(doc, page_index, after_content.clone())?;

    Ok(PageStreamPatch {
        page_index,
        stream_obj_id: None,
        before_content,
        after_content,
    })
}

fn resolve_annots_vec(doc: &Document, page_id: ObjectId) -> Result<Vec<Object>, AppError> {
    let page_dict = doc.get_dictionary(page_id)?;
    let Some(entry) = page_dict.get(b"Annots").ok() else {
        return Ok(Vec::new());
    };
    match entry {
        Object::Array(items) => Ok(items.clone()),
        Object::Reference(id) => match doc.get_object(*id)? {
            Object::Array(items) => Ok(items.clone()),
            _ => Ok(Vec::new()),
        },
        _ => Ok(Vec::new()),
    }
}
