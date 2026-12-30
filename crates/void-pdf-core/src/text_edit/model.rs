//! Domain types for Phase 4.1 text extraction and hit-testing.

use serde::{Deserialize, Serialize};

use crate::renderer::coords::{PageGeometry, Point, ScreenRect};

/// Vertical tolerance (in PDF points) used to group spans onto the same visual line.
pub(crate) const LINE_TOLERANCE_PT: f32 = 2.0;

/// Deterministic identifier for an extracted text span on a page.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct TextSpanId {
    /// Zero-based page index within the document.
    pub page_index: usize,
    /// Zero-based PDFium text-object index in deterministic traversal order
    /// (top-level page objects, recursing into Form XObjects).
    pub object_index: usize,
    /// Content-stream operator index (`Tj`, `TJ`, `'`, `"`) in the target stream,
    /// when paired with the `lopdf` parser for Phase 4.2 in-place mutation.
    pub stream_op_index: Option<usize>,
    /// Target Form XObject indirect object id `(obj_num, gen_num)`, or `None` for
    /// the page's `/Contents` stream.
    #[serde(default)]
    pub stream_obj_id: Option<(u32, u16)>,
}

/// Axis-aligned bounding box in PDF user space (points, bottom-left origin).
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct PdfRect {
    pub left: f32,
    pub bottom: f32,
    pub right: f32,
    pub top: f32,
}

impl PdfRect {
    pub const fn new(left: f32, bottom: f32, right: f32, top: f32) -> Self {
        Self {
            left,
            bottom,
            right,
            top,
        }
    }

    /// Returns a copy with `left <= right` and `bottom <= top`.
    pub fn normalized(self) -> Self {
        Self {
            left: self.left.min(self.right),
            bottom: self.bottom.min(self.top),
            right: self.left.max(self.right),
            top: self.bottom.max(self.top),
        }
    }

    pub fn is_finite(self) -> bool {
        self.left.is_finite()
            && self.bottom.is_finite()
            && self.right.is_finite()
            && self.top.is_finite()
    }

    pub fn width(self) -> f32 {
        (self.right - self.left).abs()
    }

    pub fn height(self) -> f32 {
        (self.top - self.bottom).abs()
    }

    pub fn area(self) -> f32 {
        self.width() * self.height()
    }

    pub fn expanded(self, tolerance_pt: f32) -> Self {
        let r = self.normalized();
        let t = if tolerance_pt.is_finite() {
            tolerance_pt.max(0.0)
        } else {
            0.0
        };
        Self {
            left: r.left - t,
            bottom: r.bottom - t,
            right: r.right + t,
            top: r.top + t,
        }
    }

    pub fn contains(self, x: f32, y: f32) -> bool {
        let r = self.normalized();
        x >= r.left && x <= r.right && y >= r.bottom && y <= r.top
    }

    /// Euclidean distance from `(x, y)` to the nearest point inside this rect (`0.0` if inside).
    pub fn distance_to_point(self, x: f32, y: f32) -> f32 {
        let r = self.normalized();
        let dx = if x < r.left {
            r.left - x
        } else if x > r.right {
            x - r.right
        } else {
            0.0
        };
        let dy = if y < r.bottom {
            r.bottom - y
        } else if y > r.top {
            y - r.top
        } else {
            0.0
        };
        dx.hypot(dy)
    }

    /// Maps this PDF-space rect into logical screen coordinates, accounting for `/Rotate` and scale.
    pub fn to_screen_rect(self, geometry: &PageGeometry, page_rect: ScreenRect) -> ScreenRect {
        let p1 = geometry.pdf_to_screen_points(self.left, self.bottom, page_rect);
        let p2 = geometry.pdf_to_screen_points(self.right, self.top, page_rect);
        let min_x = p1.x.min(p2.x);
        let max_x = p1.x.max(p2.x);
        let min_y = p1.y.min(p2.y);
        let max_y = p1.y.max(p2.y);
        ScreenRect::new(min_x, min_y, max_x - min_x, max_y - min_y)
    }

    /// Maps a logical screen-space rect back into PDF user space (bottom-left origin).
    pub fn from_screen_rect(
        rect: ScreenRect,
        geometry: &PageGeometry,
        page_rect: ScreenRect,
    ) -> Self {
        let (x1, y1) = geometry.screen_points_to_pdf(Point::new(rect.x, rect.y), page_rect);
        let (x2, y2) = geometry.screen_points_to_pdf(
            Point::new(rect.x + rect.width, rect.y + rect.height),
            page_rect,
        );
        Self::new(x1, y1, x2, y2).normalized()
    }
}

/// Font metadata paired from PDFium and the page's PDF `/Font` resource dictionary.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FontInfo {
    /// Page resource dictionary key with leading slash (e.g. `"/F1"`), if mapped.
    pub resource_name: Option<String>,
    /// Font `/BaseFont` name (e.g. `"Helvetica"` or `"ABCDEF+Inter-Regular"`).
    pub base_font: String,
    /// Effective font size in PDF points (including vertical text/CTM scaling).
    pub size_pt: f32,
    /// True when `base_font` carries a six-uppercase-letter subset tag (`ABCDEF+...`).
    pub is_subset: bool,
    /// Resolved PDF encoding name (e.g. `"WinAnsiEncoding"`, `"Identity-H"`), if known.
    pub encoding: Option<String>,
    /// True when the font uses Identity-H/V, Type0/Type3, MacRoman, custom Differences, or symbolic encoding.
    pub is_non_winansi: bool,
    /// Whether the font program is embedded in the document, if reported.
    pub is_embedded: Option<bool>,
    /// Canonical Standard-14 family detected from `base_font` (`"Helvetica"`, `"Times-Roman"`, or `"Courier"`).
    #[serde(default)]
    pub family: String,
    /// True when bold weight is detected from font name, descriptor flags/weight, or PDFium.
    #[serde(default)]
    pub is_bold: bool,
    /// True when italic/oblique style is detected from font name, descriptor flags/angle, PDFium, or text skew.
    #[serde(default)]
    pub is_italic: bool,
    /// Exact Standard-14 BaseFont name resolved by `mutate.rs` fallback (e.g. `"Helvetica-Bold"`).
    #[serde(default)]
    pub resolved_standard_font: Option<String>,
    /// Match classification produced by Rust font inspection (`native` | `mapped` | `fallback`).
    #[serde(default)]
    pub font_match_status: Option<FontMatchStatus>,
}

/// Classification of how a PDF font maps to a Standard-14 replacement font.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FontMatchStatus {
    /// Exact Standard-14 BaseFont match (after stripping optional `ABCDEF+` subset prefix).
    Native,
    /// Recognized alias mapped to its matching Standard-14 family.
    Mapped,
    /// Unrecognized font; falls back to `Helvetica` (preserving detected Bold/Italic).
    Fallback,
}

const STANDARD_14_NAMES: &[&str] = &[
    "helvetica",
    "helvetica-bold",
    "helvetica-oblique",
    "helvetica-boldoblique",
    "times-roman",
    "times-bold",
    "times-italic",
    "times-bolditalic",
    "courier",
    "courier-bold",
    "courier-oblique",
    "courier-boldoblique",
];

const SANS_ALIASES: &[&str] = &[
    "helvetica",
    "helv",
    "arial",
    "liberationsans",
    "dejavusans",
    "inter",
    "roboto",
    "opensans",
    "notosans",
    "segoeui",
    "calibri",
    "verdana",
    "tahoma",
    "geneva",
    "sfpro",
    "sans",
];

const SERIF_ALIASES: &[&str] = &[
    "times",
    "serif",
    "georgia",
    "garamond",
    "palatino",
    "cambria",
    "baskerville",
    "merriweather",
    "bookman",
    "charter",
    "minion",
    "caslon",
    "lora",
];

const MONO_ALIASES: &[&str] = &[
    "courier",
    "cour",
    "mono",
    "consolas",
    "menlo",
    "fixed",
    "inconsolata",
    "jetbrains",
    "firacode",
    "sourcecode",
    "lucidaconsole",
    "andale",
];

/// Returns `true` if `name` starts with a PDF subset prefix (`ABCDEF+`).
pub fn is_subset_font_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() > 7 && bytes[6] == b'+' && bytes[..6].iter().all(|b| b.is_ascii_uppercase())
}

/// Strips a leading 6-uppercase-letter PDF subset prefix (`ABCDEF+...`), if present.
pub fn strip_subset_prefix(name: &str) -> &str {
    if is_subset_font_name(name) {
        &name[7..]
    } else {
        name
    }
}

/// Classifies a raw or subset-prefixed PDF font name into its canonical Standard-14
/// family and match status (`Native`, `Mapped`, or `Fallback`).
pub fn classify_font_match(name: &str) -> (&'static str, FontMatchStatus) {
    let stripped = strip_subset_prefix(name).trim();
    let lower = stripped.to_ascii_lowercase();
    let compact: String = lower.chars().filter(|c| c.is_ascii_alphanumeric()).collect();

    let family = if MONO_ALIASES.iter().any(|alias| compact.contains(alias)) {
        Some("Courier")
    } else if SERIF_ALIASES.iter().any(|alias| compact.contains(alias)) {
        Some("Times-Roman")
    } else if SANS_ALIASES.iter().any(|alias| compact.contains(alias)) {
        Some("Helvetica")
    } else {
        None
    };

    if STANDARD_14_NAMES.contains(&lower.as_str()) {
        (family.unwrap_or("Helvetica"), FontMatchStatus::Native)
    } else if let Some(fam) = family {
        (fam, FontMatchStatus::Mapped)
    } else {
        ("Helvetica", FontMatchStatus::Fallback)
    }
}

/// Maps a canonical Standard-14 family + bold/italic flags to the exact PDF BaseFont name.
pub fn standard_14_base_font(family: &str, bold: bool, italic: bool) -> &'static str {
    match (family, bold, italic) {
        ("Times-Roman", false, false) => "Times-Roman",
        ("Times-Roman", true, false) => "Times-Bold",
        ("Times-Roman", false, true) => "Times-Italic",
        ("Times-Roman", true, true) => "Times-BoldItalic",
        ("Courier", false, false) => "Courier",
        ("Courier", true, false) => "Courier-Bold",
        ("Courier", false, true) => "Courier-Oblique",
        ("Courier", true, true) => "Courier-BoldOblique",
        (_, true, false) => "Helvetica-Bold",
        (_, false, true) => "Helvetica-Oblique",
        (_, true, true) => "Helvetica-BoldOblique",
        _ => "Helvetica",
    }
}

/// Detects the canonical Standard-14 family (`"Helvetica"`, `"Times-Roman"`, or `"Courier"`)
/// from a raw or subset-prefixed PDF font name.
pub fn detect_font_family(name: &str) -> &'static str {
    classify_font_match(name).0
}

/// Detects `(is_bold, is_italic)` from a raw or subset-prefixed PDF font name.
pub fn detect_font_style_from_name(name: &str) -> (bool, bool) {
    let stripped = strip_subset_prefix(name);
    let lower = stripped.to_ascii_lowercase();
    let compact: String = lower.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    let tokens: Vec<&str> = stripped
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();

    let bold_by_compact = [
        "bold",
        "semibold",
        "demibold",
        "demi",
        "heavy",
        "black",
        "extrabold",
        "ultrabold",
    ]
    .iter()
    .any(|kw| compact.contains(kw));
    let bold_by_token = tokens.iter().any(|t| {
        let tl = t.to_ascii_lowercase();
        tl == "bd" || tl == "b" || tl.ends_with("bd")
    });
    let bold_by_camel = stripped.ends_with("Bd")
        || stripped.contains("BdIt")
        || stripped.contains("BdObl")
        || stripped.ends_with("-B");

    let italic_by_compact = ["italic", "oblique", "slanted", "inclined"]
        .iter()
        .any(|kw| compact.contains(kw));
    let italic_by_token = tokens.iter().any(|t| {
        let tl = t.to_ascii_lowercase();
        tl == "it" || tl == "i" || tl == "obl" || tl.ends_with("it") && tl.len() <= 4
    });
    let italic_by_camel = stripped.ends_with("It")
        || stripped.ends_with("Obl")
        || stripped.contains("BdIt")
        || stripped.ends_with("-I");

    (
        bold_by_compact || bold_by_token || bold_by_camel,
        italic_by_compact || italic_by_token || italic_by_camel,
    )
}

/// Classifies whether a span can be mutated in-place with its original font in Phase 4.2.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Editability {
    /// Safe to edit directly in the content stream using the original font resource.
    Direct,
    /// Editable only by substituting a fallback standard or embedded font.
    RequiresFontFallback { reason: String },
    /// Cannot be safely edited as inline page-stream text (e.g. invisible OCR or unmapped object).
    Unsupported { reason: String },
}

/// Single extracted text run on a page.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TextSpan {
    pub id: TextSpanId,
    pub page_index: usize,
    pub text: String,
    pub bbox: PdfRect,
    /// Visual-line baseline (PDF user space); `None` falls back to `bbox.bottom`.
    #[serde(default, skip_serializing)]
    pub baseline_y: Option<f32>,
    pub font: FontInfo,
    pub editability: Editability,
    /// True when this span comes from Void PDF's invisible `/VoidOcr` layer.
    #[serde(default)]
    pub is_ocr: bool,
    /// Additional content-stream operator indices merged into this span (same stream as `id`).
    #[serde(default)]
    pub extra_stream_ops: Vec<usize>,
    /// True when this span combines multiple adjacent raw PDF spans on the same baseline
    /// into one logical editable line (edited via Cover & Replace over the union bbox).
    #[serde(default)]
    pub is_merged_line: bool,
    /// Non-stroking fill RGB color extracted from PDFium (each channel in `0.0..=1.0`).
    #[serde(default)]
    pub color_rgb: Option<[f32; 3]>,
    /// Identifier of the `/VoidTextPatch` marked-content block owning this span, if any.
    #[serde(default)]
    pub patch_id: Option<i64>,
}

/// Extracted text spans for one page in deterministic reading order.
/// Refreshed page text map returned for one page.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PageTextMap {
    pub page_index: usize,
    pub spans: Vec<TextSpan>,
}

/// Optional visual styling override applied while mutating a text span.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TextStyleOverride {
    /// Standard-14 font family: `"Helvetica"`, `"Times-Roman"`, or `"Courier"`.
    pub font_family: Option<String>,
    /// Font size in PDF points (`4.0..=200.0`).
    pub font_size: Option<f32>,
    /// Non-stroking RGB fill color, each channel in `0.0..=1.0`.
    pub color_rgb: Option<[f32; 3]>,
    /// When set, selects the bold Standard-14 variant of the family.
    pub bold: Option<bool>,
    /// When set, selects the italic/oblique Standard-14 variant of the family.
    pub italic: Option<bool>,
    /// Inclusive start Unicode scalar (`char`) index for partial-run styling.
    pub selection_start: Option<usize>,
    /// Exclusive end Unicode scalar (`char`) index for partial-run styling.
    pub selection_end: Option<usize>,
}

/// Splits `text` into `(prefix, selection, suffix)` using Unicode scalar (`char`) indices.
/// Returns `None` if `start >= end` or `end` exceeds the character count.
pub fn split_char_range(text: &str, start: usize, end: usize) -> Option<(&str, &str, &str)> {
    if start >= end {
        return None;
    }
    let total_chars = text.chars().count();
    if end > total_chars {
        return None;
    }
    let start_byte = if start == 0 {
        0
    } else {
        text.char_indices().nth(start)?.0
    };
    let end_byte = if end == total_chars {
        text.len()
    } else {
        text.char_indices().nth(end)?.0
    };
    Some((
        &text[..start_byte],
        &text[start_byte..end_byte],
        &text[end_byte..],
    ))
}

/// Supported ISO 32000-1 text-markup annotation subtypes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum AnnotationKind {
    Highlight,
    Underline,
    StrikeOut,
}

impl AnnotationKind {
    pub const fn pdf_subtype(self) -> &'static str {
        match self {
            Self::Highlight => "Highlight",
            Self::Underline => "Underline",
            Self::StrikeOut => "StrikeOut",
        }
    }
}

/// Existing indirect markup annotation exposed to the UI for selection and removal.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PageAnnotation {
    pub annot_id: (u32, u16),
    pub kind: AnnotationKind,
    pub rects: Vec<PdfRect>,
}

/// One node in a document's PDF outline / bookmark tree.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutlineItem {
    pub title: String,
    pub page_index: Option<usize>,
    pub children: Vec<OutlineItem>,
}

/// One native PDFium search hit (may span multiple lines via `rects`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SearchMatch {
    pub page_index: usize,
    pub rects: Vec<PdfRect>,
    pub match_index: usize,
}

/// Merges adjacent/overlapping fragments that belong to the same visual text line
/// into a single union rectangle, keeping separate rects only across line wraps.
///
/// Operates in unrotated PDF user space so `/Rotate` pages are handled consistently
/// once transformed for display.
pub fn merge_same_line_rects(rects: Vec<PdfRect>) -> Vec<PdfRect> {
    let mut groups: Vec<PdfRect> = Vec::with_capacity(rects.len());

    for raw in rects {
        let r = raw.normalized();
        if !r.is_finite() || r.width() <= 0.0 || r.height() <= 0.0 {
            continue;
        }
        groups.push(r);
    }

    if groups.len() <= 1 {
        return groups;
    }

    // Sort top-to-bottom then left-to-right so lines stay in reading order.
    groups.sort_by(|a, b| {
        b.top
            .total_cmp(&a.top)
            .then_with(|| a.left.total_cmp(&b.left))
    });

    let mut merged: Vec<PdfRect> = Vec::with_capacity(groups.len());
    for rect in groups {
        if let Some(target) = merged.iter_mut().find(|g| rects_share_line(**g, rect)) {
            *target = PdfRect::new(
                target.left.min(rect.left),
                target.bottom.min(rect.bottom),
                target.right.max(rect.right),
                target.top.max(rect.top),
            );
        } else {
            merged.push(rect);
        }
    }

    merged
}

fn rects_share_line(a: PdfRect, b: PdfRect) -> bool {
    let max_h = a.height().max(b.height());
    let vertical_overlap = a.top.min(b.top) - a.bottom.max(b.bottom);
    let cy_a = (a.bottom + a.top) * 0.5;
    let cy_b = (b.bottom + b.top) * 0.5;
    let same_row = vertical_overlap > 0.0 || (cy_a - cy_b).abs() <= 0.6 * max_h;
    if !same_row {
        return false;
    }
    let horizontal_gap = a.left.max(b.left) - a.right.min(b.right);
    horizontal_gap <= (0.8 * max_h).max(2.0)
}

impl PageTextMap {
    /// Constructs a `PageTextMap` sorted into deterministic reading order
    /// (top-to-bottom in PDF space, grouping lines within `LINE_TOLERANCE_PT`, then left-to-right).
    pub fn new(page_index: usize, mut spans: Vec<TextSpan>) -> Self {
        sort_reading_order(&mut spans);
        Self { page_index, spans }
    }

    /// Returns the best matching span for `pdf_point` (PDF points, bottom-left origin).
    ///
    /// Tie-breaking for overlapping spans:
    /// 1. Smallest Euclidean distance to the unexpanded bbox (`0.0` for interior hits).
    /// 2. Smallest bbox area (more specific span wins).
    /// 3. Highest `object_index` (topmost span in PDF painter's order).
    pub fn hit_test(&self, pdf_point: Point, tolerance_pt: f32) -> Option<&TextSpan> {
        if !pdf_point.x.is_finite() || !pdf_point.y.is_finite() {
            return None;
        }
        let tol = if tolerance_pt.is_finite() {
            tolerance_pt.max(0.0)
        } else {
            0.0
        };

        let mut best: Option<(&TextSpan, f32, f32)> = None;
        for span in &self.spans {
            if !span.bbox.is_finite() || !span.bbox.expanded(tol).contains(pdf_point.x, pdf_point.y)
            {
                continue;
            }
            let dist = span.bbox.distance_to_point(pdf_point.x, pdf_point.y);
            let area = span.bbox.area();
            let is_better = match best {
                None => true,
                Some((prev, prev_dist, prev_area)) => dist
                    .total_cmp(&prev_dist)
                    .then_with(|| area.total_cmp(&prev_area))
                    .then_with(|| prev.id.object_index.cmp(&span.id.object_index))
                    .is_lt(),
            };
            if is_better {
                best = Some((span, dist, area));
            }
        }
        best.map(|(span, _, _)| span)
    }
}

fn span_baseline(span: &TextSpan) -> f32 {
    span.baseline_y.unwrap_or(span.bbox.bottom)
}

/// Baseline tolerance covering super/subscript offsets without reaching the next line.
pub(crate) fn baseline_tolerance(a: &TextSpan, b: &TextSpan) -> f32 {
    let size = a.font.size_pt.max(b.font.size_pt).max(1.0);
    LINE_TOLERANCE_PT.max(0.5 * size)
}

fn sort_reading_order(spans: &mut [TextSpan]) {
    if spans.len() <= 1 {
        return;
    }

    // First establish a strict weak ordering by visual baseline descending so line grouping
    // is transitive and independent of glyph-specific ascender/descender extents.
    spans.sort_by(|a, b| {
        span_baseline(b)
            .total_cmp(&span_baseline(a))
            .then_with(|| a.bbox.left.total_cmp(&b.bbox.left))
            .then_with(|| a.id.object_index.cmp(&b.id.object_index))
    });

    // Then sort each visual row left-to-right. Compare against the previous span so a
    // line with both a super- and subscript still clusters together.
    let mut start = 0;
    while start < spans.len() {
        let mut end = start + 1;
        while end < spans.len() {
            let prev = &spans[end - 1];
            let next = &spans[end];
            if (span_baseline(prev) - span_baseline(next)).abs()
                <= baseline_tolerance(prev, next)
            {
                end += 1;
            } else {
                break;
            }
        }
        spans[start..end].sort_by(|a, b| {
            a.bbox
                .left
                .total_cmp(&b.bbox.left)
                .then_with(|| a.id.object_index.cmp(&b.id.object_index))
        });
        start = end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::renderer::coords::Rotation;

    type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

    fn assert_close(actual: f32, expected: f32, label: &str) {
        assert!(
            (actual - expected).abs() < 1e-3,
            "{label}: expected {expected}, got {actual}"
        );
    }

    fn span(object_index: usize, text: &str, bbox: PdfRect) -> TextSpan {
        TextSpan {
            id: TextSpanId {
                page_index: 0,
                object_index,
                stream_op_index: Some(object_index),
                stream_obj_id: None,
            },
            page_index: 0,
            text: text.to_string(),
            bbox,
            baseline_y: None,
            font: FontInfo {
                resource_name: Some("/F1".to_string()),
                base_font: "Helvetica".to_string(),
                size_pt: 12.0,
                is_subset: false,
                encoding: Some("WinAnsiEncoding".to_string()),
                is_non_winansi: false,
                is_embedded: Some(false),
                family: "Helvetica".to_string(),
                is_bold: false,
                is_italic: false,
                resolved_standard_font: Some("Helvetica".to_string()),
                font_match_status: Some(FontMatchStatus::Native),
            },
            editability: Editability::Direct,
            is_ocr: false,
            extra_stream_ops: Vec::new(),
            is_merged_line: false,
            color_rgb: None,
            patch_id: None,
        }
    }

    #[test]
    fn pdf_rect_round_trips_screen_rect_across_all_rotations() -> TestResult {
        let rotations = [
            Rotation::None,
            Rotation::Degrees90,
            Rotation::Degrees180,
            Rotation::Degrees270,
        ];
        let pdf_rect = PdfRect::new(80.0, 120.0, 210.0, 145.0);

        for rotation in rotations {
            let geometry = PageGeometry::new(50.0, 60.0, 200.0, 300.0, rotation)
                .ok_or("valid geometry rejected")?;
            let page_rect = ScreenRect::new(
                24.0,
                32.0,
                geometry.display_width() * 1.5,
                geometry.display_height() * 1.5,
            );
            let screen = pdf_rect.to_screen_rect(&geometry, page_rect);
            assert!(screen.width > 0.0 && screen.height > 0.0);
            if rotation.swaps_axes() {
                assert_close(screen.width, pdf_rect.height() * 1.5, "swapped width");
                assert_close(screen.height, pdf_rect.width() * 1.5, "swapped height");
            } else {
                assert_close(screen.width, pdf_rect.width() * 1.5, "width");
                assert_close(screen.height, pdf_rect.height() * 1.5, "height");
            }

            let round_tripped = PdfRect::from_screen_rect(screen, &geometry, page_rect);
            assert_close(round_tripped.left, pdf_rect.left, "left");
            assert_close(round_tripped.bottom, pdf_rect.bottom, "bottom");
            assert_close(round_tripped.right, pdf_rect.right, "right");
            assert_close(round_tripped.top, pdf_rect.top, "top");
        }
        Ok(())
    }

    #[test]
    fn hit_test_handles_inside_tolerance_miss_and_overlap_tie_breaking() {
        let map = PageTextMap::new(
            0,
            vec![
                span(0, "outer", PdfRect::new(10.0, 10.0, 100.0, 40.0)),
                span(1, "inner-bottom", PdfRect::new(20.0, 15.0, 60.0, 35.0)),
                span(2, "inner-top", PdfRect::new(20.0, 15.0, 60.0, 35.0)),
                span(3, "right", PdfRect::new(120.0, 15.0, 180.0, 35.0)),
            ],
        );

        // Inside overlapping spans: smallest area, then highest object_index wins.
        let hit = map.hit_test(Point::new(40.0, 25.0), 4.0);
        assert_eq!(hit.map(|s| s.text.as_str()), Some("inner-top"));

        // Inside only the outer span.
        let hit = map.hit_test(Point::new(80.0, 25.0), 4.0);
        assert_eq!(hit.map(|s| s.text.as_str()), Some("outer"));

        // Outside by 3pt: caught by 4pt tolerance, missed by 2pt tolerance.
        let hit = map.hit_test(Point::new(183.0, 25.0), 4.0);
        assert_eq!(hit.map(|s| s.text.as_str()), Some("right"));
        assert!(map.hit_test(Point::new(183.0, 25.0), 2.0).is_none());

        // Far miss and non-finite point.
        assert!(map.hit_test(Point::new(500.0, 500.0), 4.0).is_none());
        assert!(map.hit_test(Point::new(f32::NAN, 25.0), 4.0).is_none());
    }

    #[test]
    fn reading_order_sorts_top_to_bottom_and_left_to_right_with_line_jitter() {
        let map = PageTextMap::new(
            0,
            vec![
                span(0, "bottom-right", PdfRect::new(100.0, 50.0, 160.0, 62.0)),
                span(1, "top-right", PdfRect::new(100.0, 201.0, 150.0, 213.0)),
                span(2, "top-left", PdfRect::new(20.0, 200.0, 80.0, 214.0)),
                span(3, "bottom-left", PdfRect::new(20.0, 51.0, 80.0, 63.0)),
            ],
        );
        let texts: Vec<&str> = map.spans.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(
            texts,
            vec!["top-left", "top-right", "bottom-left", "bottom-right"]
        );
    }

    #[test]
    fn reading_order_prefers_baseline_over_glyph_bbox_bottoms() {
        let mut apostrophe = span(0, "apostrophe", PdfRect::new(20.0, 103.0, 50.0, 109.0));
        apostrophe.baseline_y = Some(100.0);
        let mut descender = span(1, "descender", PdfRect::new(60.0, 92.0, 90.0, 104.0));
        descender.baseline_y = Some(100.0);
        let mut normal = span(2, "normal", PdfRect::new(100.0, 96.0, 140.0, 108.0));
        normal.baseline_y = Some(100.0);
        let mut next_line = span(3, "next line", PdfRect::new(20.0, 80.0, 90.0, 92.0));
        next_line.baseline_y = Some(86.0);

        let map = PageTextMap::new(0, vec![normal, descender, apostrophe, next_line]);
        let texts: Vec<&str> = map.spans.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(texts, vec!["apostrophe", "descender", "normal", "next line"]);
    }

    #[test]
    fn subset_font_prefix_detection() {
        assert!(is_subset_font_name("ABCDEF+Inter-Regular"));
        assert!(is_subset_font_name("XYZQWE+TimesNewRomanPSMT"));
        assert!(!is_subset_font_name("Helvetica"));
        assert!(!is_subset_font_name("abcdeF+Inter"));
        assert!(!is_subset_font_name("ABCDE+Inter"));
        assert!(!is_subset_font_name("ABCDEF+"));
    }

    #[test]
    fn classifies_native_mapped_and_fallback_fonts() {
        assert_eq!(
            classify_font_match("ABCDEF+Helvetica-Bold"),
            ("Helvetica", FontMatchStatus::Native)
        );
        assert_eq!(
            classify_font_match("Times-BoldItalic"),
            ("Times-Roman", FontMatchStatus::Native)
        );
        assert_eq!(
            classify_font_match("ABCDEF+Inter-Bold"),
            ("Helvetica", FontMatchStatus::Mapped)
        );
        assert_eq!(
            classify_font_match("ABCDEF+Georgia-Italic"),
            ("Times-Roman", FontMatchStatus::Mapped)
        );
        assert_eq!(
            classify_font_match("ABCDEF+Consolas"),
            ("Courier", FontMatchStatus::Mapped)
        );
        assert_eq!(
            classify_font_match("ABCDEF+MysteryGlyphs"),
            ("Helvetica", FontMatchStatus::Fallback)
        );
        assert_eq!(
            standard_14_base_font("Helvetica", true, true),
            "Helvetica-BoldOblique"
        );
    }

    #[test]
    fn merge_same_line_rects_unions_fragments_and_preserves_line_wraps() {
        // 3 kerned/accented fragments on one line with different heights (`y`, `è`, `me`).
        let single_word = merge_same_line_rects(vec![
            PdfRect::new(100.0, 697.0, 106.0, 706.0), // descender `y`
            PdfRect::new(106.2, 700.0, 112.5, 712.5), // taller accented `è`
            PdfRect::new(112.8, 700.0, 129.0, 708.5), // shorter `me`
        ]);
        assert_eq!(single_word.len(), 1);
        assert_eq!(single_word[0], PdfRect::new(100.0, 697.0, 129.0, 712.5));

        // 2-line wrapped match stays as 2 separate rects.
        let wrapped = merge_same_line_rects(vec![
            PdfRect::new(420.0, 700.0, 480.0, 712.0),
            PdfRect::new(72.0, 682.0, 120.0, 694.0),
        ]);
        assert_eq!(wrapped.len(), 2);
        assert_eq!(wrapped[0], PdfRect::new(420.0, 700.0, 480.0, 712.0));
        assert_eq!(wrapped[1], PdfRect::new(72.0, 682.0, 120.0, 694.0));

        // Degenerate rects are dropped cleanly.
        assert!(merge_same_line_rects(vec![PdfRect::new(10.0, 10.0, 10.0, 20.0)]).is_empty());
    }
}
