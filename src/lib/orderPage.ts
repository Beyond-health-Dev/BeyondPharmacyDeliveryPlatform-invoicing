import { z } from "zod";

const boundary = z.tuple([
  z.string().datetime(),
  z.string().datetime(),
  z.boolean(),
  z.string().min(1).max(160),
]);
export function orderPageLimit(value?: string) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(200, n) : 100;
}
export function orderCursor(row: {
  scheduledDate: string;
  createdAt: string;
  id: string;
  externalDispatchId: string | null;
}) {
  return Buffer.from(
    JSON.stringify([
      row.scheduledDate,
      row.createdAt,
      !!row.externalDispatchId,
      row.externalDispatchId ?? row.id,
    ]),
  ).toString("base64url");
}
// Both sources use the same descending dates, then internal before courier.
// Within a source preserve the database's ID collation, including ties.
export const orderPageSort = [
  { scheduledDate: "desc" as const },
  { createdAt: "desc" as const },
  { id: "desc" as const },
];
export function afterOrderCursor(token: string | undefined, external: boolean) {
  if (!token || token.length > 768) return {};
  try {
    const [day, time, other, id] = boundary.parse(
      JSON.parse(Buffer.from(token, "base64url").toString("utf8")),
    );
    const scheduledDate = new Date(day),
      createdAt = new Date(time);
    return {
      OR: [
        { scheduledDate: { lt: scheduledDate } },
        { scheduledDate, createdAt: { lt: createdAt } },
        ...(external === other
          ? [{ scheduledDate, createdAt, id: { lt: id } }]
          : external
            ? [{ scheduledDate, createdAt }]
            : []),
      ],
    };
  } catch {
    return {};
  }
}
