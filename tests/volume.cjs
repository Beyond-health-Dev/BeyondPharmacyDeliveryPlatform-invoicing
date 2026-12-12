const load = require("node:module").createRequire(require("node:path").resolve("package.json"));
const url = new URL(process.env.DATABASE_URL);
if (
  url.hostname !== "127.0.0.1" ||
  url.username !== "delivery_test" ||
  !/^volume_[a-z0-9_]+$/.test(url.searchParams.get("schema") ?? "") ||
  process.env.DIRECT_URL !== process.env.DATABASE_URL
)
  throw Error("Requires an isolated local volume schema");
const { PrismaClient } = load("@prisma/client");
process.env.SPOKE_PROVIDER_USER_IDS = "";
global.fetch = async () => {
  throw new Error("No external calls in benchmark");
};
const db = (global.prisma = new PrismaClient({ log: [{ emit: "event", level: "query" }] }));
const authPath = load.resolve("./src/lib/auth.ts");
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: { auth: async () => ({ user: { id: "u", storeId: "1", role: "PHARMACY_ADMIN" } }) },
};
const { NextRequest } = load("next/server");
const cal = load("./src/app/api/[store]/recurring/calendar/route.ts");
const { visibleRecurringProfiles } = load("./src/lib/recurringDuplicateGuard.ts");
const { generateRecurringOrders } = load("./src/lib/cron.ts");
const { getZoneSuggestionData } = load("./src/lib/zoneHistory.ts");
let sql = [];
db.$on("query", (e) => sql.push(e.query));
const exec = (s) => db.$executeRawUnsafe(s);
const explain = async (n, q) => {
  const r = await db.$queryRawUnsafe("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) " + q);
  const first = r[0]["QUERY PLAN"][0];
  const out = [];
  function shape(p) {
    out.push([p["Node Type"], p["Index Name"] ?? "", p["Actual Rows"], p["Rows Removed by Filter"] ?? 0]);
    (p.Plans ?? []).forEach(shape);
  }
  shape(first.Plan);
  console.log(n, JSON.stringify(out), first["Execution Time"]);
};
const bench = async (name, fn, reps = 3) => {
  let times = [],
    size = 0,
    statements = 0,
    rows = 0;
  for (let r = 0; r < reps; r++) {
    sql = [];
    const t = performance.now(),
      value = await fn();
    times.push(Math.round((performance.now() - t) * 10) / 10);
    statements = sql.length;
    size = Buffer.byteLength(JSON.stringify(value));
    rows = (value.instances ?? value).length;
  }
  console.log(name, JSON.stringify({ times, size, statements, rows }));
};
async function main() {
  if (!(await db.notification.count())) {
    for (const id of ["1", "2"]) {
      await db.store.upsert({
        where: { id },
        update: {},
        create: { id, name: "Sample" + id, slug: id === "1" ? "surrey" : "abbotsford" },
      });
      await db.deliveryZone.upsert({
        where: { id: "z" + id },
        update: {},
        create: { id: "z" + id, name: "Zone " + id, price: 11, storeId: id },
      });
      await db.user.upsert({
        where: { id: "u" + id },
        update: {},
        create: {
          id: "u" + id,
          email: "d" + id + "@example.invalid",
          name: "Fictional Driver",
          role: "DRIVER",
          storeId: id,
          passwordHash: "fixture",
        },
      });
    }
    for (let a = 0; a < 50000; a += 500)
      await exec(`INSERT INTO "Order"(id,"patientName","deliveryAddress","deliveryCity","deliveryPostalCode","deliveryZoneId","deliveryZoneName","priceAtCreation",status,"scheduledDate","assignedDriverId","storeId","createdById","createdAt","updatedAt","isInvoiced","completedAt")
 SELECT 'o'||i,'Example '||i,'Avenue '||i,'Town','V1V 1V1','z'||s,'Zone',11,'DELIVERED','2026-12-12'::date-(i/400),'u'||s,s,'u'||s,'2026-12-01'::timestamp + i*interval '1 second',NOW(),i%5<>0,now() FROM (select i, (1+i%2)::text s from generate_series(${a + 1},${a + 500})i) r ON CONFLICT (id) DO NOTHING`);
    for (let a = 0; a < 12000; a += 500)
      await exec(
        `INSERT INTO "ExternalDispatch" (id,"idempotencyKey",provider,status,"selectedProviderUserId","patientName","deliveryAddress","deliveryCity","deliveryPostalCode","deliveryZoneId","deliveryZoneName","priceAtCreation","scheduledDate","requestPayload","responsePayload","webhookPayload","storeId","createdById","updatedAt") SELECT 'd'||i,'k'||i ,'SPOKE','DELIVERED',NULL,'Demo '||i,'Street '||i,'Town','V1V 1V1','z'||s,'Zone',11,'2026-12-12'::date-(i/120),jsonb_build_object('sample',repeat('x',1024)),jsonb_build_object('sample',repeat('y',2048)),jsonb_build_object('sample',repeat('z',4096)),s,'u'||s,now() FROM (select i, (1+i%2)::text s from generate_series(${a + 1},${a + 500})i) r ON CONFLICT (id) DO NOTHING`,
      );
    await exec(
      `INSERT INTO "Invoice"(id,"invoiceNumber","periodStart","periodEnd","totalAmount","driverId","storeId","generatedById") SELECT 'v'||i,'n'||i,now(),now(),220,'u'||s,s,'u'||s FROM (select i,(1+i%2)::text s from generate_series(1,2000)i) r`,
    );
    await exec(
      `INSERT INTO "InvoiceLineItem"(id,"invoiceId","orderId",description,amount) SELECT 'l'||i,'v'||(1+(i-1)%2000),'o'||i,'Example delivery address '||i,11 FROM generate_series(1,50000)i WHERE i%5<>0`,
    );
    await exec(
      `INSERT INTO "Notification"(id,"storeId","orderId",type,message,"createdAt") SELECT 'n'||i,(1+i%2)::text,'o'||i,'ORDER_PICKED_UP','Demo pickup '||i,NOW()-i*interval '1 second' FROM generate_series(1,50000)i`,
    );
    for (const model of ["Order", "ExternalDispatch", "Notification", "Invoice", "InvoiceLineItem"])
      await exec('ANALYZE "' + model + '"');
  }
  const storeId = "1",
    where = { storeId, provider: "SPOKE" },
    orderBy = [{ scheduledDate: "desc" }, { createdAt: "desc" }];
  await bench("orders external 100", () =>
    db.externalDispatch.findMany({ where, orderBy, include: { selectedProviderUser: true }, take: 100 }),
  );
  await bench("orders external 100 trimmed", () =>
    db.externalDispatch.findMany({
      where,
      orderBy,
      select: {
        id: true,
        patientName: true,
        deliveryAddress: true,
        deliveryCity: true,
        scheduledDate: true,
        deliveryZoneName: true,
        priceAtCreation: true,
        status: true,
        createdAt: true,
        spokeStopId: true,
        workflowStep: true,
        selectedProviderUser: { select: { name: true } },
      },
      take: 100,
    }),
  );
  await bench("invoice page data", () =>
    db.invoice.findMany({
      where: { storeId },
      include: { lineItems: true, generatedBy: true, driver: true },
      orderBy: { createdAt: "desc" },
    }),
  );
  await bench("invoice page count", () =>
    db.invoice.findMany({
      where: { storeId },
      take: 50,
      select: {
        id: true,
        invoiceNumber: true,
        periodStart: true,
        periodEnd: true,
        totalAmount: true,
        status: true,
        createdAt: true,
        _count: { select: { lineItems: true } },
        generatedBy: { select: { name: true } },
        driver: { select: { name: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
  );
  await bench("zone history", () => getZoneSuggestionData("1", [{ id: "z1", name: "Zone 1", price: 11 }]));
  await bench("all history distinct drivers", () =>
    db.externalDispatch.findMany({
      where: { provider: "SPOKE", selectedProviderUserId: { not: null } },
      select: { selectedProviderUserId: true },
      distinct: ["selectedProviderUserId"],
    }),
  );
  console.log("distinct SQL", sql[0]);
  const sort = ' ORDER BY "scheduledDate" DESC LIMIT 100';
  await explain(
    "order-search",
    `SELECT id FROM "Order" WHERE "storeId"='1' AND "patientName" ILIKE '%1456%'` + sort,
  );
  await explain(
    "dispatch-search",
    `SELECT id FROM "ExternalDispatch" WHERE "storeId"='1' AND provider='SPOKE' AND "patientName" ILIKE '%1456%'` +
      sort,
  );
  await explain(
    "short search",
    `SELECT id FROM "Order" WHERE "storeId"='1' AND "patientName" ILIKE '%14%'` + sort,
  );
  await explain("empty search", `SELECT id FROM "Order" WHERE "storeId"='1'` + sort);
  await explain(
    "activity",
    `SELECT * FROM "Notification" WHERE "storeId"='1' ORDER BY "createdAt" DESC LIMIT 50`,
  );
  await explain(
    "daily all stores",
    `SELECT * FROM "Order" WHERE "scheduledDate">='2026-12-12' AND "scheduledDate"<'2026-12-13' AND status<>'CANCELLED'`,
  );
  await explain(
    "invoices",
    `SELECT id FROM "Order" WHERE "storeId"='1' AND "assignedDriverId"='u1' AND "isInvoiced"=false AND status IN ('DELIVERED','FAILED') AND "scheduledDate">='2026-12-01' AND "scheduledDate"<'2027-01-01'`,
  );
  const top = await db.order.findMany({
    where: { storeId },
    orderBy: { scheduledDate: "desc" },
    select: { id: true, createdAt: true },
    take: 100,
  });
  const ordered = await db.order.findMany({
    where: { storeId },
    orderBy,
    select: { id: true, createdAt: true },
    take: 100,
  });
  console.log(
    "Old date-only ordering omitted",
    ordered.filter((o) => !top.some((z) => z.id === o.id)).length,
  );
  const { orderPageSort, afterOrderCursor, orderCursor } = load("./src/lib/orderPage.ts");
  const select = { id: true, scheduledDate: true, createdAt: true };
  const expected = await db.$queryRawUnsafe(
    `SELECT id FROM (SELECT id, "scheduledDate", "createdAt",false AS courier FROM "Order" WHERE "storeId"='1' UNION ALL SELECT id, "scheduledDate", "createdAt",true FROM "ExternalDispatch" WHERE "storeId"='1' AND provider='SPOKE') entries ORDER BY "scheduledDate" DESC, "createdAt" DESC, courier ASC, id DESC LIMIT 400`,
  );
  const ids = [];
  let boundary;
  for (let i = 0; i < 4; i++) {
    const internal = await db.order.findMany({
      where: { storeId, ...afterOrderCursor(boundary, false) },
      orderBy: orderPageSort,
      take: 101,
      select,
    });
    const partner = await db.externalDispatch.findMany({
      where: { ...where, ...afterOrderCursor(boundary, true) },
      orderBy: orderPageSort,
      take: 101,
      select,
    });
    const combined = [
      ...internal.map((row) => ({ ...row, externalDispatchId: null })),
      ...partner.map((row) => ({ ...row, externalDispatchId: row.id })),
    ]
      .sort(
        (a, b) =>
          +b.scheduledDate - +a.scheduledDate ||
          +b.createdAt - +a.createdAt ||
          Number(!!a.externalDispatchId) - Number(!!b.externalDispatchId),
      )
      .slice(0, 100);
    ids.push(...combined.map((r) => r.id));
    boundary = orderCursor(combined.at(-1));
  }
  require("node:assert/strict").deepEqual(
    ids,
    expected.map((x) => x.id),
  );
  console.log("H34 mixed pages verified", ids.length);
  for (const n of process.argv.includes("--search-only") ? [] : [100, 500, 1000]) {
    const prev = await db.recurringOrder.count();
    if (prev < n)
      await exec(
        `INSERT INTO "RecurringOrder"(id,"patientName","deliveryAddress","deliveryCity","deliveryPostalCode","deliveryZoneId","activeDays","storeId","createdById","assignedDriverId","updatedAt") SELECT 'r'||i,'Sample Staff Patient '||i,i||' Example Street','Town','V1V 1V1','z1','[1]','1','u1','u1',now() FROM generate_series(${prev + 1},${n}) i`,
      );
    const items = await db.recurringOrder.findMany({ where: { storeId, isActive: true }, take: n });
    await bench("recurring list " + n, () => visibleRecurringProfiles(items), 2);

    await bench(
      "calendar endpoint " + n,
      async () => {
        let response = await cal.GET(new NextRequest("http://localhost/?start=2026-12-13&end=2026-12-20"), {
          params: Promise.resolve({ store: "surrey" }),
        });
        return response.json();
      },
      2,
    );
    if ((n === 100 || n === 1000) && prev < n) {
      const orig = console.log;
      console.log = () => {};
      sql = [];
      const result = await generateRecurringOrders(
        new Date(n === 100 ? "2026-12-14T15:00:00Z" : "2026-12-21T15:00:00Z"),
        { storeId: "1" },
      );
      console.log = orig;
      console.log(
        "generation",
        n,
        result.created,
        sql.length,
        sql.filter((x) => x.includes("INSERT INTO") && x.includes('"Order"')).length,
      );
      require("node:assert/strict").equal(result.created, n);
    }
  }
  if (!process.argv.includes("--search-only")) {
    await exec(
      `UPDATE "ExternalDispatch" SET status='SUBMITTED',"submittedAt"=now()-interval '2 hours',"nextCheckAt"=NULL WHERE id IN (SELECT 'd'||i FROM generate_series(1,500) i)`,
    );
    const { sweep } = load("./src/lib/reconcile.ts");
    sql = [];
    const result = await sweep(new Date("2026-12-13T05:00:00Z"));
    const statements = sql.length;
    const assert = require("node:assert/strict");
    assert.equal(result.examined, 500);
    assert.ok(statements < 15, "Monitoring must not issue per-row queries");
    assert.equal(await db.notification.count({ where: { type: "SPOKE_DISPATCH_STALLED" } }), 500);
    console.log("Monitoring", result.examined, "rows", statements, "statements");
  }
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
