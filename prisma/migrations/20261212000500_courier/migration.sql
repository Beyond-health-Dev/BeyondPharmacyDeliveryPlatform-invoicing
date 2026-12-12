-- AlterTable
ALTER TABLE "ExternalDispatch" ADD COLUMN     "aliases" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "lastEventAt" TIMESTAMP(3),
ADD COLUMN     "leaseUntil" TIMESTAMP(3),
ADD COLUMN     "needsReview" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "nextCheckAt" TIMESTAMP(3),
ADD COLUMN     "sendToken" TEXT,
ADD COLUMN     "submittedAt" TIMESTAMP(3),
ADD COLUMN     "unassignedId" TEXT;

-- CreateTable
CREATE TABLE "SpokeInbox" (
    "fingerprint" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "payload" JSONB NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "SpokeInbox_pkey" PRIMARY KEY ("fingerprint")
);

-- CreateTable
CREATE TABLE "GenerationRun" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "serviceDate" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "result" JSONB,

    CONSTRAINT "GenerationRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SpokeInbox_state_nextAttemptAt_idx" ON "SpokeInbox"("state", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "GenerationRun_storeId_serviceDate_status_idx" ON "GenerationRun"("storeId", "serviceDate", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ExternalDispatch_unassignedId_key" ON "ExternalDispatch"("unassignedId");

-- CreateIndex
CREATE INDEX "ExternalDispatch_nextCheckAt_status_idx" ON "ExternalDispatch"("nextCheckAt", "status");

-- CreateIndex
CREATE INDEX "ExternalDispatch_aliases_idx" ON "ExternalDispatch" USING GIN ("aliases");

UPDATE "ExternalDispatch" SET "submittedAt"="createdAt" WHERE status='SUBMITTED';
UPDATE "ExternalDispatch" SET "unassignedId"="spokeStopId" WHERE "spokeStopId" LIKE 'unassignedStops/%';
UPDATE "ExternalDispatch" SET "needsReview"=true WHERE status IN ('PENDING','DISPATCH_FAILED') OR "workflowStep"='SENDING';
UPDATE "ExternalDispatch" SET "resolvedAt"="deliveredAt" WHERE status='DELIVERED';
