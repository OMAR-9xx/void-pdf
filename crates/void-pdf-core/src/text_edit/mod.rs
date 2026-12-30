//! Phase 4/5 text extraction, hit-testing, content-stream mutation, annotations, and history.

pub mod annotate;
pub mod extract;
pub mod history;
pub mod model;
pub mod mutate;

pub use annotate::{
    AnnotationPatch, add_markup_annotation, add_text_box, apply_annotation_patch,
    list_markup_annotations, remove_annotation,
};
pub use extract::extract_page_text;
pub use history::{DEFAULT_MAX_HISTORY, EditHistory, HistoryAction};
pub use model::{
    AnnotationKind, Editability, FontInfo, FontMatchStatus, OutlineItem, PageAnnotation,
    PageTextMap, PdfRect, SearchMatch, TextSpan, TextSpanId, TextStyleOverride,
    merge_same_line_rects, split_char_range,
};
pub use mutate::{
    PageStreamPatch, apply_text_edit, apply_text_edit_styled, encode_winansi, replace_page_content,
    replace_stream_content,
};
