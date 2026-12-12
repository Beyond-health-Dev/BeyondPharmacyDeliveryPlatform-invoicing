-- Recheck the stored assignment and live profile while claiming a send.
-- A hold that wins the profile lock prevents this claim. A hold that follows
-- the claim sees the lease and requests withdrawal.
CREATE FUNCTION verify_send_claim() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r "RecurringOrder"%ROWTYPE; sunday timestamp; zone_driver text;
BEGIN
 IF NEW."sendToken" IS NULL OR OLD."sendToken" IS NOT NULL THEN RETURN NEW; END IF;
 IF NEW."holdState" IS NOT NULL OR NEW."needsReview" OR NOT EXISTS (
   SELECT FROM "User" WHERE "storeId"=NEW."storeId" AND id=NEW."selectedProviderUserId"
   AND "isActive" AND role='DRIVER' AND provider='SPOKE' FOR SHARE)
 THEN RAISE EXCEPTION 'DRIVER_CHANGED'; END IF;
 SELECT "defaultDriverId" INTO zone_driver FROM "DeliveryZone"
 WHERE id=NEW."deliveryZoneId" AND "storeId"=NEW."storeId" AND "isActive" FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'ZONE_CHANGED'; END IF;
 IF NEW."profileId" IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO r FROM "RecurringOrder" WHERE id=NEW."profileId" AND "storeId"=NEW."storeId" FOR SHARE;
 sunday:=NEW."scheduledDate"-extract(dow from NEW."scheduledDate")::integer * interval '1 day';
 IF NOT FOUND OR NOT r."isActive" OR
  (r."isOnHold" AND (r."holdStart" IS NULL OR r."holdEnd" IS NULL OR NEW."scheduledDate" BETWEEN r."holdStart" AND r."holdEnd"))
  OR NOT (r."activeDays"::jsonb @> to_jsonb(extract(dow FROM NEW."scheduledDate")::int))
  OR (r."recurrenceIntervalWeeks"=2 AND mod(sunday::date-(r."recurrenceAnchorDate"::date-extract(dow FROM r."recurrenceAnchorDate")::int),14)<>0)
  OR (r."deliveryZoneId",r."patientId",r."patientName",r."deliveryAddress",r."deliveryCity",r."deliveryPostalCode",coalesce(r."assignedDriverId",zone_driver))
  IS DISTINCT FROM (NEW."deliveryZoneId",NEW."patientId",NEW."patientName",NEW."deliveryAddress",NEW."deliveryCity",NEW."deliveryPostalCode",NEW."selectedProviderUserId")
  OR EXISTS(SELECT FROM "RecurringOrderSkip" WHERE "recurringOrderId"=r.id AND ((scope='DAY' AND "skipDate"=NEW."scheduledDate") OR (scope='WEEK' AND "skipDate"=sunday)))
 THEN RAISE EXCEPTION 'PROFILE_CHANGED'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER verify_send_claim BEFORE UPDATE OF "sendToken" ON "ExternalDispatch"
FOR EACH ROW EXECUTE FUNCTION verify_send_claim();

-- Failures from earlier attempts cannot be retried through a current hold.
CREATE FUNCTION check_reattempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE day date; sunday date;
BEGIN
 IF NEW."recurringOrderId" IS NULL OR OLD.status<>'FAILED' OR NEW.status<>'IN_TRANSIT' THEN RETURN NEW; END IF;
 day:=(now() AT TIME ZONE 'America/Vancouver')::date;
 sunday:=day-extract(dow FROM day)::int;
 IF NOT EXISTS (SELECT FROM "RecurringOrder" r WHERE id=NEW."recurringOrderId" AND "storeId"=NEW."storeId" AND "isActive"
   AND NOT ("isOnHold" AND ("holdStart" IS NULL OR "holdEnd" IS NULL OR day BETWEEN "holdStart" AND "holdEnd")) FOR SHARE)
 OR EXISTS (SELECT FROM "RecurringOrderSkip" WHERE "recurringOrderId"=NEW."recurringOrderId" AND ((scope='DAY' AND "skipDate"=day) OR (scope='WEEK' AND "skipDate"=sunday))) THEN RAISE EXCEPTION 'PROFILE_HELD'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER check_reattempt BEFORE UPDATE OF status ON "Order" FOR EACH ROW EXECUTE FUNCTION check_reattempt();
