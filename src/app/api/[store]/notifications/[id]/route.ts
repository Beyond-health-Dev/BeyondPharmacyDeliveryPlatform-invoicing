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

  // Verify notification belongs to store
  const existing = await prisma.notification.findUnique({ where: { id, storeId: store.id } });
  if (!existing) {
    return NextResponse.json({ error: "Notification not found" }, { status: 404 });
  }

  const body = await req.json().catch(() => null);
  const actorId = access.session.user.id;
  const conflict = () =>
    NextResponse.json(
      { error: "Status changed. Refresh Activity and verify custody before continuing." },
      { status: 409 },
    );
  const key = existing.incidentKey;
  const target = key?.split(":").at(-1);
  const action = body?.action;
  if (key && target && ["return", "withdraw", "cancel"].includes(action)) {
    if (existing.resolvedAt || !Number.isSafeInteger(body.revision) || body.confirmed !== true)
      return conflict();
    const now = new Date();
    const storeId = store.id;
    const result = await prisma.$transaction(async (tx) => {
      const version = { id: target, storeId, revision: body.revision };
      let fromStatus,
        next,
        attempt = 1;
      if (action === "return") {
        if (!key.startsWith("hold:" + storeId + ":")) return false;
        const work = await tx.order.findFirst({
          where: {
            ...version,
            held: true,
            isInvoiced: false,
            status: { in: ["PICKED_UP", "IN_TRANSIT", "FAILED"] },
          },
        });
        if (!work) return false;
        fromStatus = work.status;
        attempt = work.attemptCount;
        const failed = work.status === "FAILED";
        next = failed ? "FAILED" : "CANCELLED";
        const changed = await tx.order.updateMany({
          where: { ...version, held: true, status: work.status },
          data: { status: next, held: !failed, cancelledAt: failed ? null : now },
        });
        if (!changed.count) return false;
      } else {
        if (key !== "dispatch:" + target && key !== "hold:" + storeId + ":" + target) return false;
        const d = await tx.externalDispatch.findFirst({ where: version });
        if (!d || d.status === "DELIVERED" || (d.leaseUntil && d.leaseUntil > now)) return false;
        if (
          action === "cancel"
            ? d.status !== "SCHEDULED" ||
              d.needsReview ||
              d.holdState ||
              d.sendToken ||
              d.spokeStopId ||
              d.workflowStep === "SENDING"
            : !d.holdState && !d.needsReview
        )
          return false;
        fromStatus = d.status;
        next = "CANCELLED";
        const changed = await tx.externalDispatch.updateMany({
          where: version,
          data: {
            status: next,
            workflowStep: d.holdState ? "HOLD_WITHDRAWN" : "REMOVAL_CONFIRMED",
            needsReview: false,
            holdState: null,
            leaseUntil: null,
            sendToken: null,
            resolvedAt: now,
          },
        });
        if (!changed.count) return false;
      }
      await tx.deliveryEvent.create({
        data: {
          actorId,
          storeId,
          orderId: target,
          command: action + ":" + body.revision,
          status: next,
          fromStatus,
          attempt,
          note:
            action === "cancel"
              ? "Unsent release cancelled by pharmacy"
              : action === "return"
                ? "Pharmacy confirmed parcel returned"
                : "Pharmacy confirmed removal with Anchor",
        },
      });
      await tx.notification.updateMany({
        where: {
          storeId,
          resolvedAt: null,
          incidentKey: { in: ["hold:" + storeId + ":" + target, "dispatch:" + target] },
        },
        data: { resolvedAt: now, ownerId: actorId, isRead: true },
      });
      return true;
    });
    return result ? NextResponse.json({ resolved: true }) : conflict();
  }
  if (action && action !== "claim") return conflict();
  const changed = await prisma.notification.updateMany({
    where: {
      id,
      storeId: store.id,
      ...(action === "claim" ? { ownerId: body.previousOwner ?? null, resolvedAt: null } : {}),
    },
    data: { isRead: true, ...(key && action === "claim" ? { ownerId: actorId } : {}) },
  });
  return changed.count ? NextResponse.json({ ok: true }) : conflict();
}
