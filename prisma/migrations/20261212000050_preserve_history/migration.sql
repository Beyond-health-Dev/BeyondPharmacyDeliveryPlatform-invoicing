-- One snapshot. Later carryovers keep normal driver and alert rules.
ALTER TABLE "Order" ADD COLUMN "priorDayReview" boolean NOT NULL DEFAULT false,
                    ADD COLUMN "legacySlot" integer NOT NULL DEFAULT 0;
ALTER TABLE "ExternalDispatch" ADD COLUMN "priorDayReview" boolean NOT NULL DEFAULT false;
ALTER TABLE "RecurringOrderSkip" ADD COLUMN "originalReason" text;
UPDATE "RecurringOrderSkip" SET "originalReason"=reason
 WHERE (scope='WEEK' OR (scope IS NULL AND extract(dow from "skipDate")=0))
 AND reason='Patient picked up in-store';
UPDATE "Order" SET "priorDayReview"=true
 WHERE "scheduledDate" < (now() AT TIME ZONE 'America/Vancouver')::date
 AND status IN ('PENDING','ASSIGNED','PICKED_UP','IN_TRANSIT','FAILED') AND NOT "isInvoiced";
UPDATE "ExternalDispatch" SET "priorDayReview"=true
 WHERE "scheduledDate" < (now() AT TIME ZONE 'America/Vancouver')::date
 AND status NOT IN ('DELIVERED','CANCELLED');

-- Keep every relationship, including both sides of old open pairs.
-- Slot zero stays occupied. Only this migration can issue a nonzero slot.
WITH occurrences AS (
  SELECT id, row_number() OVER (
    PARTITION BY "recurringOrderId","scheduledDate" ORDER BY "createdAt",id
  ) - 1 AS slot FROM "Order" WHERE "priorDayReview" AND "recurringOrderId" IS NOT NULL
)
UPDATE "Order" o SET "legacySlot"=x.slot FROM occurrences x WHERE x.id=o.id AND x.slot>0;
ALTER TABLE "Order" ADD CONSTRAINT "review_only_slot"
 CHECK ("legacySlot"=0 OR ("legacySlot">0 AND "priorDayReview"));
CREATE FUNCTION protect_legacy_slot() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
 IF (TG_OP='INSERT' AND NEW."legacySlot"<>0)
    OR (TG_OP='UPDATE' AND NEW."legacySlot"<>OLD."legacySlot") THEN
   RAISE EXCEPTION 'RESERVED_LEGACY_SLOT';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER protect_legacy_slot BEFORE INSERT OR UPDATE OF "legacySlot" ON "Order"
 FOR EACH ROW EXECUTE FUNCTION protect_legacy_slot();
-- Fail if a current or closed pair is duplicated. The next migration keeps this index.
CREATE UNIQUE INDEX "Order_recurringOrderId_scheduledDate_key" ON "Order"("recurringOrderId","scheduledDate","legacySlot");
