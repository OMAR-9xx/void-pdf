# Void PDF

A cross-platform desktop PDF reader, page organizer, and text editor built with **Tauri 2** (Rust backend + React/TypeScript/Tailwind CSS frontend), **PDFium** for rendering, and **`lopdf`** for structural edits.

## Architecture (3-Layer Cargo Workspace)

- `crates/void-pdf-core/` — Pure-Rust domain engine (zero Tauri, WebView, or GUI deps):
  - `pdf_ops`: in-memory page operations (`merge`, `split`, `extract`, `remove`, `reorder`, `duplicate`, `insert_blank_page`, `page_count`, page-range parser).
  - `renderer`: pure coordinate math (`coords`), bounded LRU PNG cache keyed by `(doc_id, page_index, scale_bucket)`, and dedicated single-threaded PDFium `RenderWorker` holding multiple open documents (`HashMap<DocId, PdfDocument>`).
  - `zoom`: deterministic horizontal & vertical zoom-anchor scroll math and continuous page layout helpers.
  - `state`: pure `TabManager` / `DocumentTabModel` state model.
- `src-tauri/` — Thin Tauri 2 shell:
  - IPC commands: `open_document`, `close_document`, `get_document_info`, `pick_pdf_files`.
  - Custom binary protocol: `voidpdf://localhost/page/{doc_id}/{page_index}/{scale_percent}` (serves cached PNGs directly to the WebView; never base64 over JSON).
  - Native Windows drag-and-drop file path forwarding (`dragDropEnabled: true`).
- `src/` — Declarative React + TypeScript + Vite + Tailwind CSS UI:
  - Semantic CSS custom-property theme system (`data-theme="dark" | "light" | "high-contrast"`).
  - Multi-tab bar (`Ctrl+O` open, `Ctrl+W` close, `Ctrl+Tab`/`Ctrl+Shift+Tab` cycle, middle-click close, path deduplication).
  - Zoom preset dropdown (`25%`–`400%`, Fit Width, Fit Page, Actual Size `Ctrl+0`) with CSS-scaled 60fps preview and 150ms debounced high-DPI re-rasterization.
  - `IntersectionObserver`-virtualized page viewport and thumbnail sidebar.

## PDFium setup

Download a prebuilt PDFium binary from [bblanchon/pdfium-binaries](https://github.com/bblanchon/pdfium-binaries/releases) and place it at:

| OS | Library name | Suggested location |
|----|--------------|--------------------|
| Windows | `pdfium.dll` | `vendor/pdfium/bin/pdfium.dll` |
| macOS | `libpdfium.dylib` | `vendor/pdfium/bin/libpdfium.dylib` |
| Linux | `libpdfium.so` | `vendor/pdfium/bin/libpdfium.so` |

Alternatively set `PDFIUM_PATH` to the library file or its containing directory.

## Development

```sh
npm install
npm run tauri dev
```

For fast UI-only live preview with Vite HMR (no Rust recompile):

```sh
npm run dev
```

## Verification

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
PDFIUM_REQUIRE=1 cargo test --workspace
npm test
npm run build
```

## Keyboard Shortcuts

- `Ctrl+O` — Open PDF(s) in new tab(s)
- `Ctrl+W` — Close active tab
- `Ctrl+Tab` / `Ctrl+Shift+Tab` — Cycle tabs
- `+` / `-` or `Ctrl + Wheel` — Zoom in/out (anchored around center or cursor)
- `Ctrl+0` — Actual size (100%)
- `PgUp` / `PgDn` / Arrow keys / `Home` / `End` — Navigate pages
- `F5` — Cycle Dark / Light / High-Contrast theme

## License

Dual-licensed under MIT OR Apache-2.0 (see `LICENSE-MIT` and `LICENSE-APACHE`).
