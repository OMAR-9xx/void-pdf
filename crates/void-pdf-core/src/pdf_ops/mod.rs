//! Pure-Rust PDF page manipulation built on `lopdf` (no GUI, no PDFium).
//!
//! Every function takes and returns in-memory PDF bytes (`Vec<u8>`) and never touches files.
//! Output documents are rebuilt from the selected pages: page objects and everything they
//! reference are deep-copied with freshly allocated object ids, and inherited page attributes
//! (`/Resources`, `/MediaBox`, `/CropBox`, `/Rotate`) are resolved onto each page dictionary.
//!
//! Not preserved by these operations: document-level structures outside the page tree
//! (outlines/bookmarks, page labels, AcroForm root, named destinations, attachments).

mod merge;
mod pages;
mod range;
mod split;

pub use merge::{MergeSource, merge};
pub use pages::{duplicate, extract, insert_blank_page, page_count, remove, reorder};
pub use range::{parse_page_ranges, parse_range_groups};
pub use split::{SplitMode, split};
