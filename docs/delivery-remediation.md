# Delivery remediation and release checks

Review the combined change from 2f92b25, including the cutover safeguards added during integration. Only the combined application and its matching migrations are deployable.

## Prior-day review and retention

The one-time migration sets aside open, unbilled in-house work and unresolved courier work before the Vancouver service day. Orders → Prior-day review is store-scoped and read only. The driver queue, automated alerts, resend, cancellation, billing and cleanup skip those records. Genuine late courier events still update history. Later carryovers follow normal operational rules. A hold keeps its original legacy text separately when the displayed reason requires confirmation.

Both sides of a duplicate historical open pair keep their original profile, dates, assignment and status. A reserved number distinguishes the extra historical row. New work always uses slot zero. A conflicting current or settled pair stops migration. Investigate any changes in preflight counts before proceeding.

The existing nightly purge keeps the full Vancouver date two calendar months earlier, clamping to month end. Both the service date and completion or resolution must be older. In-house deliveries require a finalized invoice and complete line snapshots. Courier records require confirmed closure with no outstanding hold, send or review. Invoice lines and totals survive. Read notifications keep their separate three-month rule. Review CleanupRun after the first scheduled run. Never invoke the live purge as a test.

## Before rollout

1. Take a restorable backup and rehearse the migration on a restricted, sanitized copy with the correct migration history. Run [the read-only preflight](delivery-preflight.sql) first. Resolve duplicate destinations, occurrences, reminder links and orphan references with pharmacy staff. Verify the existing global administrators and every historical courier account against the store and provider configuration. Check extension permissions, index creation time and available disk space. Building indexes takes write locks.
2. Verify the old migration history and checksums against the target. Resolve historical drift explicitly. Do not reset an existing database. Reconcile historical invoice differences against retained PDFs. Missing evidence from prior purges cannot be reconstructed from absent orders. Legacy invoice status stays unchanged. The new Generate action finalizes future invoices.
3. Rehearse pickup, cancellation, reassignment, reviewed batches, overlapping holds, confirmed returns and resumed dispatch with synthetic recipients. In an isolated courier test account verify signatures, the seller reference, stop aliases, timeout recovery, cancellation after allocation, tracking and late delivery. Compare the real provider payloads to the fixtures. Confirm an unresolved stop creates a task at 60 minutes and another warning at 20:00 Vancouver time. Verify the scheduler can run the authenticated reconciliation endpoint every five minutes.
4. Pause writers, retention and generation for cutover. Protect and queue incoming webhooks during the switch. Apply migrations in order with the release build, then bring up the matching application. Check each store separately before enabling sends and retention. Enforce a fresh sign-in after authorization changes. Compare invoice counts and amounts before permitting cleanup.
5. Monitor pending inbox records, expired send leases, flagged withdrawals, partial generation runs, incomplete cleanup runs, and order counts. Never replay an uncertain courier creation blindly. For missed dates verify the old stop, cancel the unsent record and explicitly book the new date in Orders. Confirm physical return in Activity before resuming a held parcel. An already invoiced failure requires a new authorized attempt. Correct invoices through signed adjustments with reasons.

## If a check fails

Keep sends and cleanup paused. Preserve the event inbox and evidence of accepted stops. Resolve ambiguous outcomes with the driver or Anchor. A rollback to an old application alone may be incompatible with the new data constraints. Restore a verified matched application and database snapshot in isolation and reconcile any writes after the snapshot before resuming service.

## Repeatable checks

Use a temporary PostgreSQL 16 service, a synthetic delivery_test user on 127.0.0.1, matching DATABASE_URL and DIRECT_URL, a local AUTH_SECRET, TZ set to America/Vancouver and VERCEL set to 1. Never use a live courier key. Run the following from the checkout.

```sh
npm ci
npx prisma generate
npm run db:deploy
npm run test:db
npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --exit-code
bash tests/upgrade.sh
npm run verify
npm run build
```

Use the browser job in .github/workflows/static.yml for the loopback server and isolated staff and driver sessions. Use a separate empty schema beginning with volume_ for tests/volume.cjs. Run prisma migrate deploy in that schema before running npx tsx tests/volume.cjs. The benchmark uses generated records and refuses an application database. Times depend on the machine and cache.

The audit covers 8 critical, 37 high and 27 medium operational findings. The five low items and dependency maintenance have separate scope. Review production readiness independently of local checks.
