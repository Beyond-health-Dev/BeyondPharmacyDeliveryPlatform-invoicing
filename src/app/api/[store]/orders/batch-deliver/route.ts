import { z } from "zod";
import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { auth } from "@/lib/auth";
import { resolveStore } from "@/lib/store";
import { deliveryDayRange } from "@/lib/vancouverDate";

export async function POST(req: NextRequest, { params }: { params: Promise<{ store: string }> }) {
  const { store: storeSlug } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (session.user.role !== "DRIVER") {
    return NextResponse.json({ error: "Only drivers can use batch deliver" }, { status: 403 });
  }

  if (session.user.storeId !== store.id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  // Vancouver's today, the same day the driver's deliveries page shows.
  // (Server-local midnight is UTC on Vercel, which turns over at ~5 PM
  // Pacific and would mark tomorrow's orders delivered.)
  const { todayStart, nextDayStart } = deliveryDayRange(undefined);

  const parsed = z
    .object({
      items: z
        .array(z.object({ id: z.string().min(1), revision: z.number().int().nonnegative() }))
        .min(1)
        .max(500),
      confirmPickup: z.boolean(),
    })
    .safeParse(await req.json().catch(() => null));
  if (!parsed.success)
    return NextResponse.json({ error: "Review the selected deliveries first" }, { status: 400 });
  const { items, confirmPickup } = parsed.data;
  const command = createHash("sha256")
    .update(JSON.stringify([session.user.id, store.id, items, confirmPickup]))
    .digest("hex");
  const conflict = new Error("One or more deliveries changed. Refresh and review the list.");
  try {
    const updated = await prisma.$transaction(async (tx) => {
      const where = {
        OR: items,
        storeId: store.id,
        assignedDriverId: session.user.id,
        scheduledDate: { gte: todayStart, lt: nextDayStart },
        status: { in: confirmPickup ? ["ASSIGNED", "PICKED_UP", "IN_TRANSIT"] : ["PICKED_UP", "IN_TRANSIT"] },
        isInvoiced: false,
        held: false,
        priorDayReview: false,
      };
      const rows = await tx.order.findMany({ where, select: { id: true, status: true, attemptCount: true } });
      if (rows.length !== items.length) {
        if (
          (await tx.deliveryEvent.count({
            where: { command, storeId: store.id, actorId: session.user.id },
          })) === items.length
        )
          return items.length;
        throw conflict;
      }
      const changed = await tx.order.updateMany({
        where,
        data: { status: "DELIVERED", completedAt: new Date() },
      });
      if (changed.count !== items.length) throw conflict;
      await tx.deliveryEvent.createMany({
        data: rows.map((row) => ({
          orderId: row.id,
          storeId: store.id,
          actorId: session.user.id,
          command,
          attempt: row.attemptCount,
          fromStatus: row.status,
          status: "DELIVERED",
          note: row.status === "ASSIGNED" ? "Pickup confirmed in batch" : null,
        })),
      });
      await tx.notification.create({
        data: {
          orderId: rows[0].id,
          storeId: store.id,
          type: "BATCH_DELIVERED",
          message: "Driver batch-delivered " + rows.length + " order(s)",
        },
      });
      return changed.count;
    });
    return NextResponse.json({ updated });
  } catch (e) {
    if (e !== conflict) throw e;
    return NextResponse.json({ error: conflict.message }, { status: 409 });
  }
}
