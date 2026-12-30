#!/usr/bin/env node
// Deterministic, zero-dependency generator for Void PDF torture-corpus fixtures.
// Run: node tests/fixtures/generate-fixtures.mjs

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT_DIR = dirname(fileURLToPath(import.meta.url));

/** Assemble a minimal PDF 1.5 with exact byte offsets (deterministic, no timestamps). */
function buildPdf(objects) {
  const chunks = ["%PDF-1.5\n%\xE2\xE3\xCF\xD3\n"];
  let offset = Buffer.byteLength(chunks[0], "latin1");
  const offsets = [0];

  for (let i = 0; i < objects.length; i++) {
    const entry = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    offsets.push(offset);
    chunks.push(entry);
    offset += Buffer.byteLength(entry, "latin1");
  }

  const xrefOffset = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer =
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n` +
    `startxref\n${xrefOffset}\n%%EOF\n`;
  chunks.push(xref, trailer);

  return Buffer.concat(chunks.map((c) => Buffer.from(c, "latin1")));
}

function streamObj(body) {
  const len = Buffer.byteLength(body, "latin1");
  return `<< /Length ${len} >>\nstream\n${body}\nendstream`;
}

function hexEncode(bytes) {
  return `<${bytes.map((b) => b.toString(16).padStart(2, "0")).join("")}>`;
}

function helveticaWidth(ch) {
  switch (ch) {
    case " ": return 278;
    case "'": return 191;
    case "(":
    case ")":
    case "-": return 333;
    case ".":
    case ":":
    case ",": return 278;
    case "i":
    case "l":
    case "j": return 222;
    case "f":
    case "t": return 278;
    case "r": return 333;
    case "c":
    case "s":
    case "k":
    case "v":
    case "x":
    case "y":
    case "z":
    case "ç": return 500;
    case "m": return 833;
    case "w": return 722;
    case "I": return 278;
    case "J": return 500;
    case "L": return 556;
    case "M": return 833;
    case "W": return 944;
    case "T":
    case "F":
    case "S":
    case "Z": return 611;
    case "\uFB01": return 500; // fi ligature
    case "\uFB02": return 500; // fl ligature
    case "\u2192": return 1000; // right arrow in Symbol
    default:
      if (ch >= "0" && ch <= "9") return 556;
      if (ch >= "A" && ch <= "Z") return 667;
      return 556;
  }
}

const WINANSI_MAP = new Map([
  ["é", 0xe9],
  ["è", 0xe8],
  ["à", 0xe0],
  ["ç", 0xe7],
  ["ô", 0xf4],
  ["ê", 0xea],
  ["\uFB01", 0x80], // custom /Differences /fi
  ["\uFB02", 0x81], // custom /Differences /fl
]);

function encodeTextBytes(word) {
  const bytes = [];
  for (const ch of word) {
    if (WINANSI_MAP.has(ch)) {
      bytes.push(WINANSI_MAP.get(ch));
    } else {
      const code = ch.codePointAt(0);
      if (code >= 0x20 && code <= 0x7e) {
        bytes.push(code);
      } else {
        throw new Error(`Unsupported char U+${code.toString(16)} in fixture text: ${word}`);
      }
    }
  }
  return bytes;
}

function toUnicodeLatin() {
  return streamObj(
    [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin",
      "begincmap",
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
      "/CMapName /VoidLatin-UCS def",
      "/CMapType 2 def",
      "1 begincodespacerange",
      "<00> <FF>",
      "endcodespacerange",
      "8 beginbfchar",
      "<80> <FB01>",
      "<81> <FB02>",
      "<E0> <00E0>",
      "<E7> <00E7>",
      "<E8> <00E8>",
      "<E9> <00E9>",
      "<EA> <00EA>",
      "<F4> <00F4>",
      "endbfchar",
      "endcmap",
      "CMapName currentdict /CMap defineresource pop",
      "end",
      "end",
    ].join("\n"),
  );
}

function toUnicodeSymbol() {
  return streamObj(
    [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin",
      "begincmap",
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
      "/CMapName /VoidSymbol-UCS def",
      "/CMapType 2 def",
      "1 begincodespacerange",
      "<00> <FF>",
      "endcodespacerange",
      "1 beginbfchar",
      "<AE> <2192>",
      "endbfchar",
      "endcmap",
      "CMapName currentdict /CMap defineresource pop",
      "end",
      "end",
    ].join("\n"),
  );
}

// ---------------------------------------------------------------------------
// 1. chromium-flipped-ctm.pdf
// Top-level `0.25 0 0 -0.25 0 792 cm`, subset fonts (`ABCDEF+...`), dark heading
// and multi-word lines modeled after Chromium/Skia PDF exports.
// ---------------------------------------------------------------------------
function generateChromiumFlippedCtm() {
  const lines = [
    // Coordinates in 4x flipped Chromium space (x = pt*4, y = (792-pt)*4, size = pt*4).
    "q",
    "0.25 0 0 -0.25 0 792 cm",
    "1 1 1 rg 0 0 2448 3168 re f",
    "0.08 0.08 0.08 rg",
    "BT /F2 96 Tf 1 0 0 -1 288 440 Tm (Architecture Overview) Tj ET",
    "0.12 0.12 0.12 rg",
    "BT /F1 56 Tf 1 0 0 -1 288 600 Tm (Desktop rendering checks verify color and font edits.) Tj ET",
    "BT /F1 56 Tf 1 0 0 -1 288 710 Tm (Subset fonts under flipped transforms remain editable.) Tj ET",
    "BT /F1 56 Tf 1 0 0 -1 288 820 Tm (Partial word styling preserves adjacent glyph segments.) Tj ET",
    "Q",
  ];

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /BCDEFG+Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    streamObj(lines.join("\n")),
  ];
  return buildPdf(objects);
}

// ---------------------------------------------------------------------------
// 2. mixed-style-unicode-ligatures.pdf
// Mixed bold + italic inline runs, French accents (é, à), arrows (→), and real
// fi/fl ligatures (U+FB01 / U+FB02) placed as separate glyph/word operators.
// ---------------------------------------------------------------------------
function generateMixedStyleUnicodeLigatures() {
  const ops = [];
  ops.push("1 1 1 rg 0 0 1000 792 re f");
  ops.push("0.08 0.08 0.08 rg");

  function emitLine(y, words, size = 12) {
    let x = 72;
    for (const [font, word] of words) {
      if (font === "FS") {
        // Right arrow in Symbol font (0xAE -> ToUnicode U+2192).
        ops.push(`BT /FS ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td <ae> Tj ET`);
        x += 1.0 * size + 4.0;
        continue;
      }
      const hex = hexEncode(encodeTextBytes(word));
      ops.push(`BT /${font} ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td ${hex} Tj ET`);
      let width = 0;
      for (const ch of word) {
        width += (helveticaWidth(ch) / 1000) * size;
      }
      if (font === "F2") width *= 1.08;
      x += width + 4.0;
    }
  }

  emitLine(700, [
    ["F2", "Conditions"],
    ["F3", "d'optimalité"],
    ["F1", ":"],
    ["F1", "(1)"],
    ["F2", "sous-structure"],
    ["F1", "optimale"],
    ["F1", "et"],
    ["F2", "(2)"],
    ["F3", "propriété"],
    ["F1", "du"],
    ["F2", "choix"],
    ["F3", "glouton"],
    ["F1", "optimal"],
    ["F1", "(le"],
    ["F2", "meilleur"],
  ]);
  emitLine(680, [
    ["F1", "choix"],
    ["F3", "local"],
    ["F2", "appartient"],
    ["F1", "à"],
    ["F1", "une"],
    ["F2", "solution"],
    ["F3", "globale"],
    ["F1", "optimale)."],
  ]);
  emitLine(660, [
    ["F1", "6"],
    ["F2", "étapes"],
    ["FS", "\u2192"],
    ["F2", "dé\uFB01nir"],
    ["F1", "le"],
    ["F3", "critère"],
    ["F1", "d'optimisation"],
    ["F1", "puis"],
    ["F2", "identi\uFB01er"],
    ["F1", "et"],
    ["F3", "véri\uFB01er"],
    ["F1", "la"],
    ["F1", "solution"],
    ["F2", "\uFB01nale"],
  ]);
  emitLine(640, [
    ["F1", "Contrôle"],
    ["F1", "de"],
    ["F3", "\uFB02ux"],
    ["FS", "\u2192"],
    ["F2", "ré\uFB02exion"],
    ["F1", "globale"],
    ["F1", "et"],
    ["F3", "véri\uFB01cation"],
    ["F1", "complète."],
  ]);

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1000 792] /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R /FS 7 0 R >> >> /Contents 11 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding 8 0 R /ToUnicode 9 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding 8 0 R /ToUnicode 9 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding 8 0 R /ToUnicode 9 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Symbol /ToUnicode 10 0 R >>",
    "<< /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [ 128 /fi /fl ] >>",
    toUnicodeLatin(),
    toUnicodeSymbol(),
    streamObj(ops.join("\n")),
  ];
  return buildPdf(objects);
}

// ---------------------------------------------------------------------------
// 3. two-column-tight-leading.pdf
// Two adjacent columns with tight vertical leading (10pt font, 11.5pt leading).
// ---------------------------------------------------------------------------
function generateTwoColumnTightLeading() {
  const ops = [];
  ops.push("1 1 1 rg 0 0 612 792 re f");
  ops.push("0.1 0.1 0.1 rg");

  const leftLines = [
    "Left column line one alpha",
    "Left column line two beta",
    "Left column line three gamma",
    "Left column line four delta",
    "Left column line five epsilon",
    "Left column line six zeta",
    "Left column line seven eta",
    "Left column line eight theta",
  ];
  const rightLines = [
    "Right column line one first",
    "Right column line two second",
    "Right column line three third",
    "Right column line four fourth",
    "Right column line five fifth",
    "Right column line six sixth",
    "Right column line seven seventh",
    "Right column line eight eighth",
  ];

  const startY = 720;
  const leading = 11.5;
  for (let i = 0; i < leftLines.length; i++) {
    const y = (startY - i * leading).toFixed(2);
    ops.push(`BT /F1 10 Tf 48 ${y} Td (${leftLines[i]}) Tj ET`);
    ops.push(`BT /F1 10 Tf 308 ${y} Td (${rightLines[i]}) Tj ET`);
  }

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    streamObj(ops.join("\n")),
  ];
  return buildPdf(objects);
}

mkdirSync(OUT_DIR, { recursive: true });
const fixtures = [
  ["chromium-flipped-ctm.pdf", generateChromiumFlippedCtm()],
  ["mixed-style-unicode-ligatures.pdf", generateMixedStyleUnicodeLigatures()],
  ["two-column-tight-leading.pdf", generateTwoColumnTightLeading()],
];
for (const [name, data] of fixtures) {
  const path = join(OUT_DIR, name);
  writeFileSync(path, data);
  console.log(`Generated ${name} (${data.length} bytes)`);
}
