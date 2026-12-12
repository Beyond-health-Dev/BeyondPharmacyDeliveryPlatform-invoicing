import { requireStoreAdmin } from "@/lib/storeAccess";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { resolveStore } from "@/lib/store";
import bcrypt from "bcryptjs";

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ store: string }> }) {
  const { store: storeSlug } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const access = await requireStoreAdmin(store);
  if (access.error) return access.error;
  const { session } = access;

  const { userId } = await req.json();
  if (!userId) {
    return NextResponse.json({ error: "userId is required" }, { status: 400 });
  }

  // Prevent self-deletion
  if (userId === session.user.id) {
    return NextResponse.json({ error: "Cannot delete your own account" }, { status: 400 });
  }

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  // Only allow deleting drivers, not other admins
  if (user.role !== "DRIVER") {
    return NextResponse.json({ error: "Can only delete driver accounts" }, { status: 400 });
  }

  // Verify the driver belongs to this store
  if (user.storeId !== store.id) {
    return NextResponse.json({ error: "Driver not found in this store" }, { status: 404 });
  }

  // Soft-delete: deactivate driver and clean up references
  const deactivated = await prisma.$transaction(async (tx) => {
    await tx.$queryRawUnsafe('SELECT id FROM "User" WHERE id=$1 FOR UPDATE', userId);
    const open = await tx.order.count({
      where: {
        storeId: store.id,
        assignedDriverId: userId,
        status: { in: ["ASSIGNED", "PENDING", "PICKED_UP", "IN_TRANSIT"] },
      },
    });
    const courierWork = await tx.externalDispatch.count({
      where: {
        storeId: store.id,
        selectedProviderUserId: userId,
        OR: [
          { status: { notIn: ["CANCELLED", "DELIVERED"] } },
          { needsReview: true },
          { holdState: { not: null } },
        ],
      },
    });
    if (open + courierWork) return open + courierWork;
    await tx.recurringOrder.updateMany({
      where: { storeId: store.id, assignedDriverId: userId },
      data: { assignedDriverId: null },
    });

    await tx.user.update({
      where: { id: userId },
      data: { isActive: false },
    });

    // Remove as default driver from any zones
    await tx.deliveryZone.updateMany({
      where: { defaultDriverId: userId, storeId: store.id },
      data: { defaultDriverId: null },
    });

    // Unassign from future pending/assigned orders
    await tx.order.updateMany({
      where: {
        assignedDriverId: userId,
        storeId: store.id,
        status: { in: ["PENDING", "ASSIGNED"] },
      },
      data: { assignedDriverId: null, status: "PENDING" },
    });
    return 0;
  });
  if (deactivated)
    return NextResponse.json(
      { error: "Resolve or transfer " + deactivated + " open deliveries first." },
      { status: 409 },
    );

  return NextResponse.json({ message: "Driver account deactivated" });
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ store: string }> }) {
  const { store: storeSlug } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const access = await requireStoreAdmin(store);
  if (access.error) return access.error;

  const { userId, password } = await req.json();

  if (!userId || !password) {
    return NextResponse.json({ error: "userId and password are required" }, { status: 400 });
  }

  if (password.length < 6) {
    return NextResponse.json({ error: "Password must be at least 6 characters" }, { status: 400 });
  }

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  if (!user.isActive) {
    return NextResponse.json({ error: "Cannot change password for inactive user" }, { status: 400 });
  }

  // For drivers, verify they belong to this store
  if (
    user.storeId !== store.id &&
    !(user.role === "PHARMACY_ADMIN" && !user.storeId && !access.session.user.storeId)
  ) {
    return NextResponse.json({ error: "User not found in this store" }, { status: 404 });
  }

  const passwordHash = await bcrypt.hash(password, 10);

  await prisma.user.update({
    where: { id: userId },
    data: { passwordHash },
  });

  return NextResponse.json({ message: "Password updated successfully" });
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ store: string }> }) {
  const { store: storeSlug } = await params;
  const store = await resolveStore(storeSlug);
  if (!store) {
    return NextResponse.json({ error: "Store not found" }, { status: 404 });
  }

  const access = await requireStoreAdmin(store);
  if (access.error) return access.error;

  const { name, email, password, role, phone, globalAdmin } = await req.json();

  if (globalAdmin && (access.session.user.storeId || role !== "PHARMACY_ADMIN"))
    return NextResponse.json({ error: "Global admin required" }, { status: 403 });
  if (!name || !email || !password || !["DRIVER", "PHARMACY_ADMIN"].includes(role)) {
    return NextResponse.json({ error: "All fields required" }, { status: 400 });
  }

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    return NextResponse.json({ error: "Email already in use" }, { status: 400 });
  }

  const passwordHash = await bcrypt.hash(password, 10);

  const user = await prisma.user.create({
    data: {
      name,
      email,
      passwordHash,
      role,
      phone: phone || null,
      storeId: globalAdmin === true ? null : store.id,
    },
  });

  return NextResponse.json(
    { id: user.id, name: user.name, email: user.email, role: user.role },
    { status: 201 },
  );
}
