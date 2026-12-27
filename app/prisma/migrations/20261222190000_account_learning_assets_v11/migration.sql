-- W4 V1.1 isolated candidate only. NOT applied to shared or production data.
-- W3 remains the sole authority for mistakes, notes and personal understanding.
-- Existing confirmed rows gain ownership lazily from their confirmation's subject;
-- legacy rows with no subject stay NULL and are never guessed into a Subject.
ALTER TABLE "AccountMistake" ADD COLUMN "subjectId" TEXT;
CREATE INDEX "AccountMistake_userId_subjectId_idx" ON "AccountMistake"("userId", "subjectId");

UPDATE "AccountMistake"
SET "subjectId" = (
    SELECT k."subjectId" FROM "AccountMistakeNode" l
    JOIN "KnowledgeNode" k ON k."id" = l."nodeId"
    WHERE l."mistakeId" = "AccountMistake"."id"
    GROUP BY k."subjectId"
    HAVING COUNT(*) = (SELECT COUNT(*) FROM "AccountMistakeNode" x WHERE x."mistakeId" = "AccountMistake"."id")
    LIMIT 1
)
WHERE "subjectId" IS NULL AND EXISTS (
    SELECT 1 FROM "AccountMistakeNode" l WHERE l."mistakeId" = "AccountMistake"."id"
);

CREATE TABLE "AccountNote" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "title" TEXT,
    "body" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "deletedAt" DATETIME,
    "revision" INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY ("id"),
    CONSTRAINT "AccountNote_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "AccountNote_subjectId_fkey" FOREIGN KEY ("subjectId") REFERENCES "Subject" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "AccountNote_userId_subjectId_updatedAt_idx" ON "AccountNote"("userId", "subjectId", "updatedAt");

CREATE TABLE "AccountNoteNode" (
    "noteId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("noteId", "nodeId"),
    CONSTRAINT "AccountNoteNode_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "AccountNote" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AccountNoteNode_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "KnowledgeNode" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "AccountNoteNode_nodeId_idx" ON "AccountNoteNode"("nodeId");

CREATE TABLE "AccountNoteHistory" (
    "id" TEXT NOT NULL,
    "noteId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "event" TEXT NOT NULL,
    "snapshot" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("id"),
    CONSTRAINT "AccountNoteHistory_noteId_fkey" FOREIGN KEY ("noteId") REFERENCES "AccountNote" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AccountNoteHistory_noteId_revision_key" ON "AccountNoteHistory"("noteId", "revision");
CREATE INDEX "AccountNoteHistory_userId_noteId_idx" ON "AccountNoteHistory"("userId", "noteId");

CREATE TABLE "AccountUnderstanding" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "deletedAt" DATETIME,
    "revision" INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY ("id"),
    CONSTRAINT "AccountUnderstanding_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "AccountUnderstanding_subjectId_fkey" FOREIGN KEY ("subjectId") REFERENCES "Subject" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "AccountUnderstanding_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "KnowledgeNode" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AccountUnderstanding_userId_nodeId_key" ON "AccountUnderstanding"("userId", "nodeId");
CREATE INDEX "AccountUnderstanding_userId_subjectId_updatedAt_idx" ON "AccountUnderstanding"("userId", "subjectId", "updatedAt");

CREATE TABLE "AccountUnderstandingHistory" (
    "id" TEXT NOT NULL,
    "understandingId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "event" TEXT NOT NULL,
    "snapshot" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("id"),
    CONSTRAINT "AccountUnderstandingHistory_understandingId_fkey" FOREIGN KEY ("understandingId") REFERENCES "AccountUnderstanding" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AccountUnderstandingHistory_understandingId_revision_key" ON "AccountUnderstandingHistory"("understandingId", "revision");
CREATE INDEX "AccountUnderstandingHistory_userId_understandingId_idx" ON "AccountUnderstandingHistory"("userId", "understandingId");
