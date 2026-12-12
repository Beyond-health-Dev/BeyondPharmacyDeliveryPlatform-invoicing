-- Run read-only against a protected copy of the pre-change database.
-- Return counts only. Do not post individual rows or patient details.
BEGIN READ ONLY;
SELECT current_setting('server_version') AS postgres_version,
 EXISTS(SELECT FROM pg_available_extensions WHERE name='pg_trgm') AS trigram_available;
SELECT count(*) AS duplicate_occurrences FROM (
 SELECT 1 FROM "Order" WHERE "recurringOrderId" IS NOT NULL
 GROUP BY "recurringOrderId","scheduledDate" HAVING count(*)>1
) q;
SELECT count(*) AS duplicate_defaults FROM (
 SELECT 1 FROM "Address" WHERE "isDefault" GROUP BY "patientId" HAVING count(*)>1
) q;
SELECT count(*) AS multiple_followups FROM (
 SELECT 1 FROM "Reminder" WHERE "sourceReminderId" IS NOT NULL GROUP BY "sourceReminderId" HAVING count(*)>1
) q;
SELECT count(*) AS orphan_notifications FROM "Notification" n LEFT JOIN "Order" o ON o.id=n."orderId"
 WHERE n."orderId" IS NOT NULL AND o.id IS NULL;
SELECT count(*) AS global_admins_to_verify FROM "User" WHERE "storeId" IS NULL AND "isActive" AND role='PHARMACY_ADMIN';
SELECT count(*) AS ambiguous_week_scopes FROM "RecurringOrderSkip" WHERE scope IS NULL OR scope='WEEK_OVER_DAY';
SELECT count(*) AS historical_invoice_discrepancies FROM (
 SELECT i.id FROM "Invoice" i LEFT JOIN "InvoiceLineItem" l ON i.id=l."invoiceId"
 GROUP BY i.id HAVING count(l.id)=0 OR abs(sum(l.amount)-i."totalAmount")>=0.005
) q;
SELECT status, count(*) AS open_courier_records FROM "ExternalDispatch"
 WHERE status NOT IN ('DELIVERED','CANCELLED') GROUP BY status;
SELECT count(*) AS shared_provider_and_driver FROM "User" u
 WHERE EXISTS(SELECT FROM "ExternalDispatch" d WHERE d."selectedProviderUserId"=u.id AND d.provider='SPOKE')
 AND EXISTS(SELECT FROM "Order" o WHERE o."assignedDriverId"=u.id AND o.status IN ('ASSIGNED','PICKED_UP','IN_TRANSIT'));
COMMIT;
