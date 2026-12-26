//! Merge several PDFs into one new document.

use lopdf::Document;

use super::pages::{DocBuilder, lookup_page, validate_pages};
use crate::error::AppError;

/// One input file of [`merge`].
#[derive(Debug, Clone, Copy)]
pub struct MergeSource<'a> {
    /// PDF bytes of the source file.
    pub bytes: &'a [u8],
    /// 1-based pages to take from this file, in the order given; `None` takes every page.
    pub pages: Option<&'a [usize]>,
}

/// Merge two or more PDFs into a new PDF. The sources are only read, never modified.
///
/// Sources appear in the output in slice order; pages within each source follow `pages`
/// (or the document order when `pages` is `None`).
pub fn merge(sources: &[MergeSource<'_>]) -> Result<Vec<u8>, AppError> {
    if sources.len() < 2 {
        return Err(AppError::InvalidInput(
            "merge needs at least two PDF files".to_string(),
        ));
    }

    let mut builder = DocBuilder::new();
    for (index, source) in sources.iter().enumerate() {
        let file_number = index + 1;
        let doc = Document::load_mem(source.bytes)
            .map_err(|err| AppError::Pdf(format!("file {file_number}: {err}")))?;
        let page_map = doc.get_pages();
        let total = page_map.len();

        let pages: Vec<usize> = match source.pages {
            Some(pages) => {
                validate_pages(pages, total, "merge")?;
                if pages.is_empty() {
                    return Err(AppError::InvalidRange(format!(
                        "merge: file {file_number} has no pages selected"
                    )));
                }
                pages.to_vec()
            }
            None => {
                if total == 0 {
                    return Err(AppError::Pdf(format!("file {file_number} has no pages")));
                }
                (1..=total).collect()
            }
        };

        for page in pages {
            let page_id = lookup_page(&page_map, page)?;
            builder.add_source_page(index, &doc, page_id)?;
        }
    }
    builder.finish()
}
