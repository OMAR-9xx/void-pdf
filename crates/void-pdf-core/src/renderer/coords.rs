//! Coordinate mapping between PDF points, displayed (rotated) page coordinates,
//! and screen coordinates.
//!
//! PDF user space has its origin at the bottom-left measured in points (72 DPI).
//! Screen space uses logical CSS points with a top-left origin; physical pixels
//! are logical points multiplied by `pixels_per_point` on HiDPI displays.

use serde::{Deserialize, Serialize};

/// 2D point in logical screen coordinates.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub x: f32,
    pub y: f32,
}

impl Point {
    pub const fn new(x: f32, y: f32) -> Self {
        Self { x, y }
    }
}

/// Rectangle in logical screen coordinates (top-left origin).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct ScreenRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

impl ScreenRect {
    pub const fn new(x: f32, y: f32, width: f32, height: f32) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }
}

/// Clockwise page rotation encoded by `/Rotate`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Rotation {
    None,
    Degrees90,
    Degrees180,
    Degrees270,
}

impl Rotation {
    pub const fn from_degrees(degrees: i32) -> Option<Self> {
        match degrees.rem_euclid(360) {
            0 => Some(Self::None),
            90 => Some(Self::Degrees90),
            180 => Some(Self::Degrees180),
            270 => Some(Self::Degrees270),
            _ => None,
        }
    }

    pub const fn degrees(self) -> i32 {
        match self {
            Self::None => 0,
            Self::Degrees90 => 90,
            Self::Degrees180 => 180,
            Self::Degrees270 => 270,
        }
    }

    /// True for 90 and 270 degree rotations, where width and height swap.
    pub const fn swaps_axes(self) -> bool {
        matches!(self, Self::Degrees90 | Self::Degrees270)
    }
}

/// Geometry of one displayed PDF page: its unrotated crop box plus intrinsic rotation.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct PageGeometry {
    crop_left: f32,
    crop_bottom: f32,
    crop_width: f32,
    crop_height: f32,
    rotation: Rotation,
}

impl PageGeometry {
    /// Creates a geometry from the unrotated crop box in PDF points and `/Rotate`.
    /// Returns `None` when the box has non-finite or non-positive dimensions.
    pub fn new(
        crop_left: f32,
        crop_bottom: f32,
        crop_width: f32,
        crop_height: f32,
        rotation: Rotation,
    ) -> Option<Self> {
        if !crop_left.is_finite()
            || !crop_bottom.is_finite()
            || !crop_width.is_finite()
            || !crop_height.is_finite()
            || crop_width <= 0.0
            || crop_height <= 0.0
        {
            return None;
        }
        Some(Self {
            crop_left,
            crop_bottom,
            crop_width,
            crop_height,
            rotation,
        })
    }

    pub const fn rotation(&self) -> Rotation {
        self.rotation
    }

    pub const fn crop_left(&self) -> f32 {
        self.crop_left
    }

    pub const fn crop_bottom(&self) -> f32 {
        self.crop_bottom
    }

    pub const fn unrotated_width(&self) -> f32 {
        self.crop_width
    }

    pub const fn unrotated_height(&self) -> f32 {
        self.crop_height
    }

    /// Displayed width in PDF points after applying `/Rotate`.
    pub const fn display_width(&self) -> f32 {
        if self.rotation.swaps_axes() {
            self.crop_height
        } else {
            self.crop_width
        }
    }

    /// Displayed height in PDF points after applying `/Rotate`.
    pub const fn display_height(&self) -> f32 {
        if self.rotation.swaps_axes() {
            self.crop_width
        } else {
            self.crop_height
        }
    }

    /// Converts PDF points to normalized unrotated crop coordinates `(a, b)`,
    /// where `a` grows right and `b` grows up from the crop box's bottom-left.
    pub fn pdf_to_unrotated_normalized(&self, x: f32, y: f32) -> (f32, f32) {
        (
            (x - self.crop_left) / self.crop_width,
            (y - self.crop_bottom) / self.crop_height,
        )
    }

    /// Converts normalized unrotated crop coordinates `(a, b)` back to PDF points.
    pub fn unrotated_normalized_to_pdf(&self, a: f32, b: f32) -> (f32, f32) {
        (
            self.crop_left + a * self.crop_width,
            self.crop_bottom + b * self.crop_height,
        )
    }

    /// Converts normalized unrotated coordinates `(a, b)` (bottom-left origin)
    /// to normalized displayed coordinates `(u, v)` (top-left origin).
    pub fn unrotated_to_display_normalized(&self, a: f32, b: f32) -> (f32, f32) {
        match self.rotation {
            Rotation::None => (a, 1.0 - b),
            Rotation::Degrees90 => (b, a),
            Rotation::Degrees180 => (1.0 - a, b),
            Rotation::Degrees270 => (1.0 - b, 1.0 - a),
        }
    }

    /// Inverse of [`Self::unrotated_to_display_normalized`].
    pub fn display_normalized_to_unrotated(&self, u: f32, v: f32) -> (f32, f32) {
        match self.rotation {
            Rotation::None => (u, 1.0 - v),
            Rotation::Degrees90 => (v, u),
            Rotation::Degrees180 => (1.0 - u, v),
            Rotation::Degrees270 => (1.0 - v, 1.0 - u),
        }
    }

    /// PDF points -> normalized displayed coordinates (0..1, top-left origin).
    pub fn pdf_to_display_normalized(&self, x: f32, y: f32) -> (f32, f32) {
        let (a, b) = self.pdf_to_unrotated_normalized(x, y);
        self.unrotated_to_display_normalized(a, b)
    }

    /// Normalized displayed coordinates (0..1, top-left origin) -> PDF points.
    pub fn display_normalized_to_pdf(&self, u: f32, v: f32) -> (f32, f32) {
        let (a, b) = self.display_normalized_to_unrotated(u, v);
        self.unrotated_normalized_to_pdf(a, b)
    }

    /// PDF points -> logical screen points, given the page's logical screen rect.
    pub fn pdf_to_screen_points(&self, x: f32, y: f32, page_rect: ScreenRect) -> Point {
        let (u, v) = self.pdf_to_display_normalized(x, y);
        Point::new(
            page_rect.x + u * page_rect.width,
            page_rect.y + v * page_rect.height,
        )
    }

    /// Logical screen points -> PDF points.
    pub fn screen_points_to_pdf(&self, screen: Point, page_rect: ScreenRect) -> (f32, f32) {
        let u = (screen.x - page_rect.x) / page_rect.width;
        let v = (screen.y - page_rect.y) / page_rect.height;
        self.display_normalized_to_pdf(u, v)
    }

    /// PDF points -> physical screen pixels (logical points multiplied by `pixels_per_point`).
    pub fn pdf_to_screen_pixels(
        &self,
        x: f32,
        y: f32,
        page_rect: ScreenRect,
        pixels_per_point: f32,
    ) -> (f32, f32) {
        let p = self.pdf_to_screen_points(x, y, page_rect);
        (p.x * pixels_per_point, p.y * pixels_per_point)
    }

    /// Physical screen pixels -> PDF points.
    pub fn screen_pixels_to_pdf(
        &self,
        x_px: f32,
        y_px: f32,
        page_rect: ScreenRect,
        pixels_per_point: f32,
    ) -> (f32, f32) {
        let p = Point::new(x_px / pixels_per_point, y_px / pixels_per_point);
        self.screen_points_to_pdf(p, page_rect)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

    fn assert_close(actual: f32, expected: f32, label: &str) {
        assert!(
            (actual - expected).abs() < 1e-4,
            "{label}: expected {expected}, got {actual}"
        );
    }

    fn geo(rotation: Rotation) -> TestResult<PageGeometry> {
        PageGeometry::new(50.0, 60.0, 200.0, 300.0, rotation)
            .ok_or_else(|| "valid geometry rejected".into())
    }

    #[test]
    fn rotation_degrees_round_trip() {
        assert_eq!(Rotation::from_degrees(0), Some(Rotation::None));
        assert_eq!(Rotation::from_degrees(90), Some(Rotation::Degrees90));
        assert_eq!(Rotation::from_degrees(180), Some(Rotation::Degrees180));
        assert_eq!(Rotation::from_degrees(270), Some(Rotation::Degrees270));
        assert_eq!(Rotation::from_degrees(-90), Some(Rotation::Degrees270));
        assert_eq!(Rotation::from_degrees(450), Some(Rotation::Degrees90));
        assert_eq!(Rotation::from_degrees(45), None);
        assert_eq!(Rotation::Degrees90.degrees(), 90);
        assert!(Rotation::Degrees90.swaps_axes());
        assert!(!Rotation::Degrees180.swaps_axes());
    }

    #[test]
    fn invalid_geometry_is_rejected() {
        assert!(PageGeometry::new(0.0, 0.0, 0.0, 100.0, Rotation::None).is_none());
        assert!(PageGeometry::new(0.0, 0.0, 100.0, -5.0, Rotation::None).is_none());
        assert!(PageGeometry::new(f32::NAN, 0.0, 100.0, 100.0, Rotation::None).is_none());
        assert!(PageGeometry::new(0.0, 0.0, f32::INFINITY, 100.0, Rotation::None).is_none());
    }

    #[test]
    fn zero_rotation_maps_crop_corners() -> TestResult {
        let g = geo(Rotation::None)?;
        assert_close(g.display_width(), 200.0, "display_width");
        assert_close(g.display_height(), 300.0, "display_height");

        let (u, v) = g.pdf_to_display_normalized(50.0, 60.0);
        assert_close(u, 0.0, "bl u");
        assert_close(v, 1.0, "bl v");

        let (u, v) = g.pdf_to_display_normalized(50.0, 360.0);
        assert_close(u, 0.0, "tl u");
        assert_close(v, 0.0, "tl v");

        let (u, v) = g.pdf_to_display_normalized(250.0, 360.0);
        assert_close(u, 1.0, "tr u");
        assert_close(v, 0.0, "tr v");
        Ok(())
    }

    #[test]
    fn rotation_corner_positions_match_pdfium_render_probe() -> TestResult {
        // Empirical PDFium probe places the unrotated top-left (x=50, y=360) at:
        // 0° -> (0, 0), 90° -> (1, 0), 180° -> (1, 1), 270° -> (0, 1)
        let cases = [
            (Rotation::None, (0.0, 0.0), (200.0, 300.0)),
            (Rotation::Degrees90, (1.0, 0.0), (300.0, 200.0)),
            (Rotation::Degrees180, (1.0, 1.0), (200.0, 300.0)),
            (Rotation::Degrees270, (0.0, 1.0), (300.0, 200.0)),
        ];
        for (rotation, (eu, ev), (ew, eh)) in cases {
            let g = geo(rotation)?;
            assert_close(g.display_width(), ew, "width");
            assert_close(g.display_height(), eh, "height");
            let (u, v) = g.pdf_to_display_normalized(50.0, 360.0);
            assert_close(u, eu, "top-left u");
            assert_close(v, ev, "top-left v");
        }
        Ok(())
    }

    #[test]
    fn all_rotations_round_trip_pdf_and_display() -> TestResult {
        let rotations = [
            Rotation::None,
            Rotation::Degrees90,
            Rotation::Degrees180,
            Rotation::Degrees270,
        ];
        let samples = [
            (50.0, 60.0),
            (250.0, 60.0),
            (50.0, 360.0),
            (250.0, 360.0),
            (113.5, 247.25),
        ];
        for rotation in rotations {
            let g = geo(rotation)?;
            for (x, y) in samples {
                let (u, v) = g.pdf_to_display_normalized(x, y);
                let (rx, ry) = g.display_normalized_to_pdf(u, v);
                assert_close(rx, x, "roundtrip x");
                assert_close(ry, y, "roundtrip y");
            }
        }
        Ok(())
    }

    #[test]
    fn screen_and_hidpi_pixel_conversions_round_trip() -> TestResult {
        let g = geo(Rotation::Degrees90)?;
        let page_rect = ScreenRect::new(10.0, 20.0, 300.0, 200.0);
        let ppp = 2.0;

        let logical = g.pdf_to_screen_points(50.0, 60.0, page_rect);
        assert_close(logical.x, 10.0, "logical x");
        assert_close(logical.y, 20.0, "logical y");

        let (px, py) = g.pdf_to_screen_pixels(50.0, 60.0, page_rect, ppp);
        assert_close(px, 20.0, "px x");
        assert_close(py, 40.0, "px y");

        let (x, y) = g.screen_pixels_to_pdf(px, py, page_rect, ppp);
        assert_close(x, 50.0, "pdf x");
        assert_close(y, 60.0, "pdf y");

        let (px, py) = g.pdf_to_screen_pixels(150.0, 210.0, page_rect, ppp);
        assert_close(px, 320.0, "center px x");
        assert_close(py, 240.0, "center px y");
        let (x, y) = g.screen_pixels_to_pdf(px, py, page_rect, ppp);
        assert_close(x, 150.0, "center pdf x");
        assert_close(y, 210.0, "center pdf y");

        let logical = g.pdf_to_screen_points(200.0, 150.0, page_rect);
        let (x, y) = g.screen_points_to_pdf(logical, page_rect);
        assert_close(x, 200.0, "interior x");
        assert_close(y, 150.0, "interior y");
        Ok(())
    }
}
