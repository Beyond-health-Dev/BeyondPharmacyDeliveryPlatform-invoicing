import { prisma } from "@/lib/db";
import { auth } from "@/lib/auth";
import { resolveStore } from "@/lib/store";
import { notFound } from "next/navigation";
import EarningsView from "./EarningsView";
import { earningsPeriod } from "./earningsPeriod";

export default async function EarningsPage({
  params,
  searchParams,
}: {
  params: Promise<{ store: string }>;
  searchParams: Promise<{ range?: string; page?: string }>;
}) {
  const { store: storeSlug } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) notFound();

  const session = await auth();
  if (!session?.user) return null;

  const sp = await searchParams;
  const page = Math.max(1, Math.min(100000, Number.parseInt(sp.page || "1", 10) || 1));
  const range = sp.range === "month" ? "month" : "week";

  const { start: rangeStart, startKey: startStr, endKey: endStr } = earningsPeriod(range);

  const earningsWhere = {
    assignedDriverId: session.user.id,
    storeId: store.id,
    status: "DELIVERED" as const,
    scheduledDate: { gte: rangeStart, lte: new Date(endStr) },
  };

  // Use aggregate for totals (efficient DB-level sum) + paginated list
  const [stats, deliveries] = await Promise.all([
    prisma.order.aggregate({
      where: earningsWhere,
      _sum: { priceAtCreation: true },
      _count: true,
    }),
    prisma.order.findMany({
      where: earningsWhere,
      select: {
        id: true,
        patientName: true,
        deliveryZoneName: true,
        priceAtCreation: true,
        scheduledDate: true,
      },
      orderBy: [{ scheduledDate: "desc" }, { id: "desc" }],
      skip: 100 * (page - 1),
      take: 100,
    }),
  ]);

  const totalEarnings = stats._sum.priceAtCreation ?? 0;
  const totalCount = stats._count;

  return (
    <>
      <p className="text-sm text-center">Earnings include successful deliveries only.</p>
      <EarningsView
        storeSlug={storeSlug}
        range={range}
        totalCount={totalCount}
        totalEarnings={totalEarnings}
        startStr={startStr}
        endStr={endStr}
        deliveries={deliveries}
      />
      <nav className="flex justify-around p-4">
        {page > 1 && <a href={"?range=" + range + "&page=" + (page - 1)}>Previous</a>}
        {totalCount > page * 100 && <a href={"?range=" + range + "&page=" + (page + 1)}>Next</a>}
      </nav>
    </>
  );
}
