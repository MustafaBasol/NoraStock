/*
  Warnings:

  - Added the required column `serviceUserId` to the `ApiKey` table without a default value. This is not possible if the table is not empty.

*/
-- AlterTable
ALTER TABLE "ApiKey" ADD COLUMN     "role" "StockRole" NOT NULL DEFAULT 'VIEWER',
ADD COLUMN     "serviceUserId" TEXT NOT NULL;
