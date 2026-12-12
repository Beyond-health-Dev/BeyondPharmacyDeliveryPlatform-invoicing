import { prisma } from "./db";
import { vancouverHour, vancouverTodayKey } from "./vancouverDate";

export async function deliveryVersion(storeId: string, audience = "") {
  const feed = await prisma.deliveryFeed.findUnique({ where: { storeId_audience: { storeId, audience } } });
  const now = new Date();
  return [vancouverTodayKey(now), vancouverHour(now), String(feed?.version ?? 0)].join(".");
}
