//! Shared helpers for integration tests: programmatic PDF generation and inspections.

#![allow(dead_code)]

use std::collections::HashSet;

use lopdf::{Dictionary, Document, Object, ObjectId, Stream, dictionary};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

/// Flat PDF: every page carries its own `/MediaBox`, `/Resources` and content stream.
pub fn simple_pdf(sizes: &[(f32, f32)]) -> TestResult<Vec<u8>> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_id = add_helvetica(&mut doc);

    let mut kids = Vec::new();
    for (index, &(width, height)) in sizes.iter().enumerate() {
        let content_id = add_label_content(&mut doc, index + 1, height)?;
        let page_id = doc.add_object(dictionary! {
            "Type" => "Page",
            "Parent" => pages_id,
            "MediaBox" => media_box(width, height),
            "Resources" => resources(font_id),
            "Contents" => content_id,
        });
        kids.push(Object::Reference(page_id));
    }

    let count = kids.len() as i64;
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => kids,
            "Count" => count,
        }),
    );
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    doc.trailer.set("Root", catalog_id);
    save(doc)
}

/// Three-page PDF with a nested page tree and inherited attributes:
///
/// - root `/Pages` carries `/MediaBox` `[0 0 300 400]`
/// - intermediate `/Pages` carries `/Resources`, `/CropBox` `[0 0 300 400]` and `/Rotate 0`
/// - pages 1 and 2 inherit everything (visible size 300x400)
/// - page 3 overrides `/MediaBox` and `/CropBox` to 500x600 and still inherits `/Resources`
pub fn inherited_pdf() -> TestResult<Vec<u8>> {
    let mut doc = Document::with_version("1.5");
    let font_id = add_helvetica(&mut doc);
    let root_id = doc.new_object_id();
    let intermediate_id = doc.new_object_id();

    let mut kids = Vec::new();
    for (index, &(width, height)) in [(300.0_f32, 400.0_f32), (300.0, 400.0), (500.0, 600.0)]
        .iter()
        .enumerate()
    {
        let content_id = add_label_content(&mut doc, index + 1, height)?;
        let mut page = dictionary! {
            "Type" => "Page",
            "Parent" => intermediate_id,
            "Contents" => content_id,
        };
        if index == 2 {
            page.set("MediaBox", media_box(width, height));
            page.set("CropBox", media_box(width, height));
        }
        let page_id = doc.add_object(page);
        kids.push(Object::Reference(page_id));
    }

    let count = kids.len() as i64;
    doc.objects.insert(
        intermediate_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Parent" => root_id,
            "Count" => count,
            "Kids" => kids,
            "CropBox" => media_box(300.0, 400.0),
            "Rotate" => 0i64,
            "Resources" => resources(font_id),
        }),
    );
    doc.objects.insert(
        root_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Count" => count,
            "Kids" => vec![Object::Reference(intermediate_id)],
            "MediaBox" => media_box(300.0, 400.0),
        }),
    );
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => root_id,
    });
    doc.trailer.set("Root", catalog_id);
    save(doc)
}

/// Resolve `(width, height)` from the `/MediaBox` written directly on each page dictionary.
pub fn page_sizes(bytes: &[u8]) -> TestResult<Vec<(f32, f32)>> {
    let doc = Document::load_mem(bytes)?;
    let mut sizes = Vec::new();
    for (number, id) in doc.get_pages() {
        let dict = doc.get_dictionary(id)?;
        let items = match dict.get(b"MediaBox")? {
            Object::Array(items) => items,
            _ => return Err(format!("page {number}: /MediaBox is not an array").into()),
        };
        let values: Vec<f32> = items.iter().filter_map(number_value).collect();
        if values.len() != 4 {
            return Err(format!("page {number}: /MediaBox is not four numbers").into());
        }
        sizes.push(((values[2] - values[0]).abs(), (values[3] - values[1]).abs()));
    }
    Ok(sizes)
}

/// For every page: whether `/Resources`, `/MediaBox`, `/CropBox`, `/Rotate` are set directly
/// on the page dictionary.
pub fn explicit_inheritable_keys(bytes: &[u8]) -> TestResult<Vec<[bool; 4]>> {
    let doc = Document::load_mem(bytes)?;
    let mut result = Vec::new();
    for (_, id) in doc.get_pages() {
        let dict = doc.get_dictionary(id)?;
        result.push([
            dict.has(b"Resources"),
            dict.has(b"MediaBox"),
            dict.has(b"CropBox"),
            dict.has(b"Rotate"),
        ]);
    }
    Ok(result)
}

/// True when every page number in the page tree maps to a distinct page object.
pub fn distinct_page_objects(bytes: &[u8]) -> TestResult<bool> {
    let doc = Document::load_mem(bytes)?;
    let pages = doc.get_pages();
    let ids: HashSet<_> = pages.values().copied().collect();
    Ok(ids.len() == pages.len())
}

fn add_helvetica(doc: &mut Document) -> ObjectId {
    doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
    })
}

fn add_label_content(doc: &mut Document, page_number: usize, height: f32) -> TestResult<ObjectId> {
    let text = format!(
        "BT /F1 18 Tf 36 {:.1} Td (Page {page_number}) Tj ET",
        (height - 48.0).max(12.0)
    );
    Ok(doc.add_object(Stream::new(Dictionary::new(), text.into_bytes())))
}

fn media_box(width: f32, height: f32) -> Object {
    Object::Array(vec![
        Object::Integer(0),
        Object::Integer(0),
        Object::Real(f64::from(width)),
        Object::Real(f64::from(height)),
    ])
}

fn resources(font_id: ObjectId) -> Object {
    dictionary! {
        "Font" => dictionary! { "F1" => font_id },
    }
    .into()
}

fn number_value(value: &Object) -> Option<f32> {
    match value {
        Object::Integer(number) => Some(*number as f32),
        Object::Real(number) => Some(*number as f32),
        _ => None,
    }
}

fn save(mut doc: Document) -> TestResult<Vec<u8>> {
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes)?;
    Ok(bytes)
}
