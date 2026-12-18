ALTER TABLE "WorktreeMergeBatch" ADD COLUMN "surface" TEXT NOT NULL DEFAULT 'WORKTREES';

DROP INDEX "WorktreeMergeBatch_appId_agentId_createdAt_idx";
CREATE INDEX "WorktreeMergeBatch_surface_appId_agentId_createdAt_idx" ON "WorktreeMergeBatch"("surface", "appId", "agentId", "createdAt");
