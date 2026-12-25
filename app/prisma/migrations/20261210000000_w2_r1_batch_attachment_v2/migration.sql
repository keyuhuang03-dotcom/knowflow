PRAGMA foreign_keys=ON;
BEGIN IMMEDIATE;
CREATE TEMP VIEW r1_legacy_audit AS
SELECT l.*, b.userId AS batchOwner, a.userId AS attachmentOwner,
       b.id IS NULL AS missingBatch, a.id IS NULL AS missingAttachment
FROM BatchAttachment l
LEFT JOIN IntakeBatch b ON b.id=l.batchId
LEFT JOIN Attachment a ON a.id=l.attachmentId;

CREATE TEMP TABLE r1_guard (ok INTEGER NOT NULL CHECK(ok=1));
INSERT OR ROLLBACK INTO r1_guard
SELECT NOT EXISTS(SELECT 1 FROM r1_legacy_audit
 WHERE missingBatch OR missingAttachment OR batchOwner IS NULL
 OR attachmentOwner IS NULL OR batchOwner <> attachmentOwner);
-- CreateTable
CREATE TABLE "BatchAttachmentV2" (
    "userId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "attachmentId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    PRIMARY KEY ("batchId", "role", "position"),
    CONSTRAINT "BatchAttachmentV2_userId_batchId_fkey" FOREIGN KEY ("userId", "batchId") REFERENCES "IntakeBatch" ("userId", "id") ON DELETE CASCADE ON UPDATE RESTRICT,
    CONSTRAINT "BatchAttachmentV2_userId_attachmentId_fkey" FOREIGN KEY ("userId", "attachmentId") REFERENCES "Attachment" ("userId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- CreateIndex
CREATE INDEX "BatchAttachmentV2_attachmentId_idx" ON "BatchAttachmentV2"("attachmentId");

-- CreateIndex
CREATE UNIQUE INDEX "Attachment_userId_id_key" ON "Attachment"("userId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "IntakeBatch_userId_id_key" ON "IntakeBatch"("userId", "id");

INSERT INTO BatchAttachmentV2(userId,batchId,attachmentId,role,position)
SELECT batchOwner,batchId,attachmentId,role,position FROM r1_legacy_audit;
INSERT OR ROLLBACK INTO r1_guard
SELECT (SELECT count(*) FROM BatchAttachment)=(SELECT count(*) FROM BatchAttachmentV2)
 AND NOT EXISTS (
   SELECT batchOwner,batchId,attachmentId,role,position FROM r1_legacy_audit
   EXCEPT SELECT userId,batchId,attachmentId,role,position FROM BatchAttachmentV2
 )
 AND NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check);
COMMIT;
