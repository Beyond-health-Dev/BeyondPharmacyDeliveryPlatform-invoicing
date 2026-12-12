-- AlterTable
ALTER TABLE "User" ADD COLUMN     "provider" TEXT;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "deliveryNote" TEXT,
ADD COLUMN     "extraDelivery" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "held" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "occurrenceId" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
ADD COLUMN     "priorOrderId" TEXT,
ADD COLUMN     "requestHash" TEXT,
ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "ExternalDispatch" ADD COLUMN     "extraDelivery" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "occurrenceId" TEXT NOT NULL DEFAULT gen_random_uuid()::text,
ADD COLUMN     "requestHash" TEXT,
ADD COLUMN     "revision" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "DeliveryEvent" (
    "id" TEXT NOT NULL,
    "command" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "fromStatus" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeliveryEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DeliveryEvent_storeId_createdAt_idx" ON "DeliveryEvent"("storeId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "DeliveryEvent_orderId_command_key" ON "DeliveryEvent"("orderId", "command");

-- CreateIndex
CREATE UNIQUE INDEX "Order_occurrenceId_key" ON "Order"("occurrenceId");

-- CreateIndex
CREATE UNIQUE INDEX "Order_priorOrderId_key" ON "Order"("priorOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalDispatch_occurrenceId_key" ON "ExternalDispatch"("occurrenceId");


-- Serialize each destination across both queues. Each physical delivery owns a
-- stable occurrence, including an explicitly approved extra delivery.
UPDATE "Order" o SET "patientId"=r."patientId" FROM "RecurringOrder" r
 WHERE o."recurringOrderId"=r.id AND o."storeId"=r."storeId" AND o."patientId" IS NULL
 AND o."patientName"=r."patientName" AND o."deliveryAddress"=r."deliveryAddress";
UPDATE "User" u SET "provider"='SPOKE' WHERE EXISTS
 (SELECT 1 FROM "ExternalDispatch" d WHERE d."selectedProviderUserId"=u.id AND d."storeId"=u."storeId" AND d.provider='SPOKE');
CREATE FUNCTION delivery_key(address text, city text, postal text) RETURNS text LANGUAGE SQL IMMUTABLE AS $$
 SELECT lower(regexp_replace(trim(address),'\s+',' ','g')||'|'||regexp_replace(trim(city),'\s+',' ','g')||'|'||regexp_replace(postal,'\s','','g'))
$$;
CREATE FUNCTION guard_occurrence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 dest text;
 key text;
BEGIN
 IF TG_OP='UPDATE' THEN
   NEW.revision:=OLD.revision+1;
   IF TG_TABLE_NAME='Order' THEN
     IF OLD."isInvoiced" AND (NEW.status, NEW."assignedDriverId",NEW."scheduledDate",NEW."priceAtCreation",NEW."isInvoiced",NEW."completedAt") IS DISTINCT FROM (OLD.status,OLD."assignedDriverId",OLD."scheduledDate",OLD."priceAtCreation",OLD."isInvoiced",OLD."completedAt") THEN
       RAISE EXCEPTION 'BILLED_ATTEMPT';
     END IF;
   END IF;
   IF NEW.status='CANCELLED' OR (OLD.status<>'CANCELLED' AND NEW."scheduledDate"=OLD."scheduledDate") THEN RETURN NEW; END IF;
 END IF;
 IF NEW.status='CANCELLED' THEN RETURN NEW; END IF;
 dest:=delivery_key(NEW."deliveryAddress",NEW."deliveryCity",NEW."deliveryPostalCode");
 key:=NEW."storeId"||NEW."scheduledDate"::text||dest;
 PERFORM pg_advisory_xact_lock(hashtextextended(key,0));
 IF NEW."idempotencyKey" IS NOT NULL THEN
   PERFORM pg_advisory_xact_lock(hashtextextended(NEW."idempotencyKey",1));
   IF (TG_TABLE_NAME='Order' AND EXISTS(SELECT FROM "ExternalDispatch" WHERE "idempotencyKey"=NEW."idempotencyKey")) OR
      (TG_TABLE_NAME='ExternalDispatch' AND EXISTS(SELECT FROM "Order" WHERE "idempotencyKey"=NEW."idempotencyKey")) THEN RAISE EXCEPTION 'DUPLICATE_REQUEST'; END IF;
 END IF;
 IF NOT NEW."extraDelivery" AND EXISTS (
   SELECT FROM (
     SELECT "patientId", "patientName" FROM "Order" WHERE "storeId"=NEW."storeId" AND "scheduledDate"=NEW."scheduledDate" AND status<>'CANCELLED'
       AND "occurrenceId"<>NEW."occurrenceId" AND delivery_key("deliveryAddress","deliveryCity","deliveryPostalCode")=dest
     UNION ALL SELECT "patientId","patientName" FROM "ExternalDispatch" WHERE "storeId"=NEW."storeId" AND "scheduledDate"=NEW."scheduledDate" AND status<>'CANCELLED'
       AND "occurrenceId"<>NEW."occurrenceId" AND delivery_key("deliveryAddress","deliveryCity","deliveryPostalCode")=dest
   ) d WHERE CASE WHEN NEW."patientId" IS NOT NULL AND d."patientId" IS NOT NULL THEN d."patientId"=NEW."patientId"
     ELSE lower(regexp_replace(trim(d."patientName"),'\s+',' ','g'))=lower(regexp_replace(trim(NEW."patientName"),'\s+',' ','g')) END
 ) THEN RAISE EXCEPTION 'DUPLICATE_DELIVERY'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER order_occurrence BEFORE INSERT OR UPDATE ON "Order" FOR EACH ROW EXECUTE FUNCTION guard_occurrence();
CREATE TRIGGER dispatch_occurrence BEFORE INSERT OR UPDATE ON "ExternalDispatch" FOR EACH ROW EXECUTE FUNCTION guard_occurrence();
