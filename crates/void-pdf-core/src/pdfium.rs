//! Runtime lookup of the PDFium shared library.

use std::path::{Path, PathBuf};

use pdfium_render::prelude::Pdfium;

use crate::error::AppError;

/// Locates the PDFium shared library without loading it.
///
/// Lookup order:
/// 1. `PDFIUM_PATH` — either the library file itself or a directory containing it.
/// 2. `vendor/pdfium/bin/` under the crate root or workspace root (development builds).
/// 3. The executable's directory or `pdfium/` beside it (packaged builds), plus
///    parent `vendor/pdfium/bin/` when running binaries from `target/<profile>/`.
pub fn locate_library() -> Result<PathBuf, AppError> {
    if let Some(path) = std::env::var_os("PDFIUM_PATH") {
        let candidate = PathBuf::from(path);
        let library = if candidate.is_dir() {
            library_in(&candidate)
        } else {
            candidate
        };
        return if library.is_file() {
            Ok(library)
        } else {
            Err(AppError::PdfiumNotFound(library))
        };
    }

    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let mut directories = vec![manifest_dir.join("vendor/pdfium/bin")];
    if let Some(workspace_root) = manifest_dir.parent().and_then(Path::parent) {
        directories.push(workspace_root.join("vendor/pdfium/bin"));
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        directories.push(dir.to_path_buf());
        directories.push(dir.join("pdfium"));
        // Also support running from target/debug/deps/ or target/release/.
        for ancestor in dir.ancestors().skip(1).take(4) {
            directories.push(ancestor.join("vendor/pdfium/bin"));
        }
    }

    for dir in &directories {
        let library = library_in(dir);
        if library.is_file() {
            return Ok(library);
        }
    }
    let fallback = directories.get(1).unwrap_or(&directories[0]);
    Err(AppError::PdfiumNotFound(library_in(fallback)))
}

fn library_in(directory: &Path) -> PathBuf {
    Pdfium::pdfium_platform_library_name_at_path(directory)
}
