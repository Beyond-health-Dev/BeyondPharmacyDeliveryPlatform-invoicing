import { review, cents } from "@/lib/billing";
import { validDay } from "@/lib/vancouverDate";
import { requireStoreAdmin } from "@/lib/storeAccess";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { resolveStore } from "@/lib/store";

export async function GET(req: NextRequest, { params }: { params: Promise<{ store: string }> }) {
  const { store: storeSlug } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const access = await requireStoreAdmin(store);
  if (access.error) return access.error;

  const start = req.nextUrl.searchParams.get("start");
  const end = req.nextUrl.searchParams.get("end");
  const driverIdParam = req.nextUrl.searchParams.get("driverId");

  if (!validDay(start) || !validDay(end) || start > end) {
    return NextResponse.json({ error: "Start and end dates required" }, { status: 400 });
  }
  if (!driverIdParam) {
    return NextResponse.json({ error: "driverId is required" }, { status: 400 });
  }

  // "unassigned" selects orders without a driver; any other value is a user id
  // that must belong to a DRIVER in this store.
  let assignedDriverFilter: { assignedDriverId: string | null };
  let driverName = "Unassigned";
  if (driverIdParam === "unassigned") {
    assignedDriverFilter = { assignedDriverId: null };
  } else {
    const driver = await prisma.user.findFirst({
      where: {
        id: driverIdParam,
        role: "DRIVER",
        storeId: store.id,
      },
      select: { id: true, name: true },
    });
    if (!driver) {
      return NextResponse.json({ error: "Invalid driver" }, { status: 400 });
    }
    assignedDriverFilter = { assignedDriverId: driver.id };
    driverName = driver.name;
  }

  // Include both DELIVERED and FAILED orders that haven't been invoiced yet
  const orders = await prisma.order.findMany({
    where: {
      storeId: store.id,
      status: { in: ["DELIVERED", "FAILED"] },
      priorDayReview: false,
      isInvoiced: false,
      held: false,
      scheduledDate: {
        gte: new Date(start),
        lte: new Date(end + "T23:59:59.999Z"),
      },
      ...assignedDriverFilter,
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

  const { digest, total } = review(store.id, driverIdParam, start, end, orders);

  return NextResponse.json({
    driverName,
    digest,
    orders: orders.map((o) => ({
      id: o.id,
      patientName: o.patientName,
      address: `${o.deliveryAddress}, ${o.deliveryCity}`,
      zone: o.deliveryZoneName,
      price: cents(o.priceAtCreation) / 100,
      date: new Date(o.scheduledDate).toLocaleDateString("en-US", { timeZone: "UTC" }),
      status: o.status,
    })),
    total,
  });
}
