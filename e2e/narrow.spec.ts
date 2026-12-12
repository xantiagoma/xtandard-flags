import { expect, test, type Locator, type Page } from "@playwright/test";

// A phone-width viewport: the shared header is a single row, so the project and
// environment switchers and the publish controls move to a bar above the content.
test.use({ viewport: { width: 390, height: 844 } });

async function expectReadable(trigger: Locator, text: string) {
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveText(text);
  const box = await trigger.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(120);
  // The value isn't truncated to an ellipsis.
  const clipped = await trigger
    .locator("span")
    .first()
    .evaluate((el) => el.scrollWidth > el.clientWidth);
  expect(clipped).toBe(false);
}

async function expectInViewport(page: Page, locator: Locator) {
  const box = await locator.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
}

test("the project and environment switchers keep a usable width at 390px", async ({ page }) => {
  await page.goto("/");

  await expectReadable(page.locator('[aria-label="Project"]'), "default");
  await expectReadable(page.locator('[aria-label="Environment"]'), "production");

  const publish = page.getByRole("button", { name: "Publish" });
  await expect(publish).toBeVisible();
  await expectInViewport(page, publish);

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(overflow).toBe(false);
});

test("the switchers open and list their options at 390px", async ({ page }) => {
  await page.goto("/");
  await page.locator('[aria-label="Environment"]').click();
  await expect(page.getByRole("option", { name: "production" })).toBeVisible();
});
