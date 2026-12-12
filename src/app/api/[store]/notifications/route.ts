import { requireStoreAdmin } from "@/lib/storeAccess";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { resolveStore } from "@/lib/store";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ store: string }> }
) {
  const { store: storeSlug } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const access = await requireStoreAdmin(store);
  if (access.error) return access.error;


  const incidents=await prisma.notification.findMany({where:{storeId:store.id,incidentKey:{not:null},resolvedAt:null},orderBy:[{createdAt:"desc"},{id:"desc"}]});
  const notifications = await prisma.notification.findMany({
    where: { storeId: store.id,incidentKey:null },
    include: {
      // Only the order fields the notifications UI renders — avoids shipping the
      // entire Order row for every one of the 50 notifications.
      order: {
        select: {
          id: true,
          patientName: true,
          deliveryAddress: true,
          deliveryCity: true,
          status: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 50,
  });

  return NextResponse.json([...incidents,...notifications],{headers:{"Cache-Control":"private, no-store"}});
}
