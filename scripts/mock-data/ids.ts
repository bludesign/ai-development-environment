/**
 * Deterministic identifiers shared by the mock seed and the Playwright screenshot manifest.
 * Detail routes navigate to these exact IDs, so the seed must create matching records.
 * Names are intentionally generic ("Acme") for public-facing screenshots.
 */
export const ids = {
  apps: {
    customerPortal: "app-acme-customer-portal",
    mobileSuite: "app-acme-mobile-suite",
  },
  agents: {
    studio: "agent-studio-mac",
    build: "agent-build-mac",
    ci: "agent-ci-runner",
    legacy: "agent-legacy-mac",
  },
  repositories: {
    web: "repo-acme-web-app",
    ios: "repo-acme-ios-app",
    api: "repo-acme-api",
  },
  codebases: {
    web: "codebase-acme-web-app",
    ios: "codebase-acme-ios-app",
    api: "codebase-acme-api",
  },
  worktrees: {
    webMain: "worktree-web-main",
    webFeature: "worktree-web-feature-search",
    iosMain: "worktree-ios-main",
    apiFeature: "worktree-api-feature-auth",
    /** The GitLab-backed checkout; seeded by scripts/mock-data/gitlab.ts. */
    gitlabRetry: "worktree-gitlab-retry-diagnostics",
  },
  worktreeTags: {
    review: "tag-in-review",
    ready: "tag-ready",
    blocked: "tag-blocked",
  },
  runs: {
    planSearch: "run-plan-quick-search",
    sessionSearch: "run-session-quick-search",
    sessionAuth: "run-session-api-auth",
    planImported: "run-plan-imported",
    /** Paused on a pending question — the Action Center's second "needs attention" item. */
    planCheckoutQuestion: "run-plan-checkout-question",
  },
  runQuestionBatches: {
    planCheckout: "question-batch-plan-checkout",
  },
  runDrafts: {
    refactor: "draft-refactor-checkout",
  },
  jobs: {
    codebaseRefresh: "job-codebase-refresh-1",
  },
  builds: {
    archive: "build-ios-archive-1",
    test: "build-ios-test-1",
    android: "build-android-debug-1",
  },
  buildProjects: {
    ios: "project-acme-ios-app",
    android: "project-acme-android-app",
  },
  buildSources: {
    ios: "source-acme-ios-app",
  },
  buildConfigurations: {
    release: "config-ios-release",
    android: "config-android-debug",
  },
  buildScripts: {
    swiftlint: "script-swiftlint",
  },
  devices: {
    iphone: "device-iphone-15-pro",
    ipad: "device-ipad-air",
  },
  deviceEnrollments: {
    pending: "device-enrollment-pending",
  },
  skills: {
    lint: "skill-lint-guardrails",
    docs: "skill-doc-writer",
    tests: "skill-test-author",
    review: "skill-code-reviewer",
    migrations: "skill-migration-planner",
    release: "skill-release-notes",
    triage: "skill-bug-triage",
    perf: "skill-perf-profiler",
    a11y: "skill-accessibility-audit",
    apiDocs: "skill-api-contract",
  },
  skillGroups: {
    core: "skill-group-core",
  },
  skillSyncRuns: {
    latest: "skill-sync-run-latest",
  },
  workflows: {
    prReview: "workflow-pr-review",
  },
  workflowVersions: {
    prReviewV1: "workflow-version-pr-review-1",
  },
  workflowRuns: {
    latest: "workflow-run-latest",
    /** Still running — the Action Center's second "active" item. */
    running: "workflow-run-running",
  },
  commands: {
    runTests: "command-run-tests",
    deployStaging: "command-deploy-staging",
    devServer: "command-start-dev-server",
  },
  commandRuns: {
    latest: "command-run-latest",
    devServer: "command-run-dev-server",
  },
  signing: {
    profileAppStore: "signing-profile-app-store",
    profileAppStoreUuid: "acme0000-1111-2222-3333-444455556666",
    profileAppStoreContentHash: "sha256-appstore-profile-0001",
    certificateDistribution: "signing-cert-distribution",
  },
  githubCacheEntries: {
    pullRequests: "github-cache-pull-requests",
  },
  jira: {
    projectId: "jira-project-acme",
    projectKey: "ACME",
    sourceId: "jira-source-active-sprint",
    overlapSourceId: "jira-source-platform-backlog",
    opsProjectId: "jira-project-ops",
    opsSourceId: "jira-source-ops-queue",
    issueKey: "ACME-1234",
  },
  pullRequests: {
    owner: "acme",
    repository: "web-app",
    number: 42,
    repositoryGithubId: "R_kgACMEweb",
    headSha: "5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7081",
    authorLogin: "jane-doe",
    oauthDeviceFlow: {
      number: 58,
      repository: "api",
      branch: "feature/oauth-device-flow",
      headSha: "708192a3b4c5d6e7f8091a2b3c4d5e6f70819293",
      authorLogin: "dana-alvarez",
      title: "Implement OAuth 2.0 device authorization flow",
    },
  },
  gitlab: {
    projectId: "1001",
    mergeRequestIid: 42,
  },
  mcpPresets: {
    core: "mcp-preset-core",
  },
  externalMcpServers: {
    linear: "mcp-server-linear",
  },
  push: {
    batch: "push-batch-release",
    certificate: "apns-cert-acme",
    registration: "apns-registration-1",
    preset: "push-preset-release",
  },
  notifications: {
    buildFailed: "notification-build-failed",
  },
  crashes: {
    checkout: "crash-acme-checkout",
    diskWrites: "disk-writes-acme-indexing",
    checkoutRepeat: "crash-acme-checkout-repeat",
    metrickit: "crash-acme-metrickit",
    failed: "crash-acme-failed",
  },
  dsymUploads: {
    build: "dsym-upload-acme-build",
    ci: "dsym-upload-acme-ci",
    failed: "dsym-upload-acme-failed",
  },
  dsyms: {
    app: "dsym-acme-app",
    widgets: "dsym-acme-widgets",
    ciApp: "dsym-acme-app-ci",
  },
  sse: {
    productFeed: "sse-endpoint-product-feed",
    assistant: "sse-endpoint-assistant",
    mockComposition: "sse-composition-product-feed",
    displayCardTemplate: "sse-template-display-card",
    history: "sse-history-product-feed",
    breakpointHistory: "sse-history-assistant-breakpoint",
    breakpoint: "sse-breakpoint-assistant",
  },
  ccusageCollections: {
    /**
     * Doubles as the Usage page's collection request id — playwright/routes.ts pins the
     * page's client-generated id to this value so it resolves the seeded, already-finished
     * collection instead of dispatching a fresh one no agent can answer.
     */
    captured: "0f1e2d3c-4b5a-4697-8899-aabbccddeeff",
  },
  buildDataCollections: {
    /**
     * Doubles as the Build Data page's collection request id — playwright/routes.ts pins the
     * page's client-generated id to this value so it resolves the seeded, already-finished
     * scan instead of dispatching fresh scan jobs no agent can answer. Those jobs would stay
     * QUEUED for the rest of the capture and show up in the Polling page's pending job counts.
     */
    captured: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
  },
  simulators: {
    inventoryRequest: "07c93715-49a2-4f41-b71e-e291ba85197f",
    androidInventoryRequest: "6a2efb40-d460-4f7b-a63c-f2a7a2f6dc58",
    detailRequest: "142f927c-3b4a-4f2e-8388-849670509cf8",
    ios: "240CD115-9AC5-4FC9-88B1-7316E2EDC47D",
    tvos: "7FAF42B0-8350-440C-B69D-97BDE4A5A6DB",
    watchos: "2B6049F8-D05B-4614-AD6D-4CC8726013AF",
    visionos: "8E081D35-B353-47DA-8909-618B4051AB9A",
    legacyIOS: "A0A6EFAD-E3C9-4769-A426-5CE2AAC54F66",
    android: "android:Pixel_9_QA",
  },
  tailscaleTemplates: {
    dashboard: "tailscale-template-dashboard",
    postgres: "tailscale-template-postgres",
  },
  tailscaleOperations: {
    /**
     * Doubles as the Tailscale page's inspection request id. Playwright pins the
     * client-generated id to this finished operation so opening the page does not
     * enqueue fresh agent jobs in the shared screenshot database.
     */
    capturedInspection: "2b3c4d5e-6f70-4a8b-9c0d-1e2f3a4b5c6d",
  },
} as const;

/** Display numbers must be unique per their scope; kept here so the seed stays consistent. */
export const displayNumbers = {
  runs: {
    planSearch: 1001,
    sessionSearch: 2001,
    sessionAuth: 2002,
    planImported: 1002,
    planCheckoutQuestion: 1003,
  },
  commandRuns: {
    latest: 3001,
    devServer: 3002,
  },
  workflowRuns: {
    latest: 4001,
    running: 4002,
  },
} as const;
