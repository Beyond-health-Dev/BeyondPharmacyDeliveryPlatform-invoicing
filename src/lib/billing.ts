import { createHash } from "node:crypto";
import type { Order } from "@prisma/client";
type Reviewed = Pick<
  Order,
  "id" | "revision" | "priceAtCreation" | "status" | "assignedDriverId" | "scheduledDate"
>;
export function validMoney(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) < 21474836.47 &&
    Math.abs(Math.round(value * 100) - value * 100) < 1e-7
  );
}
export function cents(value: number) {
  // Legacy prices are rounded at the line level. New prices must already be cent-exact.
  if (!Number.isFinite(value) || Math.abs(value) >= 21474836.47)
    throw Error("Amount outside supported range");
  if (Math.abs(value) < 0.005) return 0;
  const [whole, fraction = ""] = Math.abs(value).toString().split(".");
  const digits = fraction.padEnd(3, "0");
  return (
    Math.sign(value) * (Number(whole) * 100 + Number(digits.slice(0, 2)) + (Number(digits[2]) >= 5 ? 1 : 0))
  );
}
export function review(storeId: string, driverId: string, start: string, end: string, orders: Reviewed[]) {
  const rows = orders
    .map((o) => [o.id, o.revision, cents(o.priceAtCreation), o.status, o.assignedDriverId, o.scheduledDate])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const digest = createHash("sha256")
    .update(JSON.stringify([storeId, driverId, start, end, rows]))
    .digest("hex");
  const totalCents = orders.reduce((n, o) => n + cents(o.priceAtCreation), 0);
  return { digest, totalCents, total: totalCents / 100 };
}
