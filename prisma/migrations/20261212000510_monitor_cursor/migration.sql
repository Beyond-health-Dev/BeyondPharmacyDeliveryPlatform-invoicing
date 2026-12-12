-- A monitoring timestamp is independent of a dispatch mutation.
DROP TRIGGER dispatch_occurrence ON "ExternalDispatch";
CREATE TRIGGER dispatch_occurrence BEFORE INSERT OR UPDATE OF status, "scheduledDate", "spokeStopId", "trackingLink", "holdState", "sendToken", "workflowStep", "updatedAt" ON "ExternalDispatch" FOR EACH ROW EXECUTE FUNCTION guard_occurrence();