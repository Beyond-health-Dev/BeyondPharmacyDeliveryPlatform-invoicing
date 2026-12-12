import cron from "node-cron";
import { deliveryRetentionBoundary } from "./vancouverDate";
import { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { IN_FLIGHT_STEP } from "./externalDispatchStatus";
import { DeliveryPersonIndex } from "./recurringDuplicateGuard";
import { hasRecurringSkipForDate, isVacationHoldActive } from "./recurringHolds";
import { getSpokeProviderUserIds } from "./spoke";
import {
  buildRecurringSpokeIdempotencyKey,
  dispatchOrderToSpoke,
  isSelectedSpokeProvider,
} from "./spokeDispatch";

const DELIVERY_TIME_ZONE = "America/Vancouver";
const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000;
// Stop the generation run before the platform's 60s function limit kills it
// mid-loop (Spoke's 5 req/s write cap makes large dispatch batches slow).
const GENERATION_TIME_BUDGET_MS = 50_000;

let initialized = false;

export function initCronJobs() {
  if (initialized) return;
  initialized = true;

  if (process.env.VERCEL === "1") {
    console.log(
      "[CRON] Skipping in-process schedulers on Vercel; Vercel Cron handles generation and cleanup.",
    );
  } else {
    cron.schedule("*/5 * * * *", async () => {
      await (await import("./reconcile")).sweep();
    });
    // Run every day at 6:00 AM to generate orders from recurring templates
    cron.schedule(
      "0 6 * * *",
      async () => {
        console.log("[CRON] Generating recurring orders...");
        await generateRecurringOrders();
      },
      { timezone: DELIVERY_TIME_ZONE },
    );

    // Run every day at 2:00 AM to purge old invoiced records (two calendar months).
    // On Vercel this timer would never fire (instances are frozen between
    // requests), so the /api/cron/purge route + Vercel Cron handles it there.
    cron.schedule("0 2 * * *", async () => {
      console.log("[CRON] Running two-month delivery cleanup...");
      await purgeOldInvoicedOrders();
    });
  }

  console.log("[CRON] Recurring order scheduler initialized");
  console.log("[CRON] Data retention cleanup scheduler initialized");
}

interface DeliveryDateInfo {
  dateKey: string;
  dayOfWeek: number;
  dayStart: Date;
  nextDayStart: Date;
  weekStart: Date;
  weekEnd: Date;
}

interface DriverCandidate {
  id: string;
  role: string;
  isActive: boolean;
  storeId: string | null;
  name?: string;
  email?: string;
}

interface RecurrenceSchedule {
  recurrenceIntervalWeeks: number;
  recurrenceAnchorDate: Date;
}

export interface RecurringGenerationResult {
  dateKey: string;
  // Waiting (later-dated) Anchor orders this run sent, before the profiles.
  released: number;
  total: number;
  due: number;
  created: number;
  existing: number;
  skipped: number;
  unprocessed: number;
  failed?: number;
  misconfigured?: number;
  held?: number;
  duplicate?: number;
}

export function getVancouverDeliveryDateInfo(now = new Date()): DeliveryDateInfo {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: DELIVERY_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  }).formatToParts(now);

  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const dateKey = `${part("year")}-${part("month")}-${part("day")}`;
  const dayStart = new Date(`${dateKey}T00:00:00.000Z`);
  const nextDayStart = new Date(dayStart);
  nextDayStart.setUTCDate(nextDayStart.getUTCDate() + 1);

  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const dayOfWeek = weekdayMap[part("weekday")] ?? dayStart.getUTCDay();

  const weekStart = new Date(dayStart);
  weekStart.setUTCDate(weekStart.getUTCDate() - dayOfWeek);
  const weekEnd = new Date(weekStart);
  weekEnd.setUTCDate(weekEnd.getUTCDate() + 7);

  return { dateKey, dayOfWeek, dayStart, nextDayStart, weekStart, weekEnd };
}

export function isVancouverSixAmWindow(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: DELIVERY_TIME_ZONE,
    hour: "2-digit",
    hour12: false,
  }).formatToParts(now);

  return parts.find((p) => p.type === "hour")?.value === "06";
}

// Staff press Generate to send a waiting Anchor order that missed 6 AM, so
// those come first.
export function formatGenerationMessage(result: RecurringGenerationResult) {
  const released =
    result.released > 0
      ? `${result.released} waiting Anchor order${result.released === 1 ? "" : "s"} sent. `
      : "";
  return `${released}${formatProfileMessage(result)}`;
}

function formatProfileMessage(result: RecurringGenerationResult) {
  if (result.failed || result.misconfigured)
    return (
      result.created +
      " created · " +
      (result.failed ?? 0) +
      " failed · " +
      (result.misconfigured ?? 0) +
      " routing errors. Review Activity and Orders before retrying."
    );
  if (result.held && !result.created && !result.unprocessed)
    return result.held + " held · " + result.existing + " already active.";
  if (result.unprocessed > 0) {
    return `${result.created} order${result.created === 1 ? "" : "s"} generated before the time limit — ${result.unprocessed} profile(s) remaining. Click "Generate Today's Orders" again to continue.`;
  }

  if (result.created > 0) {
    return `${result.created} order${result.created === 1 ? "" : "s"} generated for today.`;
  }

  if (result.existing > 0) {
    return "Today's recurring orders have already been generated.";
  }

  return "No recurring orders are due today.";
}

function parseActiveDays(value: string) {
  try {
    const parsed = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      parsed.every((d) => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6)
    ) {
      return parsed as number[];
    }
  } catch {
    // Invalid JSON is handled by skipping the affected recurring order.
  }

  return null;
}

function validDriverId(driver: DriverCandidate | null | undefined, storeId: string) {
  if (!driver) return null;
  if (driver.role !== "DRIVER" || !driver.isActive || driver.storeId !== storeId) {
    return null;
  }
  return driver.id;
}

function utcWeekStart(date: Date) {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  start.setUTCDate(start.getUTCDate() - start.getUTCDay());
  return start;
}

export function isRecurringScheduleDue(
  recurring: RecurrenceSchedule,
  deliveryDate: Pick<DeliveryDateInfo, "weekStart">,
) {
  const interval = recurring.recurrenceIntervalWeeks;
  if (interval <= 1) return true;

  const anchorWeekStart = utcWeekStart(recurring.recurrenceAnchorDate);
  const weeksSinceAnchor = Math.floor(
    (deliveryDate.weekStart.getTime() - anchorWeekStart.getTime()) / MS_PER_WEEK,
  );

  return weeksSinceAnchor >= 0 && weeksSinceAnchor % interval === 0;
}

export interface RecurringGenerationOptions {
  storeId?: string;
  profileId?: string;
  // Wall-clock budget for the whole run; the loop stops cleanly when exceeded.
  timeBudgetMs?: number;
  // The caller will automatically start a continuation run — switches the
  // incomplete-notification wording from "click to continue" to "auto-continuing".
  autoContinuing?: boolean;
  // The stalled-dispatch watchdog must run at most once per day (first cron
  // leg); continuations and manual re-runs pass false to avoid duplicate alerts.
  runStallWatchdog?: boolean;
  // Whether a budget stop creates a "Generation Incomplete" notification.
  notifyOnIncomplete?: boolean;
}

export async function generateRecurringOrders(
  now = new Date(),
  opts: RecurringGenerationOptions = {},
): Promise<RecurringGenerationResult> {
  const deliveryDate = getVancouverDeliveryDateInfo(now);
  if (!opts.storeId) {
    const stores = await prisma.store.findMany({ where: { isActive: true }, select: { id: true } });
    const totals: RecurringGenerationResult = {
      dateKey: deliveryDate.dateKey,
      total: 0,
      due: 0,
      created: 0,
      existing: 0,
      skipped: 0,
      released: 0,
      unprocessed: 0,
      failed: 0,
      misconfigured: 0,
      held: 0,
      duplicate: 0,
    };
    for (const store of stores) {
      const result = await generateRecurringOrders(now, {
        ...opts,
        storeId: store.id,
        timeBudgetMs: Math.floor((opts.timeBudgetMs ?? GENERATION_TIME_BUDGET_MS) / stores.length),
      });
      for (const k of [
        "total",
        "due",
        "created",
        "existing",
        "skipped",
        "released",
        "unprocessed",
        "failed",
        "misconfigured",
        "held",
        "duplicate",
      ] as const)
        totals[k] = (totals[k] ?? 0) + (result[k] ?? 0);
    }
    return totals;
  }
  const run = await prisma.generationRun.create({
    data: { storeId: opts.storeId, serviceDate: deliveryDate.dayStart },
  });
  const timeBudgetMs = opts.timeBudgetMs ?? GENERATION_TIME_BUDGET_MS;
  // Budget covers the whole run (deferred-dispatch release + generation loop).
  const startedAt = Date.now();
  const scope = { storeId: opts.storeId, store: { isActive: true } };

  // Batch: auto-clear all expired holds in one query
  const clearedHolds = await prisma.recurringOrder.updateMany({
    where: { ...scope, id: opts.profileId, isOnHold: true, holdEnd: { lt: deliveryDate.dayStart } },
    data: { isOnHold: false, holdStart: null, holdEnd: null },
  });
  if (clearedHolds.count > 0) {
    console.log(`[CRON] Auto-cleared ${clearedHolds.count} expired vacation holds`);
  }

  // Only release the intended service day. The reconciler monitors missed work.
  const releaseFailures: string[] = [];
  const releasedDispatches = opts.profileId
    ? 0
    : await releaseDueSpokeDispatches(
        deliveryDate,
        opts.storeId,
        startedAt + Math.floor(timeBudgetMs / 3),
        releaseFailures,
      );
  if (releasedDispatches > 0) {
    console.log(`[CRON] Released ${releasedDispatches} scheduled Spoke dispatch(es)`);
  }

  // Active recurring orders whose vacation hold (if any) doesn't cover today.
  // A hold set ahead of time must not stop the deliveries before it starts.
  const activeRecurringOrders = await prisma.recurringOrder.findMany({
    where: { ...scope, id: opts.profileId, isActive: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: {
      assignedDriver: {
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          isActive: true,
          storeId: true,
        },
      },
      deliveryZone: {
        include: {
          defaultDriver: {
            select: { id: true, role: true, isActive: true, storeId: true, name: true, email: true },
          },
        },
      },
      store: true,
      skips: {
        where: {
          skipDate: { gte: deliveryDate.weekStart, lt: deliveryDate.weekEnd },
        },
      },
    },
  });

  const recurringOrders = activeRecurringOrders.filter(
    (recurring) => !isVacationHoldActive(recurring, deliveryDate.dayStart),
  );

  // Batch dedup: fetch all today's orders from recurring templates in one query
  const existingOrders = await prisma.order.findMany({
    where: {
      ...scope,
      recurringOrderId: { not: null },
      scheduledDate: { gte: deliveryDate.dayStart, lt: deliveryDate.nextDayStart },
    },
    select: { recurringOrderId: true },
  });
  const existingSet = new Set(existingOrders.map((o) => o.recurringOrderId));

  // Person-level dedup seed: EVERY live delivery already scheduled for today,
  // regardless of source. A deferred manual Spoke order released minutes before
  // this loop (or a manual in-house order entered yesterday for today) is
  // invisible to the id-based dedup sets above — on Jul 10 2026 that produced
  // double deliveries for three patients (manual stop + recurring stop).
  const todaysLiveOrders = await prisma.order.findMany({
    where: {
      ...scope,
      status: { not: "CANCELLED" },
      scheduledDate: { gte: deliveryDate.dayStart, lt: deliveryDate.nextDayStart },
    },
    select: {
      storeId: true,
      patientId: true,
      patientName: true,
      patientPhone: true,
      deliveryAddress: true,
      deliveryCity: true,
      deliveryPostalCode: true,
    },
  });

  // Profiles with a live Spoke dispatch today are also "handled": after an
  // Anchor → in-house reassignment mid-day, regenerating must not create a
  // duplicate in-house order while the Spoke stop is still active. Cancelled
  // and failed dispatches don't block, so the cancel-then-regenerate flow and
  // failed-dispatch retries keep working.
  const todaysLiveDispatches = await prisma.externalDispatch.findMany({
    where: {
      ...scope,
      provider: "SPOKE",
      scheduledDate: { gte: deliveryDate.dayStart, lt: deliveryDate.nextDayStart },
      status: { notIn: ["CANCELLED", "DISPATCH_FAILED"] },
    },
    select: {
      idempotencyKey: true,
      storeId: true,
      patientId: true,
      patientName: true,
      patientPhone: true,
      deliveryAddress: true,
      deliveryCity: true,
      deliveryPostalCode: true,
    },
  });
  // Preserve old seller references for late events. Only an explicitly
  // confirmed resume may allocate a new key after withdrawal.
  const approvals = await prisma.externalDispatch.findMany({
    where: {
      ...scope,
      scheduledDate: deliveryDate.dayStart,
      profileId: { not: null },
      status: "CANCELLED",
      workflowStep: "RESTORE_APPROVED",
      needsReview: false,
    },
    select: { id: true, profileId: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const approved = new Map(approvals.map((row) => [row.profileId, row.id]));
  const spokeHandledSet = new Set(
    todaysLiveDispatches
      .filter((d) => d.idempotencyKey.startsWith("recurring:"))
      .map((d) => d.idempotencyKey.split(":")[1])
      .filter(Boolean),
  );

  // Bucket today's already-live deliveries (orders + dispatches, any source)
  // by store for the fuzzy person match.
  const preexistingPeopleByStore = new DeliveryPersonIndex();
  for (const row of [...todaysLiveOrders, ...todaysLiveDispatches]) {
    preexistingPeopleByStore.add(row.storeId, row);
  }

  // Fail closed if the Spoke provider configuration goes missing: anyone who
  // has ever been the selected provider on a dispatch is a known Spoke
  // provider. If SPOKE_PROVIDER_USER_IDS no longer contains them (unset,
  // typo'd, redeploy accident), generating an internal order for that driver
  // would silently strand deliveries on an account nobody logs into.
  const configuredSpokeProviderIds = getSpokeProviderUserIds();
  const registeredProviders = await prisma.user.findMany({
    where: { storeId: opts.storeId, provider: "SPOKE" },
    select: { id: true },
  });
  const unconfiguredSpokeProviderIds = new Set(
    registeredProviders.map((row) => row.id).filter((id) => !configuredSpokeProviderIds.has(id)),
  );
  const misconfiguredByStore = new Map<string, number>();

  let created = 0;
  let failed = 0,
    held = activeRecurringOrders.filter(
      (r) =>
        isVacationHoldActive(r, deliveryDate.dayStart) &&
        parseActiveDays(r.activeDays)?.includes(deliveryDate.dayOfWeek) &&
        isRecurringScheduleDue(r, deliveryDate),
    ).length,
    duplicate = 0;
  let due = held;
  let existing = 0;
  let skipped = 0;
  let unprocessed = 0;
  let processedCount = 0;
  // De-dup identical recurring profiles that are due today. Bucketed by store so the
  // fuzzy match only runs against same-store candidates instead of every profile seen.
  const seenDueByStore = new DeliveryPersonIndex();

  const chunk: Prisma.OrderCreateManyInput[] = [];
  const failedProfiles: string[] = [];
  const deferredProfiles: string[] = [];
  const sends: Array<{ profileId: string; send: () => Promise<void> }> = [];

  async function flush(batch: Prisma.OrderCreateManyInput[]): Promise<void> {
    if (!batch.length) return;
    if (Date.now() - startedAt > timeBudgetMs) {
      deferredProfiles.push(...batch.flatMap((r) => (r.recurringOrderId ? [r.recurringOrderId] : [])));
      unprocessed += batch.length;
      return;
    }
    try {
      const saved = await prisma.order.createManyAndReturn({
        data: batch,
        skipDuplicates: true,
        select: { recurringOrderId: true },
      });
      created += saved.length;
      existing += batch.length - saved.length;
    } catch (error) {
      // A business rule trigger may reject one row between selection and
      // insert. Postgres rolls the entire statement back. Isolate that row.
      if (batch.length > 1) {
        const mid = Math.floor(batch.length / 2);
        await flush(batch.slice(0, mid));
        await flush(batch.slice(mid));
      } else if (String(error).includes("DUPLICATE_DELIVERY")) {
        duplicate++;
        skipped++;
      } else if (String(error).includes("PROFILE_HELD")) {
        held++;
        skipped++;
      } else {
        failed++;
        skipped++;
        failedProfiles.push(batch[0].recurringOrderId!);
      }
    }
  }

  for (const recurring of recurringOrders) {
    // Stop cleanly before the platform kills the function mid-loop. The dedup
    // sets + Spoke idempotency keys make a re-run resume exactly where this
    // left off, so nothing is lost — staff just need to know to re-run.
    if (Date.now() - startedAt > timeBudgetMs) {
      deferredProfiles.push(...recurringOrders.slice(processedCount).map((p) => p.id));
      unprocessed += recurringOrders.length - processedCount;
      console.warn(
        `[CRON] Generation time budget reached — ${unprocessed} profile(s) left unprocessed; ${
          opts.autoContinuing
            ? "a continuation run will pick them up"
            : 're-run "Generate Today\'s Orders" to continue'
        }`,
      );
      if (opts.notifyOnIncomplete !== false) {
        const message = opts.autoContinuing
          ? `Recurring order generation hit its time limit with ${unprocessed} profile(s) remaining — an automatic continuation has started. If this alert keeps appearing without the count going down, click "Generate Today's Orders".`
          : `Recurring order generation ran out of time — ${unprocessed} profile(s) not yet processed. Click "Generate Today's Orders" to continue where it left off.`;
        const remainingStoreIds = new Set(recurringOrders.slice(processedCount).map((r) => r.storeId));
        for (const storeId of remainingStoreIds) {
          try {
            await prisma.notification.create({
              data: { type: "GENERATION_INCOMPLETE", message, storeId },
            });
          } catch (notifyErr) {
            console.error(
              "[CRON] Failed to record incomplete-generation notification:",
              notifyErr instanceof Error ? notifyErr.name : "OperationError",
            );
          }
        }
      }
      break;
    }
    processedCount++;

    // Parse activeDays and check if today is a delivery day
    const activeDays = parseActiveDays(recurring.activeDays);
    if (!activeDays) {
      console.warn(`[CRON] Skipping recurring order for ${recurring.id} (invalid activeDays)`);
      failed++;
      failedProfiles.push(recurring.id);
      skipped++;
      continue;
    }
    if (!activeDays.includes(deliveryDate.dayOfWeek)) continue;
    if (!isRecurringScheduleDue(recurring, deliveryDate)) continue;

    due++;

    const recurringPerson = {
      storeId: recurring.storeId,
      patientId: recurring.patientId,
      patientName: recurring.patientName,
      patientPhone: recurring.patientPhone,
      deliveryAddress: recurring.deliveryAddress,
      deliveryCity: recurring.deliveryCity,
      deliveryPostalCode: recurring.deliveryPostalCode,
    };
    if (seenDueByStore.find(recurring.storeId, recurringPerson)) {
      skipped++;
      duplicate++;
      continue;
    }
    seenDueByStore.add(recurring.storeId, recurringPerson);

    // One-day holds from the calendar, and Skip This Week.
    if (hasRecurringSkipForDate(recurring.skips, deliveryDate)) {
      held++;
      console.log(`[CRON] Skipping recurring order for ${recurring.id} (skip record exists)`);
      skipped++;
      continue;
    }

    // Batch dedup check (no per-order query)
    if (existingSet.has(recurring.id)) {
      console.log(`[CRON] Order already exists for ${recurring.id} today`);
      existing++;
      continue;
    }

    // A live delivery for this person/address already exists today from ANY
    // source — e.g. a deferred manual Spoke order released this same morning,
    // or a manual in-house order entered yesterday for today. Don't deliver
    // twice via the profile. (A profile at a DIFFERENT address still generates
    // — the fuzzy match requires the address to agree.)
    if (preexistingPeopleByStore.find(recurring.storeId, recurringPerson)) {
      console.log(
        `[CRON] Skipping ${recurring.id} — a live delivery for this person/address already exists today`,
      );
      existing++;
      continue;
    }

    if (!recurring.deliveryZone.isActive || recurring.deliveryZone.storeId !== recurring.storeId) {
      failed++;
      failedProfiles.push(recurring.id);
      continue;
    }
    const effective = validDriverId(recurring.assignedDriver, recurring.storeId)
      ? recurring.assignedDriver
      : recurring.deliveryZone.defaultDriver;
    const selectedDriverId = validDriverId(effective, recurring.storeId);

    if (isSelectedSpokeProvider(selectedDriverId)) {
      // Queue the handoff only after applying identity and hold precedence.
      // Fast internal inserts must finish even when Anchor is slow.
      sends.push({
        profileId: recurring.id,
        send: async () => {
          try {
            const result = await dispatchOrderToSpoke({
              idempotencyKey:
                buildRecurringSpokeIdempotencyKey(recurring.id, deliveryDate.dateKey) +
                (approved.has(recurring.id) ? ":after:" + approved.get(recurring.id) : ""),
              patientId: recurring.patientId,
              store: {
                id: recurring.store.id,
                slug: recurring.store.slug,
                name: recurring.store.name,
              },
              selectedProviderUser: effective
                ? {
                    id: effective.id,
                    name: effective.name ?? "Anchor",
                    email: effective.email ?? "",
                  }
                : null,
              patientName: recurring.patientName,
              patientPhone: recurring.patientPhone,
              deliveryAddress: recurring.deliveryAddress,
              deliveryCity: recurring.deliveryCity,
              deliveryPostalCode: recurring.deliveryPostalCode,
              deliveryAddressId: null,
              deliveryZoneId: recurring.deliveryZoneId,
              deliveryZoneName: recurring.deliveryZone.name,
              priceAtCreation: recurring.deliveryZone.price,
              instructions: recurring.instructions,
              scheduledDate: deliveryDate.dayStart,
              scheduledDateKey: deliveryDate.dateKey,
              createdById: recurring.createdById,
            });

            existingSet.add(recurring.id);
            if (result.alreadyDispatched) {
              existing++;
              console.log(`[CRON] Spoke dispatch already exists for ${recurring.id} today`);
            } else {
              created++;
              console.log(`[CRON] Sent recurring order for ${recurring.id} (${recurring.storeId}) to Spoke`);
            }
          } catch (err) {
            failed++;
            failedProfiles.push(recurring.id);
            console.warn(
              `[CRON] Failed to send recurring order for ${recurring.id} to Spoke:`,
              err instanceof Error ? err.name : "OperationError",
            );
            skipped++;
            // Surface the miss to pharmacy staff — a log line alone means this
            // patient's delivery is silently lost for the day.
            try {
              await prisma.notification.create({
                data: {
                  type: "SPOKE_DISPATCH_FAILED",
                  message: `Today's recurring order for ${recurring.patientName} (${recurring.deliveryAddress}, ${recurring.deliveryCity}) needs review. Check Orders and confirm the stop with Anchor before retrying.`,
                  storeId: recurring.storeId,
                },
              });
            } catch (notifyErr) {
              console.error(
                "[CRON] Failed to record Spoke dispatch failure notification:",
                notifyErr instanceof Error ? notifyErr.name : "OperationError",
              );
            }
          }
        },
      });
      continue;
    }

    if (recurring.assignedDriverId && !selectedDriverId) {
      console.warn(
        `[CRON] Recurring profile for ${recurring.id} has an invalid assigned driver (${recurring.assignedDriverId}) — falling back to the zone default`,
      );
    }

    // A live Spoke dispatch already covers today for this profile (it was
    // Spoke-assigned when dispatched). Don't create a duplicate in-house order.
    if (spokeHandledSet.has(recurring.id)) {
      console.log(`[CRON] Skipping ${recurring.id} — a live Spoke dispatch already exists today`);
      existing++;
      continue;
    }

    // Priority: recurring order's selected non-Spoke driver > zone's default driver > PENDING
    const driverId =
      selectedDriverId ?? validDriverId(recurring.deliveryZone.defaultDriver, recurring.storeId);
    const status = driverId ? "ASSIGNED" : "PENDING";

    // Fail closed: this driver has Spoke dispatch history but is missing from
    // the configured provider list — an internal order here would silently
    // strand the delivery. Skip and alert instead.
    if (driverId && unconfiguredSpokeProviderIds.has(driverId)) {
      console.error(
        `[CRON] NOT generating internal order for ${recurring.id} — driver ${driverId} has Spoke dispatch history but is missing from SPOKE_PROVIDER_USER_IDS`,
      );
      misconfiguredByStore.set(recurring.storeId, (misconfiguredByStore.get(recurring.storeId) ?? 0) + 1);
      skipped++;
      continue;
    }

    chunk.push({
      patientId: recurring.patientId,
      patientName: recurring.patientName,
      patientPhone: recurring.patientPhone,
      deliveryAddress: recurring.deliveryAddress,
      deliveryCity: recurring.deliveryCity,
      deliveryPostalCode: recurring.deliveryPostalCode,
      deliveryZoneId: recurring.deliveryZoneId,
      deliveryZoneName: recurring.deliveryZone.name,
      priceAtCreation: recurring.deliveryZone.price,
      instructions: recurring.instructions,
      status,
      assignedDriverId: driverId,
      scheduledDate: deliveryDate.dayStart,
      recurringOrderId: recurring.id,
      createdById: recurring.createdById,
      storeId: recurring.storeId,
    });
    if (chunk.length === 100) await flush(chunk.splice(0));
  }
  await flush(chunk);
  for (const job of sends) {
    if (Date.now() + 9000 > startedAt + timeBudgetMs) {
      deferredProfiles.push(job.profileId);
      unprocessed++;
      continue;
    }
    await job.send();
  }

  for (const [storeId, count] of misconfiguredByStore) {
    try {
      await prisma.notification.create({
        data: {
          type: "GENERATION_INCOMPLETE",
          message: `${count} Anchor deliver${count === 1 ? "y was" : "ies were"} NOT generated — the assigned driver has Spoke dispatch history but is missing from SPOKE_PROVIDER_USER_IDS. Fix the configuration and click "Generate Today's Orders".`,
          storeId,
        },
      });
    } catch (notifyErr) {
      console.error(
        "[CRON] Failed to record routing-configuration notification:",
        notifyErr instanceof Error ? notifyErr.name : "OperationError",
      );
    }
  }

  console.log(`[CRON] Generated ${created} recurring orders for ${deliveryDate.dateKey}`);
  const remaining = opts.profileId
    ? 0
    : await prisma.externalDispatch.count({
        where: {
          storeId: opts.storeId,
          scheduledDate: deliveryDate.dayStart,
          status: "SCHEDULED",
          sendToken: null,
          needsReview: false,
          holdState: null,
        },
      });
  unprocessed += remaining;
  const result = {
    dateKey: deliveryDate.dateKey,
    released: releasedDispatches,
    total: activeRecurringOrders.length,
    due,
    created,
    failed: failed + releaseFailures.length,
    held,
    duplicate,
    misconfigured: [...misconfiguredByStore.values()].reduce((sum, n) => sum + n, 0),
    existing,
    skipped,
    unprocessed,
  };
  await prisma.generationRun.update({
    where: { id: run.id },
    data: {
      status: result.failed || unprocessed || result.misconfigured ? "PARTIAL" : "DONE",
      result: { ...result, failedProfiles, releaseFailures, deferredProfiles },
    },
  });
  return result;
}

// Dispatch SCHEDULED (deferred, future-dated) Spoke handoffs whose delivery day
// has arrived. All dispatch inputs were captured on the ExternalDispatch row at
// scheduling time; the original idempotency key makes the release replay-safe.
export async function releaseDueSpokeDispatches(
  deliveryDate: Pick<DeliveryDateInfo, "nextDayStart">,
  storeId?: string,
  deadline = Date.now() + 40000,
  releaseFailures: string[] = [],
) {
  const first = new Date(+deliveryDate.nextDayStart - 86400000);
  const dueDispatches = await prisma.externalDispatch.findMany({
    where: {
      storeId,
      store: { isActive: true },
      provider: "SPOKE",
      status: "SCHEDULED",
      priorDayReview: false,
      needsReview: false,
      holdState: null,
      sendToken: null,
      scheduledDate: { gte: first, lt: deliveryDate.nextDayStart },
    },
    include: {
      store: { select: { id: true, slug: true, name: true } },
      selectedProviderUser: { select: { id: true, name: true, email: true } },
    },
    orderBy: { scheduledDate: "asc" },
  });

  let released = 0;
  for (const dispatch of dueDispatches) {
    if (Date.now() + 9000 > deadline) break;
    if (!isSelectedSpokeProvider(dispatch.selectedProviderUserId)) {
      releaseFailures.push(dispatch.id);
      await prisma.externalDispatch.updateMany({
        where: { id: dispatch.id, revision: dispatch.revision },
        data: { needsReview: true, workflowStep: "ROUTING_REVIEW", nextCheckAt: null },
      });
      continue;
    }
    // Take the order in one statement just before sending. It must still be
    // waiting (not cancelled or sent since the list above was read) and not
    // marked by another run that is sending it now (the 6 AM run and a
    // Generate press can overlap); otherwise both would send it, and the
    // loser's failed call would raise a false "not sent" alert. Skipped
    // quietly. An interrupted send stays marked for reconciliation.
    // workflowStep is nullable, and a NOT over
    // NULL matches nothing, hence the OR.
    const taken = await prisma.externalDispatch.updateMany({
      where: {
        id: dispatch.id,
        revision: dispatch.revision,
        needsReview: false,
        holdState: null,
        sendToken: null,
        status: "SCHEDULED",
        OR: [{ workflowStep: null }, { workflowStep: { not: IN_FLIGHT_STEP } }],
      },
      data: { workflowStep: IN_FLIGHT_STEP },
    });
    if (taken.count === 0) continue;

    try {
      const result = await dispatchOrderToSpoke({
        idempotencyKey: dispatch.idempotencyKey,
        patientId: dispatch.patientId,
        store: {
          id: dispatch.store.id,
          slug: dispatch.store.slug,
          name: dispatch.store.name,
        },
        selectedProviderUser: dispatch.selectedProviderUser
          ? {
              id: dispatch.selectedProviderUser.id,
              name: dispatch.selectedProviderUser.name ?? "Anchor",
              email: dispatch.selectedProviderUser.email ?? "",
            }
          : null,
        patientName: dispatch.patientName,
        patientPhone: dispatch.patientPhone,
        deliveryAddress: dispatch.deliveryAddress,
        deliveryCity: dispatch.deliveryCity,
        deliveryPostalCode: dispatch.deliveryPostalCode,
        deliveryAddressId: dispatch.deliveryAddressId,
        deliveryZoneId: dispatch.deliveryZoneId,
        deliveryZoneName: dispatch.deliveryZoneName,
        priceAtCreation: dispatch.priceAtCreation,
        instructions: dispatch.instructions,
        scheduledDate: dispatch.scheduledDate,
        scheduledDateKey: dispatch.scheduledDate.toISOString().slice(0, 10),
        createdById: dispatch.createdById,
      });
      if (result.alreadyDispatched) {
        console.log(`[CRON] Scheduled Spoke dispatch for ${dispatch.id} was already sent or cancelled`);
      } else {
        released++;
        console.log(`[CRON] Released scheduled Spoke dispatch for ${dispatch.id}`);
      }
    } catch (err) {
      releaseFailures.push(dispatch.id);
      console.warn(
        `[CRON] Failed to release scheduled Spoke dispatch for ${dispatch.id}:`,
        err instanceof Error ? err.name : "OperationError",
      );
      try {
        await prisma.notification.create({
          data: {
            type: "SPOKE_DISPATCH_FAILED",
            message: `The waiting order for ${dispatch.patientName} (${dispatch.deliveryAddress}, ${dispatch.deliveryCity}) needs review. Verify the result in Orders and with Anchor before retrying.`,
            storeId: dispatch.storeId,
          },
        });
      } catch (notifyErr) {
        console.error(
          "[CRON] Failed to record Spoke release failure notification:",
          notifyErr instanceof Error ? notifyErr.name : "OperationError",
        );
      }
    }
  }

  return released;
}

const PURGE_BATCH_SIZE = 500;

export async function purgeOldInvoicedOrders(now = new Date()) {
  const { serviceDay, cutoff } = deliveryRetentionBoundary(now);
  // Read notification retention is independent of delivery retention.
  const noticeCutoff = new Date(now);
  noticeCutoff.setUTCMonth(noticeCutoff.getUTCMonth() - 3);
  const progress = {
    orders: { attempted: 0, committed: 0, failed: 0, cursor: "" },
    dispatches: { attempted: 0, committed: 0, failed: 0, cursor: "" },
    notices: { attempted: 0, committed: 0, failed: 0, cursor: "" },
  };
  const run = await prisma.cleanupRun.create({ data: { progress } });
  const resources = Object.keys(progress) as (keyof typeof progress)[];
  for (const resource of resources) {
    const stats = progress[resource];
    try {
      while (true) {
        const size = await prisma.$transaction(async (tx) => {
          const page = { select: { id: true }, orderBy: { id: "asc" as const }, take: PURGE_BATCH_SIZE };
          const id = { gt: stats.cursor };
          const eligible = { priorDayReview: false, scheduledDate: { lt: serviceDay } };
          const settled = {
            ...eligible,
            isInvoiced: true,
            held: false,
            completedAt: { lt: cutoff },
            status: { in: ["DELIVERED", "FAILED"] },
            invoiceLineItems: {
              some: {},
              every: {
                invoice: { status: "FINALIZED" },
                serviceDate: { not: null },
                recipient: { not: null },
              },
            },
          };
          const closed = {
            ...eligible,
            needsReview: false,
            holdState: null,
            sendToken: null,
            OR: [
              { workflowStep: null },
              {
                workflowStep: {
                  notIn: [
                    "CANCELLED_BUT_ACTIVE",
                    "CANCEL_CLEANUP_FAILED",
                    "SENDING",
                    "WITHDRAWAL_UNCONFIRMED",
                    "HOLD_WITHDRAWN",
                  ],
                },
              },
            ],
            status: { in: ["DELIVERED", "CANCELLED"] },
            resolvedAt: { lt: cutoff },
          };
          const old = {
            orderId: null,
            createdAt: { lt: noticeCutoff },
            isRead: true,
            OR: [{ incidentKey: null }, { resolvedAt: { not: null } }],
          };
          const batch =
            resource === "orders"
              ? await tx.order.findMany({ ...page, where: { ...settled, id } })
              : resource === "dispatches"
                ? await tx.externalDispatch.findMany({ ...page, where: { ...closed, id } })
                : await tx.notification.findMany({ ...page, where: { ...old, id } });
          if (!batch.length) return 0;
          stats.attempted += batch.length;
          const ids = { in: batch.map((x) => x.id) };
          const deleted =
            resource === "orders"
              ? await tx.order.deleteMany({ where: { ...settled, id: ids } })
              : resource === "dispatches"
                ? await tx.externalDispatch.deleteMany({ where: { ...closed, id: ids } })
                : await tx.notification.deleteMany({ where: { ...old, id: ids } });
          const next = {
            ...stats,
            committed: stats.committed + deleted.count,
            cursor: batch[batch.length - 1].id,
          };
          await tx.cleanupRun.update({
            where: { id: run.id },
            data: { progress: { ...progress, [resource]: next } },
          });
          return { next, size: batch.length };
        });
        if (!size) break;
        Object.assign(stats, size.next);
        if (size.size < PURGE_BATCH_SIZE) break;
      }
    } catch {
      stats.failed = Math.max(1, stats.attempted - stats.committed);
    }
  }
  const success = resources.every((k) => !progress[k].failed);
  await prisma.cleanupRun.update({
    where: { id: run.id },
    data: { progress, state: success ? "COMPLETE" : "PARTIAL", finishedAt: new Date() },
  });
  return { success, progress, runId: run.id };
}
