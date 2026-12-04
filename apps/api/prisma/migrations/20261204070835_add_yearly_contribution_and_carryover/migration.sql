-- AlterTable
ALTER TABLE "transactions" ADD COLUMN     "carryoverAmountKES" INTEGER,
ADD COLUMN     "carryoverFromYear" INTEGER,
ADD COLUMN     "carryoverToYear" INTEGER;
