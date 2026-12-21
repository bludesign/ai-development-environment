import { expect, test, vi } from "vitest";
import { pipelineScope } from "@/lib/pipeline-scope";
import { checkedOutBranchCandidates } from "./pipeline-scope";

const findMany = vi.hoisted(() => vi.fn());
vi.mock("@/data/prisma-client", () => ({
  getPrismaClient: async () => ({ codebase: { findMany } }),
}));

test("saved settings choose one scope with all pipelines taking precedence", () => {
  expect(pipelineScope()).toBe("MINE");
  for (const includeCheckedOutBranches of [false, true]) {
    expect(
      pipelineScope({ showAllPipelines: false, includeCheckedOutBranches }),
    ).toBe(includeCheckedOutBranches ? "RELEVANT" : "MINE");
    expect(
      pipelineScope({ showAllPipelines: true, includeCheckedOutBranches }),
    ).toBe("ALL");
  }
});

test("collects distinct checkouts across agents and excludes all known default branches and patterns", async () => {
  const repository = { defaultBranchPatternsJson: '["release/*"]' };
  findMany.mockResolvedValueOnce([
    {
      repository,
      defaultBranch: "main",
      branch: "feature/a",
      worktrees: ["main", "trunk", "release/1", "feature/b", null].map(
        (branch) => ({ branch }),
      ),
    },
    {
      repository,
      defaultBranch: "trunk",
      branch: "master",
      worktrees: [{ branch: "feature/b" }],
    },
  ]);
  const canonicalOrigin = "github.com/org/repo";
  expect(await checkedOutBranchCandidates(canonicalOrigin, "master")).toEqual(
    new Set(["feature/a", "feature/b"]),
  );
  expect(findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { repository: { canonicalOrigin } },
      select: expect.objectContaining({
        worktrees: expect.objectContaining({ where: { missingAt: null } }),
      }),
    }),
  );
});
