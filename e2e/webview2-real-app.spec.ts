import { test, expect, chromium, type Browser, type Page } from "@playwright/test";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const ARTIFACTS_DIR = path.join(import.meta.dirname, "artifacts");
const MIXED_FIXTURE = path.join(REPO_ROOT, "tests", "fixtures", "mixed-style-unicode-ligatures.pdf");
const CHROMIUM_FIXTURE = path.join(REPO_ROOT, "tests", "fixtures", "chromium-flipped-ctm.pdf");

function resolveAppBinary(): string {
  if (process.env.VOID_PDF_BIN) {
    if (!existsSync(process.env.VOID_PDF_BIN)) {
      throw new Error(`VOID_PDF_BIN does not exist: ${process.env.VOID_PDF_BIN}`);
    }
    return process.env.VOID_PDF_BIN;
  }
  const candidates = [
    path.join(REPO_ROOT, "target", "release", "void-pdf-desktop.exe"),
    path.join(REPO_ROOT, "target", "debug", "void-pdf-desktop.exe"),
  ].filter((p) => existsSync(p));
  if (candidates.length === 0) {
    throw new Error(
      "No built void-pdf-desktop.exe found. Run `npm run tauri build -- --no-bundle` first.",
    );
  }
  // Pick the most recently modified binary so we always test the fresh build.
  candidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return candidates[0];
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to allocate free port")));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

async function waitForCdp(port: number, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const url = `http://127.0.0.1:${port}/json/version`;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // WebView2 not listening yet.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for WebView2 CDP endpoint on port ${port}`);
}

interface AppSession {
  proc: ChildProcess;
  browser: Browser;
  page: Page;
  userDataDir: string;
  errors: string[];
  close: () => Promise<void>;
}

async function launchRealApp(pdfPath: string): Promise<AppSession> {
  const bin = resolveAppBinary();
  const port = await getFreePort();
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), "void-pdf-wv2-"));

  // CDP flags are injected solely by the test runner — never in tauri.conf.json.
  const proc = spawn(bin, [pdfPath], {
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
      WEBVIEW2_USER_DATA_FOLDER: userDataDir,
    },
    stdio: "ignore",
    windowsHide: false,
  });

  const errors: string[] = [];
  let browser: Browser | undefined;
  try {
    await waitForCdp(port);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const context = browser.contexts()[0];
    let page = context.pages()[0];
    if (!page) {
      page = await context.waitForEvent("page", { timeout: 10_000 });
    }
    page.setDefaultTimeout(15_000);
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });
    page.on("pageerror", (err) => {
      errors.push(`pageerror: ${err.message}`);
    });
    await page.waitForLoadState("domcontentloaded");
    await expect(page.locator('img[alt="Page 1"]').first()).toBeVisible({ timeout: 20_000 });

    return {
      proc,
      browser,
      page,
      userDataDir,
      errors,
      close: async () => {
        try {
          await browser?.close();
        } catch {
          // Process may already be shutting down.
        }
        if (proc.exitCode === null && proc.pid) {
          try {
            // Kill the entire WebView2 child process tree so userDataDir unlocks immediately.
            execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
              stdio: "ignore",
            });
          } catch {
            proc.kill();
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 3_000);
            proc.once("exit", () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            rmSync(userDataDir, { recursive: true, force: true });
            break;
          } catch {
            await new Promise((r) => setTimeout(r, 200));
          }
        }
      },
    };
  } catch (err) {
    try {
      await browser?.close();
    } catch {
      // ignore
    }
    if (proc.exitCode === null) proc.kill();
    rmSync(userDataDir, { recursive: true, force: true });
    throw err;
  }
}

function readWindowsClipboard(): string {
  return execFileSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw",
    ],
    { encoding: "utf8" },
  );
}

interface RectBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

function rectsOverlapArea(a: RectBox, b: RectBox): number {
  const ox = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const oy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return ox * oy;
}

function assertNoStackedOrOverlappingLineRects(rects: RectBox[], label: string): void {
  const visible = rects.filter((r) => r.width > 1 && r.height > 1);
  expect(visible.length, `${label}: expected visible selection rects`).toBeGreaterThan(0);

  for (let i = 0; i < visible.length; i++) {
    for (let j = i + 1; j < visible.length; j++) {
      const a = visible[i];
      const b = visible[j];
      const overlapArea = rectsOverlapArea(a, b);
      if (overlapArea <= 1) continue;
      const minArea = Math.min(a.width * a.height, b.width * b.height);
      const ratio = overlapArea / Math.max(minArea, 1);
      expect(
        ratio,
        `${label}: duplicate/double-darkened overlapping rects detected (${JSON.stringify(a)} vs ${JSON.stringify(b)})`,
      ).toBeLessThan(0.15);
    }
  }
}

test.describe("Real Windows WebView2 E2E", () => {
  test.setTimeout(90_000);

  test.beforeAll(() => {
    mkdirSync(ARTIFACTS_DIR, { recursive: true });
  });

  test("1. Reading Mode drag copy + highlight rect geometry on mixed-style-unicode-ligatures.pdf", async () => {
    const app = await launchRealApp(MIXED_FIXTURE);
    try {
      const layer = app.page.locator('[data-testid="text-selection-layer-0"]');
      await expect(layer).toBeVisible();
      const spans = layer.locator("[data-span-key]");
      await expect(spans).toHaveCount(4);

      // Compute exact drag coordinates: from start of "et (2)" on line 1 to end of line 2.
      const dragCoords = await layer.evaluate((el) => {
        const nodes = Array.from(el.querySelectorAll<HTMLElement>("[data-span-key]"));
        const line1 = nodes.find((n) => (n.textContent ?? "").includes("et (2)"));
        const line2 = nodes.find((n) => (n.textContent ?? "").includes("choix local"));
        if (!line1 || !line2) return null;

        const text1 = line1.firstChild;
        const text2 = line2.firstChild;
        if (!(text1 instanceof Text) || !(text2 instanceof Text)) return null;

        const startIdx = (text1.textContent ?? "").indexOf("et (2)");
        const r1 = document.createRange();
        r1.setStart(text1, startIdx);
        r1.setEnd(text1, startIdx + 1);
        const startRect = r1.getBoundingClientRect();

        const r2 = document.createRange();
        r2.setStart(text2, Math.max(0, text2.length - 1));
        r2.setEnd(text2, text2.length);
        const endRect = r2.getBoundingClientRect();

        return {
          startX: startRect.left + 1,
          startY: startRect.top + startRect.height / 2,
          endX: endRect.right - 1,
          endY: endRect.top + endRect.height / 2,
        };
      });
      expect(dragCoords, "failed to locate line 1 & line 2 drag coords").not.toBeNull();

      const expectedClipboard =
        "et (2) propriété du choix glouton optimal (le meilleur\nchoix local appartient à une solution globale optimale).";

      // Test inside-line release (-1px) and right-margin overshoots (+4px, +20px) on line 2.
      for (const deltaX of [-1, 4, 20]) {
        const label = `line 1-2 drag (endRect.right ${deltaX >= 0 ? "+" : ""}${deltaX}px)`;
        await app.page.evaluate(() => window.getSelection()?.removeAllRanges());
        await app.page.mouse.move(dragCoords!.startX, dragCoords!.startY);
        await app.page.mouse.down();
        await app.page.mouse.move(dragCoords!.endX + 1 + deltaX, dragCoords!.endY, { steps: 12 });
        await app.page.mouse.up();

        const selectionState = await app.page.evaluate(() => {
          const sel = window.getSelection();
          const layerEl = document.querySelector<HTMLElement>('[data-testid="text-selection-layer-0"]');
          const layerRect = layerEl?.getBoundingClientRect() ?? null;
          if (!sel || sel.rangeCount === 0) {
            return { text: "", rects: [] as RectBox[], allRects: [] as RectBox[], layerRect };
          }
          const range = sel.getRangeAt(0);
          const allRects = Array.from(range.getClientRects()).map((r) => ({
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            width: r.width,
            height: r.height,
          }));
          return {
            text: sel.toString(),
            rects: allRects,
            allRects,
            layerRect: layerRect
              ? { left: layerRect.left, top: layerRect.top, right: layerRect.right, bottom: layerRect.bottom }
              : null,
          };
        });

        // No stray highlight rect (e.g. from a line-break separator) may appear near page (0, 0).
        if (selectionState.layerRect) {
          const { left: lx, top: ly } = selectionState.layerRect;
          const strayTopLeft = selectionState.allRects.filter(
            (r) =>
              (r.width > 0.5 || r.height > 0.5) &&
              r.left < lx + 20 &&
              r.top < ly + 20,
          );
          expect(
            strayTopLeft,
            `${label}: stray selection rect near page (0, 0): ${JSON.stringify(strayTopLeft)}`,
          ).toEqual([]);
        }

        if (deltaX === -1) {
          await app.page.screenshot({
            path: path.join(ARTIFACTS_DIR, "01-reading-mode-selection.png"),
          });
        }

        // Press real Ctrl+C and inspect the real Windows clipboard.
        await app.page.keyboard.press("Control+c");
        await new Promise((r) => setTimeout(r, 250));
        const normalized = readWindowsClipboard().replace(/\r\n/g, "\n").trim();

        expect(normalized, `${label}: clipboard mismatch`).toBe(expectedClipboard);
        expect(normalized, `${label}: missing whitespace between lines`).toMatch(
          /meilleur[\s\n]+choix local/,
        );
        expect(normalized).not.toContain("meilleurchoix");
        expect(normalized).not.toContain("olutioobale");

        // Check selection highlight rects have zero duplicate stacked / double-darkened boxes.
        assertNoStackedOrOverlappingLineRects(selectionState.rects, label);
      }

      // Also check per-token highlight rects around fi, propr, gl, opt on the page.
      const tokenRects = await layer.evaluate((el) => {
        const targets = ["fi", "propr", "gl", "opt"];
        const out: Array<{ token: string; rects: RectBox[] }> = [];
        for (const node of Array.from(el.querySelectorAll<HTMLElement>("[data-span-key]"))) {
          const textNode = node.firstChild;
          if (!(textNode instanceof Text)) continue;
          const content = textNode.textContent ?? "";
          for (const token of targets) {
            const idx = content.indexOf(token);
            if (idx < 0) continue;
            const range = document.createRange();
            range.setStart(textNode, idx);
            range.setEnd(textNode, idx + token.length);
            out.push({
              token,
              rects: Array.from(range.getClientRects()).map((r) => ({
                left: r.left,
                top: r.top,
                right: r.right,
                bottom: r.bottom,
                width: r.width,
                height: r.height,
              })),
            });
          }
        }
        return out;
      });
      for (const entry of tokenRects) {
        assertNoStackedOrOverlappingLineRects(entry.rects, `token "${entry.token}"`);
      }

      // Check all rendered span boxes across the whole layer have zero duplicate stacked rects.
      const allSpanBoxes = await layer.evaluate((el) =>
        Array.from(el.querySelectorAll<HTMLElement>("[data-span-key]")).map((n) => {
          const r = n.getBoundingClientRect();
          return {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            width: r.width,
            height: r.height,
          };
        }),
      );
      assertNoStackedOrOverlappingLineRects(allSpanBoxes, "all spans in text layer");

      expect(app.errors, `Runtime errors:\n${app.errors.join("\n")}`).toEqual([]);
    } finally {
      await app.close();
    }
  });

  test("2. Edit Mode on chromium-flipped-ctm.pdf: double recolor, single-word style edit, save & reopen", async () => {
    const tempOutDir = mkdtempSync(path.join(os.tmpdir(), "void-pdf-e2e-save-"));
    const savedPdfPath = path.join(tempOutDir, "edited-chromium.pdf");
    const app = await launchRealApp(CHROMIUM_FIXTURE);
    try {
      await app.page.locator('button[aria-label="Edit text (Ctrl+E)"]').click();
      const overlay = app.page.locator('[data-testid="text-edit-overlay-0"]');
      await expect(overlay).toBeVisible();

      // Step A: Double recolor on dark heading ("Architecture Overview"): dark -> red -> black
      const headingBtn = overlay.locator('button[aria-label*="Architecture Overview"]').first();
      await expect(headingBtn).toBeVisible();
      await headingBtn.click();

      const popover = app.page.locator('[data-testid="span-style-popover"]');
      await expect(popover).toBeVisible();
      await popover.locator('button[aria-label="Text color Coral Red"]').click();
      await app.page.locator('[data-testid="apply-span-button"]').click();
      await expect(popover).toHaveCount(0);
      await new Promise((r) => setTimeout(r, 400));

      await app.page.screenshot({
        path: path.join(ARTIFACTS_DIR, "02-edit-double-recolor-red.png"),
      });

      // Second recolor: red -> Ink Black
      await overlay.locator('button[aria-label*="Architecture Overview"]').first().click();
      await expect(popover).toBeVisible();
      await popover.locator('button[aria-label="Text color Ink Black"]').click();
      await app.page.locator('[data-testid="apply-span-button"]').click();
      await expect(popover).toHaveCount(0);
      await new Promise((r) => setTimeout(r, 400));

      await app.page.screenshot({
        path: path.join(ARTIFACTS_DIR, "03-edit-double-recolor-black.png"),
      });

      // Step B: Single-word style edit inside multi-word line ("verify" -> Coral Red + Bold + Times-Roman)
      const bodyBtn = overlay.locator('button[aria-label*="Desktop rendering checks"]').first();
      await expect(bodyBtn).toBeVisible();
      await bodyBtn.click();

      const editor = app.page.locator('input[aria-label^="Edit text:"]');
      await expect(editor).toBeVisible();
      await editor.evaluate((el) => {
        const input = el as HTMLInputElement;
        const idx = input.value.indexOf("verify");
        if (idx >= 0) {
          input.focus();
          input.setSelectionRange(idx, idx + "verify".length);
        }
      });
      await popover.locator('select[aria-label="Span font"]').selectOption("Times-Roman");
      await popover.locator('button[aria-label="Bold"]').click();
      await popover.locator('button[aria-label="Text color Coral Red"]').click();
      await app.page.locator('[data-testid="apply-span-button"]').click();
      await expect(editor).toHaveCount(0);
      await new Promise((r) => setTimeout(r, 400));

      // Step C: Save via real Tauri command (bypassing native OS Save dialog) using docId from rendered image URL.
      const docId = await app.page.evaluate(() => {
        const img = document.querySelector<HTMLImageElement>('img[alt="Page 1"]');
        const match = img?.src.match(/\/page\/(\d+)\//);
        return match ? Number(match[1]) : null;
      });
      expect(docId, "could not read active docId from rendered page URL").not.toBeNull();

      await app.page.evaluate(
        async ({ id, target }) => {
          const invoke = (
            window as unknown as {
              __TAURI_INTERNALS__?: {
                invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>;
              };
            }
          ).__TAURI_INTERNALS__?.invoke;
          if (!invoke) throw new Error("__TAURI_INTERNALS__.invoke unavailable");
          await invoke("save_document", { docId: id, targetPath: target });
        },
        { id: docId, target: savedPdfPath },
      );

      expect(existsSync(savedPdfPath), "saved PDF file was not written").toBe(true);
      expect(app.errors, `Runtime errors before reopen:\n${app.errors.join("\n")}`).toEqual([]);
      await app.close();

      // Step D: Reopen saved PDF in a fresh WebView2 process and screenshot.
      const reopened = await launchRealApp(savedPdfPath);
      try {
        await expect(reopened.page.locator('[data-testid="text-selection-layer-0"]')).toBeVisible();
        const textAfterReopen = await reopened.page
          .locator('[data-testid="text-selection-layer-0"]')
          .innerText();
        expect(textAfterReopen).toContain("Architecture Overview");
        expect(textAfterReopen).toContain("verify");

        await reopened.page.screenshot({
          path: path.join(ARTIFACTS_DIR, "04-edit-single-word-saved-reopened.png"),
        });
        expect(
          reopened.errors,
          `Runtime errors after reopen:\n${reopened.errors.join("\n")}`,
        ).toEqual([]);
      } finally {
        await reopened.close();
      }
    } finally {
      rmSync(tempOutDir, { recursive: true, force: true });
    }
  });
});
