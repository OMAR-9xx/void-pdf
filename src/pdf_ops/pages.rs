//! Page-level operations (extract, remove, reorder, duplicate, blank page) and the
//! shared document builder used by merge and split as well.

use std::collections::{BTreeMap, HashMap};

use lopdf::{Dictionary, Document, Object, ObjectId, Stream, dictionary};

use crate::error::AppError;

/// Page attributes that may be inherited from ancestor `/Pages` nodes (ISO 32000-1, 7.7.3.4).
const INHERITABLE_KEYS: [&[u8]; 4] = [b"Resources", b"MediaBox", b"CropBox", b"Rotate"];

const MAX_PAGE_TREE_DEPTH: usize = 64;

/// Number of pages in the PDF, in page-tree order.
pub fn page_count(bytes: &[u8]) -> Result<usize, AppError> {
    Ok(load(bytes)?.get_pages().len())
}

/// Create a new PDF containing the given 1-based pages, in the given order.
pub fn extract(bytes: &[u8], pages: &[usize]) -> Result<Vec<u8>, AppError> {
    let doc = load(bytes)?;
    let total = doc.get_pages().len();
    validate_pages(pages, total, "extract")?;
    if pages.is_empty() {
        return Err(AppError::InvalidRange(
            "select at least one page to extract".to_string(),
        ));
    }
    build(&doc, pages)
}

/// Remove the given 1-based pages; the remaining pages keep their relative order.
///
/// Removing every page is rejected because a PDF needs at least one page.
pub fn remove(bytes: &[u8], pages: &[usize]) -> Result<Vec<u8>, AppError> {
    let doc = load(bytes)?;
    let total = doc.get_pages().len();
    validate_pages(pages, total, "remove")?;
    if pages.is_empty() {
        return Ok(bytes.to_vec());
    }
    let mut removed = vec![false; total + 1];
    for &page in pages {
        removed[page] = true;
    }
    let keep: Vec<usize> = (1..=total).filter(|&page| !removed[page]).collect();
    if keep.is_empty() {
        return Err(AppError::InvalidInput(
            "cannot remove every page; a PDF needs at least one page".to_string(),
        ));
    }
    build(&doc, &keep)
}

/// Rearrange the document according to `order`, which must list every page exactly once.
pub fn reorder(bytes: &[u8], order: &[usize]) -> Result<Vec<u8>, AppError> {
    let doc = load(bytes)?;
    let total = doc.get_pages().len();
    validate_pages(order, total, "reorder")?;
    if order.len() != total {
        return Err(AppError::InvalidInput(format!(
            "reorder must list all {total} page(s) exactly once, got {}",
            order.len()
        )));
    }
    let mut seen = vec![false; total + 1];
    for &page in order {
        if std::mem::replace(&mut seen[page], true) {
            return Err(AppError::InvalidInput(format!(
                "reorder lists page {page} more than once"
            )));
        }
    }
    build(&doc, order)
}

/// Duplicate each selected 1-based page, inserting the copy right after its original.
pub fn duplicate(bytes: &[u8], pages: &[usize]) -> Result<Vec<u8>, AppError> {
    let doc = load(bytes)?;
    let total = doc.get_pages().len();
    validate_pages(pages, total, "duplicate")?;
    if pages.is_empty() {
        return Ok(bytes.to_vec());
    }
    let mut selected = vec![false; total + 1];
    for &page in pages {
        selected[page] = true;
    }
    let mut plan = Vec::with_capacity(total + pages.len());
    for (page, &is_selected) in selected.iter().enumerate().skip(1) {
        plan.push(page);
        if is_selected {
            plan.push(page);
        }
    }
    build(&doc, &plan)
}

/// Insert one blank page at the 0-based `insert_at` position (`0` puts it before page 1,
/// `page_count` appends it).
///
/// `size` is `(width, height)` in PDF points. When `None`, the blank page takes the visible
/// dimensions of the page before the insertion point (the first page when inserting at the
/// front), including the 90/270-degree rotation swap.
pub fn insert_blank_page(
    bytes: &[u8],
    insert_at: usize,
    size: Option<(f32, f32)>,
) -> Result<Vec<u8>, AppError> {
    let doc = load(bytes)?;
    let page_map = doc.get_pages();
    let total = page_map.len();
    if total == 0 {
        return Err(AppError::Pdf("document has no pages".to_string()));
    }
    if insert_at > total {
        return Err(AppError::InvalidInput(format!(
            "insert position {insert_at} is out of bounds for {total} page(s)"
        )));
    }
    let (width, height) = match size {
        Some(dimensions) => dimensions,
        None => {
            let anchor = if insert_at == 0 { 1 } else { insert_at };
            displayed_page_size(&doc, lookup_page(&page_map, anchor)?)?
        }
    };

    let mut builder = DocBuilder::new();
    for page in 1..=insert_at {
        builder.add_source_page(0, &doc, lookup_page(&page_map, page)?)?;
    }
    builder.add_blank_page(width, height)?;
    for page in (insert_at + 1)..=total {
        builder.add_source_page(0, &doc, lookup_page(&page_map, page)?)?;
    }
    builder.finish()
}

fn build(doc: &Document, pages: &[usize]) -> Result<Vec<u8>, AppError> {
    let page_map = doc.get_pages();
    let mut builder = DocBuilder::new();
    for &page in pages {
        builder.add_source_page(0, doc, lookup_page(&page_map, page)?)?;
    }
    builder.finish()
}

pub(crate) fn load(bytes: &[u8]) -> Result<Document, AppError> {
    Ok(Document::load_mem(bytes)?)
}

pub(crate) fn lookup_page(
    page_map: &BTreeMap<u32, ObjectId>,
    page: usize,
) -> Result<ObjectId, AppError> {
    page_map
        .get(&(page as u32))
        .copied()
        .ok_or_else(|| AppError::InvalidRange(format!("page {page} does not exist")))
}

pub(crate) fn validate_pages(
    pages: &[usize],
    total: usize,
    operation: &str,
) -> Result<(), AppError> {
    if total == 0 {
        return Err(AppError::Pdf("document has no pages".to_string()));
    }
    for &page in pages {
        if page == 0 {
            return Err(AppError::InvalidRange(format!(
                "{operation}: page numbers start at 1"
            )));
        }
        if page > total {
            return Err(AppError::InvalidRange(format!(
                "{operation}: page {page} is out of bounds (document has {total} page(s))"
            )));
        }
    }
    Ok(())
}

/// Builds a fresh PDF from source pages and blank pages.
///
/// Source pages are deep-copied together with their reachable object graph. Object ids are
/// freshly allocated in the destination document, so pages from different source files never
/// collide; objects shared by several pages of one source are copied only once.
pub(crate) struct DocBuilder {
    doc: Document,
    pages_id: ObjectId,
    kids: Vec<Object>,
    /// Per-source memo of already-copied objects (`source_index` -> source id -> new id).
    maps: HashMap<usize, HashMap<ObjectId, ObjectId>>,
    /// Source page id and its new id while that page is being copied, so back-references
    /// such as an annotation's `/P` resolve to the copy instead of duplicating the page.
    current_page: Option<(ObjectId, ObjectId)>,
}

impl DocBuilder {
    pub(crate) fn new() -> Self {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => Vec::<Object>::new(),
                "Count" => 0i64,
            }),
        );
        doc.trailer.set("Root", catalog_id);
        Self {
            doc,
            pages_id,
            kids: Vec::new(),
            maps: HashMap::new(),
            current_page: None,
        }
    }

    /// Copy one source page into the destination, resolving inherited attributes onto it.
    pub(crate) fn add_source_page(
        &mut self,
        source_index: usize,
        source: &Document,
        page_id: ObjectId,
    ) -> Result<(), AppError> {
        let page_dict = source.get_dictionary(page_id).map_err(|err| {
            AppError::Pdf(format!(
                "page object {page_id:?} is not a dictionary: {err}"
            ))
        })?;
        let inherited = inherited_attributes(source, page_dict)?;
        let new_page_id = self.doc.new_object_id();
        self.current_page = Some((page_id, new_page_id));

        let result = self.copy_page_dict(source, source_index, page_dict, &inherited);
        self.current_page = None;
        let copied = result?;

        self.doc
            .objects
            .insert(new_page_id, Object::Dictionary(copied));
        self.kids.push(Object::Reference(new_page_id));
        Ok(())
    }

    /// Append a blank page with the given size in points.
    pub(crate) fn add_blank_page(&mut self, width: f32, height: f32) -> Result<(), AppError> {
        if !(width.is_finite() && height.is_finite() && width > 0.0 && height > 0.0) {
            return Err(AppError::InvalidInput(format!(
                "blank page size must be positive, got {width}x{height}"
            )));
        }
        let page_id = self.doc.new_object_id();
        let media_box = Object::Array(vec![
            Object::Integer(0),
            Object::Integer(0),
            Object::Real(f64::from(width)),
            Object::Real(f64::from(height)),
        ]);
        self.doc.objects.insert(
            page_id,
            Object::Dictionary(dictionary! {
                "Type" => "Page",
                "Parent" => self.pages_id,
                "MediaBox" => media_box,
                "Resources" => Dictionary::new(),
            }),
        );
        self.kids.push(Object::Reference(page_id));
        Ok(())
    }

    /// Write the page tree and serialize the destination document to bytes.
    pub(crate) fn finish(self) -> Result<Vec<u8>, AppError> {
        let mut doc = self.doc;
        let count = self.kids.len() as i64;
        let pages = doc
            .get_dictionary_mut(self.pages_id)
            .map_err(|err| AppError::Pdf(format!("internal page tree error: {err}")))?;
        pages.set("Kids", self.kids);
        pages.set("Count", count);

        let mut bytes = Vec::new();
        doc.save_to(&mut bytes)?;
        Ok(bytes)
    }

    fn copy_page_dict(
        &mut self,
        source: &Document,
        source_index: usize,
        page_dict: &Dictionary,
        inherited: &[(&'static [u8], Object)],
    ) -> Result<Dictionary, AppError> {
        let mut copied = Dictionary::new();
        for (key, value) in page_dict.iter() {
            // The source parent chain is replaced by the destination page tree root.
            if key.as_slice() == b"Parent" {
                continue;
            }
            let value = self.copy_object(source, source_index, value)?;
            copied.set(key.clone(), value);
        }
        for (key, value) in inherited {
            let is_missing_or_null = match copied.get(key) {
                Ok(Object::Null) | Err(_) => true,
                Ok(_) => false,
            };
            if is_missing_or_null {
                let value = self.copy_object(source, source_index, value)?;
                copied.set(*key, value);
            }
        }
        copied.set("Type", "Page");
        copied.set("Parent", self.pages_id);
        Ok(copied)
    }

    fn copy_object(
        &mut self,
        source: &Document,
        source_index: usize,
        object: &Object,
    ) -> Result<Object, AppError> {
        match object {
            Object::Reference(id) => {
                if let Some((old_page, new_page)) = self.current_page
                    && *id == old_page
                {
                    return Ok(Object::Reference(new_page));
                }
                Ok(Object::Reference(self.import_object(
                    source,
                    source_index,
                    *id,
                )?))
            }
            Object::Array(items) => {
                let mut copied = Vec::with_capacity(items.len());
                for item in items {
                    copied.push(self.copy_object(source, source_index, item)?);
                }
                Ok(Object::Array(copied))
            }
            Object::Dictionary(dict) => Ok(Object::Dictionary(self.copy_dict(
                source,
                source_index,
                dict,
            )?)),
            Object::Stream(stream) => {
                let dict = self.copy_dict(source, source_index, &stream.dict)?;
                Ok(Object::Stream(Stream {
                    dict,
                    content: stream.content.clone(),
                    allows_compression: stream.allows_compression,
                    start_position: None,
                }))
            }
            other => Ok(other.clone()),
        }
    }

    fn copy_dict(
        &mut self,
        source: &Document,
        source_index: usize,
        dict: &Dictionary,
    ) -> Result<Dictionary, AppError> {
        let mut copied = Dictionary::new();
        for (key, value) in dict.iter() {
            let value = self.copy_object(source, source_index, value)?;
            copied.set(key.clone(), value);
        }
        Ok(copied)
    }

    fn import_object(
        &mut self,
        source: &Document,
        source_index: usize,
        id: ObjectId,
    ) -> Result<ObjectId, AppError> {
        if let Some(new_id) = self.maps.get(&source_index).and_then(|map| map.get(&id)) {
            return Ok(*new_id);
        }
        let object = source
            .objects
            .get(&id)
            .ok_or_else(|| AppError::Pdf(format!("source references missing object {id:?}")))?;
        // Register the id before copying children so reference cycles terminate.
        let new_id = self.doc.new_object_id();
        self.maps
            .entry(source_index)
            .or_default()
            .insert(id, new_id);
        let copied = self.copy_object(source, source_index, object)?;
        self.doc.objects.insert(new_id, copied);
        Ok(new_id)
    }
}

/// Collect the effective values of the inheritable page attributes, starting at the page
/// dictionary and walking `/Parent` until each attribute is found or the tree root is reached.
fn inherited_attributes(
    source: &Document,
    page_dict: &Dictionary,
) -> Result<Vec<(&'static [u8], Object)>, AppError> {
    let mut found: [Option<Object>; INHERITABLE_KEYS.len()] = Default::default();
    let mut current = Some(page_dict);
    let mut depth = 0;

    while let Some(dict) = current {
        for (slot, key) in INHERITABLE_KEYS.iter().enumerate() {
            if found[slot].is_none()
                && let Ok(value) = dict.get(key)
                && !matches!(value, Object::Null)
            {
                found[slot] = Some(value.clone());
            }
        }
        if found.iter().all(Option::is_some) {
            break;
        }
        depth += 1;
        if depth > MAX_PAGE_TREE_DEPTH {
            return Err(AppError::Pdf(
                "page tree is too deep or contains a /Parent cycle".to_string(),
            ));
        }
        current = match dict.get(b"Parent") {
            Ok(Object::Reference(parent_id)) => {
                Some(source.get_dictionary(*parent_id).map_err(|err| {
                    AppError::Pdf(format!(
                        "page tree /Parent {parent_id:?} is unreadable: {err}"
                    ))
                })?)
            }
            Ok(Object::Dictionary(parent)) => Some(parent),
            _ => None,
        };
    }

    Ok(INHERITABLE_KEYS
        .iter()
        .zip(found)
        .filter_map(|(key, value)| value.map(|value| (*key, value)))
        .collect())
}

/// Visible page size in points: MediaBox size, swapped for `/Rotate` 90 or 270.
fn displayed_page_size(doc: &Document, page_id: ObjectId) -> Result<(f32, f32), AppError> {
    let dict = doc
        .get_dictionary(page_id)
        .map_err(|err| AppError::Pdf(format!("page object {page_id:?} is unreadable: {err}")))?;
    let attributes = inherited_attributes(doc, dict)?;
    let missing = || AppError::Pdf(format!("page object {page_id:?} has no readable /MediaBox"));

    let media_box = attributes
        .iter()
        .find(|(key, _)| *key == b"MediaBox")
        .and_then(|(_, value)| number_array(doc, value))
        .ok_or_else(missing)?;
    if media_box.len() != 4 {
        return Err(missing());
    }
    let width = (media_box[2] - media_box[0]).abs();
    let height = (media_box[3] - media_box[1]).abs();

    let rotation = attributes
        .iter()
        .find(|(key, _)| *key == b"Rotate")
        .and_then(|(_, value)| integer_value(doc, value))
        .unwrap_or(0);
    if rotation.rem_euclid(180) != 0 {
        Ok((height, width))
    } else {
        Ok((width, height))
    }
}

fn number_array(doc: &Document, object: &Object) -> Option<Vec<f32>> {
    match resolve(doc, object)? {
        Object::Array(items) => items.iter().map(|item| number_value(doc, item)).collect(),
        _ => None,
    }
}

fn number_value(doc: &Document, object: &Object) -> Option<f32> {
    match resolve(doc, object)? {
        Object::Integer(value) => Some(*value as f32),
        Object::Real(value) => Some(*value as f32),
        _ => None,
    }
}

fn integer_value(doc: &Document, object: &Object) -> Option<i64> {
    match resolve(doc, object)? {
        Object::Integer(value) => Some(*value),
        Object::Real(value) => Some(*value as i64),
        _ => None,
    }
}

fn resolve<'a>(doc: &'a Document, object: &'a Object) -> Option<&'a Object> {
    match object {
        Object::Reference(id) => doc.objects.get(id),
        other => Some(other),
    }
}
