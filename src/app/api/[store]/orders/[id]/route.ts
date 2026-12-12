import { lockProfile } from "@/lib/holdWorkflow";
import { isVacationHoldActive, hasRecurringSkipForDate } from "@/lib/recurringHolds";
import { vancouverWeekRange } from "@/lib/vancouverDate";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { createHash } from "node:crypto";
import { vancouverTodayKey } from "@/lib/vancouverDate";
import { requireStoreAdmin } from "@/lib/storeAccess";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { auth } from "@/lib/auth";
import { isSelectedSpokeProvider } from "@/lib/spokeDispatch";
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

  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Verify user belongs to this store
  if (session.user.storeId && session.user.storeId !== store.id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const parsed = z
    .object({
      revision: z.number().int().nonnegative(),
      status: z.enum(["ASSIGNED", "PICKED_UP", "IN_TRANSIT", "FAILED", "DELIVERED"]).optional(),
      assignedDriverId: z.string().min(1).optional(),
      notes: z.string().trim().max(1000).optional(),
      failedReason: z.string().trim().max(500).optional(),
      restart: z.boolean().optional(),
      reviewPrice: z.number().optional(),
    })
    .safeParse(await req.json().catch(() => null));
  if (!parsed.success) return stale();
  const body = parsed.data;
  const driver = session.user.role === "DRIVER";
  if (
    driver
      ? session.user.storeId !== store.id ||
        !!body.assignedDriverId ||
        !!body.restart ||
        body.status === "ASSIGNED"
      : session.user.role !== "PHARMACY_ADMIN" || body.status !== "ASSIGNED" || !body.assignedDriverId
  )
    return NextResponse.json({ error: "Not permitted" }, { status: 403 });
  const order = await prisma.order.findFirst({
    where: { id, storeId: store.id, ...(driver ? { assignedDriverId: session.user.id } : {}) },
  });
  if (!order) return NextResponse.json({ error: "Order unavailable" }, { status: 404 });
  const status = body.status;
  const command = createHash("sha256")
    .update(JSON.stringify([id, session.user.id, body]))
    .digest("hex");
  if (await prisma.deliveryEvent.findUnique({ where: { orderId_command: { orderId: id, command } } }))
    return NextResponse.json({ id, replayed: true });
  if (order.priorDayReview || order.held || order.revision !== body.revision || !status || (order.isInvoiced && !body.restart))
    return stale();
  const today = new Date(vancouverTodayKey());
  if (driver && order.scheduledDate > today) return stale();
  const edges: Record<string, string[]> = {
    PENDING: ["ASSIGNED"],
    ASSIGNED: ["PICKED_UP", "ASSIGNED"],
    PICKED_UP: ["IN_TRANSIT"],
    IN_TRANSIT: ["FAILED", "DELIVERED"],
    FAILED: ["IN_TRANSIT"],
  };
  if (body.restart ? !order.isInvoiced || order.status !== "FAILED" : !edges[order.status]?.includes(status))
    return stale();
  if (status === "FAILED" && !body.failedReason)
    return NextResponse.json({ error: "A reason is required" }, { status: 400 });
  const completed = status === "DELIVERED" || status === "FAILED";
  try {
    const outcome = await prisma.$transaction(async (tx) => {
      if (body.assignedDriverId) {
        const next = await tx.user.findUnique({ where: { id: body.assignedDriverId } });
        if (
          !next ||
          !next.isActive ||
          next.storeId !== store.id ||
          next.role !== "DRIVER" ||
          next.provider === "SPOKE" ||
          isSelectedSpokeProvider(body.assignedDriverId)
        )
          return "invalid";
      }
      let resultId = id;
      if (body.restart) {
        const zone = await tx.deliveryZone.findFirst({
          where: { id: order.deliveryZoneId, storeId: store.id, isActive: true },
          select: { name: true, price: true },
        });
        if (!zone) return null;
        if ((body.reviewPrice ?? order.priceAtCreation) !== zone.price) return { reviewPrice: zone.price };
        if (order.recurringOrderId) {
          const profile = await lockProfile(tx, order.recurringOrderId, store.id);
          if (
            !profile?.isActive ||
            isVacationHoldActive(profile, today) ||
            hasRecurringSkipForDate(profile.skips, {
              dayStart: today,
              weekStart: vancouverWeekRange().weekStart,
            })
          )
            return null;
        }
        const {
          patientId,
          patientName,
          patientPhone,
          deliveryAddress,
          deliveryCity,
          deliveryPostalCode,
          deliveryAddressId,
          deliveryZoneId,
          instructions,
        } = order;
        const replacement = await tx.order.create({
          data: {
            patientId,
            patientName,
            patientPhone,
            deliveryAddress,
            deliveryCity,
            deliveryPostalCode,
            deliveryAddressId,
            deliveryZoneId,
            deliveryZoneName: zone.name,
            priceAtCreation: zone.price,
            instructions,
            storeId: store.id,
            createdById: session.user.id,
            assignedDriverId: body.assignedDriverId,
            status,
            priorOrderId: id,
            extraDelivery: true,
            scheduledDate: today,
          },
        });
        resultId = replacement.id;
      } else {
        const changed = await tx.order.updateMany({
          where: {
            id,
            revision: body.revision,
            assignedDriverId: order.assignedDriverId,
            storeId: store.id,
            status: order.status,
            held: false,
            isInvoiced: false,
          },
          data: {
            status,
            assignedDriverId: body.assignedDriverId,
            failedReason: status === "FAILED" ? body.failedReason : null,
            deliveryNote: completed ? body.notes || null : null,
            completedAt: completed ? new Date() : null,
            ...(order.status === "FAILED" ? { attemptCount: { increment: 1 } } : {}),
          },
        });
        if (!changed.count) return null;
      }
      await tx.deliveryEvent.create({
        data: {
          orderId: id,
          command,
          actorId: session.user.id,
          storeId: store.id,
          fromStatus: order.status,
          status,
          attempt: order.attemptCount + (order.status === "FAILED" ? 1 : 0),
          note: [body.failedReason, body.notes].filter(Boolean).join(" ") || null,
        },
      });
      const type =
        status === "PICKED_UP"
          ? "ORDER_PICKED_UP"
          : status === "FAILED"
            ? "DELIVERY_FAILED"
            : order.status === "FAILED"
              ? "DELIVERY_REATTEMPT"
              : null;
      const notice = {
        orderId: resultId,
        storeId: store.id,
        message:
          order.patientName +
          " · " +
          (type ?? status).toLowerCase().replaceAll("_", " ") +
          (body.failedReason ? " · " + body.failedReason : ""),
      };
      if (type === "ORDER_PICKED_UP")
        await tx.notification.create({ data: { ...notice, type: "ORDER_PICKED_UP" } });
      if (type === "DELIVERY_FAILED")
        await tx.notification.create({ data: { ...notice, type: "DELIVERY_FAILED" } });
      if (type === "DELIVERY_REATTEMPT")
        await tx.notification.create({ data: { ...notice, type: "DELIVERY_REATTEMPT" } });
      return { id: resultId, status };
    });
    if (outcome && typeof outcome === "object" && "reviewPrice" in outcome)
      return NextResponse.json({ ...outcome, error: "Confirm the current price." }, { status: 409 });
    if (outcome === "invalid")
      return NextResponse.json(
        { error: "Select an active in-house driver. Use New Order for Anchor." },
        { status: 400 },
      );
    return outcome ? NextResponse.json(outcome) : stale();
  } catch (error) {
    if (/PROFILE_HELD|REVIEW_CHANGED|DRIVER_CHANGED|DUPLICATE_/.test(String(error))) return stale();
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return stale();
    throw error;
  }
}
function stale() {
  return NextResponse.json(
    { error: "Delivery changed or no longer available. Refresh and review before continuing." },
    { status: 409 },
  );
}

const COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 hours

export async function DELETE(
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
  const { session } = access;

  if (session.user.storeId && session.user.storeId !== store.id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const order = await prisma.order.findUnique({
    where: { id, storeId: store.id },
  });

  if (!order) {
    return NextResponse.json({ error: "Order not found" }, { status: 404 });
  }

  if (
    req.headers.get("if-match") !== String(order.revision) ||
    order.priorDayReview ||
    order.held ||
    ["PICKED_UP", "IN_TRANSIT"].includes(order.status)
  )
    return stale();
  if (order.isInvoiced)
    return NextResponse.json({ error: "Invoiced delivery cannot be removed" }, { status: 409 });
  // Guard: completed orders must be invoiced before deletion
  if ((order.status === "DELIVERED" || order.status === "FAILED") && !order.isInvoiced) {
    return NextResponse.json(
      { error: "Cannot delete: this order has not been invoiced yet. Generate an invoice first." },
      { status: 409 },
    );
  }

  // Stage 1: If order is not yet cancelled, soft-delete it
  if (order.status !== "CANCELLED") {
    const updated = await prisma.order.updateMany({
      where: { id, storeId: store.id, revision: order.revision, isInvoiced: false },
      data: { status: "CANCELLED", cancelledAt: new Date() },
    });
    if (!updated.count) return stale();
    return NextResponse.json({
      message: "Order cancelled. It can be permanently deleted after 24 hours.",
      order: updated,
    });
  }

  // Stage 2: Order is already cancelled — check cooldown
  if (!order.cancelledAt) {
    // Edge case: cancelled before cancelledAt field existed — set it now
    await prisma.order.update({
      where: { id, storeId: store.id },
      data: { cancelledAt: new Date() },
    });
    return NextResponse.json(
      {
        error: "Cooldown period started. You can permanently delete this order after 24 hours.",
        cancelledAt: new Date().toISOString(),
      },
      { status: 409 },
    );
  }

  const elapsed = Date.now() - new Date(order.cancelledAt).getTime();
  if (elapsed < COOLDOWN_MS) {
    const remainingMs = COOLDOWN_MS - elapsed;
    const remainingHours = Math.ceil(remainingMs / (60 * 60 * 1000));
    return NextResponse.json(
      {
        error: `Cannot permanently delete yet. ${remainingHours} hour(s) remaining in the 24-hour cooldown.`,
        cancelledAt: order.cancelledAt,
        canDeleteAfter: new Date(new Date(order.cancelledAt).getTime() + COOLDOWN_MS).toISOString(),
      },
      { status: 409 },
    );
  }

  const deleted = await prisma.order.deleteMany({
    where: {
      id,
      storeId: store.id,
      status: "CANCELLED",
      updatedAt: order.updatedAt,
      isInvoiced: false,
      invoiceLineItems: { none: {} },
    },
  });
  if (!deleted.count)
    return NextResponse.json({ error: "Delivery changed or linked to an invoice" }, { status: 409 });
  return NextResponse.json({ message: "Order permanently deleted." });
}
