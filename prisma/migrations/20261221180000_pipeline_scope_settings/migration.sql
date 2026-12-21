ALTER TABLE "ActionCenterSettings" ADD COLUMN "showAllPipelines" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ActionCenterSettings" ADD COLUMN "includeCheckedOutBranches" BOOLEAN NOT NULL DEFAULT false;
