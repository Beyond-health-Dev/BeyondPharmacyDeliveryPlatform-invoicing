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
  ]) {
    const data = {
      ...order,
      id,
      deliveryAddress: "Unit 102 Example Street " + id,
      status,
      patientName,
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
    await a.getByRole("link", { name: "Next orders" }).click();
    await a.waitForURL((u) => u.searchParams.has("cursor"));
    const all = () => a.locator('nav[aria-label="Filter orders by status"] a').first().innerText();
    const count = await all();
    await a.getByRole("link", { name: "Failed", exact: true }).click();
    await a.waitForURL("**/orders?status=FAILED");
    assert.equal(await all(), count);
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
    for (const path of ["recurring", "invoices", "pricing", "users"]) await go(a, "/surrey/" + path);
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
