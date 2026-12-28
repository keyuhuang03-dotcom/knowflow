-- Additive candidate: existing mistakes, attachments, histories and users are untouched.
CREATE UNIQUE INDEX "AccountMistake_userId_id_key" ON "AccountMistake"("userId", "id");
CREATE TABLE "AccountMistakeAttachment" (
  "mistakeId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "attachmentId" TEXT NOT NULL,
  "position" INTEGER NOT NULL CHECK ("position" >= 0 AND "position" < 6),
  PRIMARY KEY ("mistakeId", "attachmentId"),
  CONSTRAINT "AccountMistakeAttachment_mistake_fkey" FOREIGN KEY ("userId", "mistakeId") REFERENCES "AccountMistake"("userId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "AccountMistakeAttachment_attachment_fkey" FOREIGN KEY ("userId", "attachmentId") REFERENCES "Attachment"("userId", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AccountMistakeAttachment_mistakeId_position_key" ON "AccountMistakeAttachment"("mistakeId", "position");
CREATE INDEX "AccountMistakeAttachment_userId_attachmentId_idx" ON "AccountMistakeAttachment"("userId", "attachmentId");
