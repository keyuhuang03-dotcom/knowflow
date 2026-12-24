-- W3/W4 final joint candidate only. NOT applied to a shared or production database.
-- Controlled logical deletion and immutable snapshots for PRD AC-035 / traceable original work.
ALTER TABLE "AccountMistake" ADD COLUMN "deletedAt" DATETIME;
ALTER TABLE "AccountMistake" ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1;

CREATE TABLE "AccountMistakeHistory" (
    "id" TEXT NOT NULL,
    "mistakeId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "event" TEXT NOT NULL,
    "snapshot" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("id"),
    CONSTRAINT "AccountMistakeHistory_mistakeId_fkey" FOREIGN KEY ("mistakeId") REFERENCES "AccountMistake" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "AccountMistakeHistory_mistakeId_revision_key" ON "AccountMistakeHistory"("mistakeId", "revision");
CREATE INDEX "AccountMistakeHistory_userId_mistakeId_idx" ON "AccountMistakeHistory"("userId", "mistakeId");
