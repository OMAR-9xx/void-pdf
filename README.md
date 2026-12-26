# rust-pdf-studio

A cross-platform, open-source desktop PDF reader, page organizer, and text editor written in Rust (`eframe`/`egui`, PDFium for rendering, `lopdf` for structural edits). The reading layout is inspired by Okular: document viewport, thumbnail sidebar, zoom/fit controls, and continuous scroll.

## Status

Phase 1: project skeleton and PDFium smoke test. Features are being added phase by phase.

## PDFium setup

Rendering uses the PDFium shared library at runtime, loaded dynamically. Download a prebuilt
binary from [bblanchon/pdfium-binaries](https://github.com/bblanchon/pdfium-binaries/releases)
and place it where the app looks for it:

| OS | Library name | Suggested location |
|----|--------------|--------------------|
| Windows | `pdfium.dll` | `vendor/pdfium/bin/pdfium.dll` |
| macOS | `libpdfium.dylib` | `vendor/pdfium/bin/libpdfium.dylib` |
| Linux | `libpdfium.so` | `vendor/pdfium/bin/libpdfium.so` |

Alternatively set `PDFIUM_PATH` to the library file or its containing directory.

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

## License

Dual-licensed under MIT OR Apache-2.0 (see `LICENSE-MIT` and `LICENSE-APACHE`).
