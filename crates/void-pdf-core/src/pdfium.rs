//! Runtime lookup of the PDFium shared library.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use pdfium_render::prelude::Pdfium;

use crate::error::AppError;

static RESOURCE_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Registers the packaged Tauri resource directory so release builds locate bundled `pdfium.dll`.
pub fn set_resource_dir(dir: PathBuf) {
    let _ = RESOURCE_DIR.set(dir);
}

/// Locates the PDFium shared library without loading it.
///
/// Lookup order:
/// 1. `PDFIUM_PATH` — either the library file itself or a directory containing it.
/// 2. Tauri `resource_dir()` (if registered) and `resource_dir()/pdfium/`.
/// 3. `vendor/pdfium/bin/` under the crate root or workspace root (development builds).
/// 4. The executable's directory or `pdfium/` beside it (packaged builds), plus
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

    let mut directories = Vec::new();
    if let Some(res_dir) = RESOURCE_DIR.get() {
        directories.push(res_dir.clone());
        directories.push(res_dir.join("pdfium"));
        directories.push(res_dir.join("bin"));
    }

    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    directories.push(manifest_dir.join("vendor/pdfium/bin"));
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
    let fallback = directories
        .first()
        .cloned()
        .unwrap_or_else(|| PathBuf::from("."));
    Err(AppError::PdfiumNotFound(library_in(&fallback)))
}

fn library_in(directory: &Path) -> PathBuf {
    Pdfium::pdfium_platform_library_name_at_path(directory)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn library_in_preserves_special_characters_in_install_path() {
        let dir = PathBuf::from(r"C:\Users\Test User\Downloads\Exam #1 (50%)");
        let resolved = library_in(&dir);
        assert!(resolved.starts_with(&dir));
        assert!(!resolved.is_file());
    }

    #[test]
    fn locate_library_finds_bundled_pdfium_without_cwd() {
        let found = locate_library().expect("locate_library should resolve bundled PDFium");
        assert!(found.is_file());
    }
}
