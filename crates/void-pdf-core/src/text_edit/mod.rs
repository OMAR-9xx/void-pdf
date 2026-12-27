//! Phase 4 text extraction, hit-testing, content-stream mutation, and edit history.

pub mod extract;
pub mod history;
pub mod model;
pub mod mutate;

pub use extract::extract_page_text;
pub use history::{DEFAULT_MAX_HISTORY, EditHistory};
pub use model::{
    Editability, FontInfo, PageTextMap, PdfRect, SearchMatch, TextSpan, TextSpanId,
    merge_same_line_rects,
};
pub use mutate::{
    PageStreamPatch, apply_text_edit, encode_winansi, replace_page_content, replace_stream_content,
};
