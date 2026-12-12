import { isVacationHoldActive, hasRecurringSkipForDate } from "@/lib/recurringHolds";
import { checkStop } from "@/lib/reconcile";
import { vancouverTodayKey } from "@/lib/vancouverDate";
import { requireStoreAdmin } from "@/lib/storeAccess";
import { getSpokeProviderUserIds } from "@/lib/spoke";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { mayStillBeWithAnchorAfterCancel, stillWithAnchorAfterCancel } from "@/lib/externalDispatchStatus";
import { SpokeDispatchError } from "@/lib/spoke";
import { dispatchOrderToSpoke } from "@/lib/spokeDispatch";
import { resolveStore } from "@/lib/store";

// A retry can spend up to ~50s in Spoke's retry/backoff cycle.
export const maxDuration = 60;

// A cancelled order isn't sent again. If Anchor may still have it (the
// cleanup failed, or Anchor has started on it anyway), say what to do.
function cancelledMessage(dispatch: { status: string; workflowStep: string | null }) {
  if (!mayStillBeWithAnchorAfterCancel(dispatch)) {
    return "This order was cancelled, so it won't be sent to Anchor.";
  }
  const { why, fix } = stillWithAnchorAfterCancel(dispatch.workflowStep);
  return `This order was cancelled, but ${why}. ${fix}.`;
}

// Safe resume for a failed Spoke handoff: replays dispatchOrderToSpoke with the
// dispatch's ORIGINAL idempotency key, so anything that actually reached Spoke
// on a previous attempt is deduped instead of duplicated. This is the sanctioned
// recovery path — re-entering the order in the form would mint a new request
// identity (and is now blocked by the duplicate check).
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ store: string; id: string }> },
) {
  const { store: storeSlug, id } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const access = await requireStoreAdmin(store, 403);
  if (access.error) return access.error;
  const { session } = access;

  if (session.user.storeId && session.user.storeId !== store.id) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const dispatch = await prisma.externalDispatch.findUnique({
    where: { id },
    include: {
      store: { select: { id: true, slug: true, name: true } },
      selectedProviderUser: { select: { id: true, name: true, email: true } },
    },
  });

  if (!dispatch || dispatch.storeId !== store.id || dispatch.provider !== "SPOKE") {
    return NextResponse.json({ error: "This Anchor order wasn't found. Refresh the page." }, { status: 404 });
  }
  if (dispatch.priorDayReview) {
    return NextResponse.json({ error: "Prior-day review is read only." }, { status: 409 });
  }

  if (
    dispatch.needsReview ||
    dispatch.sendToken ||
    dispatch.status === "PENDING" ||
    dispatch.status === "STOP_CREATED"
  ) {
    const verified = await checkStop(dispatch).catch(() => false);
    return verified
      ? NextResponse.json({ message: "Existing stop reconciled" })
      : NextResponse.json(
          { error: "Could not verify a unique stop. Contact Anchor before replacing it." },
          { status: 409 },
        );
  }
  if (dispatch.scheduledDate.toISOString().slice(0, 10) !== vancouverTodayKey())
    return NextResponse.json(
      { error: "Delivery date changed. Review before a new booking." },
      { status: 409 },
    );
  if (dispatch.holdState)
    return NextResponse.json({ error: "Dispatch held. Reconcile with Anchor." }, { status: 409 });
  if (dispatch.profileId) {
    const profile = await prisma.recurringOrder.findFirst({
      where: { id: dispatch.profileId, storeId: store.id, isActive: true },
      include: { skips: true, deliveryZone: true },
    });
    const sunday = new Date(dispatch.scheduledDate);
    sunday.setUTCDate(sunday.getUTCDate() - sunday.getUTCDay());
    if (
      !profile ||
      isVacationHoldActive(profile, dispatch.scheduledDate) ||
      hasRecurringSkipForDate(profile.skips, { dayStart: dispatch.scheduledDate, weekStart: sunday }) ||
      (profile.assignedDriverId ?? profile.deliveryZone.defaultDriverId) !== dispatch.selectedProviderUserId
    )
      return NextResponse.json(
        { error: "The profile changed or is held. Review Recurring." },
        { status: 409 },
      );
  }
  if (dispatch.status === "CANCELLED") {
    return NextResponse.json({ error: cancelledMessage(dispatch) }, { status: 409 });
  }

  if (dispatch.status !== "DISPATCH_FAILED") {
    return NextResponse.json(
      {
        error:
          "Only an order that didn't reach Anchor can be sent again. Refresh the page to see where it is.",
      },
      { status: 409 },
    );
  }

  if (!dispatch.selectedProviderUserId || !getSpokeProviderUserIds().has(dispatch.selectedProviderUserId))
    return NextResponse.json(
      { error: "Anchor routing is unavailable. Verify the provider configuration." },
      { status: 409 },
    );
  try {
    const result = await dispatchOrderToSpoke({
      idempotencyKey: dispatch.idempotencyKey,
      patientId: dispatch.patientId,
      store: {
        id: dispatch.store.id,
        slug: dispatch.store.slug,
        name: dispatch.store.name,
      },
      selectedProviderUser: dispatch.selectedProviderUser
        ? {
            id: dispatch.selectedProviderUser.id,
            name: dispatch.selectedProviderUser.name ?? "Anchor",
            email: dispatch.selectedProviderUser.email ?? "",
          }
        : null,
      patientName: dispatch.patientName,
      patientPhone: dispatch.patientPhone,
      deliveryAddress: dispatch.deliveryAddress,
      deliveryCity: dispatch.deliveryCity,
      deliveryPostalCode: dispatch.deliveryPostalCode,
      deliveryAddressId: dispatch.deliveryAddressId,
      deliveryZoneId: dispatch.deliveryZoneId,
      deliveryZoneName: dispatch.deliveryZoneName,
      priceAtCreation: dispatch.priceAtCreation,
      instructions: dispatch.instructions,
      scheduledDate: dispatch.scheduledDate,
      scheduledDateKey: dispatch.scheduledDate.toISOString().slice(0, 10),
      createdById: dispatch.createdById,
    });

    // Cancelled while the retry was on its way (the sender takes back any
    // stop it had just created).
    if (result.dispatch.status === "CANCELLED") {
      return NextResponse.json({ error: cancelledMessage(result.dispatch) }, { status: 409 });
    }

    return NextResponse.json({
      message: "Sent to Anchor.",
      dispatch: result.dispatch,
    });
  } catch (err) {
    const spokeError =
      err instanceof SpokeDispatchError
        ? err
        : new SpokeDispatchError("Couldn't send this order to Anchor. Try again in a minute.", 502);

    return NextResponse.json(
      { error: spokeError.message, external: true, provider: "SPOKE" },
      { status: spokeError.statusCode },
    );
  }
}
