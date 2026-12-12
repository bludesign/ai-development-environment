CREATE TABLE "IosIntentReceipt" (
  "userId" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "inputDigest" TEXT NOT NULL,
  "stateDigest" TEXT NOT NULL,
  "tokenDigest" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'ready',
  "resultId" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("userId", "requestId"),
  CONSTRAINT "IosIntentReceipt_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "IosIntentReceipt_createdAt_idx" ON "IosIntentReceipt"("createdAt");
