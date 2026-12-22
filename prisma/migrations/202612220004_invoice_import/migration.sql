-- AlterTable : factures PDF importées (additif, les factures existantes restent « studio »).
ALTER TABLE `Invoice` ADD COLUMN `source` VARCHAR(191) NOT NULL DEFAULT 'studio';
ALTER TABLE `Invoice` ADD COLUMN `importDocumentId` VARCHAR(191) NULL;

-- CreateIndex
CREATE UNIQUE INDEX `Invoice_importDocumentId_key` ON `Invoice`(`importDocumentId`);
