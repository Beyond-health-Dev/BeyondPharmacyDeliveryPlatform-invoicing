import {
  lockProfile,
  pauseWork,
  restoreToday,
  finishRestore,
  Confirmation,
  PendingCustody,
} from "@/lib/holdWorkflow";
import { validDay } from "@/lib/vancouverDate";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireStoreAdmin } from "@/lib/storeAccess";
import { getVancouverDeliveryDateInfo } from "@/lib/cron";
import { isSelectedSpokeProvider } from "@/lib/spokeDispatch";
import { resolveStore } from "@/lib/store";
import {
  findRecurringDuplicate,
  formatRecurringDuplicateMessage,
  parseRecurringActiveDays,
} from "@/lib/recurringDuplicateGuard";
import { labelSheetChoice } from "@/lib/recurringLabels";

function normalizeOptionalId(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeAnchorDate(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return null;

  if (!validDay(value)) return null;
  const date = new Date(`${value.trim()}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ store: string; id: string }> },
) {
  const { store: storeSlug, id } = await params;
  const access = await requireStoreAdmin(await resolveStore(storeSlug));
  if (access.error) return access.error;
  const { store } = access;

  // Verify recurring order belongs to store
  const existing = await prisma.recurringOrder.findUnique({ where: { id, storeId: store.id } });
  if (!existing) {
    return NextResponse.json({ error: "Recurring order not found" }, { status: 404 });
  }

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body))
    return NextResponse.json({ error: "Invalid profile update" }, { status: 400 });

  const updateData: Record<string, unknown> = {};

  // Toggle active/inactive
  if (typeof body.isActive === "boolean") {
    updateData.isActive = body.isActive;
  }

  let nextActiveDays = parseRecurringActiveDays(existing.activeDays);

  // Custom delivery days
  if ("activeDays" in body) {
    nextActiveDays = parseRecurringActiveDays(body.activeDays);
    if (!nextActiveDays) {
      return NextResponse.json(
        { error: "activeDays must be a non-empty array of day numbers (0-6)" },
        { status: 400 },
      );
    }
    updateData.activeDays = JSON.stringify(nextActiveDays);
    // A label sheet choice is kept through a change of days, unless it is now
    // just the sheet the new days give anyway (or unreadable): that goes back
    // to automatic, so it can't sit there looking automatic and come back as
    // "moved" when the days change again.
    if (typeof existing.labelSheets === "string") {
      const labelSheets = labelSheetChoice(existing.labelSheets, nextActiveDays);
      updateData.labelSheets = labelSheets ? JSON.stringify(labelSheets) : null;
    }
  }

  if ("recurrenceIntervalWeeks" in body) {
    const recurrenceIntervalWeeks = Number(body.recurrenceIntervalWeeks);
    if (recurrenceIntervalWeeks !== 1 && recurrenceIntervalWeeks !== 2) {
      return NextResponse.json({ error: "recurrenceIntervalWeeks must be 1 or 2" }, { status: 400 });
    }
    updateData.recurrenceIntervalWeeks = recurrenceIntervalWeeks;
  }

  if ("recurrenceAnchorDate" in body) {
    const recurrenceAnchorDate = normalizeAnchorDate(body.recurrenceAnchorDate);
    if (!recurrenceAnchorDate) {
      return NextResponse.json({ error: "recurrenceAnchorDate must be a valid date" }, { status: 400 });
    }
    // A future anchor makes weeksSinceAnchor negative in isRecurringScheduleDue,
    // which silently stops the profile from ever generating until that date.
    if (recurrenceAnchorDate.getTime() > Date.now()) {
      return NextResponse.json({ error: "recurrenceAnchorDate cannot be in the future" }, { status: 400 });
    }
    updateData.recurrenceAnchorDate = recurrenceAnchorDate;
  }

  // Vacation hold
  if (typeof body.isOnHold === "boolean") {
    updateData.isOnHold = body.isOnHold;
    if (body.isOnHold) {
      if (!body.holdStart || !body.holdEnd) {
        return NextResponse.json(
          { error: "holdStart and holdEnd are required when enabling hold" },
          { status: 400 },
        );
      }
      if (!validDay(body.holdStart) || !validDay(body.holdEnd))
        return NextResponse.json({ error: "Invalid hold dates" }, { status: 400 });
      updateData.holdReason =
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim().slice(0, 300)
          : "Reason not recorded";
      updateData.holdAuthorId = access.session.user.id;
      const start = new Date(body.holdStart);
      const end = new Date(body.holdEnd);
      if (isNaN(start.getTime()) || isNaN(end.getTime())) {
        return NextResponse.json({ error: "holdStart and holdEnd must be valid dates" }, { status: 400 });
      }
      // Both days are included, so a one-day hold starts and ends on the same day.
      if (end < start) {
        return NextResponse.json({ error: "holdEnd can't be before holdStart" }, { status: 400 });
      }
      updateData.holdStart = start;
      updateData.holdEnd = end;
    } else {
      updateData.holdStart = null;
      updateData.holdEnd = null;
    }
  }

  // Driver assignment (null to unassign, string to assign)
  if ("assignedDriverId" in body) {
    const assignedDriverId = normalizeOptionalId(body.assignedDriverId);
    if (assignedDriverId) {
      const driver = await prisma.user.findFirst({
        where: {
          id: assignedDriverId,
          role: "DRIVER",
          isActive: true,
          storeId: store.id,
        },
        select: { id: true, provider: true },
      });

      if (!driver || (driver.provider === "SPOKE" && !isSelectedSpokeProvider(driver.id))) {
        return NextResponse.json({ error: "Invalid driver" }, { status: 400 });
      }
    }

    updateData.assignedDriverId = assignedDriverId;
  }

  // Delivery zone — sets the price on in-house invoices. Sent when a profile
  // moves from Anchor to an in-house driver, so staff confirm the zone that
  // driver is paid by instead of inheriting one that never affected money.
  if ("deliveryZoneId" in body) {
    const deliveryZoneId = normalizeOptionalId(body.deliveryZoneId);
    const zone = deliveryZoneId
      ? await prisma.deliveryZone.findFirst({
          where: { id: deliveryZoneId, storeId: store.id, isActive: true },
          select: { id: true },
        })
      : null;
    if (!zone) {
      return NextResponse.json({ error: "Invalid delivery zone" }, { status: 400 });
    }
    updateData.deliveryZoneId = zone.id;
  }

  if (Object.keys(updateData).length === 0) {
    return NextResponse.json({ error: "No valid fields to update" }, { status: 400 });
  }

  let duplicateInput: Parameters<typeof findRecurringDuplicate>[1] | undefined;
  const nextIsActive = typeof body.isActive === "boolean" ? body.isActive : existing.isActive;
  const shouldCheckDuplicate =
    nextIsActive &&
    (body.isActive === true ||
      "activeDays" in body ||
      "recurrenceIntervalWeeks" in body ||
      "recurrenceAnchorDate" in body);

  if (shouldCheckDuplicate) {
    if (!nextActiveDays) {
      return NextResponse.json({ error: "Existing activeDays are invalid" }, { status: 400 });
    }

    duplicateInput = {
      storeId: store.id,
      patientId: existing.patientId,
      patientName: existing.patientName,
      patientPhone: existing.patientPhone,
      deliveryAddress: existing.deliveryAddress,
      deliveryCity: existing.deliveryCity,
      deliveryPostalCode: existing.deliveryPostalCode,
      activeDays: nextActiveDays,
      recurrenceIntervalWeeks: Number(updateData.recurrenceIntervalWeeks ?? existing.recurrenceIntervalWeeks),
      recurrenceAnchorDate: (updateData.recurrenceAnchorDate as Date) ?? existing.recurrenceAnchorDate,
    };
  }

  try {
    const change = await prisma.$transaction(async (tx) => {
      if (duplicateInput) {
        await tx.$queryRawUnsafe("SELECT 1 FROM pg_advisory_xact_lock(hashtextextended($1,3))", store.id);
        const duplicate = await findRecurringDuplicate(tx, duplicateInput, { excludeId: id });
        if (duplicate)
          throw new PendingCustody(
            formatRecurringDuplicateMessage({ patientName: existing.patientName }, duplicate),
          );
      }
      const locked = await lockProfile(tx, id, store.id);
      if (!locked || +locked.updatedAt !== +existing.updatedAt) return null;
      const updated = await tx.recurringOrder.update({
        where: { id, storeId: store.id },
        data: updateData,
      });

      // Propagate a driver reassignment to today's (and any future) already-generated
      // orders that haven't left the pharmacy yet. Without this, an order created by
      // the 6 AM run keeps the OLD driver all day and never appears on the newly
      // assigned driver's app — the change would only apply from tomorrow.
      let reassignedOrders = 0;
      let routingWarning: string | undefined;
      if ("assignedDriverId" in body && updated.isActive && body.isOnHold !== true) {
        const newDriverId = normalizeOptionalId(body.assignedDriverId);
        const zone = await tx.deliveryZone.findFirst({
          where: { id: updated.deliveryZoneId, storeId: store.id, isActive: true },
          select: {
            defaultDriver: {
              select: { id: true, role: true, isActive: true, storeId: true, provider: true },
            },
          },
        });
        if (!zone) throw new PendingCustody("Choose an active delivery zone.");
        const zoneDefault = zone.defaultDriver;
        const effectiveDriverId =
          newDriverId ??
          (zoneDefault?.role === "DRIVER" && zoneDefault.isActive && zoneDefault.storeId === store.id
            ? zoneDefault.id
            : null);
        const viaAnchor = isSelectedSpokeProvider(effectiveDriverId);
        if (!newDriverId && zoneDefault?.provider === "SPOKE" && !viaAnchor)
          throw new PendingCustody("Check Anchor routing before changing this assignment.");
        const fromToday = { gte: getVancouverDeliveryDateInfo().dayStart };
        const retained = await tx.order.count({
          where: {
            storeId: store.id,
            recurringOrderId: id,
            scheduledDate: fromToday,
            status: {
              in: viaAnchor
                ? ["PENDING", "ASSIGNED", "PICKED_UP", "IN_TRANSIT", "FAILED"]
                : ["PICKED_UP", "IN_TRANSIT", "FAILED"],
            },
          },
        });
        const sent = await tx.externalDispatch.count({
          where: {
            storeId: store.id,
            profileId: id,
            scheduledDate: fromToday,
            status: { notIn: ["CANCELLED", "DELIVERED"] },
          },
        });
        if (sent + retained)
          routingWarning =
            "Existing deliveries kept their current driver or Anchor assignment (" +
            (sent + retained) +
            "). Check Orders before arranging a replacement.";
        if (!viaAnchor) {
          // Only orders still in the pharmacy's hands move; anything picked up,
          // in transit, or settled is deliberately left with its current driver.
          const synced = await tx.order.updateMany({
            where: {
              recurringOrderId: id,
              storeId: store.id,
              scheduledDate: { gte: getVancouverDeliveryDateInfo().dayStart },
              status: { in: ["PENDING", "ASSIGNED"] },
            },
            data: {
              assignedDriverId: effectiveDriverId,
              status: effectiveDriverId ? "ASSIGNED" : "PENDING",
            },
          });
          reassignedOrders = synced.count;
        }
      }

      let pending = 0,
        outcome;
      if (body.isOnHold === true)
        pending = await pauseWork(
          tx,
          id,
          store.id,
          updated.holdStart!,
          new Date(+updated.holdEnd! + 86400000),
        );
      if (body.isActive === false)
        pending = await pauseWork(tx, id, store.id, getVancouverDeliveryDateInfo().dayStart);
      if (body.isOnHold === false && locked.isOnHold)
        outcome = await restoreToday(tx, id, store.id, body.confirmTarget);
      else if (body.isActive === true && !locked.isActive) {
        // Only restore work cancelled during deactivation. Merely enabling a
        // template must not initiate an unrelated, same-day courier booking.
        const scheduledDate = getVancouverDeliveryDateInfo().dayStart;
        const paused =
          (await tx.order.findFirst({
            where: { storeId: store.id, recurringOrderId: id, scheduledDate, held: true },
            select: { id: true },
          })) ??
          (await tx.externalDispatch.findFirst({
            where: {
              storeId: store.id,
              profileId: id,
              scheduledDate,
              OR: [{ holdState: { not: null } }, { workflowStep: "HOLD_WITHDRAWN" }],
            },
            select: { id: true },
          }));
        if (paused) outcome = await restoreToday(tx, id, store.id, body.confirmTarget);
      }
      return { ...updated, reassignedOrders, pending, outcome, routingWarning };
    });
    if (!change) return NextResponse.json({ error: "Profile changed. Refresh to review." }, { status: 409 });
    return NextResponse.json({
      ...change,
      warning: (await finishRestore(change.outcome, id, store.id)) ?? change.routingWarning,
    });
  } catch (e) {
    if (e instanceof PendingCustody) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof Confirmation) return NextResponse.json({ confirmTarget: e.message }, { status: 409 });
    throw e;
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ store: string; id: string }> },
) {
  const { store: storeSlug, id } = await params;
  const access = await requireStoreAdmin(await resolveStore(storeSlug));
  if (access.error) return access.error;
  const { store } = access;

  const existing = await prisma.recurringOrder.findUnique({ where: { id, storeId: store.id } });
  if (!existing) {
    return NextResponse.json({ error: "Recurring order not found" }, { status: 404 });
  }

  const pending = await prisma.$transaction(async (tx) => {
    await tx.recurringOrder.update({ where: { id, storeId: store.id }, data: { isActive: false } });
    return pauseWork(tx, id, store.id, getVancouverDeliveryDateInfo().dayStart);
  });
  return NextResponse.json({ message: "Profile archived", pending });
}
