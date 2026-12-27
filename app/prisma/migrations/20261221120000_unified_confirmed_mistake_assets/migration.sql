-- W4 第二轮隔离联合候选，尚未应用到任何正式数据库。
-- 唯一错题正文仍在 W3 AccountMistake；这里只增加规范节点关系与人工确认幂等凭据。
CREATE TABLE "AccountMistakeNode" (
    "mistakeId" TEXT NOT NULL,
    "nodeId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("mistakeId", "nodeId"),
    CONSTRAINT "AccountMistakeNode_mistakeId_fkey" FOREIGN KEY ("mistakeId") REFERENCES "AccountMistake" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "AccountMistakeNode_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "KnowledgeNode" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "AccountMistakeNode_nodeId_idx" ON "AccountMistakeNode"("nodeId");

CREATE TABLE "AccountMistakeConfirmation" (
    "userId" TEXT NOT NULL,
    "actionId" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "mistakeId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("userId", "actionId"),
    CONSTRAINT "AccountMistakeConfirmation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "AccountMistakeConfirmation_mistakeId_fkey" FOREIGN KEY ("mistakeId") REFERENCES "AccountMistake" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "AccountMistakeConfirmation_mistakeId_idx" ON "AccountMistakeConfirmation"("mistakeId");
