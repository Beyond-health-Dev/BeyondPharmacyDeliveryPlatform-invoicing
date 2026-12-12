import type { ExternalDispatch } from "@prisma/client";
import { prisma } from "./db";
import { processInbox } from "./spokeInbox";
import { vancouverTodayKey, vancouverHour } from "./vancouverDate";
import { readStopEvidence, getSpokeTrackingUrl, deleteSpokeUnassignedStop, getSpokeConfig } from "./spoke";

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
async function recordWithdrawal(d: ExternalDispatch, revision: number, now: Date) {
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
export async function checkStop(d: ExternalDispatch, now = new Date()) {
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
  });
  let reads = 0;
  for (const row of rows) {
    const stale =
      (!!row.leaseUntil && row.leaseUntil <= now) ||
      (row.workflowStep === "SENDING" && +now - +row.updatedAt > 120000);
    const problem = stale
      ? "Send interrupted. Verify the stop before replacement"
      : dispatchProblem(row, now);
    const incidentKey = "dispatch:" + row.id;
    if (problem) {
      const message = problem + " · " + row.patientName + " · " + row.id;
      const old = await prisma.notification.findUnique({ where: { incidentKey } });
      if (!old || old.message !== message || old.resolvedAt)
        await prisma.notification.upsert({
          where: { incidentKey },
          create: { storeId: row.storeId, incidentKey, message, type: "SPOKE_DISPATCH_STALLED" },
          update: { message, isRead: false, resolvedAt: null },
        });
    } else {
      await prisma.notification.updateMany({
        where: { incidentKey, resolvedAt: null },
        data: { resolvedAt: now },
      });
    }
    if (
      stale ||
      row.holdState === "WITHDRAWAL_REQUESTED" ||
      row.status === "STOP_CREATED" ||
      (row.status === "PENDING" && problem) ||
      (!row.trackingLink && row.spokeStopId && row.status !== "CANCELLED")
    ) {
      if (reads < 10 && Date.now() < deadline) {
        reads++;
        try {
          await checkStop(row, now);
        } catch {
          /* Retry the read only. Never infer removal from 404. */
        }
      }
    }
    // Bookkeeping must not increment the delivery revision or keep an expired send alive.
    await prisma.$executeRawUnsafe(
      'UPDATE "ExternalDispatch" SET "nextCheckAt"=$1, "needsReview"= ("needsReview" OR $2) WHERE id=$3 AND revision=$4',
      new Date(+now + 240000),
      stale,
      row.id,
      row.revision,
    );
    if (Date.now() > deadline) break;
  }
  const pending = await prisma.spokeInbox.count({
    where: { state: "PENDING", receivedAt: { lte: new Date(+now - 900000) } },
  });
  if (pending) console.warn("[Spoke] Unmatched event count", pending);
  return { examined: rows.length, reads, pending };
}
