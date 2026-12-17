import {
  isDefaultBranch,
  parseDefaultBranchPatterns,
} from "@ai-development-environment/agent-contract/codebases";
import type { PrismaClient } from "@/generated/prisma/client";

import type { VerifiedWorktree } from "./action-center-requests";
import { FAILED_REQUEST_PIPELINE_STATUSES } from "./request-pipeline-status";

export type ActionCenterIndexCursor = {
  scope?: string;
  priority: number;
  updatedAt: string;
  key: string;
};

export type ActionCenterIndexRow = {
  resourceKind: string;
  resourceId: string;
  reason: string;
  secondaryReason?: "WORKTREE_WITHOUT_REQUEST";
  key: string;
  priority: number | bigint;
  updatedAt: string;
};

type ActionCenterCountRow = {
  totalCount: number | bigint;
  needsAttentionCount: number | bigint;
};

const FAILED_REQUEST_PIPELINE_SQL = `
  UPPER(COALESCE(json_extract(request.payloadJson, '$.request.pipelineStatus'), 'NONE'))
  IN (${FAILED_REQUEST_PIPELINE_STATUSES.map((status) => `'${status}'`).join(", ")})
`;

const VISIBILITY_SETTINGS_SQL = `
  visibility_settings AS (
    SELECT
      params.nowJulianDay, params.isSidebar,
      COALESCE(settings.maximumRequestAgeDays, 30) AS ageDays,
      COALESCE(settings.showMyRequestsInSidebar, 1) AS showMine,
      COALESCE(settings.showReviewRequestsInSidebar, 1) AS showReviews,
      COALESCE(settings.hideUnapprovedRequestsInSidebar, 1) AS hideUnapproved,
      COALESCE(settings.hideRunningPipelineRequestsInSidebar, 1) AS hideRunning,
      COALESCE(settings.showDirtyWorktreesInActionCenter, 0) AS showDirtyWorktrees,
      COALESCE(settings.showDirtyWorktreesInSidebar, 1) AS showDirtyWorktreesInSidebar
    FROM (SELECT julianday(?) AS nowJulianDay, ? AS isSidebar) AS params
    LEFT JOIN ActionCenterSettings AS settings ON settings.id = 'default'
  )
`;

const FULL_REQUESTS_SQL = `
    FROM ActionCenterRequest AS request CROSS JOIN visibility_settings AS settings
    WHERE (request.isMine = 1 OR request.requiresMyApproval = 1)
      AND (settings.ageDays = 0 OR julianday(request.createdAt) >= settings.nowJulianDay - settings.ageDays)
`;

/** Read all request pages in one snapshot without hydrating the mixed queue. */
export function queryFullActionCenterRequests(
  prisma: Pick<PrismaClient, "$queryRawUnsafe">,
  id?: string,
) {
  return prisma.$queryRawUnsafe<
    Array<{ provider: string; accountKey: string; payloadJson: string }>
  >(
    `WITH ${VISIBILITY_SETTINGS_SQL}
     SELECT request.provider, request.accountKey, request.payloadJson
     ${FULL_REQUESTS_SQL}
       AND request.resourceKind IN ('PULL_REQUEST', 'MERGE_REQUEST')
       ${id ? "AND request.id = ?" : ""}`,
    new Date().toISOString(),
    0,
    ...(id ? [id] : []),
  );
}

const CANDIDATES_SQL = `
  WITH agent_candidates AS (
    SELECT
      run.kind AS resourceKind,
      run.id AS resourceId,
      run.kind || ':' || run.id AS key,
      CASE
        WHEN run.status = 'FAILED' THEN 'FAILED'
        WHEN EXISTS (
          SELECT 1
          FROM RunQuestionBatch AS batch
          WHERE batch.runId = run.id AND batch.status = 'PENDING'
        ) THEN 'QUESTION'
        WHEN substr(run.phase, -7) = '_FAILED'
          OR run.phase = 'IMPORTED_ACTIVE_COLLISION' THEN 'BLOCKED'
        ELSE 'ACTIVE'
      END AS reason,
      strftime('%Y-%m-%dT%H:%M:%fZ', run.updatedAt) AS updatedAt,
      CASE
        WHEN run.status = 'FAILED' THEN
          run.kind || ':' || run.id || ':0:' ||
          strftime(
            '%Y-%m-%dT%H:%M:%fZ',
            COALESCE(run.finishedAt, run.updatedAt)
          )
        ELSE NULL
      END AS failureFingerprint
    FROM AgentRun AS run
    WHERE run.archivedAt IS NULL
      AND run.kind IN ('PLAN', 'SESSION')
      AND run.status IN ('QUEUED', 'IN_PROGRESS', 'PAUSED', 'FAILED')
  ),
  workflow_candidates AS (
    SELECT
      'WORKFLOW' AS resourceKind,
      run.id AS resourceId,
      'WORKFLOW:' || run.id AS key,
      CASE
        WHEN run.status <> 'FAILED' AND EXISTS (
          SELECT 1
          FROM WorkflowStepAttempt AS attempt
          INNER JOIN RunQuestionBatch AS batch
            ON batch.workflowStepAttemptId = attempt.id
          WHERE attempt.runId = run.id
            AND attempt.supersededAt IS NULL
            AND batch.status = 'PENDING'
        ) THEN 'QUESTION'
        WHEN run.status = 'BLOCKED' THEN 'BLOCKED'
        WHEN run.status = 'FAILED' THEN 'FAILED'
        ELSE 'ACTIVE'
      END AS reason,
      strftime('%Y-%m-%dT%H:%M:%fZ', run.updatedAt) AS updatedAt,
      CASE
        WHEN run.status = 'FAILED' THEN
          'WORKFLOW:' || run.id || ':' || run.generation || ':' ||
          strftime(
            '%Y-%m-%dT%H:%M:%fZ',
            COALESCE(run.finishedAt, run.updatedAt)
          )
        ELSE NULL
      END AS failureFingerprint
    FROM WorkflowRun AS run
    WHERE run.archivedAt IS NULL
      AND run.status IN (
        'QUEUED',
        'RUNNING',
        'PAUSING',
        'PAUSED',
        'WAITING',
        'BLOCKED',
        'FAILED'
      )
  ),
  build_status_candidates AS (
    SELECT
      'BUILD' AS resourceKind,
      build.id AS resourceId,
      'BUILD:' || build.id AS key,
      CASE WHEN build.status = 'FAILED' THEN 'FAILED' ELSE 'ACTIVE' END AS reason,
      strftime('%Y-%m-%dT%H:%M:%fZ', build.updatedAt) AS updatedAt,
      CASE
        WHEN build.status = 'FAILED' THEN
          'BUILD:' || build.id || ':0:' ||
          strftime(
            '%Y-%m-%dT%H:%M:%fZ',
            COALESCE(build.finishedAt, build.updatedAt)
          )
        ELSE NULL
      END AS failureFingerprint
    FROM Build AS build
    WHERE build.status IN ('QUEUED', 'PREPARING', 'RUNNING', 'FAILED')
  ),
  ranked_builds AS (
    SELECT
      build.*,
      ROW_NUMBER() OVER (
        PARTITION BY CASE
          WHEN build.worktreeId IS NOT NULL
            AND build.configurationId IS NOT NULL THEN
            build.worktreeId || ':' || build.configurationId || ':' ||
            build.destinationType
          ELSE build.id
        END
        ORDER BY julianday(build.createdAt) DESC, build.id DESC
      ) AS targetRank
    FROM Build AS build
  ),
  unrun_build_candidates AS (
    SELECT
      'BUILD' AS resourceKind,
      build.id AS resourceId,
      'BUILD:' || build.id AS key,
      'UNRUN_BUILD' AS reason,
      strftime('%Y-%m-%dT%H:%M:%fZ', build.updatedAt) AS updatedAt,
      'BUILD:' || build.id || ':UNRUN_BUILD' AS failureFingerprint
    FROM ranked_builds AS build
    INNER JOIN Worktree AS worktree ON worktree.id = build.worktreeId
    WHERE build.targetRank = 1
      AND build.status = 'SUCCEEDED'
      AND worktree.missingAt IS NULL
      AND worktree.availability = 'AVAILABLE'
      AND EXISTS (
        SELECT 1
        FROM BuildArtifact AS artifact
        WHERE artifact.buildId = build.id AND artifact.kind = 'RUNNABLE_APP'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM BuildDeployment AS deployment
        WHERE deployment.buildId = build.id
      )
  ),
  ${VISIBILITY_SETTINGS_SQL},
  dirty_worktree_candidates AS (
    SELECT
      'WORKTREE' AS resourceKind,
      worktree.id AS resourceId,
      'WORKTREE:' || worktree.id AS key,
      'DIRTY_WORKTREE' AS reason,
      strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(worktree.dirtySince, worktree.createdAt)) AS updatedAt,
      NULL AS failureFingerprint
    FROM visibility_settings AS settings CROSS JOIN Worktree AS worktree
    WHERE settings.showDirtyWorktrees = 1
      AND (settings.isSidebar = 0 OR settings.showDirtyWorktreesInSidebar = 1)
      AND worktree.missingAt IS NULL
      AND worktree.availability = 'AVAILABLE'
      AND (worktree.hasStagedChanges OR worktree.hasUnstagedChanges)
  ),
  worktrees_without_request AS (
    SELECT
      'WORKTREE' AS resourceKind,
      worktree.id AS resourceId,
      'WORKTREE:' || worktree.id AS key,
      'WORKTREE_WITHOUT_REQUEST' AS reason,
      strftime('%Y-%m-%dT%H:%M:%fZ', worktree.createdAt) AS updatedAt,
      NULL AS failureFingerprint
    FROM json_each(?) AS verified
    JOIN Worktree AS worktree ON worktree.id = verified.value
    WHERE NOT EXISTS (
      SELECT 1 FROM dirty_worktree_candidates AS dirty
      WHERE dirty.resourceId = worktree.id
    )
  ),
  request_candidates AS (
    SELECT request.resourceKind, request.id AS resourceId, request.resourceKind || ':' || request.id AS key,
      CASE WHEN ${FAILED_REQUEST_PIPELINE_SQL} THEN 'FAILED' ELSE request.reason END AS reason,
      strftime('%Y-%m-%dT%H:%M:%fZ', request.updatedAt) AS updatedAt, NULL AS failureFingerprint
    ${FULL_REQUESTS_SQL}
      AND (CASE WHEN settings.isSidebar = 0 THEN 1 ELSE
        ((settings.showMine = 1 AND request.isMine = 1) OR (settings.showReviews = 1 AND request.requiresMyApproval = 1))
        AND (
          ${FAILED_REQUEST_PIPELINE_SQL}
          OR (
            (settings.hideUnapproved = 0 OR UPPER(COALESCE(json_extract(request.payloadJson, '$.request.approvalStatus'), 'UNKNOWN')) IN ('APPROVED', 'NONE', 'NOT_REQUIRED'))
            AND (settings.hideRunning = 0 OR UPPER(COALESCE(json_extract(request.payloadJson, '$.request.pipelineStatus'), 'NONE')) NOT IN ('EXPECTED', 'QUEUED', 'PENDING', 'PREPARING', 'IN_PROGRESS', 'RUNNING', 'CREATED', 'SCHEDULED', 'WAITING_FOR_RESOURCE', 'WAITING_FOR_CALLBACK', 'CANCELING'))
          )
        ) END)
  ),
  candidates AS (
    SELECT * FROM agent_candidates
    UNION ALL
    SELECT * FROM workflow_candidates
    UNION ALL
    SELECT * FROM build_status_candidates
    UNION ALL
    SELECT * FROM unrun_build_candidates
    UNION ALL
    SELECT * FROM request_candidates
    UNION ALL
    SELECT * FROM dirty_worktree_candidates
    UNION ALL
    SELECT * FROM worktrees_without_request
  ),
  visible AS (
    SELECT
      candidate.*,
      CASE candidate.reason
        WHEN 'QUESTION' THEN 0
        WHEN 'BLOCKED' THEN 1
        WHEN 'FAILED' THEN 2
        WHEN 'UNRUN_BUILD' THEN 3
        WHEN 'REVIEW_REQUIRED' THEN 4
        WHEN 'READY_TO_MERGE' THEN 5
        WHEN 'DIRTY_WORKTREE' THEN 6
        WHEN 'WORKTREE_WITHOUT_REQUEST' THEN 6
        ELSE 7
      END AS priority
    FROM candidates AS candidate
    WHERE candidate.failureFingerprint IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM ActionCenterAcknowledgement AS acknowledgement
        WHERE acknowledgement.resourceKind = candidate.resourceKind
          AND acknowledgement.resourceId = candidate.resourceId
          AND acknowledgement.failureFingerprint = candidate.failureFingerprint
      )
  )
`;

function countValue(value: number | bigint | undefined): number {
  return Number(value ?? 0);
}

// Recheck the verified branch against the same local snapshot as both index
// queries. A checkout, branch policy or request link can change between polls.
async function visibleWorktreesWithoutRequest(
  prisma: Pick<PrismaClient, "$queryRawUnsafe">,
  verified: VerifiedWorktree[],
  sidebar: number,
) {
  const rows = await prisma.$queryRawUnsafe<
    Array<{
      id: string;
      branch: string;
      defaultBranch: string | null;
      defaultBranchPatternsJson: string;
    }>
  >(
    `SELECT w.id, w.branch, c.defaultBranch, r.defaultBranchPatternsJson
     FROM ActionCenterSettings AS settings CROSS JOIN json_each(?) AS verified
     JOIN Worktree AS w ON w.id = json_extract(verified.value, '$.id')
     JOIN Codebase AS c ON c.id = w.codebaseId
     JOIN CodebaseRepository AS r ON r.id = c.repositoryId
     WHERE settings.id = 'default'
       AND settings.showWorktreesWithoutRequestInActionCenter = 1
       AND (? = 0 OR settings.showWorktreesWithoutRequestInSidebar = 1)
       AND w.missingAt IS NULL AND w.availability = 'AVAILABLE'
       AND w.baseAhead > 0 AND w.branch <> ''
       AND w.branch = json_extract(verified.value, '$.branch')
       AND r.canonicalOrigin = json_extract(verified.value, '$.canonicalOrigin') COLLATE NOCASE
       AND w.pullRequestLookupAt IS NOT NULL
       AND w.pullRequestLookupBranch = w.branch
       AND w.pullRequestLookupOrigin = r.canonicalOrigin COLLATE NOCASE
       AND NOT EXISTS (
         SELECT 1 FROM WorktreePullRequest AS pr
         WHERE pr.worktreeId = w.id AND pr.headRefName = w.branch AND pr.state = 'OPEN'
       )
       AND NOT EXISTS (
         SELECT 1 FROM WorktreeGitLabMergeRequest AS mr
         WHERE mr.worktreeId = w.id AND mr.sourceBranch = w.branch AND mr.state = 'OPENED'
       )
       -- Request discovery may see a new PR/MR before a cached branch lookup.
       -- Even a request hidden by the account's sidebar filters takes precedence.
       AND NOT EXISTS (
         SELECT 1 FROM ActionCenterRequest AS request
         WHERE json_extract(request.payloadJson, '$.request.branch') = w.branch
           AND (
             json_extract(request.payloadJson, '$.worktreeId') = w.id
             OR (request.provider = 'GITHUB' AND
               'github.com/' || json_extract(request.payloadJson, '$.request.repositoryName') = r.canonicalOrigin COLLATE NOCASE)
             OR (request.provider = 'GITLAB' AND
               instr(lower(json_extract(request.payloadJson, '$.request.url')), '://' || lower(r.canonicalOrigin) || '/-/merge_requests/') > 0)
           )
       )`,
    JSON.stringify(verified),
    sidebar,
  );
  return new Set(
    rows
      .filter(
        (row) =>
          !isDefaultBranch(
            row.branch,
            row.defaultBranch,
            parseDefaultBranchPatterns(row.defaultBranchPatternsJson),
          ),
      )
      .map((row) => row.id),
  );
}

export async function queryActionCenterIndex(
  prisma: Pick<PrismaClient, "$queryRawUnsafe">,
  input: {
    first: number;
    cursor: ActionCenterIndexCursor | null;
    surface?: string | null;
    resourceKinds?: string[] | null;
    verifiedWorktrees?: VerifiedWorktree[];
  },
) {
  const cursor = input.cursor;
  const now = new Date().toISOString();
  const kinds = input.resourceKinds?.length ? input.resourceKinds : null;
  const filter = kinds
    ? ` AND resourceKind IN (${kinds.map(() => "?").join(",")})`
    : "";
  const surface = input.surface === "SIDEBAR" ? 1 : 0;
  const verifiedIds =
    input.verifiedWorktrees?.length && (!kinds || kinds.includes("WORKTREE"))
      ? await visibleWorktreesWithoutRequest(
          prisma,
          input.verifiedWorktrees,
          surface,
        )
      : new Set<string>();
  const verifiedJson = JSON.stringify([...verifiedIds]);
  const [rows, countRows] = await Promise.all([
    prisma.$queryRawUnsafe<ActionCenterIndexRow[]>(
      `${CANDIDATES_SQL}
       SELECT resourceKind, resourceId, reason, key, priority, updatedAt
       FROM visible
       WHERE ( ? = 0
         OR priority > ?
         OR (
           priority = ?
           AND (updatedAt < ? OR (updatedAt = ? AND key > ?))
         )
       ) ${filter}
       ORDER BY priority ASC, updatedAt DESC, key ASC
       LIMIT ?`,
      now,
      surface,
      verifiedJson,
      cursor ? 1 : 0,
      cursor?.priority ?? 0,
      cursor?.priority ?? 0,
      cursor?.updatedAt ?? "",
      cursor?.updatedAt ?? "",
      cursor?.key ?? "",
      ...(kinds ?? []),
      input.first + 1,
    ),
    prisma.$queryRawUnsafe<ActionCenterCountRow[]>(
      `${CANDIDATES_SQL}
       SELECT
         COUNT(*) AS totalCount,
         COALESCE(
           SUM(CASE WHEN reason <> 'ACTIVE' THEN 1 ELSE 0 END),
           0
         ) AS needsAttentionCount
       FROM visible WHERE 1 = 1 ${filter}`,
      now,
      surface,
      verifiedJson,
      ...(kinds ?? []),
    ),
  ]);
  const counts = countRows[0];
  const totalCount = countValue(counts?.totalCount);
  const needsAttentionCount = countValue(counts?.needsAttentionCount);
  for (const row of rows) {
    if (row.reason === "DIRTY_WORKTREE" && verifiedIds.has(row.resourceId))
      row.secondaryReason = "WORKTREE_WITHOUT_REQUEST";
  }

  return {
    rows,
    totalCount,
    needsAttentionCount,
    activeCount: totalCount - needsAttentionCount,
  };
}
