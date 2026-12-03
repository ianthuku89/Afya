/*
  Warnings:

  - A unique constraint covering the columns `[crNumber]` on the table `users` will be added. If there are existing duplicate values, this will fail.

*/
-- AlterTable
ALTER TABLE "users" ADD COLUMN     "crNumber" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "users_crNumber_key" ON "users"("crNumber");
