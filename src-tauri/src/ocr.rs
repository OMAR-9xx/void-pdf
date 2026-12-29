//! On-demand OCR backend for Void PDF.
//!
//! Windows uses the built-in WinRT `Windows.Media.Ocr` engine (no network, no
//! cloud calls). Other platforms expose stub functions returning a clear error
//! so the frontend can show Windows-only messaging.

use serde::{Deserialize, Serialize};
use void_pdf_core::ocr::{OcrCoverStyle, Standard14Font};

/// A Windows OCR recognizer language (e.g. `en-US`, `fr-FR`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrLanguageDto {
    pub tag: String,
    pub display_name: String,
}

/// Frontend input for the Cover & Replace style.
#[derive(Clone, Debug, Deserialize)]
pub struct OcrCoverStyleInput {
    pub bg_rgb: [f32; 3],
    pub fg_rgb: [f32; 3],
    pub font_family: String,
    pub font_size: f32,
}

impl OcrCoverStyleInput {
    /// Converts the IPC DTO into the core style struct, rejecting unknown fonts.
    pub fn into_style(self) -> Result<OcrCoverStyle, String> {
        let font_family = match self.font_family.as_str() {
            "Helvetica" => Standard14Font::Helvetica,
            "Helvetica-Bold" => Standard14Font::HelveticaBold,
            "Helvetica-Oblique" => Standard14Font::HelveticaOblique,
            "Helvetica-BoldOblique" => Standard14Font::HelveticaBoldOblique,
            "Times-Roman" => Standard14Font::TimesRoman,
            "Times-Bold" => Standard14Font::TimesBold,
            "Times-Italic" => Standard14Font::TimesItalic,
            "Times-BoldItalic" => Standard14Font::TimesBoldItalic,
            "Courier" => Standard14Font::Courier,
            "Courier-Bold" => Standard14Font::CourierBold,
            "Courier-Oblique" => Standard14Font::CourierOblique,
            "Courier-BoldOblique" => Standard14Font::CourierBoldOblique,
            other => return Err(format!("Unsupported font family: {other}")),
        };
        Ok(OcrCoverStyle {
            bg_rgb: self.bg_rgb,
            fg_rgb: self.fg_rgb,
            font_family,
            font_size: self.font_size,
        })
    }
}

/// One recognized word in original raster pixel coordinates (top-left origin).
#[derive(Clone, Debug, PartialEq)]
pub struct RawOcrWord {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub line_index: usize,
}

#[cfg(target_os = "windows")]
mod imp {
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::DataWriter;
    use windows::core::HSTRING;

    use super::{OcrLanguageDto, RawOcrWord};

    fn describe(context: &str, err: windows::core::Error) -> String {
        format!("{context}: {err}")
    }

    pub fn list_languages() -> Result<Vec<OcrLanguageDto>, String> {
        let languages = OcrEngine::AvailableRecognizerLanguages()
            .map_err(|err| describe("Could not list Windows OCR languages", err))?;
        let mut out = Vec::new();
        for language in languages {
            let tag = language
                .LanguageTag()
                .map(|value| value.to_string())
                .unwrap_or_default();
            if tag.is_empty() {
                continue;
            }
            let display_name = language
                .DisplayName()
                .map(|value| value.to_string())
                .unwrap_or_default();
            let display_name = if display_name.is_empty() {
                tag.clone()
            } else {
                display_name
            };
            out.push(OcrLanguageDto { tag, display_name });
        }
        Ok(out)
    }

    fn create_engine(language_tag: Option<&str>) -> Result<OcrEngine, String> {
        if let Some(tag) = language_tag.map(str::trim).filter(|tag| !tag.is_empty()) {
            let language = Language::CreateLanguage(&HSTRING::from(tag))
                .map_err(|err| describe(&format!("Invalid OCR language \"{tag}\""), err))?;
            let supported = OcrEngine::IsLanguageSupported(&language)
                .map_err(|err| describe(&format!("Could not check OCR language \"{tag}\""), err))?;
            if !supported {
                return Err(format!(
                    "The Windows OCR language pack for \"{tag}\" is not installed. Open Windows \
                     Settings > Time & language > Language & region to install it."
                ));
            }
            return OcrEngine::TryCreateFromLanguage(&language)
                .map_err(|err| describe(&format!("Could not start OCR for \"{tag}\""), err));
        }

        OcrEngine::TryCreateFromUserProfileLanguages().map_err(|_| {
            "No Windows OCR language packs are installed. Open Windows Settings > Time & \
             language > Language & region and add a language with optical character \
             recognition support."
                .to_string()
        })
    }

    pub fn run_ocr(
        bgra: &[u8],
        width: u32,
        height: u32,
        language_tag: Option<&str>,
    ) -> Result<Vec<RawOcrWord>, String> {
        if width == 0 || height == 0 {
            return Err("OCR image has zero dimensions".to_string());
        }
        let expected = (width as usize)
            .checked_mul(height as usize)
            .and_then(|pixels| pixels.checked_mul(4))
            .ok_or_else(|| "OCR image is too large".to_string())?;
        if bgra.len() < expected {
            return Err(format!(
                "OCR image buffer has {} bytes, expected {expected}",
                bgra.len()
            ));
        }
        let engine = create_engine(language_tag)?;

        let max_dim = OcrEngine::MaxImageDimension()
            .map_err(|err| describe("Could not query Windows OCR image limits", err))?
            .max(1);
        let (proc_width, proc_height, proc_bgra) = if width > max_dim || height > max_dim {
            let scale = (max_dim as f32 / width.max(height) as f32).min(1.0);
            let target_width = ((width as f32 * scale).round() as u32).clamp(1, max_dim);
            let target_height = ((height as f32 * scale).round() as u32).clamp(1, max_dim);
            let resized = downscale_bgra(
                &bgra[..expected],
                width,
                height,
                target_width,
                target_height,
            );
            (target_width, target_height, resized)
        } else {
            (width, height, bgra[..expected].to_vec())
        };
        let mut proc_bgra = proc_bgra;
        for px in proc_bgra.as_chunks_mut::<4>().0 {
            // OCR runs on opaque rendered pages; force opaque alpha for Premultiplied BGRA8.
            px[3] = 255;
        }

        let writer = DataWriter::new().map_err(|err| describe("OCR buffer setup failed", err))?;
        writer
            .WriteBytes(&proc_bgra)
            .map_err(|err| describe("OCR buffer write failed", err))?;
        let buffer = writer
            .DetachBuffer()
            .map_err(|err| describe("OCR buffer detach failed", err))?;
        let bitmap = SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
            &buffer,
            BitmapPixelFormat::Bgra8,
            proc_width as i32,
            proc_height as i32,
            BitmapAlphaMode::Premultiplied,
        )
        .map_err(|err| describe("Could not create OCR bitmap", err))?;

        let operation = engine
            .RecognizeAsync(&bitmap)
            .map_err(|err| describe("Windows OCR failed to start", err))?;
        let result = operation
            .join()
            .map_err(|err| describe("Windows OCR failed", err))?;

        let scale_x = width as f32 / proc_width as f32;
        let scale_y = height as f32 / proc_height as f32;
        let lines = result
            .Lines()
            .map_err(|err| describe("Windows OCR returned no lines", err))?;
        let mut words = Vec::new();
        for (line_index, line) in lines.into_iter().enumerate() {
            let line_words = line
                .Words()
                .map_err(|err| describe("Windows OCR line words unavailable", err))?;
            for word in line_words {
                let text = word
                    .Text()
                    .map_err(|err| describe("Windows OCR word text unavailable", err))?
                    .to_string();
                if text.trim().is_empty() {
                    continue;
                }
                let rect = word
                    .BoundingRect()
                    .map_err(|err| describe("Windows OCR word bounds unavailable", err))?;
                if rect.Width <= 0.0 || rect.Height <= 0.0 {
                    continue;
                }
                words.push(RawOcrWord {
                    text,
                    x: rect.X * scale_x,
                    y: rect.Y * scale_y,
                    width: rect.Width * scale_x,
                    height: rect.Height * scale_y,
                    line_index,
                });
            }
        }
        Ok(words)
    }

    fn downscale_bgra(
        src: &[u8],
        src_width: u32,
        src_height: u32,
        dst_width: u32,
        dst_height: u32,
    ) -> Vec<u8> {
        let mut out = vec![0u8; dst_width as usize * dst_height as usize * 4];
        let sx = src_width as f32 / dst_width as f32;
        let sy = src_height as f32 / dst_height as f32;
        for y in 0..dst_height {
            let fy = ((y as f32 + 0.5) * sy - 0.5).clamp(0.0, (src_height - 1) as f32);
            let y0 = fy.floor() as u32;
            let y1 = (y0 + 1).min(src_height - 1);
            let wy = fy - y0 as f32;
            for x in 0..dst_width {
                let fx = ((x as f32 + 0.5) * sx - 0.5).clamp(0.0, (src_width - 1) as f32);
                let x0 = fx.floor() as u32;
                let x1 = (x0 + 1).min(src_width - 1);
                let wx = fx - x0 as f32;
                let dst = ((y * dst_width + x) * 4) as usize;
                for channel in 0..4 {
                    let p00 = src[((y0 * src_width + x0) * 4) as usize + channel] as f32;
                    let p10 = src[((y0 * src_width + x1) * 4) as usize + channel] as f32;
                    let p01 = src[((y1 * src_width + x0) * 4) as usize + channel] as f32;
                    let p11 = src[((y1 * src_width + x1) * 4) as usize + channel] as f32;
                    let top = p00 + (p10 - p00) * wx;
                    let bottom = p01 + (p11 - p01) * wx;
                    out[dst + channel] =
                        (top + (bottom - top) * wy).round().clamp(0.0, 255.0) as u8;
                }
            }
        }
        out
    }

    pub fn open_settings() -> Result<(), String> {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:regionlanguage"])
            .spawn()
            .map(|_| ())
            .map_err(|err| format!("Could not open Windows language settings: {err}"))
    }
}

#[cfg(target_os = "windows")]
pub use imp::{list_languages, open_settings, run_ocr};

#[cfg(not(target_os = "windows"))]
pub fn list_languages() -> Result<Vec<OcrLanguageDto>, String> {
    Err("Windows OCR is only available on Windows".to_string())
}

#[cfg(not(target_os = "windows"))]
pub fn run_ocr(
    _bgra: &[u8],
    _width: u32,
    _height: u32,
    _language_tag: Option<&str>,
) -> Result<Vec<RawOcrWord>, String> {
    Err("Windows OCR is only available on Windows".to_string())
}

#[cfg(not(target_os = "windows"))]
pub fn open_settings() -> Result<(), String> {
    Err("Windows OCR settings are only available on Windows".to_string())
}
