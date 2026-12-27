-- Additive candidate: existing notes, attachments, histories and users are untouched.
CREATE UNIQUE INDEX "AccountNote_userId_id_key" ON "AccountNote"("userId", "id");
CREATE TABLE "AccountNoteAttachment" (
  "noteId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "attachmentId" TEXT NOT NULL,
  "position" INTEGER NOT NULL CHECK ("position" >= 0 AND "position" < 6),
  PRIMARY KEY ("noteId", "attachmentId"),
  CONSTRAINT "AccountNoteAttachment_note_fkey" FOREIGN KEY ("userId", "noteId") REFERENCES "AccountNote"("userId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "AccountNoteAttachment_attachment_fkey" FOREIGN KEY ("userId", "attachmentId") REFERENCES "Attachment"("userId", "id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AccountNoteAttachment_noteId_position_key" ON "AccountNoteAttachment"("noteId", "position");
CREATE INDEX "AccountNoteAttachment_userId_attachmentId_idx" ON "AccountNoteAttachment"("userId", "attachmentId");
