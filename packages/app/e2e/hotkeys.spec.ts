import { expect, test } from "@playwright/test"

const cursor = (page: import("@playwright/test").Page) => page.locator(".row.cursor")

test.beforeEach(async ({ page }) => {
  await page.goto("/")
  await expect(page.getByTestId("row").first()).toBeVisible()
})

test("j/k moves cursor, Enter opens, Esc closes", async ({ page }) => {
  const first = await cursor(page).getAttribute("data-id")
  await page.keyboard.press("j")
  const second = await cursor(page).getAttribute("data-id")
  expect(second).not.toBe(first)
  await page.keyboard.press("k")
  await expect(cursor(page)).toHaveAttribute("data-id", first!)
  await page.keyboard.press("Enter")
  await expect(page.getByTestId("thread")).toBeVisible()
  await expect(page.locator(".message").first()).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByTestId("list")).toBeVisible()
})

test("e marks done and z undoes", async ({ page }) => {
  const id = await cursor(page).getAttribute("data-id")
  await page.keyboard.press("e")
  await expect(page.locator(`.row[data-id="${id}"]`)).toHaveCount(0)
  await expect(page.getByTestId("toast")).toBeVisible()
  await page.keyboard.press("z")
  await expect(page.locator(`.row[data-id="${id}"]`)).toHaveCount(1)
})

test("Tab switches split and g s goes to starred", async ({ page }) => {
  await page.keyboard.press("Tab")
  await expect(page.locator(".split.active")).toContainText("Other")
  await page.keyboard.press("s")
  await page.keyboard.press("g")
  await page.keyboard.press("s")
  await expect(page.locator(".split.active")).toContainText("Starred")
  await expect(page.getByTestId("row").first()).toBeVisible()
})

test("/ searches", async ({ page }) => {
  await page.keyboard.press("/")
  await page.getByTestId("search").fill("invoice")
  await expect(page.getByTestId("row").first()).toBeVisible()
  await page.keyboard.press("Escape")
})

test("Cmd+K palette runs commands, ? shows cheatsheet", async ({ page }) => {
  await page.keyboard.press("Control+k")
  await page.getByTestId("palette").fill("shortcuts")
  await page.keyboard.press("Enter")
  await expect(page.getByText("Keyboard shortcuts").first()).toBeVisible()
  await page.keyboard.press("Escape")
  await page.keyboard.press("?")
  await expect(page.locator(".help")).toBeVisible()
})

test("r replies and Cmd+Enter sends", async ({ page }) => {
  await page.keyboard.press("r")
  const compose = page.getByTestId("compose")
  await expect(compose).toBeVisible()
  await page.keyboard.type("Sounds good.")
  await page.keyboard.press("Control+Enter")
  await expect(compose).toHaveCount(0)
  await expect(page.getByTestId("toast")).toContainText(/sent/i)
})

test("g then Shift+# goes to Trash without trashing", async ({ page }) => {
  const id = await cursor(page).getAttribute("data-id")
  await page.keyboard.press("g")
  await page.keyboard.down("Shift")
  await page.keyboard.press("#")
  await page.keyboard.up("Shift")
  await expect(page.locator(".split.active")).toContainText("Trash")
  await expect(page.locator(`.row[data-id="${id}"]`)).toHaveCount(0)
})

test("agent draft appears in header and sends only after approval", async ({ page, request }) => {
  const rpc = await request.post("/mcp", {
    headers: { authorization: "Bearer e2e-mcp-token" },
    data: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "draft_mail", arguments: { to: ["alex@example.com"], cc: ["sam@example.com"], subject: "Agent follow-up", body: "Checking in." } },
    },
  })
  expect(rpc.ok()).toBe(true)
  const pill = page.getByTestId("drafts-pill")
  await expect(pill).toBeVisible()
  await pill.click()
  await expect(page.getByTestId("drafts")).toContainText("Agent follow-up")
  await expect(page.getByTestId("drafts")).toContainText("Cc: sam@example.com")
  await page.getByTestId("approve-draft").click()
  await expect(page.getByTestId("toast")).toContainText(/approved/i)
  await expect(pill).toHaveCount(0)
})
