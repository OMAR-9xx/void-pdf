//! Bounded LRU cache for rendered PNG page bitmaps keyed by `(doc_id, page_index, scale_bucket)`.

use std::num::NonZeroUsize;
use std::ops::Range;
use std::sync::Arc;

use lru::LruCache;

use super::worker::DocId;

/// Pages rendered ahead/behind the visible range in both the main view and sidebar.
pub const PAGE_BUFFER: usize = 2;

/// Full-page PNG cache limits (separate from thumbnails).
pub const PAGE_CACHE_ENTRIES: usize = 64;
pub const PAGE_CACHE_BYTES: usize = 128 * 1024 * 1024;

/// Thumbnail PNG cache limits.
pub const THUMBNAIL_CACHE_ENTRIES: usize = 256;
pub const THUMBNAIL_CACHE_BYTES: usize = 32 * 1024 * 1024;

/// Identity of a rendered page bitmap in the LRU cache (exact physical pixel width).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct CacheKey {
    pub doc_id: DocId,
    pub page_index: usize,
    pub width_px: u32,
}

/// Encoded PNG bytes shared cheaply across protocol responses via `Arc`.
#[derive(Clone, Debug)]
pub struct RenderedPng {
    pub width: u32,
    pub height: u32,
    pub png_bytes: Arc<[u8]>,
}

/// Bounded LRU cache storing encoded PNGs with both entry-count and byte budgets.
pub struct BitmapCache {
    entries: LruCache<CacheKey, RenderedPng>,
    max_entries: usize,
    max_bytes: usize,
    total_bytes: usize,
}

impl BitmapCache {
    pub fn new(max_entries: usize, max_bytes: usize) -> Self {
        let max_entries = max_entries.max(1);
        let capacity = NonZeroUsize::new(max_entries).unwrap_or(NonZeroUsize::MIN);
        Self {
            entries: LruCache::new(capacity),
            max_entries,
            max_bytes: max_bytes.max(1),
            total_bytes: 0,
        }
    }

    pub fn get(&mut self, key: &CacheKey) -> Option<RenderedPng> {
        self.entries.get(key).cloned()
    }

    pub fn peek(&self, key: &CacheKey) -> Option<&RenderedPng> {
        self.entries.peek(key)
    }

    pub fn insert(&mut self, key: CacheKey, value: RenderedPng) {
        let byte_len = value.png_bytes.len();
        if let Some(old) = self.entries.pop(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.png_bytes.len());
        }
        while self.entries.len() >= self.max_entries {
            let Some((_, old)) = self.entries.pop_lru() else {
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(old.png_bytes.len());
        }
        self.entries.put(key, value);
        self.total_bytes = self.total_bytes.saturating_add(byte_len);

        // Keep at least the newest entry even if it alone exceeds the budget.
        while self.total_bytes > self.max_bytes && self.entries.len() > 1 {
            let Some((_, old)) = self.entries.pop_lru() else {
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(old.png_bytes.len());
        }
    }

    /// Evicts every cached entry belonging to `doc_id` (used when closing a tab).
    pub fn remove_doc(&mut self, doc_id: DocId) {
        let keys: Vec<CacheKey> = self
            .entries
            .iter()
            .filter_map(|(&key, _)| (key.doc_id == doc_id).then_some(key))
            .collect();
        for key in keys {
            if let Some(old) = self.entries.pop(&key) {
                self.total_bytes = self.total_bytes.saturating_sub(old.png_bytes.len());
            }
        }
    }

    /// Evicts every cached entry for one page of `doc_id` (used after live text edits).
    pub fn remove_page(&mut self, doc_id: DocId, page_index: usize) {
        let keys: Vec<CacheKey> = self
            .entries
            .iter()
            .filter_map(|(&key, _)| {
                (key.doc_id == doc_id && key.page_index == page_index).then_some(key)
            })
            .collect();
        for key in keys {
            if let Some(old) = self.entries.pop(&key) {
                self.total_bytes = self.total_bytes.saturating_sub(old.png_bytes.len());
            }
        }
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.total_bytes = 0;
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }
}

/// Expands a visible page range by `buffer` pages on each side and clamps it to the document.
pub fn buffered_page_range(
    first_visible: usize,
    last_visible_exclusive: usize,
    total_pages: usize,
    buffer: usize,
) -> Range<usize> {
    if total_pages == 0 {
        return 0..0;
    }
    let first = first_visible.min(total_pages);
    let last = last_visible_exclusive.min(total_pages);
    if first >= last {
        return first..first;
    }
    let start = first.saturating_sub(buffer);
    let end = last.saturating_add(buffer).min(total_pages);
    start..end
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(doc_id: DocId, page_index: usize, width_px: u32) -> CacheKey {
        CacheKey {
            doc_id,
            page_index,
            width_px,
        }
    }

    fn png(len: usize) -> RenderedPng {
        RenderedPng {
            width: 4,
            height: 4,
            png_bytes: vec![1u8; len].into(),
        }
    }

    #[test]
    fn buffered_range_expands_and_clamps() {
        assert_eq!(buffered_page_range(4, 6, 10, 2), 2..8);
        assert_eq!(buffered_page_range(0, 1, 10, 2), 0..3);
        assert_eq!(buffered_page_range(9, 10, 10, 2), 7..10);
        assert_eq!(buffered_page_range(0, 10, 10, 2), 0..10);
        assert_eq!(buffered_page_range(0, 0, 10, 2), 0..0);
        assert_eq!(buffered_page_range(0, 5, 0, 2), 0..0);
    }

    #[test]
    fn cache_evicts_lru_by_entry_count() {
        let mut cache = BitmapCache::new(2, 1024);
        cache.insert(key(1, 0, 100), png(10));
        cache.insert(key(1, 1, 100), png(10));
        cache.insert(key(1, 2, 100), png(10));
        assert_eq!(cache.len(), 2);
        assert!(cache.peek(&key(1, 0, 100)).is_none());
        assert!(cache.get(&key(1, 1, 100)).is_some());
        cache.insert(key(1, 3, 100), png(10));
        assert!(cache.peek(&key(1, 1, 100)).is_some());
        assert!(cache.peek(&key(1, 2, 100)).is_none());
        assert!(cache.peek(&key(1, 3, 100)).is_some());
    }

    #[test]
    fn cache_respects_byte_budget_and_keeps_latest() {
        let mut cache = BitmapCache::new(8, 100);
        cache.insert(key(1, 0, 100), png(64));
        cache.insert(key(1, 1, 100), png(64));
        assert_eq!(cache.len(), 1);
        assert_eq!(cache.total_bytes(), 64);
        assert!(cache.peek(&key(1, 0, 100)).is_none());

        cache.insert(key(1, 2, 100), png(256));
        assert_eq!(cache.len(), 1);
        assert_eq!(cache.total_bytes(), 256);
        assert!(cache.peek(&key(1, 2, 100)).is_some());
    }

    #[test]
    fn remove_doc_evicts_only_matching_document() {
        let mut cache = BitmapCache::new(8, 1024);
        cache.insert(key(1, 0, 100), png(32));
        cache.insert(key(1, 1, 100), png(32));
        cache.insert(key(2, 0, 100), png(48));
        assert_eq!(cache.total_bytes(), 112);

        cache.remove_doc(1);
        assert_eq!(cache.len(), 1);
        assert_eq!(cache.total_bytes(), 48);
        assert!(cache.peek(&key(1, 0, 100)).is_none());
        assert!(cache.peek(&key(2, 0, 100)).is_some());
    }
}
