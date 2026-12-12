-- DropForeignKey
ALTER TABLE "InvoiceLineItem" DROP CONSTRAINT "InvoiceLineItem_orderId_fkey";

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "authVersion" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "InvoiceLineItem" ADD COLUMN     "recipient" TEXT,
ADD COLUMN     "serviceDate" TIMESTAMP(3),
ALTER COLUMN "orderId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "ExternalDispatch" ADD COLUMN     "resolvedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "CleanupRun" (
    "id" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "state" TEXT NOT NULL DEFAULT 'RUNNING',
    "progress" JSONB NOT NULL,

    CONSTRAINT "CleanupRun_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
ALTER TABLE "InvoiceLineItem" ADD CONSTRAINT "InvoiceLineItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;

UPDATE "InvoiceLineItem" i SET "recipient"=o."patientName", "serviceDate"=o."scheduledDate" FROM "Order" o WHERE o.id=i."orderId";
CREATE FUNCTION bump_auth_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (NEW.role, NEW."storeId", NEW."passwordHash", NEW."isActive") IS DISTINCT FROM (OLD.role, OLD."storeId", OLD."passwordHash", OLD."isActive") THEN
 NEW."authVersion" := OLD."authVersion"+1;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER user_auth BEFORE UPDATE ON "User" FOR EACH ROW EXECUTE FUNCTION bump_auth_version();
