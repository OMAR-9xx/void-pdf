//! PDF rendering pipeline: pure coordinate math, bounded LRU PNG cache,
//! and the dedicated single-threaded PDFium worker holding multiple open documents.

pub mod cache;
pub mod coords;
pub mod worker;

pub use crate::text_edit::{
    AnnotationKind, OutlineItem, PageAnnotation, SearchMatch, TextStyleOverride,
};
pub use cache::{
    BitmapCache, CacheKey, PAGE_BUFFER, PAGE_CACHE_BYTES, PAGE_CACHE_ENTRIES, RenderedPng,
    THUMBNAIL_CACHE_BYTES, THUMBNAIL_CACHE_ENTRIES, buffered_page_range,
};
pub use coords::{PageGeometry, Point, Rotation, ScreenRect};
pub use worker::{
    AnnotationResult, DocId, DocumentMeta, EditResult, OcrApplyResult, OcrPageRaster, PageMeta,
    RenderWorker, RenderedImage,
};

/// Upper bound on a rendered bitmap width, keeping memory bounded at extreme zoom levels.
pub const MAX_RENDER_WIDTH_PX: u32 = 8192;

/// Minimum/maximum scale percentage accepted for rendering (10%..=800%, incl. HiDPI factor).
pub const MIN_SCALE_PERCENT: u32 = 10;
pub const MAX_SCALE_PERCENT: u32 = 2400;

/// Normalizes a requested scale percentage (e.g. `zoom * dpr * 100`) to 1% precision.
///
/// Exact 1% granularity prevents down-rounding that would force the WebView to
/// bilinearly stretch rendered pages across fractional pixels.
pub fn scale_bucket(scale_percent: u32) -> u32 {
    scale_percent.clamp(MIN_SCALE_PERCENT, MAX_SCALE_PERCENT)
}

/// Converts a page's displayed point width and scale percentage into a physical-pixel width.
pub fn target_width_from_scale_percent(display_width_pt: f32, scale_percent: u32) -> u32 {
    let scaled = display_width_pt * (scale_percent as f32 / 100.0);
    if !scaled.is_finite() || scaled <= 0.0 {
        return 1;
    }
    (scaled.round() as u32).clamp(1, MAX_RENDER_WIDTH_PX)
}

/// Converts a page's displayed point width and zoom into a physical-pixel render width.
pub fn target_width_px(display_width_pt: f32, zoom: f32, pixels_per_point: f32) -> u32 {
    let scaled = display_width_pt * zoom * pixels_per_point;
    if !scaled.is_finite() || scaled <= 0.0 {
        return 1;
    }
    (scaled.round() as u32).clamp(1, MAX_RENDER_WIDTH_PX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_width_scales_with_zoom_and_hidpi_and_clamps() {
        assert_eq!(target_width_px(612.0, 1.0, 1.0), 612);
        assert_eq!(target_width_px(612.0, 1.0, 2.0), 1224);
        assert_eq!(target_width_px(612.0, 1.5, 1.5), 1377);
        assert_eq!(target_width_px(0.0, 1.0, 2.0), 1);
        assert_eq!(target_width_px(-10.0, 1.0, 1.0), 1);
        assert_eq!(target_width_px(f32::NAN, 1.0, 1.0), 1);
        assert_eq!(target_width_px(100_000.0, 8.0, 3.0), MAX_RENDER_WIDTH_PX);
    }

    #[test]
    fn scale_bucket_clamps_without_down_rounding() {
        assert_eq!(scale_bucket(1), MIN_SCALE_PERCENT);
        assert_eq!(scale_bucket(101), 101);
        assert_eq!(scale_bucket(103), 103);
        assert_eq!(scale_bucket(200), 200);
        assert_eq!(scale_bucket(9999), MAX_SCALE_PERCENT);
    }
}
