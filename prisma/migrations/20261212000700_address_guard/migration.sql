-- Abort on existing conflicting defaults so staff can review them.
CREATE UNIQUE INDEX "Address_one_default" ON "Address" ("patientId") WHERE "isDefault";
CREATE FUNCTION confirm_destination() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT FROM "DeliveryZone" WHERE id=NEW."deliveryZoneId" AND "storeId"=NEW."storeId" AND "isActive" AND price=NEW."priceAtCreation" FOR SHARE)
 OR (NEW."deliveryAddressId" IS NOT NULL AND NOT EXISTS (SELECT FROM "Address" WHERE id=NEW."deliveryAddressId" AND "patientId"=NEW."patientId" AND (address,city,"postalCode")=(NEW."deliveryAddress",NEW."deliveryCity",NEW."deliveryPostalCode") FOR SHARE))
 THEN RAISE EXCEPTION 'REVIEW_CHANGED'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER confirm_destination BEFORE INSERT ON "Order" FOR EACH ROW EXECUTE FUNCTION confirm_destination();
CREATE TRIGGER confirm_destination BEFORE INSERT ON "ExternalDispatch" FOR EACH ROW EXECUTE FUNCTION confirm_destination();
