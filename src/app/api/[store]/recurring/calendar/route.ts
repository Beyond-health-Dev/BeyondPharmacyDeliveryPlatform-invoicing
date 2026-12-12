import { validDay } from "@/lib/vancouverDate";
import { NextRequest, NextResponse } from "next/server";
import { requireStoreAdmin } from "@/lib/storeAccess";
import { prisma } from "@/lib/db";
import { isRecurringScheduleDue } from "@/lib/cron";
import { isVacationHoldActive } from "@/lib/recurringHolds";
import { holdsForCalendarDate } from "@/lib/weeklyHolds";
import { DeliveryPersonIndex, type RecurringPersonInput } from "@/lib/recurringDuplicateGuard";
import { resolveStore } from "@/lib/store";

const MAX_RANGE_DAYS = 93;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function parseDateParam(value: string | null) {
  if (!validDay(value)) return null;
  if (!value) return null;

  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

function dateKey(date: Date) {
  return date.toISOString().split("T")[0];
}

function addDays(date: Date, days: number) {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function utcWeekStart(date: Date) {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  start.setUTCDate(start.getUTCDate() - start.getUTCDay());
  return start;
}

function parseActiveDays(value: string) {
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)) {
      return parsed as number[];
    }
  } catch {
    return null;
  }

  return null;
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ store: string }> }) {
  const { store: storeSlug } = await params;
  const access = await requireStoreAdmin(await resolveStore(storeSlug));
  if (access.error) return access.error;
  const { store } = access;

  const start = parseDateParam(req.nextUrl.searchParams.get("start"));
  const end = parseDateParam(req.nextUrl.searchParams.get("end"));
  if (!start || !end || end <= start) {
    return NextResponse.json({ error: "start and end must be valid YYYY-MM-DD dates" }, { status: 400 });
  }

  const rangeDays = Math.ceil((end.getTime() - start.getTime()) / MS_PER_DAY);
  if (rangeDays > MAX_RANGE_DAYS) {
    return NextResponse.json(
      { error: `Calendar range cannot exceed ${MAX_RANGE_DAYS} days` },
      { status: 400 },
    );
  }

  const skipRangeStart = utcWeekStart(start);
  const recurringOrders = await prisma.recurringOrder.findMany({
    where: { storeId: store.id, isActive: true },
    include: {
      assignedDriver: { select: { name: true } },
      deliveryZone: {
        select: {
          name: true,
          price: true,
          defaultDriver: { select: { id: true, name: true, storeId: true, isActive: true, role: true } },
        },
      },
      skips: {
        where: {
          skipDate: { gte: skipRangeStart, lt: end },
        },
      },
      orders: {
        where: {
          scheduledDate: { gte: start, lt: end },
        },
        select: {
          id: true,
          scheduledDate: true,
          held: true,
          status: true,
          assignedDriverId: true,
          assignedDriver: { select: { name: true } },
        },
      },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  // Every scheduled delivery in the range, oldest profile first, as the order
  // generator walks them.
  const external = await prisma.externalDispatch.findMany({
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    where: { storeId: store.id, profileId: { not: null }, scheduledDate: { gte: start, lt: end } },
    select: {
      id: true,
      profileId: true,
      scheduledDate: true,
      status: true,
      holdState: true,
      needsReview: true,
      selectedProviderUserId: true,
      selectedProviderUser: { select: { name: true } },
    },
  });
  const byDay = new Map(external.map((d) => [d.profileId + ":" + dateKey(d.scheduledDate), d]));
  const ordersByDay = new Map(
    recurringOrders.flatMap((r) => r.orders.map((o) => [r.id + ":" + dateKey(o.scheduledDate), o] as const)),
  );
  const candidates: Array<{
    generatedOnly: boolean;
    actual: boolean;
    recurring: (typeof recurringOrders)[number];
    day: Date;
    weekStart: Date;
    instanceDate: string;
    onVacation: boolean;
    person: RecurringPersonInput;
  }> = [];
  for (const recurring of recurringOrders) {
    const activeDays = parseActiveDays(recurring.activeDays);
    for (let day = start; day < end; day = addDays(day, 1)) {
      const weekStart = utcWeekStart(day);
      const planned =
        activeDays?.includes(day.getUTCDay()) && isRecurringScheduleDue(recurring, { weekStart });
      const key = recurring.id + ":" + dateKey(day);
      const order = ordersByDay.get(key);
      const sent = byDay.get(key);
      // An edit to next week's plan must not hide an existing handoff.
      const actual = !!(
        (order && order.status !== "CANCELLED") ||
        (sent && (sent.status !== "CANCELLED" || sent.holdState || sent.needsReview))
      );
      if (!planned && !actual) continue;
      candidates.push({
        actual,
        generatedOnly: !planned,
        recurring,
        day,
        weekStart,
        instanceDate: dateKey(day),
        onVacation: isVacationHoldActive(recurring, day),
        person: {
          patientId: recurring.patientId,
          patientName: recurring.patientName,
          patientPhone: recurring.patientPhone,
          deliveryAddress: recurring.deliveryAddress,
          deliveryCity: recurring.deliveryCity,
          deliveryPostalCode: recurring.deliveryPostalCode,
        },
      });
    }
  }

  // De-dup identical recurring profiles per calendar day the way the order
  // generator does. It drops profiles on vacation first, so a newer profile
  // for the same patient still delivers; a vacation is shown only when no
  // other profile delivers to that patient that day. It checks day and week
  // skips after de-duping, so a skipped profile still stands in for its
  // duplicates. Bucketed by date so the fuzzy match only runs against same-day
  // candidates instead of every instance seen.
  const seenByDate = new DeliveryPersonIndex();
  const shown = new Set<(typeof candidates)[number]>();
  for (const c of candidates) {
    if (!c.actual) continue;
    seenByDate.add(c.instanceDate, c.person);
    shown.add(c);
  }
  for (const vacationPass of [false, true]) {
    for (const candidate of candidates) {
      if (candidate.actual || candidate.onVacation !== vacationPass) continue;
      if (seenByDate.find(candidate.instanceDate, candidate.person)) continue;
      seenByDate.add(candidate.instanceDate, candidate.person);
      shown.add(candidate);
    }
  }

  const instances = candidates
    .filter((candidate) => shown.has(candidate))
    .map(({ recurring, day, weekStart, instanceDate, generatedOnly }) => {
      const holdDetails = holdsForCalendarDate(recurring.skips, recurring, day, weekStart);
      const hold = holdDetails[0];
      const newest = byDay.get(recurring.id + ":" + instanceDate);
      const order = ordersByDay.get(recurring.id + ":" + instanceDate);
      const dispatch =
        newest?.status === "CANCELLED" && !newest.needsReview && !newest.holdState && order
          ? undefined
          : newest;
      const zoneDriver = recurring.deliveryZone.defaultDriver;
      const fallback =
        zoneDriver?.isActive && zoneDriver.storeId === store.id && zoneDriver.role === "DRIVER"
          ? zoneDriver
          : null;
      const plannedDriverName = recurring.assignedDriver?.name ?? fallback?.name ?? null;
      return {
        generatedOnly,
        custodyPending:
          !!dispatch?.holdState ||
          !!(order?.held && ["PICKED_UP", "IN_TRANSIT", "FAILED"].includes(order.status)),
        needsReview: dispatch?.needsReview ?? false,
        id: `${recurring.id}:${instanceDate}`,
        recurringOrderId: recurring.id,
        date: instanceDate,
        patientId: recurring.patientId,
        patientName: recurring.patientName,
        deliveryAddress: recurring.deliveryAddress,
        deliveryCity: recurring.deliveryCity,
        zoneName: recurring.deliveryZone.name,
        zonePrice: recurring.deliveryZone.price,
        plannedDriverName: generatedOnly ? null : plannedDriverName,
        assignedDriverName: dispatch
          ? (dispatch.selectedProviderUser?.name ?? "Anchor")
          : order
            ? (order.assignedDriver?.name ?? null)
            : plannedDriverName,
        assignedDriverId: dispatch
          ? dispatch.selectedProviderUserId
          : order
            ? order.assignedDriverId
            : (recurring.assignedDriverId ?? fallback?.id ?? null),
        recurrenceIntervalWeeks: recurring.recurrenceIntervalWeeks,
        isHeld: !!hold,
        holdType: hold?.type ?? null,
        skipDate:
          hold?.type === "WEEK" ? dateKey(weekStart) : hold?.type === "INSTANCE" ? instanceDate : null,
        holdReason: hold?.reason ?? null,
        holdDetails,
        generatedOrderId: dispatch?.id ?? order?.id ?? null,
        generatedOrderStatus: dispatch?.holdState ?? dispatch?.status ?? order?.status ?? null,
      };
    });

  return NextResponse.json(
    {
      start: dateKey(start),
      end: dateKey(end),
      instances,
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
