//! Bounded per-document undo/redo history and dirty-state tracking.

use std::collections::VecDeque;

use super::mutate::PageStreamPatch;

/// Default maximum number of undo steps retained per open document.
pub const DEFAULT_MAX_HISTORY: usize = 50;

#[derive(Clone, Debug)]
struct HistoryEntry {
    before_state_id: u64,
    after_state_id: u64,
    patch: PageStreamPatch,
}

/// Tracks reversible page-stream patches and whether the current state matches the last save.
///
/// Each distinct document state receives a unique monotonic `state_id`, so undoing back to a
/// saved state clears `is_dirty()` while branching onto a new edit never falsely reads clean.
#[derive(Clone, Debug)]
pub struct EditHistory {
    undo_stack: VecDeque<HistoryEntry>,
    redo_stack: Vec<HistoryEntry>,
    max_entries: usize,
    next_state_id: u64,
    current_state_id: u64,
    saved_state_id: u64,
}

impl Default for EditHistory {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_HISTORY)
    }
}

impl EditHistory {
    pub fn new(max_entries: usize) -> Self {
        Self {
            undo_stack: VecDeque::new(),
            redo_stack: Vec::new(),
            max_entries: max_entries.max(1),
            next_state_id: 1,
            current_state_id: 0,
            saved_state_id: 0,
        }
    }

    /// Records a newly applied patch and clears the redo stack.
    pub fn push(&mut self, patch: PageStreamPatch) {
        let before_state_id = self.current_state_id;
        let after_state_id = self.next_state_id;
        self.next_state_id = self.next_state_id.saturating_add(1);
        self.current_state_id = after_state_id;
        self.redo_stack.clear();

        if self.undo_stack.len() >= self.max_entries {
            self.undo_stack.pop_front();
        }
        self.undo_stack.push_back(HistoryEntry {
            before_state_id,
            after_state_id,
            patch,
        });
    }

    /// Pops the most recent patch for undo and returns a clone of it.
    pub fn pop_undo(&mut self) -> Option<PageStreamPatch> {
        let entry = self.undo_stack.pop_back()?;
        self.current_state_id = entry.before_state_id;
        let patch = entry.patch.clone();
        self.redo_stack.push(entry);
        Some(patch)
    }

    /// Pops the most recently undone patch for redo and returns a clone of it.
    pub fn pop_redo(&mut self) -> Option<PageStreamPatch> {
        let entry = self.redo_stack.pop()?;
        self.current_state_id = entry.after_state_id;
        let patch = entry.patch.clone();
        self.undo_stack.push_back(entry);
        Some(patch)
    }

    pub fn can_undo(&self) -> bool {
        !self.undo_stack.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo_stack.is_empty()
    }

    pub fn is_dirty(&self) -> bool {
        self.current_state_id != self.saved_state_id
    }

    pub fn mark_saved(&mut self) {
        self.saved_state_id = self.current_state_id;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patch(tag: u8) -> PageStreamPatch {
        PageStreamPatch {
            page_index: 0,
            stream_obj_id: None,
            before_content: vec![tag],
            after_content: vec![tag.wrapping_add(1)],
        }
    }

    #[test]
    fn undo_redo_dirty_tracking_and_branching() {
        let mut h = EditHistory::new(3);
        assert!(!h.is_dirty());
        assert!(!h.can_undo());
        assert!(!h.can_redo());

        h.push(patch(1));
        assert!(h.is_dirty());
        assert!(h.can_undo());
        assert!(!h.can_redo());

        h.push(patch(2));
        h.mark_saved();
        assert!(!h.is_dirty());

        // Undoing from saved state marks dirty; redoing back clears dirty.
        let undone = h.pop_undo();
        assert_eq!(
            undone.as_ref().map(|p| p.before_content.as_slice()),
            Some(&[2][..])
        );
        assert!(h.is_dirty());
        assert!(h.can_redo());

        let redone = h.pop_redo();
        assert_eq!(
            redone.as_ref().map(|p| p.after_content.as_slice()),
            Some(&[3][..])
        );
        assert!(!h.is_dirty());

        // Branching after undo invalidates redo and does not falsely match saved_state_id.
        h.pop_undo();
        assert!(h.is_dirty());
        h.push(patch(9));
        assert!(!h.can_redo());
        assert!(h.is_dirty());

        // Undo past the branch still stays dirty because the saved branch was discarded.
        h.pop_undo();
        assert!(h.is_dirty());
    }

    #[test]
    fn history_respects_max_capacity_and_clears_dirty_on_full_undo() {
        let mut h = EditHistory::new(2);
        h.push(patch(1));
        h.push(patch(2));
        h.push(patch(3));
        assert_eq!(h.undo_stack.len(), 2);
        assert_eq!(h.pop_undo().map(|p| p.before_content), Some(vec![3]));
        assert_eq!(h.pop_undo().map(|p| p.before_content), Some(vec![2]));
        assert!(h.pop_undo().is_none());

        // Fresh history undone all the way back to initial state is clean.
        let mut fresh = EditHistory::default();
        fresh.push(patch(10));
        fresh.push(patch(11));
        fresh.pop_undo();
        fresh.pop_undo();
        assert!(!fresh.is_dirty());
    }
}
