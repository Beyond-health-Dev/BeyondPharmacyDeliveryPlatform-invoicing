// This suite never targets an application database or a real courier.
const assert = require("node:assert/strict");
const { PrismaClient } = require("@prisma/client");
const url = new URL(process.env.DATABASE_URL);
assert.equal(url.hostname, "127.0.0.1");
assert.equal(url.username, "delivery_test");
assert.equal(process.env.DIRECT_URL, process.env.DATABASE_URL);
let failCleanup = 0;
let failNotification = false;
const db = (global.prisma = new PrismaClient().$extends({
  query: {
    notification: {
      async deleteMany({ args, query }) {
        if (failCleanup && !--failCleanup) throw new Error("Simulated cleanup interruption");
        return query(args);
      },
      async create({ args, query }) {
        if (failNotification) {
          failNotification = false;
          throw Error("Simulated notice interruption");
        }
        return query(args);
      },
    },
  },
}));
const { NextRequest } = require("next/server");
const authPath = require.resolve("../src/lib/auth.ts");
let user;
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: { auth: async () => (user ? { user } : null) },
};
const handler = (name) => require("../src/app/api/[store]/" + name + "/route.ts");
const calls = [];
let response = () => Response.json({ id: "unassignedStops/" + calls.length });
global.fetch = async (...args) => {
  calls.push(args);
  return response(...args);
};
Object.assign(process.env, {
  SPOKE_API_KEY: "fake",
  SPOKE_API_BASE_URL: "http://127.0.0.1:1",
  SPOKE_WEBHOOK_SECRET: "fixture",
  SPOKE_PROVIDER_USER_IDS: "anchor",
  SPOKE_MAX_ATTEMPTS: "1",
});
async function req(name, method, body, id, store = "surrey", query = "") {
  const r = await handler(name)[method](
    new NextRequest("http://localhost/" + query, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({ store, id }) },
  );
  return {
    code: r.status,
    data: r.headers.get("content-type")?.includes("json") ? await r.json() : await r.text(),
  };
}
async function main() {
  const constraints = await db.$queryRawUnsafe(
    `SELECT indexname FROM pg_indexes WHERE schemaname=current_schema() AND indexname='Order_recurringOrderId_scheduledDate_key'`,
  );
  assert.equal(constraints.length, 1, "M25 uniqueness");
  const bcrypt = require("bcryptjs");
  const passwordHash = await bcrypt.hash("fictional-demo", 4);
  for (const [id, slug] of [
    ["S", "surrey"],
    ["A", "abbotsford"],
  ]) {
    await db.store.upsert({ where: { id }, create: { id, name: slug, slug }, update: {} });
    for (const key of ["admin" + id, "d" + id, "second" + id, ...(id === "S" ? ["anchor"] : [])]) {
      await db.user.upsert({
        where: { id: key },
        create: {
          id: key,
          name: key,
          email: key.toLowerCase() + "@example.invalid",
          storeId: id,
          passwordHash,
          role: key.startsWith("admin") ? "PHARMACY_ADMIN" : "DRIVER",
        },
        update: {},
      });
    }
    await db.deliveryZone.upsert({
      where: { id: "z" + id },
      create: { id: "z" + id, storeId: id, name: "Test", price: 12 },
      update: {},
    });
  }
  const admin = await db.user.findUniqueOrThrow({ where: { id: "adminS" } });
  const driver = await db.user.findUniqueOrThrow({ where: { id: "dS" } });
  user = admin;
  for (const [route, method] of [
    ["patients", "GET"],
    ["orders", "GET"],
    ["zones", "POST"],
    ["invoices", "POST"],
    ["notifications", "GET"],
    ["recurring/generate", "POST"],
    ["users", "POST"],
  ]) {
    const out = await req(route, method, undefined, undefined, "abbotsford");
    assert.ok([401, 403].includes(out.code), "C02 " + route + " " + out.code);
  }
  const created = await req("users", "POST", {
    name: "Limited",
    email: crypto.randomUUID() + "@example.invalid",
    password: "fictional-demo",
    role: "PHARMACY_ADMIN",
  });
  assert.equal((await db.user.findUniqueOrThrow({ where: { id: created.data.id } })).storeId, "S", "C03");
  assert.equal((await req("users", "PATCH", { userId: "adminA", password: "not-for-live" })).code, 404);
  assert.equal(
    (await db.user.update({ where: { id: created.data.id }, data: { isActive: false } })).authVersion,
    1,
    "H22",
  );
  user = driver;
  assert.equal((await req("orders", "GET")).code, 401, "C01");
  user = admin;
  const clock = require("../src/lib/cron.ts");
  const { dayStart, dateKey, dayOfWeek } = clock.getVancouverDeliveryDateInfo();
  const profile = {
    storeId: "A",
    deliveryZoneId: "zA",
    patientName: "Test profile",
    deliveryAddress: "Example",
    deliveryCity: "Example",
    deliveryPostalCode: "V1V 1V1",
    activeDays: JSON.stringify([dayOfWeek]),
    createdById: "adminA",
    isOnHold: true,
    holdEnd: new Date(0),
  };
  const other = await db.recurringOrder.create({ data: profile });
  assert.equal((await req("recurring/generate", "POST")).code, 200);
  assert.equal(
    (await db.recurringOrder.findUniqueOrThrow({ where: { id: other.id } })).isOnHold,
    true,
    "H01",
  );
  assert.equal(calls.length, 0);
  assert.equal((await clock.purgeOldInvoicedOrders()).success, true, "M26");
  const rid = crypto.randomUUID();
  const input = {
    idempotencyKey: rid,
    deliveryZoneId: "zS",
    scheduledDate: dateKey,
    assignedDriverId: "dS",
    patientName: "Test " + rid,
    deliveryAddress: "Unit " + rid,
    deliveryCity: "Example",
    deliveryPostalCode: "V1V1V1",
  };
  const submit = (x) => req("orders", "POST", x);
  const races = await Promise.all([submit(input), submit({ ...input, idempotencyKey: crypto.randomUUID() })]);
  assert.deepEqual(races.map((x) => x.code).sort(), [201, 409], "H02 concurrent creation");
  const stop = races.find((x) => x.code === 201).data;
  assert.equal(
    (await submit({ ...input, idempotencyKey: stop.idempotencyKey, assignedDriverId: "anchor" })).code,
    409,
    "H04 provider replay",
  );
  assert.equal(
    (await submit({ ...input, idempotencyKey: crypto.randomUUID(), isExternalProvider: true })).code,
    409,
    "H37",
  );
  const patch = (id, revision, status, extra = {}) =>
    req("orders/[id]", "PATCH", { revision, status, ...extra }, id);
  user = { ...driver, id: "secondS" };
  assert.equal((await patch(stop.id, 0, "PICKED_UP")).code, 404, "C01");
  user = driver;
  const batch = (items, confirmPickup = false) =>
    req("orders/batch-deliver", "POST", { items, confirmPickup });
  const items = [{ id: stop.id, revision: 0 }];
  assert.equal((await batch(items)).code, 409, "C06 pickup confirmation");
  assert.equal((await batch([...items, { id: "unavailable", revision: 0 }], true)).code, 409);
  assert.equal((await patch(stop.id, 0, "PICKED_UP")).code, 200);
  assert.equal((await batch(items, true)).code, 409, "C06 stale review");
  assert.equal((await patch(stop.id, 1, "IN_TRANSIT")).code, 200);
  assert.equal((await patch(stop.id, 2, "FAILED", { failedReason: "Absent" })).code, 200);
  assert.equal((await patch(stop.id, 3, "IN_TRANSIT")).code, 200);
  assert.equal((await patch(stop.id, 4, "DELIVERED", { notes: "Confirmed" })).code, 200);
  assert.equal((await db.order.findUnique({ where: { id: stop.id } })).deliveryNote, "Confirmed", "M04");
  assert.equal(await db.deliveryEvent.count({ where: { orderId: stop.id } }), 5);
  user = admin;
  const fresh = async (more) =>
    (
      await submit({
        ...input,
        deliveryAddress: crypto.randomUUID(),
        idempotencyKey: crypto.randomUUID(),
        ...more,
      })
    ).data;
  const unseen = await fresh(),
    reviewed = await fresh(),
    cancelled = await fresh(),
    future = await fresh({
      scheduledDate: require("../src/lib/vancouverDate.ts").addDaysToDateKey(dateKey, 1),
    });
  await db.order.update({ where: { id: cancelled.id }, data: { status: "CANCELLED" } });
  user = driver;
  assert.equal((await patch(cancelled.id, 0, "PICKED_UP")).code, 409, "C05");
  assert.equal((await patch(future.id, 0, "PICKED_UP")).code, 409, "H35");
  const selection = [{ id: reviewed.id, revision: 0 }];
  assert.equal((await batch(selection, true)).code, 200);
  assert.equal((await batch(selection, true)).code, 200);
  assert.equal((await db.order.findUnique({ where: { id: unseen.id } })).status, "ASSIGNED");
  user = admin;
  assert.equal((await req("users", "DELETE", { userId: "dS" })).code, 409, "H21");
  const rec = await db.recurringOrder.create({
    data: {
      ...profile,
      storeId: "S",
      deliveryZoneId: "zS",
      createdById: admin.id,
      assignedDriverId: driver.id,
      patientName: "Recurring " + rid,
      deliveryAddress: "Example " + rid,
      isOnHold: false,
      holdEnd: null,
    },
  });
  const generate = () =>
    clock.generateRecurringOrders(new Date(), { storeId: "S", profileId: rec.id, runStallWatchdog: false });
  assert.equal((await generate()).created, 1);
  const heldOrder = () => db.order.findFirstOrThrow({ where: { recurringOrderId: rec.id } });
  const hold = (remove, body) => req("recurring/[id]/" + (remove ? "unskip" : "skip"), "POST", body, rec.id);
  await Promise.all([hold(false, { skipDate: dateKey, reason: "Away" }), hold(false, { scope: "WEEK" })]);
  assert.equal((await heldOrder()).held, true, "C04");
  assert.equal((await heldOrder()).status, "CANCELLED");
  const calendarToday = async () => {
    const end = require("../src/lib/vancouverDate.ts").addDaysToDateKey(dateKey, 1);
    const rows = await req(
      "recurring/calendar",
      "GET",
      undefined,
      undefined,
      "surrey",
      "?start=" + dateKey + "&end=" + end,
    );
    assert.equal(rows.code, 200);
    return rows.data.instances.find((row) => row.recurringOrderId === rec.id);
  };
  const skippedCalendar = await calendarToday();
  assert.equal(skippedCalendar.isHeld, true);
  assert.equal(skippedCalendar.holdDetails.length, 2);
  const csvToday = async () =>
    (await req("recurring/export", "GET", undefined, undefined, "surrey", "?date=" + dateKey)).data;
  assert.equal((await csvToday()).includes(rec.patientName), false, "H24 held patient omitted from export");
  await hold(true, { skipDate: dateKey });
  await hold(true, { skipDate: dateKey });
  assert.equal(await db.recurringOrderSkip.count({ where: { recurringOrderId: rec.id } }), 1, "H23");
  const resume = await hold(true, { scope: "WEEK" });
  assert.equal(resume.code, 409, "H05");
  assert.ok(resume.data.confirmTarget.includes(driver.name));
  assert.equal((await hold(true, { scope: "WEEK", confirmTarget: resume.data.confirmTarget })).code, 200);
  assert.equal((await heldOrder()).status, "ASSIGNED");
  const staleLabels = await req("recurring/labels/assignments", "PUT", {
    assignments: [{ id: rec.id, sheets: ["friday"] }],
    versions: { [rec.id]: "stale" },
  });
  assert.equal(staleLabels.code, 409, "M24");
  const reminder = await db.reminder.create({
    data: {
      storeId: "S",
      createdById: admin.id,
      note: "Fixture",
      remindOn: dayStart,
      repeatIntervalWeeks: 2,
    },
  });
  await Promise.all([1, 2].map(() => req("reminders/[id]", "PATCH", { completed: true }, reminder.id)));
  assert.equal(await db.reminder.count({ where: { sourceReminderId: reminder.id } }), 1, "M09");
  const webhook = require("../src/app/api/spoke/webhook/route.ts");
  const signed = async (type, data, createdAt) => {
    const body = JSON.stringify({ type, data, createdAt });
    const signature = require("node:crypto").createHmac("sha256", "fixture").update(body).digest("hex");
    return webhook.POST(
      new NextRequest("http://localhost/api/spoke/webhook", {
        method: "POST",
        body,
        headers: { "spoke-signature": "sha256=" + signature },
      }),
    );
  };
  const anchorKey = crypto.randomUUID();
  const stopId = "unassignedStops/" + anchorKey;
  response = () => Response.json({ id: stopId, trackingLink: "https://track.example.invalid/start" });
  await fresh({ assignedDriverId: "anchor", idempotencyKey: anchorKey });
  const courier = () => db.externalDispatch.findUniqueOrThrow({ where: { idempotencyKey: anchorKey } });
  assert.equal((await courier()).trackingLink, "https://track.example.invalid/start", "H10");
  const routed = "plans/route/stops/" + anchorKey;
  const ev = { id: routed, orderInfo: { sellerOrderId: anchorKey } };
  await signed("stop.allocated", ev);
  assert.equal((await courier()).spokeStopId, routed);
  const delivered = { ...ev, deliveryInfo: { succeeded: true } };
  await signed("stop.attempted_delivery", delivered, "2026-11-04T12:00:00Z");
  await signed("stop.attempted_delivery", delivered, "2026-11-04T12:00:00Z");
  await signed("stop.tracking_link_added", {
    id: stopId,
    trackingLink: "https://track.example.invalid/late",
  });
  const final = await courier();
  assert.equal(final.trackingLink, "https://track.example.invalid/late");
  assert.equal(final.status, "DELIVERED");
  assert.equal(final.spokeStopId, routed);
  assert.equal(final.deliveredAt.toISOString(), "2026-11-04T12:00:00.000Z", "H13");
  const oldInbox = await db.spokeInbox.count({ where: { state: "PENDING" } });
  await signed("stop.allocated", { id: "missing-" + rid });
  assert.equal(await db.spokeInbox.count({ where: { state: "PENDING" } }), oldInbox + 1, "H09");
  const { dispatchProblem } = require("../src/lib/reconcile.ts");
  const noon = new Date("2026-12-12T20:00:00Z");
  const aging = {
    ...final,
    status: "SUBMITTED",
    scheduledDate: new Date("2026-12-12"),
    submittedAt: new Date(+noon - 3600000),
  };
  assert.match(dispatchProblem(aging, noon), /60 minutes/, "H12");
  assert.match(dispatchProblem(aging, new Date("2026-12-13T04:00:00Z")), /close/);
  const notice = await db.notification.create({
    data: { storeId: "S", type: "SPOKE_DISPATCH_STALLED", incidentKey: rid, message: "Unresolved fixture" },
  });
  await db.notification.createMany({
    data: Array.from({ length: 55 }, () => ({ storeId: "S", type: "ORDER_PICKED_UP", message: "Test" })),
  });
  assert.ok(
    (await req("notifications", "GET")).data.some((n) => n.id === notice.id),
    "H31",
  );
  const retryKey = crypto.randomUUID();
  const copy = {
    ...final,
    id: undefined,
    occurrenceId: undefined,
    deliveryAddress: crypto.randomUUID(),
    idempotencyKey: retryKey,
    spokeStopId: null,
    unassignedId: null,
    aliases: [],
    status: "DISPATCH_FAILED",
    resolvedAt: null,
  };
  await db.externalDispatch.create({ data: copy });
  const before = calls.length;
  response = async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return Response.json({ id: "unassignedStops/" + retryKey });
  };
  const retryId = (await db.externalDispatch.findUniqueOrThrow({ where: { idempotencyKey: retryKey } })).id;
  await Promise.all([1, 2].map(() => req("external-dispatches/[id]/retry", "POST", {}, retryId)));
  assert.equal(calls.length, before + 1, "H08");
  await require("../src/lib/reconcile.ts").sweep();
  assert.equal((await courier()).status, "DELIVERED");
  const preview = (driverId, start = dateKey, store = "surrey") =>
    req(
      "invoices/preview",
      "GET",
      undefined,
      undefined,
      store,
      "?start=" + start + "&end=" + start + "&driverId=" + driverId,
    );
  const issue = (driverId, digest, start = dateKey, store = "surrey") =>
    req("invoices", "POST", { periodStart: start, periodEnd: start, driverId, digest }, undefined, store);
  const stale = await preview("dS");
  const late = await fresh();
  await db.order.update({
    where: { id: late.id },
    data: { status: "FAILED", failedReason: "No answer", completedAt: new Date() },
  });
  assert.equal((await issue("dS", stale.data.digest)).code, 409, "H18");
  assert.equal((await req("zones", "POST", { name: rid, price: 0.105 })).code, 400, "M08");
  const clean = await preview("dS");
  assert.ok(clean.data.orders.some((o) => o.status === "FAILED"));
  assert.equal(clean.data.orders.filter((o) => o.id === stop.id).length, 1, "One charge after reattempt");
  const legacy = {
    ...profile,
    storeId: "A",
    deliveryZoneId: "zA",
    createdById: "adminA",
    assignedDriverId: "dA",
    patientName: "Historical " + rid,
    deliveryAddress: rid,
    status: "DELIVERED",
    deliveryZoneName: "Test",
    priceAtCreation: 12,
    completedAt: new Date("2024-01-02"),
    scheduledDate: new Date("2024-01-02"),
  };
  delete legacy.activeDays;
  delete legacy.holdEnd;
  delete legacy.isOnHold;
  const old = await db.order.create({ data: legacy });
  user = { ...admin, storeId: null };
  const otherPreview = await preview("dA", "2024-01-02", "abbotsford");
  const [invoiceS, invoiceA] = await Promise.all([
    issue("dS", clean.data.digest),
    issue("dA", otherPreview.data.digest, "2024-01-02", "abbotsford"),
  ]);
  assert.equal(invoiceS.code, 201);
  assert.equal(invoiceA.code, 201);
  assert.notEqual(invoiceS.data.invoiceNumber, invoiceA.data.invoiceNumber, "H16");
  assert.equal(invoiceS.data.status, "FINALIZED", "M27");
  assert.equal(invoiceA.data.totalCents, 1200);
  assert.equal((await issue("dS", clean.data.digest)).data.id, invoiceS.data.id);
  user = driver;
  assert.equal((await patch(late.id, 2, "IN_TRANSIT")).code, 409, "H17 billed");
  user = admin;
  const correction = { requestKey: crypto.randomUUID(), amount: -1.05, reason: "Test credit" };
  const correct = () => req("invoices/[id]/adjustments", "POST", correction, invoiceS.data.id);
  assert.equal((await correct()).data.id, (await correct()).data.id);
  const userA = await db.user.findUniqueOrThrow({ where: { id: "adminA" } });
  user = userA;
  const pdf = () => req("invoices/[id]/pdf", "GET", undefined, invoiceA.data.id, "abbotsford");
  assert.ok((await pdf()).data.startsWith("%PDF"));
  const attempt = await clock.purgeOldInvoicedOrders();
  assert.equal(attempt.success, true);
  assert.equal(await db.order.findUnique({ where: { id: old.id } }), null);
  const retained = await db.invoiceLineItem.findMany({ where: { invoiceId: invoiceA.data.id } });
  assert.equal(retained.length, 1, "C07");
  assert.equal(retained[0].amountCents, 1200);
  assert.equal(retained[0].orderId, null);
  assert.ok((await pdf()).data.startsWith("%PDF"));
  user = admin;
  const nextInput = (overrides) => ({ ...input, idempotencyKey: crypto.randomUUID(), ...overrides });
  assert.equal((await submit(nextInput({ scheduledDate: "2027-02-29" }))).code, 400, "M06");
  assert.equal((await submit(nextInput({ reviewedPrice: 17 }))).code, 409, "H28 price");
  const addresses = require("../src/lib/patientAddressRecords.ts");
  const savedPatient = await db.patient.create({
    data: { name: rid, address: "First", city: "Example", postalCode: "V1V1V1", storeId: "S" },
  });
  const addDefault = (address) =>
    db.$transaction((tx) =>
      addresses.createOrReuseSavedAddress(
        tx,
        savedPatient.id,
        { address, city: "Example", postalCode: "V1V1V1" },
        { isDefault: true },
      ),
    );
  const [firstSaved] = await Promise.all([addDefault("First"), addDefault("Second")]);
  assert.equal(await db.address.count({ where: { patientId: savedPatient.id, isDefault: true } }), 1, "H27");
  assert.equal(
    (await submit(nextInput({ patientId: savedPatient.id, deliveryAddressId: firstSaved.id }))).code,
    409,
    "H28 address",
  );
  const inactive = await db.deliveryZone.create({
    data: { storeId: "S", name: "Disabled " + rid, price: 12, isActive: false },
  });
  assert.equal((await submit(nextInput({ deliveryZoneId: inactive.id }))).code, 400, "M07");
  const page = require("../src/lib/orderPage.ts");
  assert.equal(page.orderPageLimit("9000000"), 200);
  const pageMark = page.orderCursor({ ...stop, externalDispatchId: null });
  assert.equal(
    await db.order.count({ where: { AND: [{ id: stop.id }, page.afterOrderCursor(pageMark, false)] } }),
    0,
    "H34 cursor excludes boundary",
  );
  assert.deepEqual(page.afterOrderCursor("garbage", true), {});
  const current = await heldOrder();
  user = driver;
  assert.equal((await patch(current.id, current.revision, "PICKED_UP")).code, 200);
  user = admin;
  await hold(false, { skipDate: dateKey, reason: "Review custody" });
  const physical = await heldOrder();
  assert.ok(physical.held && physical.status === "PICKED_UP", "C04 collected stays visible");
  assert.equal((await hold(true, { skipDate: dateKey })).code, 409);
  const incident = await db.notification.findUniqueOrThrow({
    where: { incidentKey: "hold:S:" + physical.id },
  });
  const act = (action, revision, more = {}) =>
    req("notifications/[id]", "PATCH", { action, revision, confirmed: true, ...more }, incident.id);
  assert.equal((await act("claim")).code, 200);
  assert.equal((await act("claim")).code, 409, "H31 stale claim");
  assert.equal((await act("return", physical.revision - 1)).code, 409);
  assert.equal((await act("return", physical.revision)).code, 200);
  const resumeAfterReturn = await hold(true, { skipDate: dateKey });
  assert.ok(resumeAfterReturn.data.confirmTarget.includes("dS"));
  await hold(true, { skipDate: dateKey, confirmTarget: resumeAfterReturn.data.confirmTarget });
  assert.equal((await heldOrder()).status, "ASSIGNED");
  const anchorRecord = await db.recurringOrder.create({
    data: {
      ...profile,
      storeId: "S",
      deliveryZoneId: "zS",
      createdById: admin.id,
      assignedDriverId: "anchor",
      patientName: "Anchor " + rid,
      deliveryAddress: "Parcel " + rid,
      isOnHold: false,
      holdEnd: null,
    },
  });
  response = () => Response.json({ id: "unassignedStops/" + crypto.randomUUID() });
  const runAnchor = () =>
    clock.generateRecurringOrders(new Date(), {
      storeId: "S",
      profileId: anchorRecord.id,
      runStallWatchdog: false,
    });
  const anchorHold = (remove, confirmTarget) =>
    req(
      "recurring/[id]/" + (remove ? "unskip" : "skip"),
      "POST",
      { skipDate: dateKey, reason: "Anchor withdrawal", confirmTarget },
      anchorRecord.id,
    );
  assert.equal((await runAnchor()).created, 1);
  await anchorHold(false);
  const heldAnchor = await db.externalDispatch.findFirstOrThrow({ where: { profileId: anchorRecord.id } });
  assert.equal(heldAnchor.holdState, "WITHDRAWAL_REQUESTED");
  assert.equal((await anchorHold(true)).code, 409);
  const { checkStop } = require("../src/lib/reconcile.ts");
  assert.equal(await checkStop(heldAnchor), true, "verified withdrawal");
  const afterWithdrawal = await anchorHold(true);
  assert.ok(afterWithdrawal.data.confirmTarget.includes("Anchor"));
  assert.equal((await anchorHold(true, afterWithdrawal.data.confirmTarget)).code, 200);
  await runAnchor();
  const postResume = await db.externalDispatch.findMany({ where: { profileId: anchorRecord.id } });
  assert.deepEqual(
    postResume.map((d) => d.status).sort(),
    ["CANCELLED", "SUBMITTED"],
    "H05 original seller key remains closed",
  );
  const active = postResume.find((x) => x.status === "SUBMITTED");
  await db.externalDispatch.update({
    where: { id: active.id },
    data: { needsReview: true, status: "CANCELLED", workflowStep: "CANCEL_CLEANUP_FAILED" },
  });
  const another = {
    ...nextInput({
      patientName: anchorRecord.patientName,
      deliveryAddress: anchorRecord.deliveryAddress,
      deliveryPostalCode: anchorRecord.deliveryPostalCode,
      allowDuplicate: true,
    }),
  };
  assert.equal((await submit(another)).code, 409, "H11 ambiguous withdrawal cannot be overridden");
  const version = async () => (await req("delivery-version", "GET")).data.version;
  user = driver;
  const beforeUpdate = await version();
  user = admin;
  const beforeAdmin = await version();
  const reassignment = await patch(unseen.id, 0, "ASSIGNED", { assignedDriverId: "secondS" });
  assert.equal(reassignment.code, 200);
  assert.notEqual(await version(), beforeAdmin);
  user = driver;
  assert.notEqual(await version(), beforeUpdate, "M22 previous driver sees handoff");
  assert.equal((await req("delivery-version", "GET", undefined, undefined, "abbotsford")).code, 403);
  user = admin;
  const feed = await req("notifications", "GET", undefined, undefined, "surrey", "?feed=1");
  assert.ok(feed.data.total >= 1);
  assert.ok(feed.data.items.length <= 100);
  const previous = await db.order.findUniqueOrThrow({ where: { id: late.id } });
  const restart = await patch(previous.id, previous.revision, "ASSIGNED", {
    assignedDriverId: "dS",
    restart: true,
  });
  assert.equal(restart.code, 200, "H20 approved retry");
  assert.equal(
    (await db.order.findUniqueOrThrow({ where: { priorOrderId: previous.id } })).isInvoiced,
    false,
  );
  assert.equal((await db.order.findUniqueOrThrow({ where: { id: previous.id } })).isInvoiced, true);
  const profileInput = {
    patientId: savedPatient.id,
    patientName: savedPatient.name,
    deliveryZoneId: "zS",
    deliveryAddressId: firstSaved.id,
    deliveryAddress: firstSaved.address,
    deliveryCity: firstSaved.city,
    deliveryPostalCode: firstSaved.postalCode,
    assignedDriverId: "dS",
    activeDays: [(dayOfWeek + 1) % 7],
    reviewedPrice: 12,
  };
  const recurringSubmit = (body) => req("recurring", "POST", { ...profileInput, ...body });
  assert.equal((await recurringSubmit({ deliveryAddress: "Stale destination" })).code, 409, "H28 recurring");
  assert.equal((await recurringSubmit({ reviewedPrice: 10 })).code, 409, "H28 recurring price");
  assert.deepEqual(
    (await Promise.all([recurringSubmit({}), recurringSubmit({})])).map((r) => r.code).sort(),
    [201, 409],
    "H02 simultaneous future profiles",
  );
  // Exercise rollback after an accepted webhook, then process the stored event.
  const failingKey = crypto.randomUUID();
  const failing = await db.externalDispatch.create({
    data: {
      ...copy,
      deliveryAddress: failingKey,
      idempotencyKey: failingKey,
      status: "SUBMITTED",
      spokeStopId: "unassignedStops/" + failingKey,
      lastEventAt: null,
    },
  });
  const failure = {
    id: "plans/iso/stops/" + failingKey,
    orderInfo: { sellerOrderId: failingKey },
    deliveryInfo: { succeeded: false },
  };
  failNotification = true;
  const deferred = await signed("stop.attempted_delivery", failure, new Date().toISOString());
  assert.equal((await deferred.json()).queued, true, "H32");
  assert.equal(
    (await db.externalDispatch.findUniqueOrThrow({ where: { id: failing.id } })).status,
    "SUBMITTED",
  );
  const stored = await db.spokeInbox.findFirstOrThrow({
    where: {
      state: "PENDING",
      payload: { path: ["data", "orderInfo", "sellerOrderId"], equals: failingKey },
    },
  });
  await require("../src/lib/spokeInbox.ts").processInbox(stored.fingerprint, stored.payload);
  assert.equal(
    (await db.externalDispatch.findUniqueOrThrow({ where: { id: failing.id } })).status,
    "DELIVERY_FAILED",
  );
  assert.equal(
    (await db.spokeInbox.findUniqueOrThrow({ where: { fingerprint: stored.fingerprint } })).state,
    "DONE",
  );
  // Fail on page two. The durable job must report exactly one committed page.
  await db.notification.createMany({
    data: Array.from({ length: 501 }, () => ({
      storeId: "S",
      createdAt: new Date(0),
      message: rid,
      isRead: true,
      type: "ORDER_PICKED_UP",
    })),
  });
  failCleanup = 2;
  const partial = await clock.purgeOldInvoicedOrders();
  assert.equal(partial.success, false, "M26 incomplete job");
  assert.equal(partial.progress.notices.committed, 500);
  assert.equal(partial.progress.notices.failed, 1);
  assert.equal((await db.cleanupRun.findUniqueOrThrow({ where: { id: partial.runId } })).state, "PARTIAL");
  assert.equal((await clock.purgeOldInvoicedOrders()).success, true);
  assert.equal(await db.notification.count({ where: { message: rid } }), 0);
  assert.ok(
    await db.externalDispatch.findUnique({ where: { id: failing.id } }),
    "C08 failed attempt retained",
  );
  const successEvent = { ...failure, deliveryInfo: { succeeded: true } };
  const successAt = new Date(Date.now() + 1000);
  await signed("stop.attempted_delivery", successEvent, successAt.toISOString());
  await signed("stop.attempted_delivery", successEvent, successAt.toISOString());
  const outcomes = await db.spokeInbox.findMany({
    where: { dispatchId: failing.id, state: "DONE", attemptAt: { not: null } },
    orderBy: { attemptAt: "asc" },
  });
  assert.deepEqual(
    outcomes.map((r) => r.attemptStatus),
    ["DELIVERY_FAILED", "DELIVERED"],
    "H13 preserves both attempts",
  );
  assert.ok(outcomes.every((x) => x.payload === null));
  const finalSuccess = await db.externalDispatch.findUniqueOrThrow({ where: { id: failing.id } });
  assert.equal(+finalSuccess.deliveredAt, +successAt);
  assert.equal(finalSuccess.failedAt, null);
  const daily = {
    ...profile,
    storeId: "A",
    isOnHold: false,
    holdEnd: null,
    assignedDriverId: "dA",
    deliveryZoneId: "zA",
    createdById: "adminA",
  };
  const agent = await db.user.create({
    data: {
      storeId: "A",
      name: "Partner",
      email: crypto.randomUUID() + "@example.invalid",
      passwordHash,
      role: "DRIVER",
      provider: "SPOKE",
    },
  });
  process.env.SPOKE_PROVIDER_USER_IDS = "anchor," + agent.id;
  const partner = await db.recurringOrder.create({
    data: {
      ...daily,
      patientName: "Dispatch " + rid,
      deliveryAddress: "Courier " + rid,
      assignedDriverId: agent.id,
    },
  });
  const house = await db.recurringOrder.create({
    data: { ...daily, patientName: "Internal " + rid, deliveryAddress: "Internal " + rid },
  });
  const limited = await clock.generateRecurringOrders(new Date(), { storeId: "A", timeBudgetMs: 6000 });
  assert.ok(limited.unprocessed >= 1);
  assert.equal(
    await db.order.count({ where: { recurringOrderId: house.id } }),
    1,
    "H14 a deferred courier does not starve in-house deliveries",
  );
  const partialRun = await db.generationRun.findFirstOrThrow({
    where: { storeId: "A", status: "PARTIAL" },
    orderBy: { updatedAt: "desc" },
  });
  assert.ok(partialRun.result.deferredProfiles.includes(partner.id));
  const continued = await clock.generateRecurringOrders(new Date(), { profileId: partner.id, storeId: "A" });
  assert.equal(continued.created, 1);
  assert.equal(await db.externalDispatch.count({ where: { profileId: partner.id } }), 1);

  const { sweep } = require("../src/lib/reconcile.ts");
  const now = new Date();
  const lagging = await db.externalDispatch.create({
    data: {
      ...copy,
      status: "SUBMITTED",
      spokeStopId: null,
      trackingLink: null,
      idempotencyKey: crypto.randomUUID(),
      deliveryAddress: crypto.randomUUID(),
      scheduledDate: dayStart,
      submittedAt: new Date(+now - 3660000),
      resolvedAt: null,
      workflowStep: null,
      needsReview: false,
      sendToken: null,
      leaseUntil: null,
      nextCheckAt: null,
    },
  });
  const key = { incidentKey: "dispatch:" + lagging.id };
  await Promise.all([sweep(now), sweep(now)]);
  assert.equal(await db.notification.count({ where: key }), 1, "H12 one warning across concurrent sweeps");
  await db.notification.update({ where: key, data: { isRead: true } });
  const later = new Date(+now + 300000);
  await sweep(later);
  const warning = await db.notification.findUniqueOrThrow({ where: key });
  const dayKey = require("../src/lib/vancouverDate.ts");
  if (
    dayKey.vancouverHour(now) < 20 &&
    dayKey.vancouverHour(later) < 20 &&
    dayKey.vancouverTodayKey(now) === dayKey.vancouverTodayKey(later)
  )
    assert.equal(warning.isRead, true, "Repeated checking preserves acknowledgement");
  await db.externalDispatch.update({
    where: { id: lagging.id },
    data: { status: "DELIVERED", resolvedAt: new Date() },
  });
  await sweep(later);
  assert.ok((await db.notification.findUniqueOrThrow({ where: key })).resolvedAt, "Close resolved incident");
  const editProfile = (body) => req("recurring/[id]", "PATCH", body, rec.id);
  assert.ok((await csvToday()).includes(rec.patientName), "H24 resumed profile back on export");
  const nextDay = (dayOfWeek + 1) % 7;
  assert.equal((await editProfile({ activeDays: [nextDay] })).code, 200);
  const offPlan = await calendarToday();
  assert.ok(
    offPlan.generatedOnly && offPlan.assignedDriverId === driver.id,
    "H30 an existing stop survives a schedule edit",
  );
  assert.equal((await editProfile({ activeDays: [dayOfWeek] })).code, 200);
  await db.deliveryZone.update({ where: { id: "zS" }, data: { defaultDriverId: "anchor" } });
  const changeDefault = await editProfile({ assignedDriverId: null });
  assert.equal(changeDefault.code, 200);
  assert.ok(changeDefault.data.warning, "H30 warn about retained work");
  const keptStop = await calendarToday();
  assert.equal(
    keptStop.assignedDriverId,
    driver.id,
    "Do not unassign an in-house stop when the default is Anchor",
  );
  assert.equal(keptStop.plannedDriverName, "anchor");
  await db.deliveryZone.update({ where: { id: "zS" }, data: { defaultDriverId: null } });
  assert.equal((await editProfile({ assignedDriverId: driver.id })).code, 200);
  assert.equal((await editProfile({ isActive: false })).code, 200);
  assert.equal((await heldOrder()).status, "CANCELLED");
  const approval = await editProfile({ isActive: true });
  assert.equal(approval.code, 409);
  assert.ok(approval.data.confirmTarget.includes(driver.name));
  assert.equal((await db.recurringOrder.findUniqueOrThrow({ where: { id: rec.id } })).isActive, false);
  assert.equal((await editProfile({ isActive: true, confirmTarget: approval.data.confirmTarget })).code, 200);
  assert.equal((await heldOrder()).status, "ASSIGNED", "H05 reactivation restores only after confirmation");
  const evidence = [];
  const duplicate = require("../src/lib/recurringDuplicateGuard.ts");
  const twoWeeks = (days) => ({
    recurrenceIntervalWeeks: 2,
    recurrenceAnchorDate: new Date(+dayStart + days * 86400000),
  });
  assert.equal(duplicate.overlapWeeks(twoWeeks(0), twoWeeks(7)), false);
  assert.equal(duplicate.overlapWeeks(twoWeeks(-14), twoWeeks(0)), true);
  evidence.push("M13 opposite weeks differ and equal weeks match");
  const group = require("../src/lib/weeklyHolds.ts").groupWeeklyHolds;
  const destinations = ["First St", "Second St"].map((where, j) => ({
    recurringOrderId: "P" + j,
    patientId: "id",
    patientName: "Name",
    isHeld: true,
    holdType: "INSTANCE",
    holdReason: "Same",
    deliveryAddress: where,
    deliveryCity: "Town",
    date: dateKey,
  }));
  const mixed = group(destinations);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].holds.length, 2);
  assert.equal(mixed[0].holds[1].destination, "Second St, Town");
  evidence.push("M12 two destinations remain distinct for the same reason");
  const sample = "SYNTHETIC-PRIVATE-" + crypto.randomUUID();
  const newDue = await db.recurringOrder.create({
    data: {
      ...profile,
      storeId: "S",
      createdById: admin.id,
      assignedDriverId: "dS",
      patientName: sample,
      patientId: savedPatient.id,
      deliveryAddress: "Test " + rid,
      deliveryZoneId: "zS",
      isOnHold: false,
      holdEnd: null,
    },
  });
  const logItems = [];
  const out = Object.fromEntries(["log", "warn", "error"].map((k) => [k, console[k]]));
  for (const k of Object.keys(out)) console[k] = (...values) => logItems.push(JSON.stringify(values));
  try {
    assert.equal(
      (await clock.generateRecurringOrders(new Date(), { storeId: "S", profileId: newDue.id })).created,
      1,
    );
    assert.equal(
      (await db.order.findFirstOrThrow({ where: { recurringOrderId: newDue.id } })).patientId,
      savedPatient.id,
    );
    evidence.push("H03 linked patient retained after a real generation");
    const blank = await req("recurring/[id]/skip", "POST", { scope: "WEEK" }, newDue.id);
    assert.equal(blank.code, 201);
    assert.equal(blank.data.reason, "Reason not recorded");
    evidence.push("M23 absent skip reason does not imply pickup");
    await clock.generateRecurringOrders(new Date(), { storeId: "S", profileId: newDue.id });
    assert.ok(logItems.length > 0);
    assert.ok(!logItems.join("").includes(sample));
    evidence.push("M16 no synthetic name in captured routine generation logs");
  } finally {
    Object.assign(console, out);
  }
  const keyOld = crypto.randomUUID();
  const oldSend = await db.externalDispatch.create({
    data: {
      ...copy,
      deliveryAddress: keyOld,
      idempotencyKey: keyOld,
      scheduledDate: new Date(+dayStart - 86400000),
      status: "SCHEDULED",
      workflowStep: null,
      spokeStopId: null,
      sendToken: null,
      holdState: null,
      needsReview: false,
    },
  });
  const countBefore = calls.length;
  await clock.releaseDueSpokeDispatches({ nextDayStart: new Date(+dayStart + 86400000) }, "S");
  assert.equal(calls.length, countBefore);
  assert.equal(
    (await db.externalDispatch.findUniqueOrThrow({ where: { id: oldSend.id } })).status,
    "SCHEDULED",
  );
  assert.match(dispatchProblem(oldSend), /Missed release/);
  evidence.push("H36 prior-day unsent stop stayed unsent and triggered manual review");
  const k = crypto.randomUUID();
  const blockedRetry = await db.externalDispatch.create({
    data: {
      ...copy,
      deliveryAddress: k,
      idempotencyKey: k,
      scheduledDate: dayStart,
      status: "DISPATCH_FAILED",
      workflowStep: null,
      spokeStopId: null,
      sendToken: null,
      holdState: "WITHDRAWAL_REQUESTED",
      needsReview: false,
    },
  });
  const refused = await req("external-dispatches/[id]/retry", "POST", {}, blockedRetry.id);
  assert.equal(refused.code, 409);
  assert.equal(calls.length, countBefore);
  evidence.push("H07 retry refused during withdrawal with no outbound create");
  // Age both the service date and final disposition in Vancouver. A new
  // resolution of an old stop must get the full retention interval too.
  const retentionNow = new Date("2025-04-30T19:00:00Z");
  const nearMidnight = new Date("2025-02-28T07:59:59.999Z");
  const onBoundary = new Date("2025-02-28T08:00:00Z");
  const prior = new Date("2025-02-27");
  const closedStop = (changes) =>
    db.externalDispatch.create({
      data: {
        ...copy,
        idempotencyKey: crypto.randomUUID(),
        deliveryAddress: crypto.randomUUID(),
        status: "DELIVERED",
        workflowStep: null,
        holdState: null,
        needsReview: false,
        scheduledDate: prior,
        resolvedAt: nearMidnight,
        sendToken: null,
        ...changes,
      },
    });
  const eligibleStop = await closedStop({});
  const preserved = await Promise.all([
    closedStop({ resolvedAt: onBoundary }),
    closedStop({ scheduledDate: new Date("2025-02-28") }),
    closedStop({ resolvedAt: null }),
    closedStop({ needsReview: true }),
    closedStop({ holdState: "WITHDRAWAL_UNCONFIRMED" }),
    closedStop({ status: "CANCELLED", workflowStep: "CANCEL_CLEANUP_FAILED" }),
    closedStop({ status: "CANCELLED", workflowStep: "HOLD_WITHDRAWN" }),
    closedStop({ priorDayReview: true }),
    closedStop({ status: "DELIVERY_FAILED" }),
  ]);
  const backlogged = await closedStop({
    priorDayReview: true,
    status: "SUBMITTED",
    submittedAt: prior,
    nextCheckAt: null,
    resolvedAt: null,
  });
  const beforeReview = calls.length;
  await sweep(now);
  assert.equal(await db.notification.count({ where: { incidentKey: "dispatch:" + backlogged.id } }), 0);
  user = admin;
  assert.equal((await req("external-dispatches/[id]/retry", "POST", {}, backlogged.id)).code, 409);
  assert.equal((await req("external-dispatches/[id]", "DELETE", undefined, backlogged.id)).code, 409);
  assert.equal(calls.length, beforeReview);
  const unbilled = await db.order.create({ data: { ...legacy, deliveryAddress: crypto.randomUUID() } });
  const priorInternal = await db.order.create({
    data: {
      ...legacy,
      status: "ASSIGNED",
      completedAt: null,
      priorDayReview: true,
      deliveryAddress: crypto.randomUUID(),
      storeId: "S",
      deliveryZoneId: "zS",
      assignedDriverId: "dS",
      createdById: "adminS",
    },
  });
  user = driver;
  assert.equal((await patch(priorInternal.id, 0, "PICKED_UP")).code, 409);
  const cleanup = await clock.purgeOldInvoicedOrders(retentionNow);
  assert.ok(cleanup.success);
  assert.equal(await db.externalDispatch.count({ where: { id: eligibleStop.id } }), 0);
  assert.equal(
    await db.externalDispatch.count({
      where: { id: { in: [...preserved, backlogged].map((row) => row.id) } },
    }),
    preserved.length + 1,
  );
  assert.equal(await db.order.count({ where: { id: { in: [unbilled.id, priorInternal.id] } } }), 2);
  assert.ok((await clock.purgeOldInvoicedOrders(retentionNow)).success);
  evidence.push("Two calendar months verified with protected records, blocked actions and silent backlog");
  console.log(evidence.join("\n"));

  console.log("PostgreSQL route checks passed");
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
