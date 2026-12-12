import { prisma } from "@/lib/db";
import { resolveStore } from "@/lib/store";
import { notFound } from "next/navigation";
import RecurringView from "./RecurringView";
import { visibleRecurringProfiles } from "@/lib/recurringDuplicateGuard";
import { parseLabelSheets } from "@/lib/recurringLabels";
import { isSelectedSpokeProvider } from "@/lib/spokeDispatch";
import { getZoneSuggestionData } from "@/lib/zoneHistory";
import { recurringSkipScope } from "@/lib/recurringHolds";
import { vancouverTodayKey, vancouverWeekRange } from "@/lib/vancouverDate";

export default async function RecurringPage({ params }: { params: Promise<{ store: string }> }) {
  const { store: storeSlug } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) notFound();

  // The pharmacy's week (Sunday to Saturday, Vancouver time) for the "skipped
  // this week" badges and the calendar's opening week.
  const thisWeek = vancouverWeekRange();
  const todayStart = new Date(`${vancouverTodayKey()}T00:00:00.000Z`);
  const [recurringOrders, zones, drivers] = await Promise.all([
    prisma.recurringOrder.findMany({
      where: { storeId: store.id },
      include: {
        deliveryZone: true,
        assignedDriver: { select: { id: true, name: true } },
        skips: {
          where: {
            skipDate: {
              gte: thisWeek.weekStart,
              lt: thisWeek.weekEnd,
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.deliveryZone.findMany({
      where: { isActive: true, storeId: store.id },
      orderBy: { name: "asc" },
    }),
    prisma.user.findMany({
      where: { role: "DRIVER", isActive: true, storeId: store.id },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
  ]);
  const zoneOptions = zones.map((z) => ({ id: z.id, name: z.name, price: z.price }));
  const { history: zoneHistory, fallbackZoneId } = await getZoneSuggestionData(store.id, zoneOptions);
  // Anchor (Spoke) deliveries don't use the zone price, so the forms hide the
  // zone selector for them.
  const driverOptions = drivers.map((d) => ({
    ...d,
    isExternal: isSelectedSpokeProvider(d.id),
  }));
  // Same visibility rule the delivery label sheets use (fully duplicated
  // profiles hidden, partly duplicated ones keep only their own days).
  const orderItems = [
    ...visibleRecurringProfiles(recurringOrders.filter((o) => o.isActive)),
    ...visibleRecurringProfiles(recurringOrders.filter((o) => !o.isActive)),
  ].map(({ order: o, activeDays }) => ({
    id: o.id,
    revision: o.updatedAt.toISOString(),
    patientName: o.patientName,
    deliveryAddress: o.deliveryAddress,
    deliveryCity: o.deliveryCity,
    deliveryZoneId: o.deliveryZoneId,
    zoneName: o.deliveryZone.name,
    zonePrice: o.deliveryZone.price,
    activeDays,
    recurrenceIntervalWeeks: o.recurrenceIntervalWeeks,
    recurrenceAnchorDate: o.recurrenceAnchorDate.toISOString(),
    isActive: o.isActive,
    isOnHold: o.isOnHold,
    holdStart: o.holdStart?.toISOString() ?? null,
    holdEnd: o.holdEnd?.toISOString() ?? null,
    // Skip This Week vs one-day holds from the calendar, this week.
    isSkippedThisWeek: o.skips.some((skip) => recurringSkipScope(skip) === "WEEK"),
    heldDaysThisWeek: o.skips.filter((skip) => recurringSkipScope(skip) === "DAY").length,
    // A vacation hold set ahead of time: deliveries carry on until it starts.
    holdUpcoming: o.isOnHold && !!o.holdStart && o.holdStart > todayStart,
    assignedDriverId: o.assignedDriverId,
    assignedDriverName: o.assignedDriver?.name ?? null,
    // The label sheets staff chose; null = automatic, from the days above.
    labelSheets: parseLabelSheets(o.labelSheets),
  }));

  return (
    <RecurringView
      key={storeSlug}
      storeSlug={storeSlug}
      weekStartKey={thisWeek.startKey}
      todayKey={vancouverTodayKey()}
      zones={zoneOptions}
      drivers={driverOptions}
      zoneHistory={zoneHistory}
      fallbackZoneId={fallbackZoneId}
      orders={orderItems}
    />
  );
}
