import { expect, test } from "@playwright/test";

test("landing page shows Lock In", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Lock In" })).toBeVisible();
});
