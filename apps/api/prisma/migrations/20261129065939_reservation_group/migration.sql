/*
  Warnings:

  - Added the required column `groupId` to the `StockReservation` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "StockReservation" ADD COLUMN     "groupId" TEXT NOT NULL;

-- CreateIndex
CREATE INDEX "StockReservation_siteId_groupId_idx" ON "StockReservation"("siteId", "groupId");

-- CreateIndex
CREATE INDEX "StockReservation_status_expiresAt_idx" ON "StockReservation"("status", "expiresAt");
