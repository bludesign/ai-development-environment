import "server-only";

import {
  isDefaultBranch,
  parseDefaultBranchPatterns,
} from "@ai-development-environment/agent-contract/codebases";
import { getPrismaClient } from "@/data/prisma-client";

/** Local candidates only. Each provider must also check branch protection. */
export async function checkedOutBranchCandidates(
  canonicalOrigin: string,
  providerDefaultBranch?: string | null,
): Promise<Set<string>> {
  const prisma = await getPrismaClient();
  const codebases = await prisma.codebase.findMany({
    where: { repository: { canonicalOrigin } },
    select: {
      branch: true,
      defaultBranch: true,
      repository: { select: { defaultBranchPatternsJson: true } },
      worktrees: { where: { missingAt: null }, select: { branch: true } },
    },
  });
  const defaults = new Set(codebases.map((codebase) => codebase.defaultBranch));
  const patterns = parseDefaultBranchPatterns(
    codebases[0]?.repository?.defaultBranchPatternsJson,
  );
  const candidates = new Set<string>();
  for (const codebase of codebases) {
    for (const { branch } of [codebase, ...codebase.worktrees]) {
      if (
        branch &&
        !defaults.has(branch) &&
        !isDefaultBranch(branch, providerDefaultBranch, patterns)
      )
        candidates.add(branch);
    }
  }
  return candidates;
}
