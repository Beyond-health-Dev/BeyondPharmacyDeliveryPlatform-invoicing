-- These records are accessed only by the server via the database owner.
DO $$
DECLARE t text; r text;
BEGIN
 FOREACH t IN ARRAY ARRAY['CleanupRun','DeliveryEvent','SpokeInbox','GenerationRun','InvoiceCounter','InvoiceAdjustment','DeliveryFeed'] LOOP
   EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
   EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC', t);
   FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
     IF EXISTS (SELECT FROM pg_roles WHERE rolname=r) THEN
       EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', t, r);
     END IF;
   END LOOP;
 END LOOP;
END $$;
