//! Targeted stall probe for the reported `void_pdf_showcase.pdf` freeze.
//! Skips unless the showcase PDF is pointed to by `VOID_PDF_SHOWCASE`.

use std::error::Error;
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use void_pdf_core::pdfium::locate_library;
use void_pdf_core::renderer::RenderWorker;

type TestResult<T = ()> = Result<T, Box<dyn Error>>;

const STEP_TIMEOUT: Duration = Duration::from_secs(5);

#[test]
fn showcase_operations_finish_within_five_seconds() -> TestResult {
    let Some(path) = std::env::var_os("VOID_PDF_SHOWCASE").map(PathBuf::from) else {
        eprintln!("SKIP showcase probe: VOID_PDF_SHOWCASE is not set");
        return Ok(());
    };
    if locate_library().is_err() {
        eprintln!("SKIP showcase probe: PDFium unavailable");
        return Ok(());
    }

    let (tx, rx) = mpsc::channel::<(&'static str, Result<(), String>)>();
    let worker_path = path.clone();
    let handle = std::thread::spawn(move || {
        let result = (|| -> TestResult {
            let worker = RenderWorker::spawn()?;
            let started = Instant::now();
            let meta = worker.open_document(1, worker_path)?;
            let _ = tx.send(("open_document", Ok(())));
            eprintln!("open_document: {:?}", started.elapsed());

            for (index, page) in meta.pages.iter().enumerate() {
                let width = (page.geometry.display_width() * 2.04 * 1.25).round() as u32;
                let started = Instant::now();
                let _ = worker.render_page_png_with_width(1, index, 204, Some(width))?;
                eprintln!("render_page {index}: {:?}", started.elapsed());
                let _ = tx.send(("render_page", Ok(())));

                let started = Instant::now();
                let map = worker.extract_page_text(1, index)?;
                eprintln!(
                    "extract_page_text {index}: {:?} ({} spans)",
                    started.elapsed(),
                    map.spans.len()
                );
                let _ = tx.send(("extract_page_text", Ok(())));

                let started = Instant::now();
                let _ = worker.detect_page_ocr_status(1, index)?;
                eprintln!("detect_page_ocr_status {index}: {:?}", started.elapsed());
                let _ = tx.send(("detect_page_ocr_status", Ok(())));
            }

            let started = Instant::now();
            let _ = worker.get_outline(1)?;
            eprintln!("get_outline: {:?}", started.elapsed());
            let _ = tx.send(("get_outline", Ok(())));
            worker.shutdown();
            Ok(())
        })();
        if let Err(err) = result {
            let _ = tx.send(("failed", Err(err.to_string())));
        }
    });

    let mut steps = 0;
    loop {
        match rx.recv_timeout(STEP_TIMEOUT) {
            Ok((name, Ok(()))) => {
                steps += 1;
                if name == "get_outline" {
                    break;
                }
            }
            Ok((_, Err(err))) => return Err(err.into()),
            Err(err) => return Err(format!("stalled after {steps} steps: {err}").into()),
        }
    }
    handle.join().map_err(|_| "probe thread panicked")?;
    Ok(())
}
