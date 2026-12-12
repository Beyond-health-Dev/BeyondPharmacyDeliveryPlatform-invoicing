import { deliveryVersion } from "@/lib/deliveryFeed";
import { prisma } from "@/lib/db";
import { resolveStore } from "@/lib/store";
import { notFound } from "next/navigation";
import { afterOrderCursor, orderPageSort, orderPageLimit, orderCursor } from "@/lib/orderPage";
import { getVancouverDeliveryDateInfo } from "@/lib/cron";
import { externalDispatchRowView } from "@/lib/externalDispatchStatus";
import { externalStatusWhere, orderStatusWhere } from "@/lib/orderFilters";
import { isSelectedSpokeProvider } from "@/lib/spokeDispatch";
import { vancouverHour } from "@/lib/vancouverDate";
import OrdersView, { type SerializedOrder } from "./OrdersView";

export default async function OrdersPage({
  params,
  searchParams,
}: {
  params: Promise<{ store: string }>;
  searchParams: Promise<{ status?: string; cursor?: string; search?: string; limit?: string }>;
}) {
  const { store: storeSlug } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) notFound();
  const version = await deliveryVersion(store.id);

  const sp = await searchParams;
  const status = sp.status;
  const search = sp.search?.trim() || "";
  const limit = orderPageLimit(sp.limit);
  const now = new Date();
  // Vancouver's today, for the "Not confirmed" filter and the row notes.
  const { dateKey: todayKey, dayStart: todayStart } = getVancouverDeliveryDateInfo(now);
  const clock = { todayKey, vancouverHour: vancouverHour(now) };
  const base = {
    storeId: store.id,
    ...(search ? { patientName: { contains: search, mode: "insensitive" as const } } : {}),
  };
  const externalBase = { ...base, provider: "SPOKE" };
  const where = { ...base, ...orderStatusWhere(status) };
  const externalWhere = { ...externalBase, ...externalStatusWhere(status, todayStart) };
  const common = {
    id: true,
    scheduledDate: true,
    createdAt: true,
    patientName: true,
    deliveryAddress: true,
    deliveryCity: true,
    status: true,
    priorDayReview: true,
    deliveryZoneName: true,
    priceAtCreation: true,
  } as const;
  const [orders, orderTotal, externalDispatches, externalTotal, drivers, filtered] = await Promise.all([
    prisma.order.findMany({
      where: { AND: [where, afterOrderCursor(sp.cursor, false)] },
      select: {
        ...common,
        revision: true,
        isInvoiced: true,
        deliveryNote: true,
        held: true,
        assignedDriverId: true,
        cancelledAt: true,
        assignedDriver: { select: { name: true } },
      },
      orderBy: orderPageSort,
      take: limit + 1,
    }),
    prisma.order.count({ where: base }),
    prisma.externalDispatch.findMany({
      where: { AND: [externalWhere, afterOrderCursor(sp.cursor, true)] },
      select: {
        ...common,
        needsReview: true,
        sendToken: true,
        holdState: true,
        spokeStopId: true,
        workflowStep: true,
        selectedProviderUser: { select: { name: true } },
      },
      orderBy: orderPageSort,
      take: limit + 1,
    }),
    prisma.externalDispatch.count({ where: externalBase }),
    prisma.user.findMany({
      where: { role: "DRIVER", isActive: true, storeId: store.id },
      select: { id: true, name: true, provider: true },
    }),
    status
      ? Promise.all([prisma.order.count({ where }), prisma.externalDispatch.count({ where: externalWhere })])
      : null,
  ]);
  const total = orderTotal + externalTotal;
  const combined: SerializedOrder[] = [
    ...orders.map((order) => ({
      id: order.id,
      revision: order.revision,
      isInvoiced: order.isInvoiced,
      deliveryNote: order.deliveryNote,
      held: order.held,
      patientName: order.patientName,
      deliveryAddress: order.deliveryAddress,
      deliveryCity: order.deliveryCity,
      scheduledDate: order.scheduledDate.toISOString(),
      deliveryZoneName: order.deliveryZoneName,
      priceAtCreation: order.priceAtCreation,
      status: order.status,
      priorDayReview: order.priorDayReview,
      assignedDriverId: order.assignedDriverId,
      assignedDriverName: order.assignedDriver?.name || null,
      cancelledAt: order.cancelledAt?.toISOString() ?? null,
      createdAt: order.createdAt.toISOString(),
      isExternal: false,
      externalProvider: null,
      externalDispatchId: null,
      canCancelExternal: false,
      hasAnchorStop: false,
      statusLabel: null,
      statusNote: null,
      needsAttention: false,
    })),
    ...externalDispatches.map((dispatch) => ({
      id: `external-${dispatch.id}`,
      patientName: dispatch.patientName,
      deliveryAddress: dispatch.deliveryAddress,
      deliveryCity: dispatch.deliveryCity,
      scheduledDate: dispatch.scheduledDate.toISOString(),
      deliveryZoneName: dispatch.deliveryZoneName,
      priceAtCreation: dispatch.priceAtCreation,
      status: dispatch.status,
      priorDayReview: dispatch.priorDayReview,
      needsReview: dispatch.needsReview || !!dispatch.sendToken || !!dispatch.holdState,
      assignedDriverId: null,
      assignedDriverName: dispatch.selectedProviderUser?.name ?? "Anchor / Spoke",
      cancelledAt: null,
      createdAt: dispatch.createdAt.toISOString(),
      isExternal: true,
      externalProvider: "Spoke",
      externalDispatchId: dispatch.id,
      ...externalDispatchRowView(dispatch, clock),
    })),
  ].sort((a, b) => {
    const scheduledDiff = new Date(b.scheduledDate).getTime() - new Date(a.scheduledDate).getTime();
    if (scheduledDiff !== 0) return scheduledDiff;
    return (
      new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime() ||
      Number(a.isExternal) - Number(b.isExternal)
    );
  });
  const serializedOrders = combined.slice(0, limit);
  const next = new URLSearchParams({ limit: String(limit) });
  if (status) next.set("status", status);
  if (search) next.set("search", search);
  if (combined.length > limit) next.set("cursor", orderCursor(serializedOrders[limit - 1]));

  // Group orders by scheduled date
  const grouped: Record<string, SerializedOrder[]> = {};
  for (const order of serializedOrders) {
    const dateKey = new Date(order.scheduledDate).toISOString().split("T")[0];
    if (!grouped[dateKey]) grouped[dateKey] = [];
    grouped[dateKey].push(order);
  }
  const sortedDateKeys = Object.keys(grouped).sort((a, b) => b.localeCompare(a));

  // Serialize orders for client component
  const serializedGroups: Record<string, SerializedOrder[]> = {};

  for (const [dateKey, dateOrders] of Object.entries(grouped)) {
    serializedGroups[dateKey] = dateOrders;
  }

  return (
    <OrdersView
      version={version}
      storeSlug={storeSlug}
      status={status}
      search={search}
      limit={limit}
      nextHref={next.has("cursor") ? "/" + storeSlug + "/orders?" + next : undefined}
      filteredTotal={filtered ? filtered[0] + filtered[1] : total}
      total={total}
      orderCount={serializedOrders.length}
      groupedOrders={serializedGroups}
      sortedDateKeys={sortedDateKeys}
      // Assign Driver is for in-house drivers only: an order assigned to
      // Anchor here would never reach Anchor (the server refuses it too).
      drivers={drivers
        .filter((d) => d.provider !== "SPOKE" && !isSelectedSpokeProvider(d.id))
        .map((d) => ({ id: d.id, name: d.name }))}
    />
  );
}
