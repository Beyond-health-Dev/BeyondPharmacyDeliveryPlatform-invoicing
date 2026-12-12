-- Synthetic pre-upgrade data for the loopback test database.
INSERT INTO "Store" (id,slug,name) VALUES ('old','old','Existing');
INSERT INTO "User" (id,email,name,"passwordHash","updatedAt","storeId")
 VALUES ('history-admin','legacy@example.invalid','Legacy','fixture',now(),'old');
INSERT INTO "DeliveryZone" (id,name,price,"storeId","updatedAt")
 VALUES ('old-zone','Zone',12,'old',now());
INSERT INTO "RecurringOrder" (id,"storeId","createdById","patientName","deliveryAddress","deliveryCity","deliveryPostalCode","deliveryZoneId","updatedAt")
 VALUES ('prior','old','history-admin','Fixture','Example','Example','V1V 1V1','old-zone',now());
INSERT INTO "Order" (id,"storeId","createdById","patientName","deliveryAddress","deliveryCity","deliveryPostalCode","deliveryZoneId","deliveryZoneName","priceAtCreation","scheduledDate","updatedAt","recurringOrderId",status)
 SELECT 'pair-'||n,'old','history-admin','Fixture','Example','Example','V1V 1V1','old-zone','Zone',12,'2024-04-01',now(),'prior','ASSIGNED'
 FROM generate_series(1,2) n;
INSERT INTO "ExternalDispatch" (id,"storeId","createdById","patientName","deliveryAddress","deliveryCity","deliveryPostalCode","deliveryZoneId","deliveryZoneName","priceAtCreation","scheduledDate","updatedAt",status,"idempotencyKey",provider,"requestPayload")
 VALUES ('old-courier','old','history-admin','Fixture','Example','Example','V1V 1V1','old-zone','Zone',12,'2024-04-02',now(),'SUBMITTED','test-prior','SPOKE','{}'),
 ('current-courier','old','history-admin','Fixture','Today','Example','V1V 1V1','old-zone','Zone',12,(now() AT TIME ZONE 'America/Vancouver')::date,now(),'SUBMITTED','test-current','SPOKE','{}');
