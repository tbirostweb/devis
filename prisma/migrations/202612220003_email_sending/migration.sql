-- AlterTable : trace du dernier envoi par email des devis et factures (additif).
ALTER TABLE `Quote` ADD COLUMN `emailedAt` DATETIME(3) NULL;
ALTER TABLE `Quote` ADD COLUMN `emailedTo` VARCHAR(3000) NOT NULL DEFAULT '';
ALTER TABLE `Invoice` ADD COLUMN `emailedAt` DATETIME(3) NULL;
ALTER TABLE `Invoice` ADD COLUMN `emailedTo` VARCHAR(3000) NOT NULL DEFAULT '';
