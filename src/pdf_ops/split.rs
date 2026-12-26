//! Split one PDF into several new documents.

use super::pages::{DocBuilder, load, lookup_page, validate_pages};
use crate::error::AppError;

/// How [`split`] groups pages into output documents.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SplitMode {
    /// One output per group, e.g. `[[1, 2, 3], [4, 5, 6, 7, 8]]` from
    /// [`parse_range_groups`](super::parse_range_groups)`("1-3, 4-8", 8)`.
    Ranges(Vec<Vec<usize>>),
    /// Consecutive chunks of this many pages; the last chunk may be shorter.
    EveryN(usize),
    /// One output document per page.
    Burst,
}

/// Split into in-memory PDF parts, one per group in page order. The caller names and writes them.
pub fn split(bytes: &[u8], mode: &SplitMode) -> Result<Vec<Vec<u8>>, AppError> {
    let doc = load(bytes)?;
    let page_map = doc.get_pages();
    let total = page_map.len();
    if total == 0 {
        return Err(AppError::Pdf("document has no pages".to_string()));
    }

    let groups: Vec<Vec<usize>> = match mode {
        SplitMode::Ranges(groups) => {
            if groups.is_empty() {
                return Err(AppError::InvalidRange(
                    "split: no page ranges given".to_string(),
                ));
            }
            for group in groups {
                if group.is_empty() {
                    return Err(AppError::InvalidRange(
                        "split: every range must contain at least one page".to_string(),
                    ));
                }
                validate_pages(group, total, "split")?;
            }
            groups.clone()
        }
        SplitMode::EveryN(per_part) => {
            if *per_part == 0 {
                return Err(AppError::InvalidInput(
                    "split: pages per part must be at least 1".to_string(),
                ));
            }
            (1..=total)
                .collect::<Vec<_>>()
                .chunks(*per_part)
                .map(|chunk| chunk.to_vec())
                .collect()
        }
        SplitMode::Burst => (1..=total).map(|page| vec![page]).collect(),
    };

    let mut parts = Vec::with_capacity(groups.len());
    for group in &groups {
        let mut builder = DocBuilder::new();
        for &page in group {
            builder.add_source_page(0, &doc, lookup_page(&page_map, page)?)?;
        }
        parts.push(builder.finish()?);
    }
    Ok(parts)
}
