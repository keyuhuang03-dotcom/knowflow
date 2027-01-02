BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS "AccountUnderstandingNode" (
  "understandingId" TEXT NOT NULL REFERENCES "AccountUnderstanding"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "nodeId" TEXT NOT NULL REFERENCES "KnowledgeNode"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  PRIMARY KEY ("understandingId","nodeId")
);
CREATE INDEX IF NOT EXISTS "AccountUnderstandingNode_nodeId_understandingId_idx"
  ON "AccountUnderstandingNode"("nodeId","understandingId");
INSERT INTO "AccountUnderstandingNode" ("understandingId","nodeId")
  SELECT "id","nodeId" FROM "AccountUnderstanding" WHERE true
  ON CONFLICT("understandingId","nodeId") DO NOTHING;
COMMIT;
