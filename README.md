<p align="center">
  <img src="src-tauri/app-icon.png" alt="Void PDF Logo" width="96" height="96">
</p>

<h1 align="center">Void PDF</h1>

<p align="center">
  <strong>A fast, zero-bloat, macOS-inspired PDF studio built natively for Windows</strong>
</p>

<p align="center">
  Read, search, annotate, organize, OCR, and edit PDFs completely offline — in a ~6 MB native app.<br>
  Powered by Rust, PDFium, and Tauri 2. No Electron, no subscriptions, no cloud uploads.
</p>

<p align="center">
  <a href="https://github.com/OMAR-9xx/void-pdf/releases/latest"><img src="https://img.shields.io/github/v/release/OMAR-9xx/void-pdf?style=for-the-badge&color=5291F8" alt="Latest Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6?style=for-the-badge&logo=windows&logoColor=white" alt="Windows 10/11">
  <img src="https://img.shields.io/badge/Built%20With-Rust%20%2B%20Tauri%202-orange?style=for-the-badge&logo=rust&logoColor=white" alt="Rust + Tauri 2">
</p>

<p align="center">
  <a href="#installation">Download</a> ·
  <a href="#features">Features</a> ·
  <a href="#offline-ocr">Offline OCR</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#building-from-source">Build from Source</a>
</p>


<p align="center">
  <img src="assets/Capture.png" alt="Void PDF workspace preview" width="900">
</p>

---

## Why Void PDF?

Everyday PDF work on Windows usually forces a bad trade-off:

- **Browser viewers** open fast, but can't edit text, reorder pages, merge files, or OCR a scanned exam packet.
- **Legacy desktop suites** eat hundreds of megabytes of RAM, nag for monthly subscriptions, and bury simple tools under cluttered ribbons.
- **Online PDF tools** require uploading private contracts, invoices, or lecture notes to someone else's server.

**Void PDF** brings the calm, tactile feel of macOS Preview to Windows—backed by a native Rust + PDFium engine that launches instantly, stays lightweight, and handles real PDF editing locally on your machine.

---

## How It Compares

| | Void PDF | Browser PDF Viewer | Traditional Desktop Suites |
|---|---|---|---|
| **Installer Size** | **~6 MB** (NSIS) / **~8.4 MB** (MSI) | Built-in | 300 MB – 1+ GB |
| **Editing & Annotations** | Real content-stream text edits, 12 fonts, custom RGB, `/Annots` | Read-only / basic ink | Paywalled behind subscriptions |
| **Page Organization** | Rotate, delete, drag-reorder, split, merge | None | Paywalled |
| **Scanned PDF OCR** | Built-in offline Windows WinRT OCR (zero extra download) | None | Paid add-on / heavy install |
| **Privacy** | **100% offline** — files never leave your PC | Local | Cloud sync & telemetry |
| **Pricing** | **Free & open source** | Free | Monthly subscription |

---

## Features

| Area | What You Can Do |
|---|---|
| **Reading & Navigation** | Multi-tab workspace, smooth 60fps cursor-anchored zoom, Single & Two-Page spread view, Thumbnails & Outline/Bookmarks sidebar, clickable PDF links (external & internal), `Ctrl+G` quick page jump, Spacebar/middle-click pan, and an optional **Dark Paper** night-reading filter. |
| **Search & Selection** | Native PDFium word-level search (`Ctrl+F`) with clean merged highlights, plus Reading-Mode drag/double-click selection (`Ctrl+C`) and a frosted-glass right-click menu (**Copy**, **Search**, **Highlight**, **Underline**, **Edit This Text**). |
| **Live Text Editing** | Edit existing PDF text directly in the content stream or insert new text boxes with all 12 Standard-14 fonts (Sans, Serif, Mono + **Bold** / *Italic*), custom point sizes (`6–144 pt`), full RGB color picker, and multi-step Undo/Redo (`Ctrl+Z` / `Ctrl+Y`). |
| **ISO Markup Annotations** | Highlight, Underline, and Strikethrough with curated swatches or any custom RGB color—written as standards-compliant `/Annots` that render identically in Adobe, Chrome, Edge, and Preview, with click/right-click removal. |
| **Page Organizer & Tools** | Rotate (`90°/180°/270°`), delete, and drag-and-drop reorder pages live in the sidebar; split/extract custom page ranges (`1-3, 5, 8-10`); merge multiple PDFs; export pages as high-DPI PNGs; and print chrome-free (`Ctrl+P`). |
| **Windows Integration** | Native `.pdf` file association (double-click any PDF in Explorer to open in a single window), drag-and-drop onto the window, Recent Files list, per-file remembered scroll/zoom, and optional session restore on launch. |
| **Themes** | Restraint-first macOS aesthetic with **Dark**, **Light**, and **High Contrast** modes. |

---

## Offline OCR

Scanned lecture notes, forms, and exam packets are flat images with no selectable text. Void PDF solves this **without modifying a single pixel of your original scan**:

- **Zero-bloat engine:** Uses Windows 10/11's built-in **WinRT OCR** locally—no 40 MB model downloads or cloud APIs.
- **Non-destructive `3 Tr` text layer:** When a scanned page is detected, a subtle banner offers to run OCR on the current page or entire document, injecting an invisible PDF text layer aligned to every word so **Copy**, **Search**, **Highlight**, and **Underline** work immediately (and persist if you Save).
- **Cover & Replace editing:** Need to fix a typo on a scan? Edit Mode samples the surrounding paper color to cleanly patch the word and place crisp vector text on top—fully reversible with `Ctrl+Z`.
- **Multilingual:** Automatically uses your installed Windows OCR language packs, with a one-click shortcut to Windows Language Settings if you want to add another language.

---

## Installation

### Download for Windows (Recommended)

Grab the latest installer from [**GitHub Releases**](https://github.com/OMAR-9xx/void-pdf/releases/latest):

| Installer | Best For |
|---|---|
| `Void PDF_1.0.0_x64-setup.exe` (~6 MB) | Standard Windows 10/11 install (NSIS, registers `.pdf` association) |
| `Void PDF_1.0.0_x64_en-US.msi` (~8.4 MB) | Enterprise / MSI deployment |

`pdfium.dll` is bundled inside the installer—no extra runtimes or dependencies required.

> **Windows SmartScreen notice:** Because v1.0.0 is an independent open-source build without a paid code-signing certificate, Windows Defender SmartScreen may show *"Windows protected your PC"* on first run. Click **More info → Run anyway**, or verify by building from source below.

---

## Keyboard Shortcuts

<details>
<summary>Click to view all keyboard shortcuts</summary>

| Action | Shortcut |
|---|---|
| Open PDF | `Ctrl + O` |
| Save / Save As | `Ctrl + S` / `Ctrl + Shift + S` |
| Print | `Ctrl + P` |
| Close Active Tab | `Ctrl + W` |
| Find in Document | `Ctrl + F` |
| Jump to Page | `Ctrl + G` |
| Toggle Edit Mode | `Ctrl + E` |
| Undo / Redo | `Ctrl + Z` / `Ctrl + Y` |
| Copy Selected Text | `Ctrl + C` |
| Zoom In / Out / Reset | `Ctrl + +` / `Ctrl + -` / `Ctrl + 0` (or `Ctrl + Scroll`) |
| Pan Page | Hold `Space` + Drag (or Middle-Click Drag) |
| Open Settings | `Ctrl + ,` |

</details>

---

## Architecture

Void PDF separates pure PDF processing from the desktop shell so the core engine stays fast, testable, and independent of UI frameworks:

```text
void-pdf/
├── crates/void-pdf-core/   # Pure Rust PDF engine (PDFium render/search/links/outline + lopdf edits, annotations, page ops, OCR layer)
├── src-tauri/              # Tauri 2 host, IPC commands, single-instance .pdf handler, Windows WinRT OCR runner, MSI/NSIS bundler
└── src/                    # React + TypeScript + Tailwind UI with semantic design tokens
```

---

## Privacy & File Safety

- **100% Local & Offline:** Void PDF makes zero network requests and sends zero telemetry. Your documents never leave your disk.
- **Atomic Safe Saves:** Writing a modified PDF uses a `.tmp` / `.bak` atomic swap so a power loss or locked file never corrupts your original document.
- **Non-Destructive by Default:** Opening a PDF or running OCR stays in memory until you explicitly save, with an unsaved-changes guard when closing tabs or the window.

---

## Building from Source

<details>
<summary>Developer setup instructions (Windows)</summary>

### Prerequisites
- [Rust](https://rustup.rs/) (stable toolchain)
- [Node.js](https://nodejs.org/) (v20+)
- Windows 10/11 with WebView2 Runtime (pre-installed on Windows 11)
- `pdfium.dll` (x64) placed in `vendor/` (or pointed to via `PDFIUM_DYNAMIC_LIB_PATH`)

### Run in Development
```bash
git clone [https://github.com/OMAR-9xx/void-pdf.git](https://github.com/OMAR-9xx/void-pdf.git)
cd void-pdf
npm install
npm run tauri dev
```

### Run Tests & Checks
```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
PDFIUM_REQUIRE=1 cargo test --workspace
npm test
```

### Build Windows Installers (MSI & NSIS)
```bash
npm run tauri build
```

</details>


## Author & Contributing

Built by [**@OMAR-9xx**](https://github.com/OMAR-9xx).

Bug reports, edge-case PDFs, and feature suggestions are welcome via [GitHub Issues](https://github.com/OMAR-9xx/void-pdf/issues). If Void PDF saves you from a bloated PDF reader, consider giving the repo a ⭐!

## License

Released under the [MIT License](LICENSE).