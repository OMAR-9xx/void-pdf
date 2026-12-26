# rust-pdf-studio

A cross-platform, open-source desktop PDF reader, page organizer, and text editor written in Rust (`eframe`/`egui`, PDFium for rendering, `lopdf` for structural edits). The reading layout is inspired by Okular: document viewport, thumbnail sidebar, zoom/fit controls, and continuous scroll.

## Status

- Phase 1: project skeleton and PDFium smoke test.
- Phase 2: `pdf_ops` — pure-Rust, in-memory page operations (merge, split, remove, extract, reorder, duplicate, blank page) with lopdf tests and PDFium round-trip validation.

Features are being added phase by phase.

## Library overview

- `pdf_ops`: page manipulation on in-memory PDF bytes (`Vec<u8>`), no file or GUI access.
  Functions: `merge`, `split`, `extract`, `remove`, `reorder`, `duplicate`, `insert_blank_page`,
  `page_count`, plus page-range parsers for typed input such as `"1-3, 5"`.

## PDFium setup

Rendering uses the PDFium shared library at runtime, loaded dynamically. Download a prebuilt
binary from [bblanchon/pdfium-binaries](https://github.com/bblanchon/pdfium-binaries/releases)
and place it where the app looks for it:

| OS | Library name | Suggested location |
|----|--------------|--------------------|
| Windows | `pdfium.dll` | `vendor/pdfium/bin/pdfium.dll` |
| macOS | `libpdfium.dylib` | `vendor/pdfium/bin/libpdfium.dylib` |
| Linux | `libpdfium.so` | `vendor/pdfium/bin/libpdfium.so` |

Alternatively set `PDFIUM_PATH` to the library file or its containing directory. The app checks
`PDFIUM_PATH` first, then `vendor/pdfium/bin/`, then the executable's directory (or `pdfium/`
beside it).

```sh
# Windows (PowerShell)
curl.exe -L -o pdfium-win-x64.tgz "https://github.com/bblanchon/pdfium-binaries/releases/download/chromium/8230/pdfium-win-x64.tgz"
mkdir vendor/pdfium; tar -xzf pdfium-win-x64.tgz -C vendor/pdfium

# macOS (x64; use pdfium-mac-arm64.tgz on Apple Silicon)
curl -L -o pdfium-mac-x64.tgz "https://github.com/bblanchon/pdfium-binaries/releases/download/chromium/8230/pdfium-mac-x64.tgz"
mkdir -p vendor/pdfium && tar -xzf pdfium-mac-x64.tgz -C vendor/pdfium

# Linux
curl -L -o pdfium-linux-x64.tgz "https://github.com/bblanchon/pdfium-binaries/releases/download/chromium/8230/pdfium-linux-x64.tgz"
mkdir -p vendor/pdfium && tar -xzf pdfium-linux-x64.tgz -C vendor/pdfium
```

On Linux you may need `libstdc++` and the usual X11/Wayland development packages for the GUI.

Build note: the `x86_64-pc-windows-gnu` toolchain needs a MinGW `dlltool` (with its sibling
`as.exe`) on `PATH` to link the Windows crates. The MSVC toolchain only needs the Visual Studio
Build Tools "Desktop development with C++" workload.

Verify PDFium loads:

```sh
cargo run --example pdfium_smoke
```

## Testing

```sh
cargo test
```

The `pdfium_roundtrip_tests` integration test loads the output of every page operation back into
PDFium and checks page counts, page sizes and text extraction. It uses the same PDFium lookup as
the app; when the library is missing it prints a `SKIP` notice and passes. Set `PDFIUM_REQUIRE=1`
(for example in CI) to make a missing library a test failure instead.

## License

Dual-licensed under MIT OR Apache-2.0 (see `LICENSE-MIT` and `LICENSE-APACHE`).
