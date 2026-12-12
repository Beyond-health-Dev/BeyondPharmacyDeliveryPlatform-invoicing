import type { ExternalDispatch } from "@prisma/client";
import { prisma } from "./db";
import { processInbox } from "./spokeInbox";
import { vancouverTodayKey, vancouverHour } from "./vancouverDate";
import { readStopEvidence, getSpokeTrackingUrl, deleteSpokeUnassignedStop, getSpokeConfig } from "./spoke";

const monitorSelect = {
  id: true,
  storeId: true,
  revision: true,
  patientName: true,
  patientId: true,
  idempotencyKey: true,
  status: true,
  holdState: true,
  workflowStep: true,
  needsReview: true,
  createdAt: true,
  submittedAt: true,
  scheduledDate: true,
  trackingLink: true,
  updatedAt: true,
  leaseUntil: true,
  sendToken: true,
  spokeStopId: true,
} as const;
type Monitored = Pick<ExternalDispatch, keyof typeof monitorSelect>;
export function dispatchProblem(
  d: Pick<
    ExternalDispatch,
    | "status"
    | "holdState"
    | "workflowStep"
    | "needsReview"
    | "createdAt"
    | "submittedAt"
    | "scheduledDate"
    | "trackingLink"
    | "updatedAt"
  >,
  now = new Date(),
) {
  const today = vancouverTodayKey(now);
  const day = d.scheduledDate.toISOString().slice(0, 10);
  if (d.holdState) return "Confirm withdrawal or physical return";
  if (d.workflowStep === "ROUTING_REVIEW")
    return "Check Anchor provider configuration before replacing this order";
  if (
    d.needsReview ||
    d.workflowStep === "CANCELLED_BUT_ACTIVE" ||
    d.workflowStep === "CANCEL_CLEANUP_FAILED"
  )
    return "Confirm stop with Anchor before replacement";
  if (["DELIVERED", "CANCELLED"].includes(d.status)) return null;
  if (d.status === "SCHEDULED" && day < today)
    return "Missed release. Check for a replacement before rescheduling";
  if (day > today) return null;
  if (["DISPATCH_FAILED", "DELIVERY_FAILED"].includes(d.status)) return "Review failed delivery";
  if (day < today || vancouverHour(now) >= 20) return "Incomplete at close. Contact Anchor";
  if (d.status === "SCHEDULED" && vancouverHour(now) >= 7) return "Scheduled release overdue";
  if ((d.status === "STOP_CREATED" || d.status === "PENDING") && +now - +d.updatedAt > 120000)
    return "Interrupted send. Check Anchor";
  if (
    ["SUBMITTED", "WEBHOOK_RECEIVED", "TRACKING_LINK_ADDED"].includes(d.status) &&
    +now - +(d.submittedAt ?? d.createdAt) >= 3600000
  )
    return "Unallocated for 60 minutes. Contact Anchor";
  if (["ALLOCATED", "IN_TRANSIT", "DEPARTED"].includes(d.status) && !d.trackingLink)
    return "Tracking link missing";
  return null;
}
async function recordWithdrawal(d: Monitored, revision: number, now: Date) {
  return prisma.$transaction(async (tx) => {
    const closed = await tx.externalDispatch.updateMany({
      where: { id: d.id, storeId: d.storeId, revision, status: d.status },
      data: {
        status: "CANCELLED",
        workflowStep: "HOLD_WITHDRAWN",
        holdState: null,
        resolvedAt: now,
        needsReview: false,
        sendToken: null,
        leaseUntil: null,
      },
    });
    if (!closed.count) return false;
    await tx.notification.updateMany({
      where: {
        storeId: d.storeId,
        incidentKey: { in: ["hold:" + d.storeId + ":" + d.id, "dispatch:" + d.id] },
      },
      data: { resolvedAt: now },
    });
    return true;
  });
}
export async function checkStop(d: Monitored, now = new Date()) {
  const where = { id: d.id, storeId: d.storeId, revision: d.revision };
  if (d.sendToken && d.leaseUntil && d.leaseUntil > now) return false;
  const withdrawn = d.holdState === "WITHDRAWAL_REQUESTED";
  if (
    withdrawn &&
    d.status === "SCHEDULED" &&
    !d.spokeStopId &&
    !d.sendToken &&
    d.workflowStep !== "SENDING"
  ) {
    return recordWithdrawal(d, d.revision, now);
  }
  if (withdrawn && d.status === "SUBMITTED" && d.spokeStopId?.startsWith("unassignedStops/")) {
    const claimed = await prisma.externalDispatch.updateMany({
      where,
      data: { holdState: "WITHDRAWAL_UNCONFIRMED", needsReview: true },
    });
    if (!claimed.count) return false;
    await deleteSpokeUnassignedStop(
      { ...getSpokeConfig(), maxAttempts: 1, timeoutMs: 3500 },
      { unassignedStopId: d.spokeStopId, idempotencyKey: d.idempotencyKey },
    );
    return recordWithdrawal(d, d.revision + 1, now);
  }
  if (withdrawn || d.holdState || d.status === "CANCELLED" || d.status === "DELIVERED") return false;
  if (d.status === "STOP_CREATED" && d.spokeStopId) {
    return !!(
      await prisma.externalDispatch.updateMany({
        where,
        data: {
          status: "SUBMITTED",
          submittedAt: now,
          leaseUntil: null,
          sendToken: null,
          workflowStep: "RECONCILED",
          needsReview: false,
        },
      })
    ).count;
  }
  const evidence = await readStopEvidence(d.spokeStopId, d.idempotencyKey, d.patientId);
  if (!evidence?.id) return false;
  const missing = ["PENDING", "DISPATCH_FAILED", "SCHEDULED"].includes(d.status);
  if (!missing && d.spokeStopId === evidence.id && !getSpokeTrackingUrl(evidence.trackingLink)) return false;
  return !!(
    await prisma.externalDispatch.updateMany({
      where,
      data: {
        trackingLink: getSpokeTrackingUrl(evidence.trackingLink) ?? undefined,
        spokeStopId: evidence.id,
        ...(missing
          ? {
              status: "SUBMITTED",
              submittedAt: now,
              sendToken: null,
              leaseUntil: null,
              needsReview: false,
              workflowStep: "RECONCILED",
            }
          : {}),
      },
    })
  ).count;
}
export async function sweep(now = new Date()) {
  const deadline = Date.now() + 48000;
  const stalledBefore = new Date(+now - 15 * 60000);
  // Preserve failed runs for investigation and show interruptions to staff.
  const [jobs, cleanup] = await Promise.all([
    prisma.generationRun.findMany({
      where: { status: "RUNNING", updatedAt: { lt: stalledBefore } },
      select: { id: true, storeId: true },
      take: 50,
    }),
    prisma.cleanupRun.findFirst({
      orderBy: { startedAt: "desc" },
      select: { id: true, state: true, startedAt: true },
    }),
  ]);
  for (const job of jobs) {
    await prisma.$transaction(async (tx) => {
      const changed = await tx.generationRun.updateMany({
        where: { id: job.id, status: "RUNNING" },
        data: { status: "INTERRUPTED" },
      });
      if (changed.count)
        await tx.notification.create({
          data: {
            storeId: job.storeId,
            type: "GENERATION_INCOMPLETE",
            message:
              "Recurring generation was interrupted. Check today’s orders before running Generate Today again.",
          },
        });
    });
  }
  if (
    cleanup &&
    (cleanup.state === "PARTIAL" || (cleanup.state === "RUNNING" && cleanup.startedAt < stalledBefore))
  ) {
    const branches = await prisma.store.findMany({ where: { isActive: true }, select: { id: true } });
    for (const branch of branches) {
      const incidentKey = "cleanup:" + branch.id;
      await prisma.notification.upsert({
        where: { incidentKey },
        create: {
          storeId: branch.id,
          incidentKey,
          type: "GENERATION_INCOMPLETE",
          message: "Data cleanup did not complete. Review the maintenance log and retry the job.",
        },
        update: { resolvedAt: null },
      });
    }
  } else if (cleanup?.state === "COMPLETE") {
    await prisma.notification.updateMany({
      where: { incidentKey: { startsWith: "cleanup:" }, resolvedAt: null },
      data: { resolvedAt: now },
    });
  }
  const waiting = await prisma.spokeInbox.findMany({
    where: { state: "PENDING", nextAttemptAt: { lte: now } },
    orderBy: { nextAttemptAt: "asc" },
    take: 60,
  });
  for (const item of waiting) {
    if (Date.now() > deadline) break;
    try {
      await processInbox(item.fingerprint, item.payload);
    } catch {
      await prisma.spokeInbox.update({
        where: { fingerprint: item.fingerprint },
        data: { attempts: { increment: 1 }, nextAttemptAt: new Date(+now + 120000) },
      });
    }
  }
  // Close resolved monitoring incidents even when the stop is no longer in the sweep.
  await prisma.$executeRawUnsafe(
    'UPDATE "Notification" n SET "resolvedAt"=now() FROM "ExternalDispatch" d WHERE n."incidentKey"=\'dispatch:\'||d.id AND n."storeId"=d."storeId" AND n."resolvedAt" IS NULL AND d.status IN (\'CANCELLED\',\'DELIVERED\') AND d."holdState" IS NULL AND NOT d."needsReview" AND d."resolvedAt" IS NOT NULL',
  );
  const rows = await prisma.externalDispatch.findMany({
    where: {
      priorDayReview: false,
      store: { isActive: true },
      provider: "SPOKE",
      AND: [
        {
          OR: [
            { status: { notIn: ["CANCELLED", "DELIVERED"] } },
            { needsReview: true },
            { holdState: { not: null } },
            { workflowStep: { in: ["CANCEL_CLEANUP_FAILED", "CANCELLED_BUT_ACTIVE"] } },
          ],
        },
        { OR: [{ nextCheckAt: null }, { nextCheckAt: { lte: now } }] },
      ],
    },
    orderBy: [{ nextCheckAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
    take: 500,
    select: monitorSelect,
  });
  const checks = rows.map((row) => {
    const stale =
      (!!row.leaseUntil && row.leaseUntil <= now) ||
      (row.workflowStep === "SENDING" && +now - +row.updatedAt > 120000);
    const problem = stale
      ? "Send interrupted. Verify the stop before replacement"
      : dispatchProblem(row, now);

    // Holds already have a dedicated, actionable return task.
    const message = problem && !row.holdState ? problem + " · " + row.patientName + " · " + row.id : null;
    const priority =
      row.holdState === "WITHDRAWAL_REQUESTED" && ["SCHEDULED", "SUBMITTED"].includes(row.status)
        ? 0
        : row.holdState || ["CANCELLED", "DELIVERED"].includes(row.status)
          ? null
          : stale || row.status === "STOP_CREATED" || (row.status === "PENDING" && problem)
            ? 1
            : !row.trackingLink && row.spokeStopId
              ? 2
              : null;
    return { row, stale, message, priority };
  });
  // Preserve oldest-first ordering within a priority. Rotate the remaining
  // lookups ahead of rows already checked, even when a link never appears.
  const candidates = checks
    .filter((c) => c.priority !== null)
    .sort((a, b) => a.priority! - b.priority!)
    .slice(0, 10);
  const selected = new Set(candidates.map((c) => c.row.id));
  const batch = checks.map(({ row, stale, message, priority }, position) => ({
    id: row.id,
    revision: row.revision,
    stale,
    message,
    // Use the current queue position to break ties. Resetting all deferred
    // rows to the same timestamp would keep sorting the same IDs first.
    due: new Date(+now + (priority !== null && !selected.has(row.id) ? 60000 : 240000) + position),
  }));
  // Updating the monitor timestamp and its Activity incident is atomic. A
  // more recent webhook or a concurrent sweep wins without a stale alert.
  const checked = batch.length
    ? await prisma.$queryRaw<{ id: string }[]>`
    WITH input AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
        AS x(id text, revision int, stale boolean, message text, due timestamp)
    ), checked AS (
      UPDATE "ExternalDispatch" d
      SET "nextCheckAt"=x.due, "needsReview"=(d."needsReview" OR x.stale)
      FROM input x
      WHERE d.id=x.id AND d.revision=x.revision
        AND (d."nextCheckAt" IS NULL OR d."nextCheckAt"<=${now})
      RETURNING d.id,d."storeId",x.message
    ), resolved AS (
      UPDATE "Notification" n SET "resolvedAt"=${now}
      FROM checked c
      WHERE n."incidentKey"='dispatch:'||c.id AND n."storeId"=c."storeId"
        AND n."resolvedAt" IS NULL AND c.message IS NULL
    ), opened AS (
      INSERT INTO "Notification" AS n(id,"storeId","incidentKey",type,message,"createdAt")
      SELECT gen_random_uuid()::text,c."storeId",'dispatch:'||c.id,'SPOKE_DISPATCH_STALLED',c.message,${now}
      FROM checked c WHERE c.message IS NOT NULL
      ON CONFLICT ("incidentKey") DO UPDATE SET message=EXCLUDED.message,
        "isRead"=false,"resolvedAt"=NULL,"createdAt"=EXCLUDED."createdAt"
      WHERE n."storeId"=EXCLUDED."storeId" AND
        (n."resolvedAt" IS NOT NULL OR n.message IS DISTINCT FROM EXCLUDED.message)
    ) SELECT id FROM checked
  `
    : [];
  const claimed = new Set(checked.map((row) => row.id));
  let reads = 0;
  for (const { row } of candidates) {
    if (Date.now() >= deadline) break;
    if (!claimed.has(row.id)) continue;
    reads++;
    try {
      await checkStop(row, now);
    } catch {
      // Retry reads only. Never infer withdrawal from a 404.
    }
  }
  const pending = await prisma.spokeInbox.count({
    where: { state: "PENDING", receivedAt: { lte: new Date(+now - 900000) } },
  });
  if (pending) console.warn("[Spoke] Unmatched event count", pending);
  return { examined: rows.length, reads, pending };
}
