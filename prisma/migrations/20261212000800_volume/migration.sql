CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
-- CreateTable
CREATE TABLE "DeliveryFeed" (
    "storeId" TEXT NOT NULL,
    "audience" TEXT NOT NULL,
    "version" BIGINT NOT NULL,

    CONSTRAINT "DeliveryFeed_pkey" PRIMARY KEY ("storeId","audience")
);

-- CreateIndex
DO $$ DECLARE ns text; BEGIN
  SELECT n.nspname INTO ns FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pg_trgm';
  EXECUTE format('CREATE INDEX "Order_patientName_idx" ON "Order" USING GIN ("patientName" %I.gin_trgm_ops)',ns);
END $$;

-- CreateIndex
CREATE INDEX "Order_storeId_scheduledDate_createdAt_id_idx" ON "Order"("storeId", "scheduledDate", "createdAt", "id");

-- CreateIndex
CREATE INDEX "Invoice_storeId_createdAt_id_idx" ON "Invoice"("storeId", "createdAt", "id");

-- CreateIndex
DO $$ DECLARE ns text; BEGIN
  SELECT n.nspname INTO ns FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pg_trgm';
  EXECUTE format('CREATE INDEX "ExternalDispatch_patientName_idx" ON "ExternalDispatch" USING GIN ("patientName" %I.gin_trgm_ops)',ns);
END $$;

-- CreateIndex
CREATE INDEX "ExternalDispatch_storeId_scheduledDate_createdAt_id_idx" ON "ExternalDispatch"("storeId", "scheduledDate", "createdAt", "id");

-- Index both parts of the cross-queue destination lookup.
CREATE INDEX "Order_destination" ON "Order" ("storeId","scheduledDate",delivery_key("deliveryAddress","deliveryCity","deliveryPostalCode"));
CREATE INDEX "Dispatch_destination" ON "ExternalDispatch" ("storeId","scheduledDate",delivery_key("deliveryAddress","deliveryCity","deliveryPostalCode"));

-- Remember verified provider use across retention and configuration changes.
UPDATE "User" u SET provider='SPOKE' WHERE u.provider IS NULL AND EXISTS
 (SELECT 1 FROM "ExternalDispatch" d WHERE d."selectedProviderUserId"=u.id AND d."storeId"=u."storeId" AND d.provider='SPOKE');
CREATE FUNCTION register_courier() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.provider='SPOKE' AND NEW."selectedProviderUserId" IS NOT NULL THEN
    UPDATE "User" SET provider='SPOKE' WHERE id=NEW."selectedProviderUserId" AND "storeId"=NEW."storeId" AND provider IS NULL;
    IF NOT EXISTS (SELECT 1 FROM "User" WHERE id=NEW."selectedProviderUserId" AND "storeId"=NEW."storeId" AND provider='SPOKE') THEN RAISE EXCEPTION 'DRIVER_CHANGED'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER a_register_courier BEFORE INSERT ON "ExternalDispatch" FOR EACH ROW EXECUTE FUNCTION register_courier();

-- A reviewed extra delivery never authorizes replacing an uncertain stop.
CREATE FUNCTION review_routing() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE dest text;
BEGIN
 IF TG_TABLE_NAME='Order' THEN
   IF NEW."assignedDriverId" IS NOT NULL AND EXISTS(SELECT 1 FROM "User" WHERE id=NEW."assignedDriverId" AND provider='SPOKE') THEN RAISE EXCEPTION 'DRIVER_CHANGED'; END IF;
 END IF;
 IF TG_OP='UPDATE' AND OLD.status <> 'CANCELLED' THEN RETURN NEW; END IF;
 IF NEW.status='CANCELLED' THEN RETURN NEW; END IF;
 dest:=delivery_key(NEW."deliveryAddress",NEW."deliveryCity",NEW."deliveryPostalCode");
 IF EXISTS (SELECT 1 FROM "ExternalDispatch" d WHERE d."storeId"=NEW."storeId" AND d."scheduledDate"=NEW."scheduledDate"
    AND d."occurrenceId"<>NEW."occurrenceId" AND delivery_key(d."deliveryAddress",d."deliveryCity",d."deliveryPostalCode")=dest
    AND (d."needsReview" OR d."sendToken" IS NOT NULL OR d."workflowStep" IN ('CANCELLED_BUT_ACTIVE','CANCEL_CLEANUP_FAILED') OR d."holdState" IN ('WITHDRAWAL_REQUESTED','WITHDRAWAL_UNCONFIRMED'))
    AND CASE WHEN NEW."patientId" IS NOT NULL AND d."patientId" IS NOT NULL THEN d."patientId"=NEW."patientId" ELSE lower(trim(d."patientName"))=lower(trim(NEW."patientName")) END
 ) THEN RAISE EXCEPTION 'DUPLICATE_UNCERTAIN'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER review_routing BEFORE INSERT OR UPDATE OF "assignedDriverId",status ON "Order" FOR EACH ROW EXECUTE FUNCTION review_routing();
CREATE TRIGGER review_routing BEFORE INSERT ON "ExternalDispatch" FOR EACH ROW EXECUTE FUNCTION review_routing();

-- A small key per store and assignment is enough for polling. Include the
-- previous driver on handoff, and avoid waking clients for a monitor tick.
CREATE FUNCTION bump_delivery_feed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE branch text; old_driver text; new_driver text;
BEGIN
 IF TG_OP='UPDATE' AND OLD.revision=NEW.revision AND TG_TABLE_NAME='ExternalDispatch' THEN
   IF OLD."needsReview"=NEW."needsReview" THEN RETURN NULL; END IF;
 END IF;
 branch:=COALESCE(NEW."storeId",OLD."storeId");
 IF TG_TABLE_NAME='Order' THEN
   old_driver:=OLD."assignedDriverId";new_driver:=NEW."assignedDriverId";
 END IF;
 INSERT INTO "DeliveryFeed" ("storeId","audience","version")
 SELECT DISTINCT branch, target, 1 FROM unnest(ARRAY['',old_driver,new_driver]) target WHERE target IS NOT NULL ORDER BY 2
 ON CONFLICT ("storeId","audience") DO UPDATE SET version="DeliveryFeed".version+1;
 RETURN NULL;
END $$;
CREATE TRIGGER update_feed AFTER INSERT OR UPDATE OR DELETE ON "Order" FOR EACH ROW EXECUTE FUNCTION bump_delivery_feed();
CREATE TRIGGER update_feed AFTER INSERT OR UPDATE OR DELETE ON "ExternalDispatch" FOR EACH ROW EXECUTE FUNCTION bump_delivery_feed();
