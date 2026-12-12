-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "finalizedAt" TIMESTAMP(3),
ADD COLUMN     "previewHash" TEXT,
ADD COLUMN     "totalCents" INTEGER;

-- AlterTable
ALTER TABLE "InvoiceLineItem" ADD COLUMN     "amountCents" INTEGER;

-- CreateTable
CREATE TABLE "InvoiceCounter" (
    "prefix" TEXT NOT NULL,
    "value" INTEGER NOT NULL,

    CONSTRAINT "InvoiceCounter_pkey" PRIMARY KEY ("prefix")
);

-- CreateTable
CREATE TABLE "InvoiceAdjustment" (
    "id" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvoiceAdjustment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "InvoiceAdjustment_requestKey_key" ON "InvoiceAdjustment"("requestKey");

-- CreateIndex
CREATE INDEX "InvoiceAdjustment_invoiceId_createdAt_idx" ON "InvoiceAdjustment"("invoiceId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Invoice_previewHash_key" ON "Invoice"("previewHash");

-- AddForeignKey
ALTER TABLE "InvoiceAdjustment" ADD CONSTRAINT "InvoiceAdjustment_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

INSERT INTO "InvoiceCounter" (prefix,value)
SELECT left("invoiceNumber",11),max(split_part("invoiceNumber",'-',4)::integer)
FROM "Invoice" WHERE "invoiceNumber" ~ '^INV-[0-9]{4}-[0-9]{2}-[0-9]+$' GROUP BY 1;
UPDATE "InvoiceLineItem" SET "amountCents"=round(amount::numeric*100) WHERE amount=round(amount::numeric,2)::double precision AND abs(amount)<21474836;
UPDATE "Invoice" SET "totalCents"=round("totalAmount"::numeric*100) WHERE "totalAmount"=round("totalAmount"::numeric,2)::double precision AND abs("totalAmount")<21474836;

