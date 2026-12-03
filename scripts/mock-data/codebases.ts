import type { PrismaClient } from "../../src/generated/prisma/client";

import { ids } from "./ids";
import { daysAgo, hoursAgo, minutesAgo } from "./time";

const BASE = "/Users/acme/Repositories";

/**
 * Highlight colors are Tailwind palette *names* (see COLORS in
 * src/components/worktrees/worktrees-page.tsx), not hex — the UI maps the stored value
 * through the class records in src/lib/worktree-highlight.ts, so a hex value silently
 * renders unhighlighted. Every worktree gets one so the accent stripe is visible on each
 * page that surfaces a worktree: primary checkouts green, feature branches purple/blue.
 *
 * Records that snapshot a worktree's color when they are created — notifications, for one —
 * import this map so the copy stays in step with the worktree it came from.
 */
export const HIGHLIGHTS = {
  webMain: "green",
  webFeature: "purple",
  iosMain: "green",
  apiFeature: "blue",
} as const;

export async function seedCodebases(prisma: PrismaClient): Promise<void> {
  await prisma.codebaseRepository.createMany({
    data: [
      {
        id: ids.repositories.web,
        canonicalOrigin: "github.com/acme/web-app",
        displayOrigin: "github.com/acme/web-app",
        name: "web-app",
        description: "Acme customer web application (Next.js).",
        defaultBranchPatternsJson: JSON.stringify(["release/*"]),
        createdAt: daysAgo(120),
      },
      {
        id: ids.repositories.ios,
        canonicalOrigin: "github.com/acme/ios-app",
        displayOrigin: "github.com/acme/ios-app",
        name: "ios-app",
        description: "Acme iOS client application (Swift).",
        createdAt: daysAgo(110),
      },
      {
        id: ids.repositories.api,
        canonicalOrigin: "github.com/acme/api",
        displayOrigin: "github.com/acme/api",
        name: "api",
        description: "Acme platform API service.",
        createdAt: daysAgo(90),
      },
    ],
  });

  const branches = JSON.stringify(["main", "develop", "release/1.0"]);
  await prisma.codebase.createMany({
    data: [
      {
        id: ids.codebases.web,
        repositoryId: ids.repositories.web,
        agentId: ids.agents.studio,
        folder: `${BASE}/web-app`,
        observedOrigin: "github.com/acme/web-app",
        branch: "main",
        headSha: "9f3c1a2b4d5e6f7089a1b2c3d4e5f60718293a4b",
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        syncState: "IN_SYNC",
        availability: "AVAILABLE",
        defaultBranch: "main",
        localBranchesJson: branches,
        remoteBranchesJson: branches,
        lastCheckedAt: minutesAgo(3),
        lastFetchedAt: minutesAgo(3),
      },
      {
        id: ids.codebases.ios,
        repositoryId: ids.repositories.ios,
        agentId: ids.agents.studio,
        folder: `${BASE}/ios-app`,
        observedOrigin: "github.com/acme/ios-app",
        branch: "main",
        headSha: "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d",
        upstream: "origin/main",
        ahead: 2,
        behind: 0,
        syncState: "AHEAD",
        availability: "AVAILABLE",
        defaultBranch: "main",
        localBranchesJson: branches,
        remoteBranchesJson: branches,
        lastCheckedAt: minutesAgo(5),
        lastFetchedAt: minutesAgo(5),
      },
      {
        id: ids.codebases.api,
        repositoryId: ids.repositories.api,
        agentId: ids.agents.studio,
        folder: `${BASE}/api`,
        observedOrigin: "github.com/acme/api",
        branch: "develop",
        headSha: "abcdef0123456789abcdef0123456789abcdef01",
        upstream: "origin/develop",
        ahead: 0,
        behind: 3,
        syncState: "BEHIND",
        availability: "AVAILABLE",
        defaultBranch: "main",
        localBranchesJson: branches,
        remoteBranchesJson: branches,
        lastCheckedAt: minutesAgo(8),
        lastFetchedAt: minutesAgo(8),
      },
    ],
  });

  for (const codebase of await prisma.codebase.findMany()) {
    const names = [
      codebase.branch || "main",
      "feature/archived-search",
      "fix/old-layout",
      "experiment/cache",
    ];
    const scannedAt = minutesAgo(3).toISOString();
    await prisma.codebase.update({
      where: { id: codebase.id },
      data: {
        localBranchesJson: JSON.stringify(names),
        localBranchInventoryAttemptedAt: new Date(scannedAt),
        localBranchInventoryJson: JSON.stringify({
          scannedAt,
          branches: names.map((name, index) => ({
            name,
            headSha: "a".repeat(40),
            lastCommitAt: daysAgo([1, 120, 46, 9][index]!).toISOString(),
            lastCommitMessage: [
              "Keep the base branch up to date",
              "Add archived search results",
              "Fix compact layout spacing",
              "Explore cache improvements",
            ][index],
            lastCommitAuthor: [
              "Dana Alvarez",
              "Priya Nair",
              "John Smith",
              "Dana Alvarez",
            ][index],
            current: index === 0,
            checkedOutPath: index === 0 ? codebase.folder : null,
          })),
        }),
      },
    });
  }

  await prisma.worktree.createMany({
    data: [
      {
        id: ids.worktrees.webMain,
        codebaseId: ids.codebases.web,
        gitDirectory: `${BASE}/web-app/.git`,
        folder: `${BASE}/web-app`,
        relativePath: "web-app",
        primary: true,
        branch: "main",
        headSha: "9f3c1a2b4d5e6f7089a1b2c3d4e5f60718293a4b",
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        syncState: "IN_SYNC",
        pushStatus: "READY",
        highlightColor: HIGHLIGHTS.webMain,
        availability: "AVAILABLE",
        lastCheckedAt: minutesAgo(3),
        createdAt: daysAgo(120),
      },
      {
        id: "worktree-web-release",
        codebaseId: ids.codebases.web,
        gitDirectory: `${BASE}/web-app/.git/worktrees/release-1`,
        folder: `${BASE}/web-app-release-1`,
        relativePath: "web-app-release-1",
        branch: "release/1.0",
        headSha: "9f3c1a2b4d5e6f7089a1b2c3d4e5f60718293a4b",
        upstream: "origin/release/1.0",
        baseBranchOverride: "develop",
        baseAhead: 0,
        baseBehind: 3,
        ahead: 0,
        behind: 2,
        syncState: "BEHIND",
        hasUnstagedChanges: true,
        pushStatus: "DIRTY",
        highlightColor: "green",
        availability: "AVAILABLE",
        lastCheckedAt: minutesAgo(3),
        createdAt: daysAgo(30),
      },
      {
        id: ids.worktrees.webFeature,
        codebaseId: ids.codebases.web,
        gitDirectory: `${BASE}/web-app-quick-search/.git`,
        folder: `${BASE}/web-app-quick-search`,
        relativePath: "web-app-quick-search",
        branch: "feature/quick-search",
        headSha: ids.pullRequests.headSha,
        upstream: "origin/feature/quick-search",
        ahead: 4,
        behind: 1,
        syncState: "DIVERGED",
        hasStagedChanges: true,
        hasUnstagedChanges: true,
        pushStatus: "DIVERGED",
        highlightColor: HIGHLIGHTS.webFeature,
        availability: "AVAILABLE",
        lastCheckedAt: minutesAgo(2),
        createdAt: daysAgo(6),
        pullRequestLookupOrigin: "github.com/acme/web-app",
        pullRequestLookupBranch: "feature/quick-search",
        pullRequestLookupAt: minutesAgo(2),
      },
      {
        id: ids.worktrees.iosMain,
        codebaseId: ids.codebases.ios,
        gitDirectory: `${BASE}/ios-app/.git`,
        folder: `${BASE}/ios-app`,
        relativePath: "ios-app",
        primary: true,
        branch: "main",
        headSha: "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d",
        upstream: "origin/main",
        ahead: 2,
        behind: 0,
        syncState: "AHEAD",
        pushStatus: "READY",
        highlightColor: HIGHLIGHTS.iosMain,
        availability: "AVAILABLE",
        lastCheckedAt: minutesAgo(5),
        createdAt: daysAgo(110),
      },
      {
        id: ids.worktrees.apiFeature,
        codebaseId: ids.codebases.api,
        gitDirectory: `${BASE}/api-feature-auth/.git`,
        folder: `${BASE}/api-feature-auth`,
        relativePath: "api-feature-auth",
        branch: ids.pullRequests.oauthDeviceFlow.branch,
        headSha: ids.pullRequests.oauthDeviceFlow.headSha,
        upstream: `origin/${ids.pullRequests.oauthDeviceFlow.branch}`,
        ahead: 7,
        behind: 0,
        syncState: "AHEAD",
        hasUnstagedChanges: true,
        pushStatus: "READY",
        highlightColor: HIGHLIGHTS.apiFeature,
        availability: "AVAILABLE",
        lastCheckedAt: minutesAgo(6),
        createdAt: daysAgo(3),
      },
    ],
  });

  await prisma.codebaseRepositoryPreparation.createMany({
    data: [
      {
        id: "preparation-web-env",
        repositoryId: ids.repositories.web,
        kind: "WRITE",
        path: ".env.local",
        contents: Buffer.from("NEXT_PUBLIC_API_URL=http://localhost:4000\n"),
        contentSha256:
          "5c770441f20e58314232019270944ed947cf22cd28ee1a2e0c14183d775e1b78",
        byteCount: 42,
        definitionHash:
          "write-5c770441f20e58314232019270944ed947cf22cd28ee1a2e0c14183d775e1b78",
      },
      {
        id: "preparation-web-delete-debug",
        repositoryId: ids.repositories.web,
        kind: "DELETE",
        path: "tmp/debug.flag",
        definitionHash: "delete-tmp-debug-flag-v1",
      },
      {
        id: "preparation-web-assume-settings",
        repositoryId: ids.repositories.web,
        kind: "ASSUME_UNCHANGED",
        path: ".vscode/settings.json",
        definitionHash: "assume-vscode-settings-v1",
      },
      {
        id: "preparation-ios-xcconfig",
        repositoryId: ids.repositories.ios,
        kind: "WRITE",
        path: "AcmeApp/Config/Local.xcconfig",
        contents: Buffer.from("API_HOST = localhost\n"),
        contentSha256:
          "10cef5ae0574ec71bf4e9ed100535d6d6ad36d08cde2b5063a924cefa597ddfd",
        byteCount: 21,
        definitionHash:
          "write-10cef5ae0574ec71bf4e9ed100535d6d6ad36d08cde2b5063a924cefa597ddfd",
      },
      {
        id: "preparation-ios-assume-secrets",
        repositoryId: ids.repositories.ios,
        kind: "ASSUME_UNCHANGED",
        path: "AcmeApp/Config/Secrets.xcconfig",
        definitionHash: "assume-ios-secrets-v1",
      },
    ],
  });

  await prisma.worktreePreparationStatus.createMany({
    data: [
      {
        worktreeId: ids.worktrees.webMain,
        preparationId: "preparation-web-env",
        definitionHash:
          "write-5c770441f20e58314232019270944ed947cf22cd28ee1a2e0c14183d775e1b78",
        state: "APPLIED",
        checkedAt: minutesAgo(4),
      },
      {
        worktreeId: ids.worktrees.webMain,
        preparationId: "preparation-web-delete-debug",
        definitionHash: "delete-tmp-debug-flag-v1",
        state: "APPLIED",
        checkedAt: minutesAgo(4),
      },
      {
        worktreeId: ids.worktrees.webMain,
        preparationId: "preparation-web-assume-settings",
        definitionHash: "assume-vscode-settings-v1",
        state: "APPLIED",
        checkedAt: minutesAgo(4),
      },
      {
        worktreeId: ids.worktrees.webFeature,
        preparationId: "preparation-web-env",
        definitionHash:
          "write-5c770441f20e58314232019270944ed947cf22cd28ee1a2e0c14183d775e1b78",
        state: "DRIFTED",
        message: "File contents differ from the configured upload",
        checkedAt: minutesAgo(2),
      },
      {
        worktreeId: ids.worktrees.webFeature,
        preparationId: "preparation-web-delete-debug",
        definitionHash: "delete-tmp-debug-flag-v1",
        state: "PENDING",
        checkedAt: minutesAgo(2),
      },
      {
        worktreeId: ids.worktrees.webFeature,
        preparationId: "preparation-web-assume-settings",
        definitionHash: "assume-vscode-settings-v1",
        state: "SUSPENDED",
        message: "Suspended while a rebase is in progress",
        checkedAt: minutesAgo(2),
      },
      {
        worktreeId: ids.worktrees.iosMain,
        preparationId: "preparation-ios-xcconfig",
        definitionHash:
          "write-10cef5ae0574ec71bf4e9ed100535d6d6ad36d08cde2b5063a924cefa597ddfd",
        state: "APPLIED",
        checkedAt: minutesAgo(5),
      },
      {
        worktreeId: ids.worktrees.iosMain,
        preparationId: "preparation-ios-assume-secrets",
        definitionHash: "assume-ios-secrets-v1",
        state: "NOT_APPLICABLE",
        message: "Path is missing or untracked",
        checkedAt: minutesAgo(5),
      },
    ],
  });

  // Tag colors go through the same palette-name lookup as highlights, so they are names too.
  await prisma.worktreeTag.createMany({
    data: [
      { id: ids.worktreeTags.review, name: "In Review", color: "violet" },
      { id: ids.worktreeTags.ready, name: "Ready to Merge", color: "emerald" },
      { id: ids.worktreeTags.blocked, name: "Blocked", color: "red" },
    ],
  });

  await prisma.worktreeTagAssignment.createMany({
    data: [
      { worktreeId: ids.worktrees.webFeature, tagId: ids.worktreeTags.review },
      { worktreeId: ids.worktrees.apiFeature, tagId: ids.worktreeTags.ready },
    ],
  });

  await prisma.worktreePullRequest.createMany({
    data: [
      {
        worktreeId: ids.worktrees.webFeature,
        githubId: "PR_kwACME42",
        number: ids.pullRequests.number,
        title: "Add quick search to the global navigation bar",
        authorLogin: ids.pullRequests.authorLogin,
        url: "https://github.com/acme/web-app/pull/42",
        repositoryGithubId: ids.pullRequests.repositoryGithubId,
        repositoryNameWithOwner: "acme/web-app",
        repositoryUrl: "https://github.com/acme/web-app",
        labelsJson: JSON.stringify(["enhancement", "frontend"]),
        jiraKey: ids.jira.issueKey,
        reviewDecision: "REVIEW_REQUIRED",
        requestedReviewerCount: 2,
        unresolvedReviewThreadCount: 2,
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "BLOCKED",
        autoMergeEnabled: false,
        viewerCanEnableAutoMerge: true,
        viewerCanDisableAutoMerge: false,
        headRefOid: ids.pullRequests.headSha,
        headRefName: "feature/quick-search",
        githubCreatedAt: daysAgo(5),
      },
      {
        worktreeId: ids.worktrees.apiFeature,
        githubId: "PR_kwACME58",
        number: ids.pullRequests.oauthDeviceFlow.number,
        title: ids.pullRequests.oauthDeviceFlow.title,
        authorLogin: ids.pullRequests.oauthDeviceFlow.authorLogin,
        url: "https://github.com/acme/api/pull/58",
        repositoryGithubId: "R_kgACMEapi",
        repositoryNameWithOwner: "acme/api",
        repositoryUrl: "https://github.com/acme/api",
        labelsJson: JSON.stringify(["backend"]),
        reviewDecision: "APPROVED",
        unresolvedReviewThreadCount: 0,
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        autoMergeEnabled: true,
        viewerCanEnableAutoMerge: false,
        viewerCanDisableAutoMerge: true,
        headRefOid: ids.pullRequests.oauthDeviceFlow.headSha,
        headRefName: ids.pullRequests.oauthDeviceFlow.branch,
        githubCreatedAt: daysAgo(2),
      },
    ],
  });

  await prisma.worktreeAutoSync.create({
    data: {
      worktreeId: ids.worktrees.apiFeature,
      state: "ACTIVE",
      branch: "feature/oauth-device-flow",
      lastSyncedAt: hoursAgo(1),
    },
  });
}
