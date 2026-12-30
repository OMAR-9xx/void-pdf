import { test, expect, type Page } from "@playwright/test";

const VIEWPORTS = [
  { name: "desktop-1440x900", width: 1440, height: 900 },
  { name: "compact-640x520", width: 640, height: 520 },
] as const;

async function trackErrors(page: Page): Promise<() => void> {
  const errors: string[] = [];
  const onConsole = (msg: { type: () => string; text: () => string }) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  };
  const onPageError = (err: Error) => {
    errors.push(`pageerror: ${err.message}`);
  };
  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  return () => {
    page.off("console", onConsole);
    page.off("pageerror", onPageError);
    expect(errors, `Unexpected runtime errors:\n${errors.join("\n")}`).toEqual([]);
  };
}

async function getPageSvg(page: Page, alt: string): Promise<string> {
  const src = await page.locator(`img[alt="${alt}"]`).first().getAttribute("src");
  if (!src) return "";
  const comma = src.indexOf(",");
  return comma >= 0 ? decodeURIComponent(src.slice(comma + 1)) : "";
}

function tagForText(svg: string, text: string): string | undefined {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return svg.match(new RegExp(`<text[^>]*>${escaped}</text>`))?.[0];
}

for (const vp of VIEWPORTS) {
  test.describe(`Production Lock stress @ ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test("1. Reading selection -> Edit Mode handoff opens full line with exact substring selected", async ({
      page,
    }) => {
      const assertNoErrors = await trackErrors(page);
      await page.goto("/?demo=1");

      const layer = page.locator('[data-testid="text-selection-layer-0"]');
      await expect(layer).toBeVisible();

      // Select substring "Sample" inside "Void PDF · Sample Document" in Reading Mode.
      const span = layer.locator("[data-span-key]").first();
      await expect(span).toBeVisible();
      const selected = await span.evaluate((el) => {
        const node = el.firstChild;
        if (!node || node.nodeType !== Node.TEXT_NODE) return "";
        const text = node.textContent ?? "";
        const idx = text.indexOf("Sample");
        if (idx < 0) return "";
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + "Sample".length);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        return sel?.toString() ?? "";
      });
      expect(selected).toBe("Sample");

      // Enter Edit Mode: inline editor opens on full line with exact substring highlighted.
      await page.locator('button[aria-label="Edit text (Ctrl+E)"]').click();
      const editor = page.locator('input[aria-label^="Edit text:"]');
      await expect(editor).toBeVisible();
      await expect(editor).toBeFocused();
      await expect(editor).toHaveCSS("user-select", "text");
      await expect(editor).toHaveCSS("cursor", "text");

      await expect
        .poll(async () =>
          editor.evaluate((node) => {
            const input = node as HTMLInputElement;
            const s = input.selectionStart ?? -1;
            const e = input.selectionEnd ?? -1;
            return { value: input.value, slice: s >= 0 && e >= s ? input.value.slice(s, e) : "" };
          }),
        )
        .toEqual({ value: "Void PDF · Sample Document", slice: "Sample" });

      // Edit style + replace text, commit, Undo, Redo.
      const popover = page.locator('[data-testid="span-style-popover"]');
      const baseStyle = await editor.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { color: cs.color, fontFamily: cs.fontFamily, fontWeight: cs.fontWeight };
      });
      await popover.locator('select[aria-label="Span font"]').selectOption("Courier");
      await popover.locator('button[aria-label="Text color Coral Red"]').click();
      // Partial-selection style must not repaint the whole inline input.
      await expect
        .poll(() =>
          editor.evaluate((el) => {
            const cs = getComputedStyle(el);
            return { color: cs.color, fontFamily: cs.fontFamily, fontWeight: cs.fontWeight };
          }),
        )
        .toEqual(baseStyle);
      await editor.fill("Locked Release Header");
      await editor.press("Enter");
      await expect(editor).toHaveCount(0);

      await expect
        .poll(async () => tagForText(await getPageSvg(page, "Page 1"), "Locked Release Header"))
        .toContain('fill="#fa7085"');

      await page.locator("header").click();
      await page.keyboard.press("Control+z");
      await expect
        .poll(async () => tagForText(await getPageSvg(page, "Page 1"), "Locked Release Header"))
        .toBeUndefined();

      await page.keyboard.press("Control+y");
      await expect
        .poll(async () => tagForText(await getPageSvg(page, "Page 1"), "Locked Release Header"))
        .toContain('fill="#fa7085"');

      assertNoErrors();
    });

    test("2. Rotate button lives in bottom pill (not Tools menu) and coalesces 5 rapid clicks cleanly", async ({
      page,
    }) => {
      const assertNoErrors = await trackErrors(page);
      await page.goto("/?demo=1");

      // Verify Rotate is NOT in Tools menu.
      const menuBar = page.locator('nav[aria-label="Application menu"]');
      await menuBar.getByRole("button", { name: "Tools" }).click();
      await expect(page.getByRole("menu", { name: "Tools menu" })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: /Rotate/i })).toHaveCount(0);
      await page.keyboard.press("Escape");

      // Verify Rotate IS in bottom FloatingControlPill.
      const pill = page.locator('nav[aria-label="Reader controls"]');
      const rotateBtn = pill.locator('button[aria-label="Rotate page 90° CW"]');
      await expect(rotateBtn).toBeVisible();

      const pageImg = page.locator('img[alt="Page 1"]').first();
      await expect(pageImg).toBeVisible();
      const initialBox = await pageImg.boundingBox();
      expect(initialBox).not.toBeNull();
      // Portrait demo page initially (height > width).
      expect(initialBox!.height).toBeGreaterThan(initialBox!.width);

      // Spam-click 5 times rapidly (5 * 90 = 450 deg -> mod 360 = 90 deg landscape).
      for (let i = 0; i < 5; i++) {
        await rotateBtn.click();
      }

      // After debounce + decode, page settles at landscape (width > height) with no leftover CSS preview transform.
      await expect
        .poll(async () => {
          const box = await pageImg.boundingBox();
          const transform = await pageImg.evaluate((el) => getComputedStyle(el).transform);
          return box !== null && box.width > box.height && transform === "none";
        })
        .toBe(true);

      assertNoErrors();
    });

    test("3. Rapid zoom, edit/read toggle, tab switch, and invalid Split/Merge inputs stay rock solid", async ({
      page,
    }) => {
      const assertNoErrors = await trackErrors(page);
      await page.goto("/?demo=1");

      const zoomIn = page.locator('button[aria-label="Zoom in (+)"]');
      const zoomOut = page.locator('button[aria-label="Zoom out (-)"]');
      for (let i = 0; i < 6; i++) {
        await zoomIn.click();
      }
      for (let i = 0; i < 6; i++) {
        await zoomOut.click();
      }

      // Toggle Edit/Read 5 times rapidly.
      for (let i = 0; i < 5; i++) {
        const enter = page.locator('button[aria-label="Edit text (Ctrl+E)"]');
        const exit = page.locator('button[aria-label="Exit edit mode (Ctrl+E)"]');
        if (await enter.count()) {
          await enter.click();
        } else {
          await exit.click();
        }
      }
      await expect(page.locator('nav[aria-label="Reader controls"]')).toBeVisible();

      // Open extra tabs and switch rapidly.
      const menuBar = page.locator('nav[aria-label="Application menu"]');
      await menuBar.getByRole("button", { name: "File" }).click();
      await page.getByRole("menuitem", { name: /Open PDF/ }).click();
      const tabs = page.locator('[role="tablist"][aria-label="Open documents"] [role="tab"]');
      await expect(tabs).toHaveCount(3);
      for (let i = 0; i < 6; i++) {
        await tabs.nth(i % 3).click();
      }

      // Split modal rejects invalid ranges (0, 999, 5-2) with disabled submit & clear errors.
      await menuBar.getByRole("button", { name: "Tools" }).click();
      await page.getByRole("menuitem", { name: /Split/ }).click();
      const splitDialog = page.getByRole("dialog", { name: "Split / Extract Pages" });
      await expect(splitDialog).toBeVisible();
      const rangeInput = splitDialog.locator("#split-range-input");
      const extractBtn = splitDialog.getByRole("button", { name: "Extract…" });
      for (const bad of ["0", "999", "5-2"]) {
        await rangeInput.fill(bad);
        await expect(extractBtn).toBeDisabled();
      }
      await page.keyboard.press("Escape");
      await expect(splitDialog).toHaveCount(0);

      // Merge modal disables Merge when fewer than 2 files and closes cleanly.
      await menuBar.getByRole("button", { name: "Tools" }).click();
      await page.getByRole("menuitem", { name: /Merge/ }).click();
      const mergeDialog = page.getByRole("dialog", { name: "Merge PDFs" });
      await expect(mergeDialog).toBeVisible();
      await expect(mergeDialog.getByRole("button", { name: "Merge…" })).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(mergeDialog).toHaveCount(0);

      // Zero stuck overlays.
      await expect(page.locator('[data-testid="selection-context-menu"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="span-style-popover"]')).toHaveCount(0);

      assertNoErrors();
    });
  });
}
