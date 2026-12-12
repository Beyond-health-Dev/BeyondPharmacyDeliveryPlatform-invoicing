const assert = require("node:assert/strict");
const { chromium } = require("playwright");
const { PrismaClient } = require("@prisma/client");
const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.username, "delivery_test");
assert.equal(process.env.DATABASE_URL, process.env.DIRECT_URL);
const base = "http://127.0.0.1:3782";
assert.equal(process.env.AUTH_URL, base);
const db = new PrismaClient();
const today = require("../src/lib/vancouverDate.ts").vancouverTodayKey();
const errors = [];
async function seed() {
  const order = {
    storeId: "S",
    assignedDriverId: "dS",
    scheduledDate: new Date(today),
    deliveryCity: "Example",
    deliveryPostalCode: "V1V1V1",
    deliveryZoneId: "zS",
    deliveryZoneName: "Test",
    priceAtCreation: 12,
    createdById: "adminS",
  };
  for (const [id, status, patientName] of [
    ["mobile1", "ASSIGNED", "Long test patient with an unusually long name for a narrow screen"],
    ["mobile2", "IN_TRANSIT", "Proof mobile"],
    ["oldcancel", "CANCELLED", "Older cancellation"],
    ["review-old", "ASSIGNED", "Prior review fixture"],
  ]) {
    const data = {
      ...order,
      id,
      deliveryAddress: "Unit 102 Example Street " + id,
      status,
      patientName,
      ...(id === "review-old" ? { priorDayReview: true, scheduledDate: new Date("2024-04-01") } : {}),
      cancelledAt: status === "CANCELLED" ? new Date(Date.now() - 90000000) : null,
    };
    if (!(await db.order.updateMany({ where: { id }, data })).count) await db.order.create({ data });
  }
  for (const [id, name] of [
    ["demo_one", "Demo One"],
    ["demo_two", "Second Demo"],
  ]) {
    const record = {
      id,
      name,
      storeId: "S",
      address: id + " Example St",
      city: "Town",
      postalCode: "V1V1V1",
    };
    await db.patient.upsert({
      where: { id },
      update: {},
      create: {
        ...record,
        addresses: {
          create: { address: record.address, city: "Town", postalCode: "V1V1V1", isDefault: true },
        },
      },
    });
  }
}
async function main() {
  await seed();
  const browser = await chromium.launch({ headless: true, ...(process.env.CI ? {} : { channel: "chrome" }) });
  try {
    const login = async (email, width) => {
      const context = await browser.newContext({
        viewport: { width, height: 810 },
        timezoneId: "America/Vancouver",
      });
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === base ? route.continue() : route.abort(),
      );
      const p = await context.newPage();
      p.setDefaultTimeout(9000);
      p.on("pageerror", (e) => errors.push(e.message.slice(0, 120)));
      await p.goto(base + "/login");
      await p.locator("#email").fill(email + "@example.invalid");
      await p.locator("#password").fill("fictional-demo");
      await p.getByRole("button", { name: "Sign In" }).click();
      await p.waitForURL((u) => u.pathname !== "/login");
      return p;
    };
    async function go(page, path) {
      const r = await page.goto(base + path, { waitUntil: "networkidle" });
      assert.equal(r.status(), 200, path);
      assert.equal(new URL(page.url()).pathname, path.split("?")[0]);
      console.log("Rendered", path);
    }
    const p = await login("ds", 360);
    for (const path of ["/surrey/deliveries", "/surrey/deliver/mobile2", "/surrey/earnings"]) {
      await go(p, path);
      for (const width of [320, 360, 390, 430]) {
        await p.setViewportSize({ width, height: 780 });
        const w = await p.evaluate(() => document.documentElement.scrollWidth);
        assert.ok(w <= width, path + " width " + w + " exceeds " + width);
      }
    }
    await go(p, "/surrey/deliveries");
    assert.equal(await p.getByText("Prior review fixture").count(), 0);
    await go(p, "/surrey/deliver/mobile2");
    await p.locator("textarea").first().fill("Demo receipt note");
    await p.getByRole("button", { name: "Mark as Delivered" }).click();
    await p.waitForURL("**/surrey/deliveries");
    assert.equal(
      (await db.order.findUniqueOrThrow({ where: { id: "mobile2" } })).deliveryNote,
      "Demo receipt note",
    );
    assert.equal((await p.request.get(base + "/api/surrey/orders")).status(), 401);
    await p.context().close();
    const a = await login("admins", 1440);
    await go(a, "/surrey/dashboard");
    await a.locator(".delivery-activity-item").first().waitFor();
    await a.getByLabel("Search deliveries").fill("ZZNOHITS");
    assert.deepEqual(await a.locator(".delivery-metric strong").allTextContents(), ["0", "0", "0", "0"]);
    await a.getByLabel("Search deliveries").fill("Proof mobile");
    assert.equal(await a.locator(".delivery-metric strong").first().textContent(), "1");
    assert.equal((await a.request.get(base + "/api/abbotsford/delivery-version")).status(), 403);
    const polls = [];
    a.on("request", (req) => {
      if (req.url().includes("/delivery-version")) polls.push(req.url());
    });
    await a.context().setOffline(true);
    await a
      .getByText(/Connection lost/)
      .first()
      .waitFor();
    await a.context().setOffline(false);
    await a
      .getByText(/Connection lost/)
      .first()
      .waitFor({ state: "hidden" });
    assert.equal(polls.length, 1, "M22 reconnect once");
    await go(a, "/surrey/orders?limit=2");
    const nextOrders = a.getByRole("link", { name: "Next orders" });
    assert.match(await nextOrders.getAttribute("href"), /[?&]cursor=/);
    console.log("Orders navigation has a cursor");
    await nextOrders.click();
    await a.waitForURL((u) => u.searchParams.has("cursor"));
    const all = () => a.locator('nav[aria-label="Filter orders by status"] a').first().innerText();
    const count = await all();
    await a.getByRole("link", { name: "Failed", exact: true }).click();
    await a.waitForURL("**/orders?status=FAILED");
    assert.equal(await all(), count);
    await a.getByRole("link", { name: "Prior-day review" }).click();
    await a.waitForURL("**/orders?status=PRIOR_DAY_REVIEW");
    const protectedRow = a.getByRole("row").filter({ hasText: "Prior review fixture" });
    await protectedRow.getByText(/Prior-day review · Read only/).waitFor();
    assert.equal(await protectedRow.getByRole("button").count(), 0);
    await go(a, "/surrey/orders?status=CANCELLED");
    await a.getByText("Older cancellation").first().waitFor();
    await go(a, "/surrey/orders/new");
    await a.getByLabel("Patient name").first().fill("Demo One");
    await a
      .getByRole("option", { name: /Demo One/ })
      .first()
      .click();
    const sel = a
      .locator("select")
      .filter({ has: a.locator('option[value="__new__"]') })
      .first();
    await sel.selectOption("__new__");
    const addr = a.getByLabel("Delivery address").first();
    await addr.fill("Suite 123");
    assert.equal(await sel.inputValue(), "__new__");
    await a.getByRole("button", { name: "Change", exact: true }).click();
    await a.getByLabel("Patient name").first().fill("Second Demo");
    await a
      .getByRole("option", { name: /Second Demo/ })
      .first()
      .click();

    await a.waitForFunction(() =>
      Array.from(document.querySelectorAll("input")).some((i) => i.value === "demo_two Example St"),
    );
    await a.getByLabel("Assign Driver").selectOption("dS");
    await a.getByLabel("Delivery Zone").selectOption("zS");
    await a.locator('input[type="date"]').first().fill(today);
    await a.getByLabel("Assign Driver").selectOption("dS");
    const created = a.waitForResponse(
      (r) => r.url().endsWith("/api/surrey/orders") && r.request().method() === "POST",
    );
    await a.getByRole("button", { name: "Create Order", exact: true }).click();
    const response = await created;
    assert.equal(response.status(), 201, "Create order from reviewed saved address");
    const newOrder = await response.json();
    assert.equal(newOrder.deliveryAddress, "demo_two Example St");
    await a.waitForURL("**/surrey/orders");
    const driverPage = await login("ds", 360);
    await go(driverPage, "/surrey/deliveries");
    await driverPage.getByLabel("Search deliveries").fill("Second Demo");
    await driverPage.getByRole("button", { name: /Batch Deliver \(1\)/ }).click();
    const complete = driverPage.getByRole("button", { name: "Complete listed deliveries" });
    assert.ok(await complete.isDisabled());
    await driverPage.getByRole("checkbox", { name: /I confirm I picked up/ }).check();
    const batchResponse = driverPage.waitForResponse(
      (r) => r.url().endsWith("/orders/batch-deliver") && r.request().method() === "POST",
    );
    await complete.click();
    const receipt = await batchResponse;
    assert.equal(receipt.status(), 200);
    assert.deepEqual(await receipt.json(), { updated: 1 });
    assert.equal((await db.order.findUniqueOrThrow({ where: { id: newOrder.id } })).status, "DELIVERED");
    await driverPage.getByRole("button", { name: /Batch Deliver/ }).waitFor({ state: "hidden" });
    await driverPage.getByText("1 order marked as delivered.").first().waitFor();
    assert.equal((await db.order.findUniqueOrThrow({ where: { id: "mobile1" } })).status, "ASSIGNED");
    await driverPage.context().close();
    await go(a, "/surrey/invoices");
    await a.locator("select").first().selectOption("dS");
    await a.getByLabel("Period Start").fill(today);
    await a.getByLabel("Period End").fill(today);
    await a.getByRole("button", { name: "Preview", exact: true }).click();
    const generate = a.getByRole("button", { name: "Generate Invoice", exact: true });
    await generate.waitFor();
    await a.locator("select").first().selectOption("secondS");
    assert.equal(await generate.count(), 0, "driver change invalidates preview");
    await a.locator("select").first().selectOption("dS");
    await a.getByRole("button", { name: "Preview", exact: true }).click();
    const issued = a.waitForResponse(
      (r) => r.url().endsWith("/api/surrey/invoices") && r.request().method() === "POST",
    );
    await generate.click();
    const invoice = await issued;
    assert.equal(invoice.status(), 201);
    const posted = await invoice.json();
    assert.equal(posted.status, "FINALIZED");
    assert.equal(
      await db.invoiceLineItem.count({ where: { orderId: newOrder.id, invoiceId: posted.id } }),
      1,
    );
    console.log("Reviewed order, batch confirmation, preview reset and final invoice passed");
    for (const path of ["recurring", "invoices", "pricing", "users"]) await go(a, "/surrey/" + path);
    // Check previous service days separately from today's reviewed batch.
    const earlyDate = new Date(+new Date(today) - 86400000);
    await db.order.upsert({
      where: { id: "visible-old-retry" },
      update: {},
      create: {
        id: "visible-old-retry",
        storeId: "S",
        scheduledDate: earlyDate,
        assignedDriverId: "dS",
        patientName: "Yesterday Carryover",
        deliveryCity: "Example",
        deliveryAddress: "Yesterday Example",
        deliveryPostalCode: "V1V1V1",
        deliveryZoneId: "zS",
        deliveryZoneName: "Test",
        priceAtCreation: 12,
        createdById: "adminS",
        status: "IN_TRANSIT",
        attemptCount: 2,
      },
    });
    const carry = await login("ds", 360);
    await go(carry, "/surrey/deliveries");
    await carry.getByLabel("Search deliveries").fill("Yesterday Carryover");
    await carry
      .getByText(/Yesterday Carryover/)
      .first()
      .waitFor();
    await carry.getByText("Attempt #2").first().waitFor();
    assert.equal(await carry.getByRole("button", { name: /Batch Deliver/ }).count(), 0);
    await carry.reload({ waitUntil: "networkidle" });
    await carry
      .getByText(/Yesterday Carryover/)
      .first()
      .waitFor();
    await carry.context().close();
    console.log("H19 previous retry remains visible after reload and excluded from today's batch");

    await go(a, "/surrey/recurring");
    await a.route("**/api/surrey/recurring/generate", (r) =>
      r.fulfill({ status: 200, json: { created: 1, message: "Generation fixture complete" } }),
    );
    const refresh = a.waitForResponse((r) => r.url().includes("/api/surrey/recurring/calendar?") && r.ok());
    await a
      .getByRole("button", { name: /Generate Today/ })
      .first()
      .click();
    await refresh;
    await a.getByText("Generation fixture complete").waitFor();
    console.log("M11 Generate Today requests an updated calendar after the simulated success");
    const form = a.locator("#new-recurring-profile");
    await a.route("**/api/surrey/recurring", (r) =>
      r.fulfill({ status: 502, json: { saved: true, error: "Saved profile. Check courier transfer." } }),
    );
    await form.getByLabel("Patient name").first().fill("Demo One");
    await a
      .getByRole("option", { name: /Demo One/ })
      .first()
      .click();
    await a.waitForFunction(() =>
      Array.from(document.querySelectorAll("input")).some((e) => e.value === "demo_one Example St"),
    );
    await form.getByLabel("Delivery Zone").selectOption("zS");
    await form.getByLabel("Assign Driver").selectOption("anchor");
    await form.getByRole("button", { name: "Create profile" }).click();
    await form.getByText("Saved profile. Check courier transfer.").waitFor();
    assert.equal(await form.getByLabel("Patient name").first().inputValue(), "");
    assert.equal(await form.getByLabel("Assign Driver").inputValue(), "");
    console.log("M10 saved recurring form resets and keeps handoff warning after a simulated 502");
    await go(a, "/surrey/pricing");
    const price = a.getByLabel("Price for Test", { exact: true });
    const save = a.getByRole("button", { name: "Save", exact: true });
    let failed = 0;
    await a.route("**/api/surrey/zones/zS", (r) =>
      failed++ ? r.abort() : r.fulfill({ status: 409, json: { error: "Price is out of date" } }),
    );
    const row = a
      .getByRole("row")
      .filter({ hasText: /\bTest\b/ })
      .first();
    await row.getByRole("button", { name: "Edit Price" }).click();
    await price.fill("14.50");
    await save.click();
    await a.getByText("Price is out of date").waitFor();
    assert.equal(await price.inputValue(), "14.50");
    assert.ok(await save.isEnabled());
    await save.click();
    await a
      .getByText(/Failed to fetch|Save failed|NetworkError/)
      .first()
      .waitFor();
    assert.ok(await save.isEnabled());
    assert.equal((await db.deliveryZone.findUniqueOrThrow({ where: { id: "zS" } })).price, 12);
    console.log(
      "M15 rejected price edit and connection failure both leave Save available and data unchanged",
    );
    await db.user.update({ where: { id: "adminS" }, data: { isActive: false } });
    try {
      const blocked = await a.request.get(base + "/api/surrey/notifications", { maxRedirects: 0 });
      assert.ok([301, 302, 303, 307, 308, 401, 403].includes(blocked.status()), "H22 disabled session");
    } finally {
      await db.user.update({ where: { id: "adminS" }, data: { isActive: true } });
    }
    assert.deepEqual(errors, []);
    console.log("Browser regression checks passed");
  } finally {
    await browser.close();
  }
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
