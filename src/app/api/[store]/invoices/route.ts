import { review, cents } from "@/lib/billing";
import { validDay } from "@/lib/vancouverDate";
import { requireStoreAdmin } from "@/lib/storeAccess";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { resolveStore } from "@/lib/store";
import { invoiceNumberPrefix } from "@/lib/vancouverDate";

export async function POST(req: NextRequest, { params }: { params: Promise<{ store: string }> }) {
  const { store: storeSlug } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const access = await requireStoreAdmin(store);
  if (access.error) return access.error;
  const { session } = access;

  const { periodStart, periodEnd, driverId, digest } = await req.json().catch(() => ({}));

  if (!validDay(periodStart) || !validDay(periodEnd) || periodStart > periodEnd) {
    return NextResponse.json({ error: "periodStart and periodEnd are required" }, { status: 400 });
  }
  if (typeof digest !== "string" || digest.length !== 64)
    return NextResponse.json({ error: "Preview the invoice again before generating." }, { status: 409 });
  if (typeof driverId !== "string" || !driverId) {
    return NextResponse.json({ error: "driverId is required — one invoice per driver" }, { status: 400 });
  }

  // Resolve driver: "unassigned" => null FK; any other value must be a
  // DRIVER belonging to this store.
  let persistedDriverId: string | null;
  let driverName: string;
  if (driverId === "unassigned") {
    persistedDriverId = null;
    driverName = "Unassigned";
  } else {
    const driver = await prisma.user.findFirst({
      where: { id: driverId, role: "DRIVER", storeId: store.id },
      select: { id: true, name: true },
    });
    if (!driver) {
      return NextResponse.json({ error: "Invalid driver" }, { status: 400 });
    }
    persistedDriverId = driver.id;
    driverName = driver.name;
  }

  // Include both DELIVERED and FAILED orders that haven't been invoiced yet,
  // scoped to this driver's deliveries only. Fetch → claim → create runs inside
  // one transaction; the claim (updateMany guarded on isInvoiced: false) is the
  // concurrency gate — if a parallel generation already took any of these
  // orders, the claimed count won't match and we abort instead of double-billing.
  const invoice = await prisma
    .$transaction(async (tx) => {
      const replay = await tx.invoice.findFirst({
        where: {
          storeId: store.id,
          previewHash: digest,
          driverId: persistedDriverId,
          periodStart: new Date(periodStart),
          periodEnd: new Date(periodEnd),
        },
      });
      if (replay) return replay;
      const orders = await tx.order.findMany({
        where: {
          storeId: store.id,
          status: { in: ["DELIVERED", "FAILED"] },
          priorDayReview: false,
          isInvoiced: false,
          held: false,
          scheduledDate: {
            gte: new Date(periodStart),
            lte: new Date(periodEnd + "T23:59:59.999Z"),
          },
          assignedDriverId: persistedDriverId,
        },
        select: {
          id: true,
          revision: true,
          status: true,
          assignedDriverId: true,
          priceAtCreation: true,
          patientName: true,
          deliveryAddress: true,
          deliveryCity: true,
          deliveryZoneName: true,
          scheduledDate: true,
        },
        orderBy: [{ scheduledDate: "asc" }, { id: "asc" }],
      });

      const reviewed = review(store.id, driverId, periodStart, periodEnd, orders);
      if (reviewed.digest !== digest) throw Error("INVOICE_CONFLICT");
      if (!orders.length) return null;

      const claimed = await tx.order.updateMany({
        where: {
          storeId: store.id,
          assignedDriverId: persistedDriverId,
          priorDayReview: false,
          isInvoiced: false,
          held: false,
          OR: orders.map(({ id, revision, status, scheduledDate }) => ({
            id,
            revision,
            status,
            scheduledDate,
          })),
        },
        data: { isInvoiced: true },
      });
      if (claimed.count !== orders.length) {
        throw new Error("INVOICE_CONFLICT");
      }

      const totalAmount = reviewed.total;
      const prefix = invoiceNumberPrefix();
      const [counter] = await tx.$queryRawUnsafe<{ value: number }[]>(
        'INSERT INTO "InvoiceCounter" (prefix,value) VALUES ($1,1) ON CONFLICT (prefix) DO UPDATE SET value="InvoiceCounter".value+1 RETURNING value',
        prefix,
      );
      const invoiceNumber = prefix + "-" + String(counter.value).padStart(3, "0");
      return tx.invoice.create({
        data: {
          invoiceNumber,
          totalCents: reviewed.totalCents,
          previewHash: digest,
          status: "FINALIZED",
          finalizedAt: new Date(),
          periodStart: new Date(periodStart),
          periodEnd: new Date(periodEnd),
          totalAmount,
          driverId: persistedDriverId,
          generatedById: session.user.id,
          storeId: store.id,
          lineItems: {
            create: orders.map((order) => ({
              orderId: order.id,
              serviceDate: order.scheduledDate,
              recipient: order.patientName,
              description: `${order.status === "FAILED" ? "Attempted delivery" : "Delivery"} to ${order.deliveryAddress}, ${order.deliveryCity} (${order.deliveryZoneName})`,
              amount: cents(order.priceAtCreation) / 100,
              amountCents: cents(order.priceAtCreation),
            })),
          },
        },
        include: { lineItems: true },
      });
    })
    .catch((err: unknown) => {
      if (err instanceof Error && err.message === "INVOICE_CONFLICT") {
        return "CONFLICT" as const;
      }
      throw err;
    });

  if (invoice === "CONFLICT") {
    return NextResponse.json(
      { error: "Orders changed. Preview the invoice again before generating." },
      { status: 409 },
    );
  }

  if (!invoice) {
    return NextResponse.json(
      { error: `No delivered/attempted orders found for ${driverName} in this period` },
      { status: 400 },
    );
  }

  return NextResponse.json(invoice, { status: 201 });
}
