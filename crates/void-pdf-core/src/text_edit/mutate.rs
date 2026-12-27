//! Content-stream mutation engine for Phase 4.2 in-place text editing
//! (supporting page `/Contents` streams, Form XObject streams, fallback fonts,
//! and empty-string deletion).

use lopdf::content::{Content, Operation};
use lopdf::{Dictionary, Document, Object, ObjectId, Stream, StringFormat, dictionary};

use crate::error::AppError;

use super::model::{Editability, TextSpan};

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

/// Applies an in-place text edit for `span` on `page_index` (either its page `/Contents`
/// stream or its Form XObject stream) and returns the reversible patch.
///
/// Passing `new_text = ""` writes an empty string operand, cleanly deleting the span.
/// For `Editability::RequiresFontFallback`, registers a Standard-14 WinAnsi font in the
/// target stream's `/Resources /Font` dictionary and brackets the mutated operator with
/// `Tf` switch and restore operators (never inserting `q`/`Q` inside `BT ... ET`).
pub fn apply_text_edit(
    doc: &mut Document,
    page_index: usize,
    span: &TextSpan,
    new_text: &str,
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

    let needs_fallback =
        !encoded.is_empty() && matches!(span.editability, Editability::RequiresFontFallback { .. });
    let active_font = active_font_before_op(&content.operations, op_index);
    mutate_text_operation(&mut content.operations[op_index], encoded)?;

    if needs_fallback {
        let (fallback_key, fallback_base_font) = select_fallback_font(&span.font.base_font);
        match (stream_obj_id, page_id) {
            (Some(xobj_id), _) => {
                ensure_fallback_font_on_xobject(
                    doc,
                    page_index,
                    xobj_id,
                    fallback_key,
                    fallback_base_font,
                )?;
            }
            (None, Some(pid)) => {
                ensure_fallback_font_on_page(doc, pid, fallback_key, fallback_base_font)?;
            }
            (None, None) => unreachable!(),
        }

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

        let switch_op = Operation::new(
            "Tf",
            vec![
                Object::Name(fallback_key.as_bytes().to_vec()),
                orig_size.clone(),
            ],
        );
        content.operations.insert(op_index, switch_op);

        if let Some(orig_name) = orig_name {
            let restore_op = Operation::new("Tf", vec![Object::Name(orig_name), orig_size]);
            content.operations.insert(op_index + 2, restore_op);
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

fn resolve_page_id(doc: &Document, page_index: usize) -> Result<ObjectId, AppError> {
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

fn select_fallback_font(base_font: &str) -> (&'static str, &'static str) {
    let lower = base_font.to_ascii_lowercase();
    if lower.contains("courier")
        || lower.contains("mono")
        || lower.contains("consolas")
        || lower.contains("menlo")
        || lower.contains("fixed")
    {
        ("VoidFallbackCour", "Courier")
    } else if lower.contains("times")
        || lower.contains("serif")
        || lower.contains("georgia")
        || lower.contains("garamond")
        || lower.contains("palatino")
        || lower.contains("cambria")
    {
        ("VoidFallbackTimes", "Times-Roman")
    } else {
        ("VoidFallbackHelv", "Helvetica")
    }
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

fn ensure_fallback_font_on_page(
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
            },
            editability,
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
}
