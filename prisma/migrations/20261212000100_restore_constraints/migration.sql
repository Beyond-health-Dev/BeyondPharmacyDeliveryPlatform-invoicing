-- Fail atomically on duplicate recurring orders. Never pick a winner silently.
BEGIN;
CREATE UNIQUE INDEX IF NOT EXISTS "Order_recurringOrderId_scheduledDate_key" ON "Order"("recurringOrderId", "scheduledDate");
DROP INDEX IF EXISTS "Order_recurringOrderId_scheduledDate_idx";
CREATE INDEX IF NOT EXISTS "Notification_storeId_isRead_idx" ON "Notification"("storeId", "isRead");
CREATE INDEX IF NOT EXISTS "Notification_orderId_idx" ON "Notification"("orderId");
ALTER TABLE "Notification" DROP CONSTRAINT IF EXISTS "Notification_orderId_fkey";
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER INDEX IF EXISTS "ExternalDispatch_selectedProviderUserId_storeId_scheduledDate_i" RENAME TO "ExternalDispatch_selectedProviderUserId_storeId_scheduledDa_idx";
COMMIT;
