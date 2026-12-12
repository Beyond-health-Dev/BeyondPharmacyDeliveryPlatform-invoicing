-- AlterTable
ALTER TABLE "SpokeInbox" ADD COLUMN     "attemptAt" TIMESTAMP(3),
ADD COLUMN     "attemptStatus" TEXT,
ADD COLUMN     "dispatchId" TEXT,
ADD COLUMN     "storeId" TEXT;

-- CreateIndex
CREATE INDEX "SpokeInbox_storeId_dispatchId_attemptAt_idx" ON "SpokeInbox"("storeId", "dispatchId", "attemptAt");
