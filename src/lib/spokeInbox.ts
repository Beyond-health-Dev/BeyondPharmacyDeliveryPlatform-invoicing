import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import {
  CANCEL_ALERT_NOT_RAISED,
  CANCEL_CLEANUP_FAILED_STEP,
  CANCELLED_BUT_ACTIVE_STEP,
} from "@/lib/externalDispatchStatus";
import { canAdvanceDispatchStatus, getSpokeTrackingUrl, mapSpokeWebhookStatus } from "@/lib/spoke";

// Events that mean Anchor allocated, routed or delivered the stop (or tried
// to), as mapSpokeWebhookStatus maps them.
const ANCHOR_ACTIVE_STATUSES = new Set([
  "ALLOCATED",
  "IN_TRANSIT",
  "DEPARTED",
  "DELIVERED",
  "DELIVERY_FAILED",
]);

function asPrismaJson(value: unknown) {
  if (value === undefined || value === null) return Prisma.JsonNull;
  return value as Prisma.InputJsonValue;
}

function objectPayload(value: unknown) {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function readStopId(eventType: string, data: Record<string, unknown>) {
  if (eventType === "test.send_event") return null;
  const directId = objectPayload(data.stop)?.id ?? data.id;
  return typeof directId === "string" && directId.trim() ? directId.trim() : null;
}

function readSellerOrderId(data: Record<string, unknown>) {
  const directOrderInfo = objectPayload(data.orderInfo);
  const directSellerOrderId = directOrderInfo?.sellerOrderId;
  if (typeof directSellerOrderId === "string" && directSellerOrderId.trim()) {
    return directSellerOrderId.trim();
  }

  const stop = objectPayload(data.stop);
  const stopOrderInfo = objectPayload(stop?.orderInfo);
  const stopSellerOrderId = stopOrderInfo?.sellerOrderId;
  return typeof stopSellerOrderId === "string" && stopSellerOrderId.trim() ? stopSellerOrderId.trim() : null;
}

export async function processInbox(fingerprint: string, event: unknown) {
  return prisma.$transaction(async (tx) => {
    const response = await apply(tx, event, fingerprint);
    const result = await response.clone().json();
    const retry = result.raced || (result.matched === 0 && !result.ignored);
    await tx.spokeInbox.update({
      where: { fingerprint },
      data: {
        state: retry ? "PENDING" : "DONE",
        nextAttemptAt: new Date(Date.now() + 120000),
        attempts: { increment: 1 },
        processedAt: retry ? null : new Date(),
        ...(retry ? {} : { payload: Prisma.JsonNull }),
      },
    });
    return response;
  });
}
async function apply(prisma: Prisma.TransactionClient, event: unknown, fingerprint: string) {
  const eventPayload = objectPayload(event);
  const eventType = typeof eventPayload?.type === "string" ? eventPayload.type : "";
  const data = objectPayload(eventPayload?.data) ?? {};

  if (eventType === "test.send_event") {
    return NextResponse.json({ ok: true });
  }

  const stopId = readStopId(eventType, data);
  const sellerOrderId = readSellerOrderId(data);
  const tracking = getSpokeTrackingUrl(data.trackingLink ?? objectPayload(data.stop)?.trackingLink);
  const isTrackingOnly = eventType.endsWith(".tracking_link_added");
  if (
    !isTrackingOnly &&
    ![
      "stop.next_in_route",
      "stop.allocated",
      "stop.departed",
      "stop.out_for_delivery",
      "stop.attempted_delivery",
    ].includes(eventType)
  )
    return NextResponse.json({ ok: true, ignored: true });
  if (
    (!stopId && !sellerOrderId) ||
    (eventType === "stop.attempted_delivery" &&
      typeof objectPayload(data.deliveryInfo)?.succeeded !== "boolean")
  )
    return NextResponse.json({ ok: true, matched: 0 });
  const mapped = mapSpokeWebhookStatus(
    eventType === "stop.next_in_route" ? "stop.out_for_delivery" : eventType,
    data,
  );
  const timestamp =
    objectPayload(data.deliveryInfo)?.attemptedAt ?? eventPayload?.createdAt ?? eventPayload?.timestamp;
  const eventAt =
    typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp))
      ? new Date(timestamp)
      : typeof timestamp === "number" &&
          Number.isFinite(timestamp) &&
          timestamp > 0 &&
          timestamp < 8640000000000000
        ? new Date(timestamp < 1e12 ? timestamp * 1000 : timestamp)
        : null;
  const when = eventAt ?? new Date();
  const attemptTimestamps =
    eventType === "stop.attempted_delivery"
      ? {
          deliveredAt: mapped.status === "DELIVERED" ? when : null,
          failedAt: mapped.status === "DELIVERY_FAILED" ? when : null,
        }
      : {};
  const where = {
    provider: "SPOKE",
    OR: [
      ...(stopId ? [{ spokeStopId: stopId }, { unassignedId: stopId }, { aliases: { has: stopId } }] : []),
      ...(sellerOrderId ? [{ idempotencyKey: sellerOrderId }] : []),
    ],
  };
  const matches = await prisma.externalDispatch.findMany({
    where,
    select: { id: true, idempotencyKey: true },
    take: 2,
  });
  if (matches.length !== 1 || (sellerOrderId && matches[0].idempotencyKey !== sellerOrderId))
    return NextResponse.json({ ok: true, matched: 0 });
  for (let attempt = 0; attempt < 3; attempt++) {
    const dispatch = await prisma.externalDispatch.findFirst({
      where: { id: matches[0].id },
      select: {
        id: true,
        revision: true,
        lastEventAt: true,
        priorDayReview: true,
        spokeStopId: true,
        aliases: true,
        unassignedId: true,
        storeId: true,
        status: true,
        patientName: true,
        deliveryAddress: true,
        deliveryCity: true,
      },
    });
    if (!dispatch) return NextResponse.json({ ok: true, matched: 0 });
    // Keep the original attempt history when a later success clears failedAt
    // or an older failure arrives after the successful event. Raw payloads
    // can then be discarded without losing the delivery timeline.
    if (eventType === "stop.attempted_delivery") {
      await prisma.spokeInbox.update({
        where: { fingerprint },
        data: {
          dispatchId: dispatch.id,
          storeId: dispatch.storeId,
          attemptAt: when,
          attemptStatus: mapped.status,
        },
      });
    }
    if (
      dispatch.status === "DELIVERED" ||
      isTrackingOnly ||
      (eventAt && dispatch.lastEventAt && eventAt < dispatch.lastEventAt)
    ) {
      if (tracking && dispatch.status !== "CANCELLED") {
        const saved = await prisma.externalDispatch.updateMany({
          where: { id: dispatch.id, revision: dispatch.revision },
          data: { trackingLink: tracking },
        });
        if (!saved.count) continue;
        return NextResponse.json({ ok: true, matched: 1 });
      }
      return NextResponse.json({ ok: true, ignored: true });
    }
    if (dispatch.status === "CANCELLED") {
      // Anchor is handling an order cancelled here: a send that timed out
      // after Spoke made the stop, or a stop that had moved onto a route
      // when the cancel removed it. It stays cancelled (and its stop id is
      // left alone: it is unique), but the event is kept and staff are told
      // once per order to contact Anchor. A stop the sender couldn't remove
      // (staff were told to remove it in Spoke) gets this alert once too,
      // since that no longer works.
      if (isTrackingOnly || !ANCHOR_ACTIVE_STATUSES.has(mapped.status)) {
        return NextResponse.json({ ok: true, matched: 0, ignored: true });
      }
      const eventData = {
        lastWebhookEventType: eventType,
        webhookPayload: asPrismaJson(eventPayload),
      };
      const flagged = await prisma.externalDispatch.updateMany({
        where: { id: dispatch.id, status: "CANCELLED", ...CANCEL_ALERT_NOT_RAISED },
        data: { ...eventData, workflowStep: CANCELLED_BUT_ACTIVE_STEP, needsReview: true, resolvedAt: null },
      });
      if (flagged.count === 0) {
        // Already alerted. A stop the sender couldn't remove is now one
        // Anchor is handling: staff are told again, to contact Anchor. The
        // write is guarded on the old marker, so that happens once.
        const moved = await prisma.externalDispatch.updateMany({
          where: { id: dispatch.id, status: "CANCELLED", workflowStep: CANCEL_CLEANUP_FAILED_STEP },
          data: {
            ...eventData,
            workflowStep: CANCELLED_BUT_ACTIVE_STEP,
            needsReview: true,
            resolvedAt: null,
          },
        });
        if (moved.count === 0) {
          await prisma.externalDispatch.updateMany({
            where: { id: dispatch.id, status: "CANCELLED" },
            data: eventData,
          });
          return NextResponse.json({ ok: true, matched: 1, cancelledHere: true });
        }
      }
      try {
        await prisma.notification.create({
          data: {
            type: "SPOKE_CANCEL_INCOMPLETE",
            message: `Anchor has started handling an order that was cancelled here (${dispatch.patientName}, ${dispatch.deliveryAddress}, ${dispatch.deliveryCity}). Contact Anchor so it isn't delivered.`,
            storeId: dispatch.storeId,
          },
        });
      } catch (notifyErr) {
        throw notifyErr;
      }
      return NextResponse.json({ ok: true, matched: 1, cancelledHere: true });
    }

    const advanceStatus =
      (mapped.status !== dispatch.status && canAdvanceDispatchStatus(dispatch.status, mapped.status)) ||
      (dispatch.status === "DELIVERY_FAILED" &&
        !!eventAt &&
        !!dispatch.lastEventAt &&
        eventAt > dispatch.lastEventAt &&
        ["IN_TRANSIT", "ALLOCATED", "DEPARTED"].includes(mapped.status));

    const updated = await prisma.externalDispatch.updateMany({
      where: { id: dispatch.id, status: dispatch.status, revision: dispatch.revision },
      data: {
        ...(advanceStatus
          ? {
              status: mapped.status,
              failedAt: null,
              ...attemptTimestamps,
              errorMessage: null,
              sendToken: null,
              leaseUntil: null,
              needsReview: false,
              lastEventAt: eventAt ?? undefined,
              resolvedAt: mapped.status === "DELIVERED" ? when : null,
            }
          : {}),
        lastWebhookEventType: eventType,
        webhookPayload: asPrismaJson(eventPayload),
        trackingLink: tracking ?? undefined,
        aliases: [
          ...new Set([
            ...dispatch.aliases,
            ...(dispatch.spokeStopId ? [dispatch.spokeStopId] : []),
            ...(stopId ? [stopId] : []),
          ]),
        ],
        spokeStopId:
          stopId && (!dispatch.spokeStopId || (advanceStatus && !stopId.startsWith("unassignedStops/")))
            ? stopId
            : undefined,
        externalReference: dispatch.unassignedId ?? dispatch.spokeStopId ?? stopId,
      },
    });

    if (updated.count > 0) {
      // Alert the store once, the same way an in-house failed delivery does.
      // A replay of the same event finds the row already failed.
      if (
        !dispatch.priorDayReview &&
        advanceStatus &&
        mapped.status === "DELIVERY_FAILED" &&
        dispatch.status !== "DELIVERY_FAILED"
      ) {
        try {
          await prisma.notification.create({
            data: {
              type: "DELIVERY_FAILED",
              message: `Anchor could not deliver to ${dispatch.patientName} at ${dispatch.deliveryAddress}, ${dispatch.deliveryCity}.`,
              storeId: dispatch.storeId,
            },
          });
        } catch (notifyErr) {
          throw notifyErr;
        }
      }

      return NextResponse.json({
        ok: true,
        matched: updated.count,
        advanced: advanceStatus,
      });
    }
    // Status changed between read and write (concurrent webhook or submission
    // write) — loop once to re-evaluate against the fresh status.
  }

  return NextResponse.json({ ok: true, matched: 0, raced: true });
}
