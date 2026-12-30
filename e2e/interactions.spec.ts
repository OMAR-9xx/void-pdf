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

async function expectStrictlyInsideViewport(
  page: Page,
  selector: string,
  margin = 0,
) {
  const vp = page.viewportSize()!;
  await expect
    .poll(async () => {
      const box = await page.locator(selector).first().boundingBox();
      if (!box) return false;
      return (
        box.x >= margin - 1 &&
        box.y >= margin - 1 &&
        box.x + box.width <= vp.width - margin + 1 &&
        box.y + box.height <= vp.height - margin + 1
      );
    })
    .toBe(true);
}

for (const vp of VIEWPORTS) {
  test.describe(`Void PDF interactions @ ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test("1. hover-switch menus, toggle theme, pill strictly inside viewport", async ({ page }) => {
      const assertNoErrors = await trackErrors(page);
      await page.goto("/?demo=1");
      await expect(page.locator('nav[aria-label="Reader controls"]')).toBeVisible();
      await expectStrictlyInsideViewport(page, 'nav[aria-label="Reader controls"]');

      // Hover-switch File -> Edit -> Tools -> Settings -> Help
      const menuBar = page.locator('nav[aria-label="Application menu"]');
      await menuBar.getByRole("button", { name: "File" }).click();
      await expect(page.getByRole("menu", { name: "File menu" })).toBeVisible();

      await menuBar.getByRole("button", { name: "Edit" }).hover();
      await expect(page.getByRole("menu", { name: "Edit menu" })).toBeVisible();

      await menuBar.getByRole("button", { name: "Tools" }).hover();
      await expect(page.getByRole("menu", { name: "Tools menu" })).toBeVisible();

      await menuBar.getByRole("button", { name: "Settings" }).hover();
      await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();

      await menuBar.getByRole("button", { name: "Help" }).hover();
      await expect(page.getByRole("menu", { name: "Help menu" })).toBeVisible();

      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu", { name: "Help menu" })).toHaveCount(0);

      // Cycle theme via top-bar button
      const themeBtn = page.locator('button[aria-label^="Switch theme"]');
      await expect(themeBtn).toHaveAttribute("aria-label", /current: dark/);
      await themeBtn.click();
      await expect(themeBtn).toHaveAttribute("aria-label", /current: light/);
      await themeBtn.click();
      await expect(themeBtn).toHaveAttribute("aria-label", /current: high-contrast/);
      await themeBtn.click();
      await expect(themeBtn).toHaveAttribute("aria-label", /current: dark/);

      await expectStrictlyInsideViewport(page, 'nav[aria-label="Reader controls"]');
      assertNoErrors();
    });

    test("2. edit mode span styling, Enter commit, render, Ctrl+Z / Ctrl+Y", async ({ page }) => {
      const assertNoErrors = await trackErrors(page);
      await page.goto("/?demo=1");
      await page.locator('button[aria-label="Edit text (Ctrl+E)"]').click();
      await expect(page.locator('[data-testid="edit-toolbar"]')).toBeVisible();
      await expectStrictlyInsideViewport(page, 'nav[aria-label="Reader controls"]');

      const direct = page.locator('[data-testid="text-span-direct"]');
      await direct.click();

      const editor = page.locator('input[aria-label^="Edit text:"]');
      const popover = page.locator('[data-testid="span-style-popover"]');
      const toolbar = page.locator('[data-testid="edit-toolbar"]');
      await expect(editor).toBeVisible();
      await expect(popover).toBeVisible();
      await expectStrictlyInsideViewport(page, '[data-testid="span-style-popover"]', 4);

      await popover.locator('select[aria-label="Span font"]').selectOption("Times-Roman");
      await popover.locator('button[aria-label="Bold"]').click();
      await popover.locator('button[aria-label="Italic"]').click();
      await popover.locator('input[aria-label="Span size"]').fill("18");
      await popover.locator('button[aria-label="Text color Coral Red"]').click();

      // Inline editor and popover stay alive throughout styling; bottom pill strip hides while editing a span.
      await expect(toolbar).toHaveCount(0);
      await expect(editor).toBeVisible();
      await expect(popover).toBeVisible();

      await editor.fill("Edited Heading");
      await editor.press("Enter");
      await expect(editor).toHaveCount(0);
      await expect(toolbar).toBeVisible();

      await expect
        .poll(async () => tagForText(await getPageSvg(page, "Page 1"), "Edited Heading"))
        .toContain('font-size="18"');
      const tag = tagForText(await getPageSvg(page, "Page 1"), "Edited Heading") ?? "";
      expect(tag).toContain('font-family="Times New Roman');
      expect(tag).toContain('font-weight="700"');
      expect(tag).toContain('font-style="italic"');
      expect(tag).toContain('fill="#fa7085"');

      // Ensure focus is outside inputs so global Ctrl+Z / Ctrl+Y fire
      await page.locator("header").click();
      await page.keyboard.press("Control+z");
      await expect
        .poll(async () => tagForText(await getPageSvg(page, "Page 1"), "Edited Heading"))
        .toBeUndefined();

      await page.keyboard.press("Control+y");
      await expect
        .poll(async () => tagForText(await getPageSvg(page, "Page 1"), "Edited Heading"))
        .toContain('font-size="18"');

      assertNoErrors();
    });

    test("3. right-click context menu clamped on-screen, Highlight, Remove Annotation, Undo", async ({
      page,
    }) => {
      const assertNoErrors = await trackErrors(page);
      await page.goto("/?demo=1");

      const selectionLayer = page.locator('[data-testid="text-selection-layer-0"]');
      await expect(selectionLayer).toBeVisible();

      // Right-click a span near the right edge by selecting text / contextmenu on the layer's last span
      const span = selectionLayer.locator("[data-span-key]").first();
      await expect(span).toBeVisible();
      await span.click({ button: "right" });

      const menu = page.locator('[data-testid="selection-context-menu"]');
      await expect(menu).toBeVisible();
      await expectStrictlyInsideViewport(page, '[data-testid="selection-context-menu"]', 8);

      // Highlight from context menu
      await menu.getByRole("menuitem", { name: "Highlight" }).click();
      await expect(menu).toHaveCount(0);

      // Enter Edit Mode to verify annotation target exists, then right-click -> Remove Annotation
      await page.locator('button[aria-label="Edit text (Ctrl+E)"]').click();
      const annotTarget = page.locator('[data-testid^="annotation-target-"]').first();
      await expect(annotTarget).toBeVisible();
      await annotTarget.click({ button: "right" });
      await expect(page.locator('[data-testid="remove-annotation-menu-item"]')).toBeVisible();
      await page.locator('[data-testid="remove-annotation-menu-item"]').click();
      await expect(page.locator('[data-testid^="annotation-target-"]')).toHaveCount(0);

      // Undo restores annotation
      await page.locator("header").click();
      await page.keyboard.press("Control+z");
      await expect(page.locator('[data-testid^="annotation-target-"]').first()).toBeVisible();

      // Also verify clamping when right-clicking at far bottom-right edge of the viewport
      await page.locator('button[aria-label="Exit edit mode (Ctrl+E)"]').click();
      await expect(page.locator('[data-testid="edit-toolbar"]')).toHaveCount(0);
      await page.locator('[data-testid="text-selection-layer-0"] [data-span-key]').last().evaluate(
        (el) => {
          el.dispatchEvent(
            new MouseEvent("contextmenu", {
              bubbles: true,
              cancelable: true,
              clientX: window.innerWidth - 2,
              clientY: window.innerHeight - 2,
            }),
          );
        },
      );
      await expect(menu).toBeVisible();
      await expectStrictlyInsideViewport(page, '[data-testid="selection-context-menu"]', 8);
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);

      assertNoErrors();
    });

    test("4. Ctrl+F search next/prev, page jump digits guarded, Two-Page Spread", async ({
      page,
    }) => {
      const assertNoErrors = await trackErrors(page);
      await page.goto("/?demo=1");

      await page.keyboard.press("Control+f");
      const searchInput = page.locator('input[aria-label="Find in document"]');
      await expect(searchInput).toBeFocused();
      await searchInput.fill("Sample");

      const counter = page.locator('[data-testid="search-match-count"]');
      await expect(counter).toHaveText(/^[1-9]\d*\/[1-9]\d*$/);
      const initialCountText = await counter.textContent();
      const total = Number(initialCountText?.split("/")[1] ?? "0");
      expect(total).toBeGreaterThan(0);

      if (total > 1) {
        await page.locator('button[aria-label="Next match"]').click();
        await expect(counter).toHaveText(`2/${total}`);
        await page.locator('button[aria-label="Previous match"]').click();
        await expect(counter).toHaveText(`1/${total}`);
      }

      // Page jump input: digits must not trigger global shortcuts; Enter jumps to page 2
      await page.locator('button[title="Click to jump to a page"]').click();
      const jumpInput = page.locator('input[aria-label="Jump to page number"]');
      await expect(jumpInput).toBeFocused();
      await jumpInput.fill("2");
      await expect(jumpInput).toHaveValue("2");
      await jumpInput.press("Enter");
      await expect(page.locator('button[title="Click to jump to a page"]')).toContainText("2");

      // Toggle Two-Page Spread via ZoomMenu
      await page.locator('button[title="Zoom presets (Ctrl+0 for 100%)"]').click();
      await page.getByRole("menuitemradio", { name: "Two-Page Spread" }).click();
      await expectStrictlyInsideViewport(page, 'nav[aria-label="Reader controls"]');

      if (vp.width >= 720) {
        // Verify side-by-side spread positions Page 1 and Page 2 on same horizontal band
        const p1 = await page.locator('img[alt="Page 1"]').boundingBox();
        const p2 = await page.locator('img[alt="Page 2"]').boundingBox();
        expect(p1).not.toBeNull();
        expect(p2).not.toBeNull();
        expect(p2!.x).toBeGreaterThan(p1!.x + p1!.width - 2);
      }

      assertNoErrors();
    });

    test("5. second tab isolation, Split/Merge modals, dirty-tab close prompt", async ({
      page,
    }) => {
      const assertNoErrors = await trackErrors(page);
      await page.goto("/?demo=1");

      // Set search query + enter Edit Mode on Tab 1
      await page.keyboard.press("Control+f");
      const searchInput = page.locator('input[aria-label="Find in document"]');
      await searchInput.fill("Reading");
      await expect(searchInput).toHaveValue("Reading");

      await page.locator('button[aria-label="Edit text (Ctrl+E)"]').click();
      await page.locator('[data-testid="text-span-direct"]').click();
      await expect(page.locator('[data-testid="span-style-popover"]')).toBeVisible();

      // Open extra demo tabs via File -> Open PDF…
      await page.locator('nav[aria-label="Application menu"]').getByRole("button", { name: "File" }).click();
      await page.getByRole("menuitem", { name: /Open PDF/ }).click();

      const tabs = page.locator('[role="tablist"][aria-label="Open documents"] [role="tab"]');
      await expect(tabs).toHaveCount(3);

      // Active tab switched to extra tab: inline editor/popover and Tab 1's search query must NOT leak
      await expect(page.locator('[data-testid="span-style-popover"]')).toHaveCount(0);
      await expect(page.locator('[data-testid="edit-toolbar"]')).toHaveCount(0);
      if (vp.width >= 720) {
        await expect(searchInput).toHaveValue("");
      }

      // Open Split and Merge modals via Tools menu and close with Escape
      const menuBar = page.locator('nav[aria-label="Application menu"]');
      await menuBar.getByRole("button", { name: "Tools" }).click();
      await page.getByRole("menuitem", { name: /Split/ }).click();
      await expect(page.getByRole("dialog", { name: "Split / Extract Pages" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: "Split / Extract Pages" })).toHaveCount(0);

      await menuBar.getByRole("button", { name: "Tools" }).click();
      await page.getByRole("menuitem", { name: /Merge/ }).click();
      await expect(page.getByRole("dialog", { name: "Merge PDFs" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: "Merge PDFs" })).toHaveCount(0);

      // Switch back to Tab 1: its search state and editMode are preserved
      await tabs.first().click();
      await expect(page.locator('[data-testid="edit-toolbar"]')).toBeVisible();
      if (vp.width >= 720) {
        await expect(searchInput).toHaveValue("Reading");
      }

      // Make Tab 1 dirty with an edit
      await page.locator('[data-testid="text-span-direct"]').click();
      const editor = page.locator('input[aria-label^="Edit text:"]');
      await editor.fill("Dirty Tab Title");
      await editor.press("Enter");
      await expect(editor).toHaveCount(0);

      // Closing dirty Tab 1 shows Unsaved Changes prompt
      await page.locator('button[aria-label="Close Sample 5-Page Document.pdf"]').click();
      const prompt = page.getByRole("dialog", { name: "Save changes before closing?" });
      await expect(prompt).toBeVisible();

      // Cancel keeps Tab 1 open
      await prompt.getByRole("button", { name: "Cancel" }).click();
      await expect(prompt).toHaveCount(0);
      await expect(tabs).toHaveCount(3);

      // Discard closes Tab 1
      await page.locator('button[aria-label="Close Sample 5-Page Document.pdf"]').click();
      await expect(prompt).toBeVisible();
      await prompt.getByRole("button", { name: "Discard" }).click();
      await expect(prompt).toHaveCount(0);
      await expect(tabs).toHaveCount(2);

      assertNoErrors();
    });
  });
}
