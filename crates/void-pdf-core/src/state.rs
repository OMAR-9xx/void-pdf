//! Pure document tab state models shared by the domain and application layers.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::renderer::DocId;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ViewMode {
    #[default]
    Continuous,
    Single,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FitMode {
    Custom,
    #[default]
    FitWidth,
    FitPage,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentTabModel {
    pub doc_id: DocId,
    pub path: PathBuf,
    pub title: String,
    pub page_count: usize,
    pub current_page: usize,
    pub zoom: f32,
    pub fit_mode: FitMode,
    pub view_mode: ViewMode,
    pub scroll_offset: [f32; 2],
}

impl DocumentTabModel {
    pub fn new(doc_id: DocId, path: PathBuf, page_count: usize) -> Self {
        let title = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.display().to_string());
        Self {
            doc_id,
            path,
            title,
            page_count,
            current_page: 0,
            zoom: 1.0,
            fit_mode: FitMode::FitWidth,
            view_mode: ViewMode::Continuous,
            scroll_offset: [0.0, 0.0],
        }
    }
}

/// Manages open document tabs with path deduplication and neighbor focus on close.
#[derive(Clone, Debug, Default)]
pub struct TabManager {
    tabs: Vec<DocumentTabModel>,
    active: Option<usize>,
}

impl TabManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn tabs(&self) -> &[DocumentTabModel] {
        &self.tabs
    }

    pub fn active_index(&self) -> Option<usize> {
        self.active
    }

    pub fn active_tab(&self) -> Option<&DocumentTabModel> {
        self.active.and_then(|idx| self.tabs.get(idx))
    }

    pub fn active_tab_mut(&mut self) -> Option<&mut DocumentTabModel> {
        self.active.and_then(|idx| self.tabs.get_mut(idx))
    }

    pub fn find_by_path(&self, path: &Path) -> Option<usize> {
        let needle = normalize_key(path);
        self.tabs
            .iter()
            .position(|tab| normalize_key(&tab.path) == needle)
    }

    /// Inserts `tab` and activates it, or activates the existing tab if `path` is already open.
    /// Returns `(active_index, was_existing)`.
    pub fn open(&mut self, tab: DocumentTabModel) -> (usize, bool) {
        if let Some(existing) = self.find_by_path(&tab.path) {
            self.active = Some(existing);
            return (existing, true);
        }
        self.tabs.push(tab);
        let idx = self.tabs.len() - 1;
        self.active = Some(idx);
        (idx, false)
    }

    pub fn select(&mut self, index: usize) -> bool {
        if index >= self.tabs.len() {
            return false;
        }
        self.active = Some(index);
        true
    }

    pub fn cycle(&mut self, delta: isize) -> Option<usize> {
        let len = self.tabs.len();
        if len == 0 {
            return None;
        }
        let current = self.active.unwrap_or(0) as isize;
        let next = (current + delta).rem_euclid(len as isize) as usize;
        self.active = Some(next);
        Some(next)
    }

    /// Closes the tab at `index`, returning the removed tab and shifting focus cleanly.
    pub fn close(&mut self, index: usize) -> Option<DocumentTabModel> {
        if index >= self.tabs.len() {
            return None;
        }
        let removed = self.tabs.remove(index);
        self.active = if self.tabs.is_empty() {
            None
        } else {
            match self.active {
                Some(active) if active == index => Some(index.min(self.tabs.len() - 1)),
                Some(active) if active > index => Some(active - 1),
                other => other,
            }
        };
        Some(removed)
    }
}

fn normalize_key(path: &Path) -> String {
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = canonical.to_string_lossy().into_owned();
    if cfg!(windows) {
        text.to_ascii_lowercase()
    } else {
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tab_manager_deduplicates_preserves_state_and_closes_cleanly() {
        let mut mgr = TabManager::new();
        assert_eq!(mgr.active_index(), None);

        let (i1, existing) = mgr.open(DocumentTabModel::new(1, PathBuf::from("a.pdf"), 5));
        assert_eq!((i1, existing), (0, false));
        if let Some(tab) = mgr.active_tab_mut() {
            tab.current_page = 3;
            tab.zoom = 1.75;
            tab.scroll_offset = [40.0, 620.0];
        }

        let (i2, existing) = mgr.open(DocumentTabModel::new(2, PathBuf::from("b.pdf"), 9));
        assert_eq!((i2, existing), (1, false));
        assert_eq!(mgr.active_index(), Some(1));

        // Duplicate path focuses existing tab without adding another.
        let (dup, existing) = mgr.open(DocumentTabModel::new(3, PathBuf::from("a.pdf"), 5));
        assert_eq!((dup, existing), (0, true));
        assert_eq!(mgr.tabs().len(), 2);
        let tab = mgr.active_tab();
        assert_eq!(tab.map(|t| t.current_page), Some(3));
        assert_eq!(tab.map(|t| t.zoom), Some(1.75));
        assert_eq!(tab.map(|t| t.scroll_offset), Some([40.0, 620.0]));

        // Cycle wraps forward and backward.
        assert_eq!(mgr.cycle(1), Some(1));
        assert_eq!(mgr.cycle(1), Some(0));
        assert_eq!(mgr.cycle(-1), Some(1));

        // Close active tab focuses neighbor; close last returns to empty.
        assert_eq!(mgr.close(1).map(|t| t.doc_id), Some(2));
        assert_eq!(mgr.active_index(), Some(0));
        assert_eq!(mgr.close(0).map(|t| t.doc_id), Some(1));
        assert!(mgr.tabs().is_empty());
        assert_eq!(mgr.active_index(), None);
    }
}
