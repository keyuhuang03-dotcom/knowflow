CREATE TABLE "AuthAttemptWindow" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "expiresMs" BIGINT NOT NULL,
    "count" INTEGER NOT NULL
);
CREATE INDEX "AuthAttemptWindow_expiresMs_idx" ON "AuthAttemptWindow"("expiresMs");
