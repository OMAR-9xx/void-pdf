import { test, expect, type Page } from "@playwright/test";

async function enterEditMode(page: Page) {
  await page.goto("/?demo=1");
  await page.locator('button[aria-label="Edit text (Ctrl+E)"]').click();
  await expect(page.locator('[data-testid="text-span-fallback"]')).toBeVisible();
  await expect(page.locator('[data-testid="text-span-direct"]')).toBeVisible();
  await expect(page.locator('[data-testid="text-span-unsupported"]')).toBeVisible();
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

test("fallback-font span: style toolbar stays open, controls sync live, commit renders styles", async ({
  page,
}) => {
  await enterEditMode(page);
  const toolbar = page.locator('[data-testid="edit-toolbar"]');
  const popover = page.locator('[data-testid="span-style-popover"]');
  const editor = page.locator('input[aria-label^="Edit text:"]');

  await expect(toolbar).toBeVisible();
  await page.locator('[data-testid="text-span-fallback"]').click();
  await expect(editor).toBeVisible();
  await expect(toolbar).toHaveCount(0);
  await expect(popover).toBeVisible();
  await expect(page.locator('[data-testid="mapped-font-badge"]')).toBeVisible();

  // Inline controls must not blur/close the editor and must sync into the live preview.
  await popover.locator('button[aria-label="Bold"]').click();
  await expect(editor).toBeVisible();
  await expect(popover.locator('button[aria-label="Bold"]')).toHaveAttribute("aria-pressed", "true");
  await expect(editor).toHaveCSS("font-weight", "700");

  await popover.locator('select[aria-label="Span font"]').selectOption("Times-Roman");
  await expect(editor).toBeVisible();
  await expect(popover.locator('select[aria-label="Span font"]')).toHaveValue("Times-Roman");
  expect(await editor.evaluate((el) => getComputedStyle(el).fontFamily)).toContain("Times New Roman");

  await popover.locator('button[aria-label="Italic"]').click();
  await expect(editor).toBeVisible();
  await expect(popover.locator('button[aria-label="Italic"]')).toHaveAttribute("aria-pressed", "true");
  await expect(editor).toHaveCSS("font-style", "italic");

  await popover.locator('input[aria-label="Span size"]').fill("22");
  await expect(popover.locator('input[aria-label="Span size"]')).toHaveValue("22");
  expect(
    await editor.evaluate((el) => Number.parseFloat(getComputedStyle(el).fontSize)),
  ).toBeGreaterThan(20);

  await popover.locator('button[aria-label="Text color Coral Red"]').click();
  await expect(editor).toHaveCSS("color", "rgb(250, 112, 133)");

  await editor.fill("Styled Subtitle");
  await page.locator('[data-testid="apply-span-button"]').click();
  await expect(editor).toHaveCount(0);
  // Bottom pill strip returns after commit with the chosen style synced.
  await expect(toolbar).toBeVisible();
  await expect(toolbar.locator('select[aria-label="Font family"]')).toHaveValue("Times-Roman");
  await expect(toolbar.locator('input[aria-label="Font size"]')).toHaveValue("22");
  await expect(toolbar.locator('button[aria-label="Bold"]')).toHaveAttribute("aria-pressed", "true");
  await expect(toolbar.locator('button[aria-label="Italic"]')).toHaveAttribute("aria-pressed", "true");
  await expect(toolbar.locator('[role="radio"][aria-label="Coral Red"]')).toHaveAttribute(
    "aria-checked",
    "true",
  );

  await expect
    .poll(async () => tagForText(await getPageSvg(page, "Page 1"), "Styled Subtitle"))
    .toContain('font-family="Times New Roman');
  const tag = tagForText(await getPageSvg(page, "Page 1"), "Styled Subtitle") ?? "";
  expect(tag).toContain('font-size="22"');
  expect(tag).toContain('font-weight="700"');
  expect(tag).toContain('font-style="italic"');
  expect(tag).toContain('fill="#fa7085"');
});

test("custom color picker debounces its onChange, previews locally, and commits the color", async ({
  page,
}) => {
  await enterEditMode(page);
  const toolbar = page.locator('[data-testid="edit-toolbar"]');
  const editor = page.locator('input[aria-label^="Edit text:"]');
  const pillColor = toolbar.locator('input[aria-label="Custom color"]');
  const inlineColor = page.locator('input[aria-label="Custom text color"]');

  await expect(pillColor).toHaveValue("#f59e0b");
  await page.locator('[data-testid="text-span-direct"]').click();
  await expect(editor).toBeVisible();
  await expect(toolbar).toHaveCount(0);
  await expect(inlineColor).toHaveValue("#f59e0b");

  const immediate = await inlineColor.evaluate((node) => {
    const input = node as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "#123456");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return input.closest("label")?.title;
  });

  // Local swatch updates immediately and the debounced change commits to the editor preview & pill.
  expect(immediate).toBe("Custom color #123456");
  await expect(editor).toHaveCSS("color", "rgb(18, 52, 86)");

  await page.locator('[data-testid="apply-span-button"]').click();
  await expect(editor).toHaveCount(0);
  await expect(pillColor).toHaveValue("#123456");
  await expect
    .poll(async () => tagForText(await getPageSvg(page, "Page 1"), "Reading Room"))
    .toContain('fill="#123456"');
});

test("direct span: Enter commits, Escape/Cancel discard, outside pointerdown commits", async ({
  page,
}) => {
  await enterEditMode(page);
  const direct = page.locator('[data-testid="text-span-direct"]');
  const editor = page.locator('input[aria-label^="Edit text:"]');

  await direct.click();
  await editor.fill("Reading Lounge");
  await editor.press("Enter");
  await expect(editor).toHaveCount(0);
  await expect(page.locator('[data-testid="text-span-direct"]')).toHaveAttribute(
    "aria-label",
    "Edit text: Reading Lounge",
  );

  await page.locator('[data-testid="text-span-direct"]').click();
  await editor.fill("Discard Escape");
  await editor.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(page.locator('[data-testid="text-span-direct"]')).toHaveAttribute(
    "aria-label",
    "Edit text: Reading Lounge",
  );

  await page.locator('[data-testid="text-span-direct"]').click();
  await editor.fill("Discard Button");
  await page.locator('[data-testid="cancel-span-button"]').click();
  await expect(editor).toHaveCount(0);
  await expect(page.locator('[data-testid="text-span-direct"]')).toHaveAttribute(
    "aria-label",
    "Edit text: Reading Lounge",
  );

  await page.locator('[data-testid="text-span-direct"]').click();
  await editor.fill("Outside Saved");
  await page.locator("header").click();
  await expect(editor).toHaveCount(0);
  await expect(page.locator('[data-testid="text-span-direct"]')).toHaveAttribute(
    "aria-label",
    "Edit text: Outside Saved",
  );
});

test("unsupported span: cover & replace fallback, undo and redo", async ({ page }) => {
  await enterEditMode(page);
  const unsupported = page.locator('[data-testid="text-span-unsupported"]');
  const editor = page.locator('input[aria-label^="Edit text:"]');

  await expect(unsupported).toHaveAttribute("aria-label", "Edit text: 1 / 5");
  await unsupported.click();
  await expect(editor).toBeVisible();
  await editor.fill("2 / 5");
  await page.locator('[data-testid="apply-span-button"]').click();
  await expect(editor).toHaveCount(0);
  await expect(page.locator('[data-testid="text-span-unsupported"]').first()).toHaveAttribute(
    "aria-label",
    "Edit text: 2 / 5",
  );

  // Cover rect + new text are drawn after the original footer text.
  await expect
    .poll(async () => {
      const svg = await getPageSvg(page, "Page 1");
      // The cover rect is immediately followed by the replacement text patch.
      return /<rect[^>]*fill="#ffffff"\/><text[^>]*>2 \/ 5<\/text>/.test(svg);
    })
    .toBe(true);

  await page.locator('button[aria-label="Undo (Ctrl+Z)"]').click();
  await expect(page.locator('[data-testid="text-span-unsupported"]').first()).toHaveAttribute(
    "aria-label",
    "Edit text: 1 / 5",
  );
  await expect
    .poll(async () => tagForText(await getPageSvg(page, "Page 1"), "2 / 5") === undefined)
    .toBe(true);

  await page.locator('button[aria-label="Redo (Ctrl+Y)"]').click();
  await expect(page.locator('[data-testid="text-span-unsupported"]').first()).toHaveAttribute(
    "aria-label",
    "Edit text: 2 / 5",
  );
  await expect
    .poll(async () => tagForText(await getPageSvg(page, "Page 1"), "2 / 5") !== undefined)
    .toBe(true);
});

test("new text box: toolbar clicks keep input alive, Enter and outside click commit", async ({
  page,
}) => {
  await enterEditMode(page);
  const toolbar = page.locator('[data-testid="edit-toolbar"]');
  const overlay = page.locator('[data-testid="add-text-overlay-0"]');
  const input = page.locator('input[placeholder="Type text, press Enter"]');

  await toolbar.locator('button[aria-label="Add Text"]').click();
  await expect(overlay).toBeVisible();
  await overlay.click({ position: { x: 400, y: 420 } });
  await expect(input).toBeVisible();
  await input.fill("New Label");

  await toolbar.locator('button[aria-label="Bold"]').click();
  await expect(input).toBeVisible();
  await expect(input).toHaveValue("New Label");
  await expect(toolbar.locator('button[aria-label="Bold"]')).toHaveAttribute("aria-pressed", "true");

  await input.press("Enter");
  await expect(input).toHaveCount(0);
  await expect
    .poll(async () => tagForText(await getPageSvg(page, "Page 1"), "New Label"))
    .toContain('font-weight="700"');

  await overlay.click({ position: { x: 400, y: 520 } });
  await expect(input).toBeVisible();
  await input.fill("Outside Box");
  await page.locator("header").click();
  await expect(input).toHaveCount(0);
  await expect
    .poll(async () => tagForText(await getPageSvg(page, "Page 1"), "Outside Box"))
    .toBeTruthy();
});

test("OCR flow: scanned page patch edits via Cover & Replace and can undo", async ({ page }) => {
  await enterEditMode(page);

  // The demo scan is page 3 (index 2).
  const nextPage = page.locator('button[aria-label="Next page (PgDn / Down)"]');
  const jumpButton = page.locator('button[title="Click to jump to a page"]');
  await nextPage.click();
  await expect(jumpButton).toContainText("2");
  await nextPage.click();
  await expect(jumpButton).toContainText("3");

  const banner = page.locator('[data-testid="scanned-page-banner"]');
  await expect(banner).toBeVisible();
  await banner.getByRole("button", { name: "This Page" }).click();

  const ocrSpan = page.locator('[data-testid="text-span-ocr"]').first();
  await expect(ocrSpan).toBeVisible();
  const original = (await ocrSpan.getAttribute("aria-label"))?.replace("Edit text: ", "") ?? "";
  expect(original.length).toBeGreaterThan(0);

  await ocrSpan.click();
  const editor = page.locator('input[aria-label^="Edit text:"]');
  await expect(editor).toBeVisible();
  await expect(page.locator('[data-testid="ocr-scan-patch-badge"]')).toBeVisible();
  await editor.fill("Patched");
  await page.locator('[data-testid="apply-span-button"]').click();
  await expect(editor).toHaveCount(0);

  await expect
    .poll(async () => tagForText(await getPageSvg(page, "Page 3"), "Patched"))
    .toBeTruthy();
  await expect(page.locator('[data-testid="text-span-ocr"]').first()).toHaveAttribute(
    "aria-label",
    "Edit text: Patched",
  );

  await page.locator('button[aria-label="Undo (Ctrl+Z)"]').click();
  await expect
    .poll(async () => tagForText(await getPageSvg(page, "Page 3"), "Patched") === undefined)
    .toBe(true);
  await expect(page.locator('[data-testid="text-span-ocr"]').first()).toHaveAttribute(
    "aria-label",
    `Edit text: ${original}`,
  );
});
