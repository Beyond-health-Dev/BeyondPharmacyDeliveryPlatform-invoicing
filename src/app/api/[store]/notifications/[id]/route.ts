import { requireStoreAdmin } from "@/lib/storeAccess";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { resolveStore } from "@/lib/store";

export async function PATCH(
  _req: NextRequest,
  { params }: { params: Promise<{ store: string; id: string }> }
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

  const notification = await prisma.notification.update({
    where: { id, storeId: store.id },
    data: { isRead: true },
  });

  return NextResponse.json(notification);
}
