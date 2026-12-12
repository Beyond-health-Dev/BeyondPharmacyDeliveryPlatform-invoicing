DO $$
BEGIN
 IF (SELECT count(*) FROM "Order" WHERE "recurringOrderId"='prior' AND "priorDayReview" AND status='ASSIGNED')<>2
    OR (SELECT count(*) FROM "Order" WHERE "legacySlot"=1)<>1
    OR NOT EXISTS (SELECT FROM "ExternalDispatch" WHERE id='old-courier' AND "priorDayReview")
    OR NOT EXISTS (SELECT FROM "ExternalDispatch" WHERE id='current-courier' AND NOT "priorDayReview")
 THEN RAISE EXCEPTION 'Missing historical data or incorrect service-day boundary';
 END IF;
 BEGIN
   UPDATE "Order" SET "legacySlot"=2 WHERE id='pair-2';
   RAISE EXCEPTION 'Legacy slot could be reused';
 EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'RESERVED_LEGACY_SLOT' THEN RAISE; END IF;
 END;
 BEGIN
   INSERT INTO "Order" (id,"storeId","createdById","patientName","deliveryAddress","deliveryCity","deliveryPostalCode","deliveryZoneId","deliveryZoneName","priceAtCreation","scheduledDate","updatedAt","recurringOrderId",status)
   VALUES ('third','old','history-admin','Different','New','Example','V1V 1V1','old-zone','Zone',12,'2024-04-01',now(),'prior','ASSIGNED');
   RAISE EXCEPTION 'New duplicate permitted';
 EXCEPTION WHEN unique_violation THEN NULL;
 END;
END $$;
