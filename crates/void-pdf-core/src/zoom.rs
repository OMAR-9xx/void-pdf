//! Pure page layout and deterministic zoom-anchor scroll math.
//!
//! Used directly by Rust tests and mirrored by the frontend (`src/state/zoom.ts`).

use std::ops::Range;

use crate::renderer::PageGeometry;

/// Space around pages in the main view, in logical points.
pub const VIEW_MARGIN: f32 = 24.0;
/// Vertical space between consecutive pages in continuous mode.
pub const PAGE_GAP: f32 = 12.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PageSlot {
    pub page_index: usize,
    pub top: f32,
    pub x: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PageLayout {
    pub slots: Vec<PageSlot>,
    pub content_width: f32,
    pub content_height: f32,
}

impl PageLayout {
    /// Stacks pages top-to-bottom centered horizontally inside `viewport_width`.
    /// If any page is wider than the viewport, content grows for horizontal scrolling.
    pub fn continuous(pages: &[PageGeometry], zoom: f32, viewport_width: f32) -> Self {
        let max_width = pages
            .iter()
            .map(|geometry| geometry.display_width() * zoom)
            .fold(0.0_f32, f32::max);
        let content_width = viewport_width.max(max_width + 2.0 * VIEW_MARGIN);

        let mut slots = Vec::with_capacity(pages.len());
        let mut y = VIEW_MARGIN;
        for (page_index, geometry) in pages.iter().enumerate() {
            let width = geometry.display_width() * zoom;
            let height = geometry.display_height() * zoom;
            slots.push(PageSlot {
                page_index,
                top: y,
                x: ((content_width - width) * 0.5).max(0.0),
                width,
                height,
            });
            y += height + PAGE_GAP;
        }

        let content_height = if slots.is_empty() {
            2.0 * VIEW_MARGIN
        } else {
            y - PAGE_GAP + VIEW_MARGIN
        };

        Self {
            slots,
            content_width,
            content_height,
        }
    }

    pub fn visible_range(&self, viewport_min_y: f32, viewport_max_y: f32) -> Range<usize> {
        let len = self.slots.len();
        if len == 0 {
            return 0..0;
        }
        let first = self
            .slots
            .partition_point(|slot| slot.top + slot.height <= viewport_min_y)
            .min(len - 1);
        let mut last = self.slots.partition_point(|slot| slot.top < viewport_max_y);
        if last <= first {
            last = (first + 1).min(len);
        }
        first..last
    }

    pub fn most_visible_page(&self, viewport_min_y: f32, viewport_max_y: f32) -> Option<usize> {
        if self.slots.is_empty() {
            return None;
        }
        let visible = self.visible_range(viewport_min_y, viewport_max_y);
        let mut best_index = visible.start.min(self.slots.len() - 1);
        let mut best_overlap = f32::NEG_INFINITY;
        for index in visible {
            let slot = self.slots[index];
            let overlap =
                (slot.top + slot.height).min(viewport_max_y) - slot.top.max(viewport_min_y);
            if overlap > best_overlap {
                best_overlap = overlap;
                best_index = index;
            }
        }
        Some(best_index)
    }

    pub fn scroll_offset_for_page(&self, page_index: usize) -> f32 {
        self.slots
            .get(page_index)
            .map(|slot| (slot.top - VIEW_MARGIN).max(0.0))
            .unwrap_or(0.0)
    }
}

/// Uniform scale factor that fits `width` x `height` inside `max_width` x `max_height`.
pub fn fit_scale(width: f32, height: f32, max_width: f32, max_height: f32) -> f32 {
    if width <= 0.0 || height <= 0.0 || max_width <= 0.0 || max_height <= 0.0 {
        return 1.0;
    }
    (max_width / width).min(max_height / height).max(0.0001)
}

/// Computes the new single-axis scroll offset so the point under `anchor` stays fixed
/// when an item scales from `old_item_size` to `new_item_size`.
pub fn anchored_axis_scroll(
    old_scroll: f32,
    old_item_size: f32,
    new_item_size: f32,
    viewport_size: f32,
    anchor: f32,
    margin: f32,
) -> f32 {
    if old_item_size <= 0.0
        || new_item_size <= 0.0
        || viewport_size <= 0.0
        || !old_scroll.is_finite()
        || !old_item_size.is_finite()
        || !new_item_size.is_finite()
        || !viewport_size.is_finite()
        || !anchor.is_finite()
    {
        return 0.0;
    }
    let new_content = viewport_size.max(new_item_size + 2.0 * margin);
    let max_scroll = (new_content - viewport_size).max(0.0);
    if max_scroll <= 0.0 {
        return 0.0;
    }
    let old_content = viewport_size.max(old_item_size + 2.0 * margin);
    let old_item_start = (old_content - old_item_size) * 0.5;
    let new_item_start = (new_content - new_item_size) * 0.5;
    let rel = (old_scroll + anchor - old_item_start) / old_item_size;
    let new_anchor_in_content = new_item_start + rel * new_item_size;
    (new_anchor_in_content - anchor).clamp(0.0, max_scroll)
}

/// Computes `[scroll_x, scroll_y]` when zooming continuous mode around `anchor`.
pub fn anchored_continuous_scroll(
    pages: &[PageGeometry],
    old_zoom: f32,
    new_zoom: f32,
    old_scroll: [f32; 2],
    viewport_size: [f32; 2],
    anchor: [f32; 2],
) -> [f32; 2] {
    if pages.is_empty()
        || old_zoom <= 0.0
        || new_zoom <= 0.0
        || !old_zoom.is_finite()
        || !new_zoom.is_finite()
    {
        return [0.0, 0.0];
    }
    let max_width_pt = pages
        .iter()
        .map(PageGeometry::display_width)
        .fold(0.0_f32, f32::max);
    let new_x = anchored_axis_scroll(
        old_scroll[0],
        max_width_pt * old_zoom,
        max_width_pt * new_zoom,
        viewport_size[0],
        anchor[0],
        VIEW_MARGIN,
    );

    let old_layout = PageLayout::continuous(pages, old_zoom, viewport_size[0]);
    let new_layout = PageLayout::continuous(pages, new_zoom, viewport_size[0]);
    let max_scroll_y = (new_layout.content_height - viewport_size[1]).max(0.0);
    if max_scroll_y <= 0.0 {
        return [new_x, 0.0];
    }
    let anchor_y_in_old = old_scroll[1] + anchor[1];
    let anchor_y_in_new = map_continuous_y(&old_layout, &new_layout, anchor_y_in_old);
    let new_y = (anchor_y_in_new - anchor[1]).clamp(0.0, max_scroll_y);
    [new_x, new_y]
}

fn map_continuous_y(old_layout: &PageLayout, new_layout: &PageLayout, old_y: f32) -> f32 {
    if old_layout.slots.is_empty() {
        return old_y;
    }
    let first_old = old_layout.slots[0];
    if old_y < first_old.top {
        return old_y;
    }
    for (idx, old_slot) in old_layout.slots.iter().enumerate() {
        let new_slot = new_layout.slots[idx];
        let old_bottom = old_slot.top + old_slot.height;
        if old_y <= old_bottom {
            let v = if old_slot.height > 0.0 {
                (old_y - old_slot.top) / old_slot.height
            } else {
                0.0
            };
            return new_slot.top + v * new_slot.height;
        }
        if let Some(next_old) = old_layout.slots.get(idx + 1)
            && old_y < next_old.top
        {
            return new_slot.top + new_slot.height + (old_y - old_bottom);
        }
    }
    let last_old = old_layout.slots[old_layout.slots.len() - 1];
    let last_new = new_layout.slots[new_layout.slots.len() - 1];
    last_new.top + last_new.height + (old_y - (last_old.top + last_old.height))
}

/// Computes `[scroll_x, scroll_y]` when zooming single-page mode around `anchor`.
pub fn anchored_single_scroll(
    geometry: PageGeometry,
    old_zoom: f32,
    new_zoom: f32,
    old_scroll: [f32; 2],
    viewport_size: [f32; 2],
    anchor: [f32; 2],
) -> [f32; 2] {
    let new_x = anchored_axis_scroll(
        old_scroll[0],
        geometry.display_width() * old_zoom,
        geometry.display_width() * new_zoom,
        viewport_size[0],
        anchor[0],
        VIEW_MARGIN,
    );
    let new_y = anchored_axis_scroll(
        old_scroll[1],
        geometry.display_height() * old_zoom,
        geometry.display_height() * new_zoom,
        viewport_size[1],
        anchor[1],
        VIEW_MARGIN,
    );
    [new_x, new_y]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::renderer::Rotation;

    type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

    fn geo(width: f32, height: f32) -> TestResult<PageGeometry> {
        PageGeometry::new(0.0, 0.0, width, height, Rotation::None)
            .ok_or_else(|| "valid geometry rejected".into())
    }

    #[test]
    fn continuous_layout_stacks_and_centers_pages() -> TestResult {
        let pages = [geo(200.0, 300.0)?, geo(300.0, 200.0)?, geo(100.0, 100.0)?];
        let layout = PageLayout::continuous(&pages, 1.0, 400.0);
        assert_eq!(layout.slots.len(), 3);
        assert_eq!(layout.content_width, 400.0);
        assert_eq!(layout.slots[0].top, VIEW_MARGIN);
        assert_eq!(layout.slots[0].x, 100.0);
        assert_eq!(layout.slots[1].top, 336.0);
        assert_eq!(layout.slots[1].x, 50.0);
        assert_eq!(layout.slots[2].top, 548.0);
        assert_eq!(layout.content_height, 672.0);
        assert_eq!(layout.scroll_offset_for_page(1), 312.0);
        Ok(())
    }

    #[test]
    fn zoom_anchor_centered_to_overflowing_stays_centered() {
        let scroll = anchored_axis_scroll(0.0, 600.0, 1200.0, 800.0, 400.0, VIEW_MARGIN);
        assert!((scroll - 224.0).abs() < 1e-4, "got {scroll}");
    }

    #[test]
    fn zoom_anchor_overflowing_to_overflowing_preserves_focal_point() {
        let scroll = anchored_axis_scroll(300.0, 1200.0, 1800.0, 800.0, 200.0, VIEW_MARGIN);
        assert!((scroll - 538.0).abs() < 1e-4, "got {scroll}");
        let back = anchored_axis_scroll(scroll, 1800.0, 1200.0, 800.0, 200.0, VIEW_MARGIN);
        assert!((back - 300.0).abs() < 1e-4, "got {back}");
    }

    #[test]
    fn zoom_anchor_overflowing_to_centered_resets_to_zero() {
        assert_eq!(
            anchored_axis_scroll(300.0, 1200.0, 600.0, 800.0, 400.0, VIEW_MARGIN),
            0.0
        );
    }

    #[test]
    fn zoom_anchor_preserves_vertical_focal_point() -> TestResult {
        let pages = [geo(600.0, 800.0)?, geo(600.0, 800.0)?, geo(600.0, 800.0)?];
        let viewport = [800.0, 600.0];
        let anchor = [400.0, 250.0];
        let old_layout = PageLayout::continuous(&pages, 1.0, viewport[0]);
        let target_in_page = 0.35;
        let old_scroll = [
            0.0,
            old_layout.slots[1].top + target_in_page * old_layout.slots[1].height - anchor[1],
        ];
        let zoomed = anchored_continuous_scroll(&pages, 1.0, 1.5, old_scroll, viewport, anchor);
        let new_layout = PageLayout::continuous(&pages, 1.5, viewport[0]);
        let new_rel =
            (zoomed[1] + anchor[1] - new_layout.slots[1].top) / new_layout.slots[1].height;
        assert!((new_rel - target_in_page).abs() < 1e-4);

        let restored = anchored_continuous_scroll(&pages, 1.5, 1.0, zoomed, viewport, anchor);
        assert!((restored[1] - old_scroll[1]).abs() < 1e-3);

        let single_in = anchored_single_scroll(pages[0], 1.0, 1.5, [0.0, 200.0], viewport, anchor);
        let single_out = anchored_single_scroll(pages[0], 1.5, 1.0, single_in, viewport, anchor);
        assert!((single_out[1] - 200.0).abs() < 1e-3);
        Ok(())
    }
}
