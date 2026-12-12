import { requireStoreAdmin } from "@/lib/storeAccess";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { resolveStore } from "@/lib/store";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ store: string }> }) {
  const { store: storeSlug } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const access = await requireStoreAdmin(store);
  if (access.error) return access.error;

  const page = _req.nextUrl.searchParams.get("feed") === "1";
  const cursor = _req.nextUrl.searchParams.get("before");
  const scope = { storeId: store.id, incidentKey: { not: null }, resolvedAt: null };
  const history =
    cursor && page
      ? await prisma.notification.findFirst({
          where: { ...scope, id: cursor },
          select: { createdAt: true, id: true },
        })
      : null;
  const select = {
    id: true,
    ownerId: true,
    incidentKey: true,
    type: true,
    message: true,
    isRead: true,
    createdAt: true,
  } as const;
  const orderBy = [{ createdAt: "desc" as const }, { id: "desc" as const }];
  const [incidents, notifications, total] = await Promise.all([
    prisma.notification.findMany({
      where: {
        ...scope,
        ...(history
          ? {
              OR: [
                { createdAt: { lt: history.createdAt } },
                { createdAt: history.createdAt, id: { lt: history.id } },
              ],
            }
          : {}),
      },
      orderBy,
      select,
      take: page ? 51 : undefined,
    }),
    prisma.notification.findMany({
      where: { storeId: store.id, incidentKey: null },
      select,
      orderBy,
      take: 50,
    }),
    prisma.notification.count({ where: scope }),
  ]);
  const headers = { "Cache-Control": "private, no-store" };
  if (!page) return NextResponse.json([...incidents, ...notifications], { headers });
  const visible = incidents.slice(0, 50);
  const ids = visible.map((i) => i.incidentKey?.split(":").at(-1) ?? "");
  const owners = visible.flatMap((row) => (row.ownerId ? [row.ownerId] : []));
  const [drivers, external, users] = await Promise.all([
    prisma.order.findMany({
      where: { storeId: store.id, id: { in: ids }, held: true },
      select: { id: true, revision: true, status: true },
    }),
    prisma.externalDispatch.findMany({
      where: { storeId: store.id, id: { in: ids } },
      select: {
        id: true,
        revision: true,
        status: true,
        needsReview: true,
        holdState: true,
        scheduledDate: true,
        leaseUntil: true,
      },
    }),
    prisma.user.findMany({
      where: { id: { in: owners }, OR: [{ storeId: store.id }, { storeId: null }] },
      select: { id: true, name: true },
    }),
  ]);
  const items = visible.map((row, i) => {
    const d = drivers.find((d) => d.id === ids[i]);
    const e = external.find((e) => e.id === ids[i]);
    const blocked = e?.leaseUntil && e.leaseUntil > new Date();
    const action = d
      ? "return"
      : e && (e.holdState || e.needsReview) && !blocked && e.status !== "DELIVERED"
        ? "withdraw"
        : e?.status === "SCHEDULED" && !blocked && !e.holdState && !e.needsReview
          ? "cancel"
          : null;
    return {
      ...row,
      action,
      revision: d?.revision ?? e?.revision,
      owner: users.find((u) => u.id === row.ownerId)?.name,
    };
  });
  return NextResponse.json(
    { items: [...items, ...notifications], total, next: incidents.length > 50 ? visible.at(-1)?.id : null },
    { headers },
  );
}
