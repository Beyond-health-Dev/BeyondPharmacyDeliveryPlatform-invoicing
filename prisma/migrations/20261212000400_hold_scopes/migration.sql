-- DropIndex
DROP INDEX "RecurringOrderSkip_recurringOrderId_skipDate_key";

-- DropIndex
DROP INDEX "Reminder_sourceReminderId_idx";

-- AlterTable
ALTER TABLE "RecurringOrder" ADD COLUMN     "holdAuthorId" TEXT,
ADD COLUMN     "holdReason" TEXT;

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "incidentKey" TEXT,
ADD COLUMN     "ownerId" TEXT,
ADD COLUMN     "resolvedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "ExternalDispatch" ADD COLUMN     "holdState" TEXT,
ADD COLUMN     "profileId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "RecurringOrderSkip_recurringOrderId_skipDate_scope_key" ON "RecurringOrderSkip"("recurringOrderId", "skipDate", "scope");

-- CreateIndex
CREATE UNIQUE INDEX "Notification_incidentKey_key" ON "Notification"("incidentKey");

-- CreateIndex
CREATE INDEX "ExternalDispatch_storeId_profileId_scheduledDate_idx" ON "ExternalDispatch"("storeId", "profileId", "scheduledDate");

-- CreateIndex
CREATE UNIQUE INDEX "Reminder_sourceReminderId_key" ON "Reminder"("sourceReminderId");

UPDATE "ExternalDispatch" SET "profileId"=split_part("idempotencyKey",':',2) WHERE "idempotencyKey" LIKE 'recurring:%';
UPDATE "RecurringOrderSkip" SET "scope"=CASE WHEN EXTRACT(DOW FROM "skipDate")=0 AND reason='Patient picked up in-store' THEN 'WEEK' ELSE 'DAY' END WHERE "scope" IS NULL;
INSERT INTO "RecurringOrderSkip" ("id","recurringOrderId","skipDate","scope","reason","createdById","createdAt")
 SELECT gen_random_uuid()::text,"recurringOrderId","skipDate",'WEEK','Reason not recorded (legacy)',"createdById","createdAt" FROM "RecurringOrderSkip" WHERE scope='WEEK_OVER_DAY';
UPDATE "RecurringOrderSkip" SET "scope"='DAY' WHERE "scope"='WEEK_OVER_DAY';
UPDATE "RecurringOrderSkip" SET reason='Reason not confirmed (legacy)' WHERE scope='WEEK' AND reason='Patient picked up in-store';
CREATE FUNCTION check_profile() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pid text; profile "RecurringOrder"%ROWTYPE; day timestamp; sunday timestamp; selected text;
BEGIN
 IF TG_TABLE_NAME='Order' THEN
   pid:=NEW."recurringOrderId"; selected:=NEW."assignedDriverId";
 ELSE
   IF NEW."idempotencyKey" LIKE 'recurring:%' THEN NEW."profileId":=split_part(NEW."idempotencyKey",':',2); END IF;
   pid:=NEW."profileId";selected:=NEW."selectedProviderUserId";
 END IF;
 IF TG_OP='UPDATE' THEN
   IF TG_TABLE_NAME='ExternalDispatch' OR NEW.status NOT IN ('ASSIGNED','PENDING') THEN RETURN NEW; END IF;
 END IF;
 IF selected IS NOT NULL AND NOT EXISTS(SELECT 1 FROM "User" WHERE id=selected AND "isActive" AND "storeId"=NEW."storeId" AND role='DRIVER' FOR SHARE) THEN RAISE EXCEPTION 'DRIVER_CHANGED'; END IF;
 IF pid IS NULL THEN RETURN NEW; END IF;
 day:=NEW."scheduledDate";sunday:=day-extract(dow from day)::int * interval '1 day';
 SELECT * INTO profile FROM "RecurringOrder" WHERE id=pid AND "storeId"=NEW."storeId" FOR UPDATE;
 IF NOT FOUND OR NOT profile."isActive" OR (profile."isOnHold" AND (profile."holdStart" IS NULL OR profile."holdEnd" IS NULL OR day BETWEEN profile."holdStart" AND profile."holdEnd")) OR
 EXISTS(SELECT FROM "RecurringOrderSkip" WHERE "recurringOrderId"=pid AND ((scope='DAY' AND "skipDate"=day) OR (scope='WEEK' AND "skipDate"=sunday))) THEN RAISE EXCEPTION 'PROFILE_HELD'; END IF;
 IF TG_OP='INSERT' AND (NOT (profile."activeDays"::jsonb @> to_jsonb(extract(dow FROM day)::int)) OR profile."assignedDriverId" IS NOT NULL AND profile."assignedDriverId" IS DISTINCT FROM selected)
 THEN RAISE EXCEPTION 'PROFILE_CHANGED'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER check_recurring BEFORE INSERT OR UPDATE ON "Order" FOR EACH ROW EXECUTE FUNCTION check_profile();
CREATE TRIGGER check_recurring BEFORE INSERT ON "ExternalDispatch" FOR EACH ROW EXECUTE FUNCTION check_profile();
