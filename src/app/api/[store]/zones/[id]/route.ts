import { validMoney } from "@/lib/billing";
import { requireStoreAdmin } from "@/lib/storeAccess";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { resolveStore } from "@/lib/store";

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ store: string; id: string }> },
) {
  const { store: storeSlug, id } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const access = await requireStoreAdmin(store);
  if (access.error) return access.error;

  // Verify zone belongs to store
  const existing = await prisma.deliveryZone.findUnique({ where: { id, storeId: store.id } });
  if (!existing) {
    return NextResponse.json({ error: "Zone not found" }, { status: 404 });
  }

  const body = await req.json().catch(() => null);
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    (body.defaultDriverId != null && typeof body.defaultDriverId !== "string")
  )
    return NextResponse.json({ error: "Invalid zone details" }, { status: 400 });

  const updateData: Record<string, unknown> = {};
  if (body.price !== undefined) {
    if (typeof body.price !== "number" || !validMoney(body.price) || body.price < 0) {
      return NextResponse.json(
        { error: "Enter a non-negative price with at most two decimal places" },
        { status: 400 },
      );
    }
    updateData.price = body.price;
  }
  if (body.isActive === false) {
    const affected = await prisma.recurringOrder.count({
      where: { deliveryZoneId: id, storeId: store.id, isActive: true },
    });
    if (affected)
      return NextResponse.json(
        { error: "Move " + affected + " active profiles to another zone first." },
        { status: 409 },
      );
  }
  if (
    body.defaultDriverId &&
    !(await prisma.user.findFirst({
      where: { id: body.defaultDriverId, storeId: store.id, isActive: true, role: "DRIVER" },
    }))
  )
    return NextResponse.json({ error: "Choose an active driver in this pharmacy." }, { status: 400 });
  if (typeof body.isActive === "boolean") updateData.isActive = body.isActive;
  if ("defaultDriverId" in body) updateData.defaultDriverId = body.defaultDriverId || null;

  const zone = await prisma.deliveryZone.update({
    where: { id, storeId: store.id },
    data: updateData,
  });

  return NextResponse.json(zone);
}
