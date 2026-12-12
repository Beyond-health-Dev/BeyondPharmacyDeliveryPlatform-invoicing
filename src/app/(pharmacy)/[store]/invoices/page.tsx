import { prisma } from "@/lib/db";
import { resolveStore } from "@/lib/store";
import { notFound } from "next/navigation";
import InvoicesView from "./InvoicesView";

export default async function InvoicesPage({
  params,
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
  params: Promise<{ store: string }>;
}) {
  const { store: storeSlug } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) notFound();

  const page = Math.max(1, Math.min(100000, Number.parseInt((await searchParams).page ?? "1", 10) || 1));
  const [invoices, drivers] = await Promise.all([
    prisma.invoice.findMany({
      where: { storeId: store.id },
      select: {
        id: true,
        invoiceNumber: true,
        periodStart: true,
        periodEnd: true,
        totalAmount: true,
        createdAt: true,
        status: true,
        driverId: true,
        _count: { select: { lineItems: true } },
        generatedBy: { select: { name: true } },
        driver: { select: { name: true } },
        adjustments: { select: { amountCents: true, reason: true, createdAt: true } },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 51,
      skip: (page - 1) * 50,
    }),
    prisma.user.findMany({
      where: {
        role: "DRIVER",
        storeId: store.id,
        OR: [
          { isActive: true },
          {
            assignedDeliveries: {
              some: { storeId: store.id, isInvoiced: false, status: { in: ["FAILED", "DELIVERED"] } },
            },
          },
        ],
      },
      select: { id: true, name: true, isActive: true },
      orderBy: { name: "asc" },
    }),
  ]);

  return (
    <>
      <InvoicesView
        storeSlug={storeSlug}
        drivers={drivers.map((d) => ({
          ...d,
          name: d.name + (d.isActive ? "" : " (inactive · historical)"),
        }))}
        invoices={invoices.slice(0, 50).map((inv) => ({
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          periodStart: inv.periodStart.toISOString(),
          periodEnd: inv.periodEnd.toISOString(),
          totalAmount: inv.totalAmount,
          status: inv.status,
          lineItemCount: inv._count.lineItems,
          adjustments: inv.adjustments.map((a) => ({ amount: a.amountCents / 100, reason: a.reason })),
          createdAt: inv.createdAt.toISOString(),
          generatedBy: inv.generatedBy.name,
          driverName: inv.driver?.name ?? null,
        }))}
      />
      <nav className="flex justify-around p-4">
        {page > 1 && <a href={"?page=" + (page - 1)}>Previous invoices</a>}
        {invoices.length > 50 && <a href={"?page=" + (page + 1)}>More invoices</a>}
      </nav>
    </>
  );
}
