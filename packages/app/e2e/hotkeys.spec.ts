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

test("multi-step undo: z z undoes two actions", async ({ page }) => {
  const first = await cursor(page).getAttribute("data-id")
  await page.keyboard.press("e")
  // Wait for the removal to land before pressing e again — otherwise the second
  // keypress can race the optimistic update and act on the same row.
  await expect(page.locator(`.row[data-id="${first}"]`)).toHaveCount(0)
  const second = await cursor(page).getAttribute("data-id")
  await page.keyboard.press("e")
  await expect(page.locator(`.row[data-id="${first}"]`)).toHaveCount(0)
  await expect(page.locator(`.row[data-id="${second}"]`)).toHaveCount(0)
  await page.keyboard.press("z")
  await expect(page.locator(`.row[data-id="${second}"]`)).toHaveCount(1)
  await page.keyboard.press("z")
  await expect(page.locator(`.row[data-id="${first}"]`)).toHaveCount(1)
})

test("g d opens drafts queue", async ({ page }) => {
  await page.keyboard.press("g")
  await expect(page.getByTestId("chord")).toBeVisible()
  await page.keyboard.press("d")
  await expect(page.getByTestId("drafts")).toBeVisible()
  await expect(page.getByTestId("drafts")).toContainText("No pending drafts")
  await page.keyboard.press("Escape")
})

test("edit draft opens composer and sending consumes the draft", async ({ page }) => {
  await page.request.post("/mcp", {
    headers: { authorization: "Bearer e2e-mcp-token", "content-type": "application/json" },
    data: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "draft_mail", arguments: { to: ["edit@example.com"], subject: "Edit me", body: "Original body" } },
    },
  })
  await expect(page.getByTestId("drafts-pill")).toBeVisible()
  await page.getByTestId("drafts-pill").click()
  await page.getByTestId("edit-draft").click()
  const compose = page.getByTestId("compose")
  await expect(compose).toBeVisible()
  await expect(compose.locator("input").nth(0)).toHaveValue("edit@example.com")
  await expect(compose.locator("textarea")).toHaveValue("Original body")
  await compose.locator("textarea").fill("Edited body")
  await page.keyboard.press("Control+Enter")
  await expect(page.getByTestId("toast")).toContainText(/sent/i)
  // The pending draft is consumed by the send.
  await expect(page.getByTestId("drafts-pill")).toHaveCount(0)
})

test("# in Trash view untrashes", async ({ page }) => {
  const id = await cursor(page).getAttribute("data-id")
  await page.keyboard.press("#")
  await expect(page.locator(`.row[data-id="${id}"]`)).toHaveCount(0)
  await page.keyboard.press("g")
  await page.keyboard.press("#")
  await expect(page.locator(`.row[data-id="${id}"]`)).toHaveCount(1)
  // The trashed row is the only row in Trash, so the cursor starts on it — pressing # untrashes.
  await page.keyboard.press("#")
  await expect(page.locator(`.row[data-id="${id}"]`)).toHaveCount(0)
  await page.keyboard.press("g")
  await page.keyboard.press("i")
  await expect(page.locator(`.row[data-id="${id}"]`)).toHaveCount(1)
})

test("recipient autocomplete completes from contacts", async ({ page }) => {
  await page.keyboard.press("c")
  await expect(page.getByTestId("compose")).toBeVisible()
  // the fixture mailbox seeds contacts; "sasha" matches Sasha Ellis
  await page.getByTestId("recipient-to").fill("sasha")
  await expect(page.getByTestId("autocomplete")).toBeVisible({ timeout: 3000 })
  await page.keyboard.press("Enter")
  await expect(page.getByTestId("recipient-to")).toHaveValue(/@/)
  await page.keyboard.press("Escape")
})

test("send later schedules instead of sending", async ({ page }) => {
  await page.keyboard.press("c")
  await page.getByTestId("recipient-to").fill("later@example.com")
  await page.locator("textarea").fill("scheduled body")
  await page.getByTestId("send-later").click()
  await expect(page.getByTestId("send-later-menu")).toBeVisible()
  await page.getByTestId("send-later-menu").locator("button", { hasText: "In an hour" }).click()
  await expect(page.getByTestId("toast")).toContainText(/scheduled/i)
  await expect(page.getByTestId("compose")).toHaveCount(0)
})

test("snooze mode toggle marks if-no-reply", async ({ page }) => {
  await page.keyboard.press("h")
  await expect(page.getByTestId("snooze")).toBeVisible()
  await expect(page.getByTestId("snooze-mode")).not.toHaveClass(/on/)
  await page.keyboard.press("n")
  await expect(page.getByTestId("snooze-mode")).toHaveClass(/on/)
  await page.keyboard.press("Escape")
})
