import { GraphQLError } from "graphql";
import { serverUrlSettingsService } from "@/services/server-urls/server-urls.service";
import { jobBlockedReason } from "@/services/operation-locks/operation-locks.service";
import { serverBaseUrl, type ServerUrlKind } from "@/lib/server-urls";
import { signArtifactToken } from "@/lib/artifact-token";
import type { GraphQLContext } from "@/services/graphql-server/graphql-server.service";
import type { BuildLogRange } from "@/lib/build-log-ranges";
import { buildOutOfDate } from "@/services/builds/build-freshness";
import {
  storedBuildPlatform,
  storedPlatformConfigurations,
} from "@/services/builds/build-platforms";
import {
  BUILD_SCRIPTS_CHANGED_TOPIC,
  agentEventBus,
  buildLogChunkTopic,
  buildTopic,
} from "@/services/agent-control";
import type {
  BuildsService,
  SaveAndroidBuildConfigurationInput,
  StartAndroidBuildInput,
  SaveBuildConfigurationInput,
  SaveBuildScriptInput,
} from "@/services/builds";

function requireControlPlane(context: GraphQLContext): void {
  if (context.agentId)
    throw new Error(
      "Agent credentials cannot perform control-plane operations",
    );
}

function requireAgent(context: GraphQLContext): string {
  if (!context.agentId) throw new Error("Agent authentication is required");
  return context.agentId;
}

async function resolveBuildSubmission<T>(
  service: BuildsService,
  input: Parameters<BuildsService["wasBuildSubmissionRejected"]>[0],
  submit: () => Promise<T>,
) {
  try {
    return await submit();
  } catch (error) {
    const rejected = await service
      .wasBuildSubmissionRejected(input)
      .catch(() => false);
    if (rejected) {
      throw new GraphQLError(
        error instanceof Error ? error.message : String(error),
        { extensions: { code: "BUILD_SUBMISSION_REJECTED" } },
      );
    }
    throw error;
  }
}

const iso = (value: Date | null) => value?.toISOString() ?? null;
const json = (value: string, fallback: unknown) => {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

/**
 * Reports written before per-line coverage was recorded carry no line numbers,
 * and the schema promises non-null lists, so they are defaulted here rather
 * than by backfilling every stored report.
 */
const lineNumbers = (value: unknown): number[] =>
  Array.isArray(value) ? value.filter((line) => typeof line === "number") : [];

export const createBuildResolvers = (service: BuildsService) => ({
  CodebaseRepository: {
    iosAppProject: (value: { id: string }) =>
      service.repositoryProject(value.id),
    androidAppProject: (value: { id: string }) =>
      service.repositoryAndroidProject(value.id),
    latestBuild: async (value: { id: string }) =>
      (await service.builds({ repositoryId: value.id, first: 1 })).items[0] ??
      null,
  },
  BuildChange: {
    repositoryId: (value: { id: string }) =>
      service.repositoryIdForBuild(value.id),
  },
  CodebaseProject: {
    createdAt: (value: { createdAt: Date }) => value.createdAt.toISOString(),
    updatedAt: (value: { updatedAt: Date }) => value.updatedAt.toISOString(),
    androidConfigurations: (value: { androidConfigurations?: unknown[] }) =>
      value.androidConfigurations ?? [],
    configurations: (value: { configurations?: unknown[] }) =>
      value.configurations ?? [],
    allowedScripts: (value: { allowedScripts?: unknown[] }) =>
      value.allowedScripts ?? [],
  },
  AndroidBuildConfiguration: {
    repository: (value: { project: { repository: unknown } }) =>
      value.project.repository,
  },
  BuildConfiguration: {
    repository: (value: { id: string }) =>
      service.configurationRepository(value.id),
    advancedSettings: (value: { advancedSettingsJson: string }) =>
      json(value.advancedSettingsJson, {}),
    exportSettings: (value: { exportSettingsJson: string | null }) =>
      value.exportSettingsJson ? json(value.exportSettingsJson, null) : null,
    platformConfigurations: (value: { platformConfigurationsJson?: string }) =>
      storedPlatformConfigurations(value.platformConfigurationsJson),
    observation: (value: { source?: { observations?: unknown[] } }) =>
      value.source?.observations?.[0] ?? null,
    createdAt: (value: { createdAt: Date }) => value.createdAt.toISOString(),
    updatedAt: (value: { updatedAt: Date }) => value.updatedAt.toISOString(),
  },
  BuildSourceObservation: {
    schemes: (value: { schemesJson: string }) => json(value.schemesJson, []),
    configurations: (value: { configurationsJson: string }) =>
      json(value.configurationsJson, []),
    testPlans: (value: { testPlansJson: string }) =>
      json(value.testPlansJson, []),
    lastParseAttemptAt: (value: { lastParseAttemptAt: Date }) =>
      value.lastParseAttemptAt.toISOString(),
    lastParsedAt: (value: { lastParsedAt: Date | null }) =>
      iso(value.lastParsedAt),
  },
  BuildScript: {
    repositories: (value: { id: string }) =>
      service.scriptRepositories(value.id),
    createdAt: (value: { createdAt: Date }) => value.createdAt.toISOString(),
    updatedAt: (value: { updatedAt: Date }) => value.updatedAt.toISOString(),
  },
  BuildArtifact: {
    metadata: (value: { metadataJson: string }) => json(value.metadataJson, {}),
    createdAt: (value: { createdAt: Date }) => value.createdAt.toISOString(),
  },
  BuildReport: {
    summary: (value: { summaryJson: string }) => json(value.summaryJson, {}),
    data: async (value: { id: string; dataJson?: string }) =>
      json(
        typeof value.dataJson === "string"
          ? value.dataJson
          : await service.reportData(value.id),
        {},
      ),
    testSummary: (value: {
      kind: string;
      status: string;
      summaryJson: string;
    }) =>
      value.kind === "TEST_RESULTS" && value.status === "READY"
        ? json(value.summaryJson, {})
        : null,
    tests: async (value: { id: string; kind: string; dataJson?: string }) => {
      if (value.kind !== "TEST_RESULTS") return [];
      const data = json(
        typeof value.dataJson === "string"
          ? value.dataJson
          : await service.reportData(value.id),
        {},
      ) as { tests?: unknown };
      return Array.isArray(data.tests) ? data.tests : [];
    },
    coverageSummary: (value: {
      kind: string;
      status: string;
      summaryJson: string;
    }) =>
      value.kind === "CODE_COVERAGE" && value.status === "READY"
        ? json(value.summaryJson, {})
        : null,
    coverageFiles: async (value: {
      id: string;
      kind: string;
      dataJson?: string;
    }) => {
      if (value.kind !== "CODE_COVERAGE") return [];
      const data = json(
        typeof value.dataJson === "string"
          ? value.dataJson
          : await service.reportData(value.id),
        {},
      ) as { files?: unknown };
      return Array.isArray(data.files) ? data.files : [];
    },
    changedCoverageFiles: async (value: {
      id: string;
      kind: string;
      dataJson?: string;
    }) => {
      if (value.kind !== "CODE_COVERAGE") return [];
      const data = json(
        typeof value.dataJson === "string"
          ? value.dataJson
          : await service.reportData(value.id),
        {},
      ) as { changedFiles?: unknown };
      if (!Array.isArray(data.changedFiles)) return [];
      return data.changedFiles.map((file) => {
        const entry = (file ?? {}) as Record<string, unknown>;
        return {
          ...entry,
          coveredLineNumbers: lineNumbers(entry.coveredLineNumbers),
          uncoveredLineNumbers: lineNumbers(entry.uncoveredLineNumbers),
        };
      });
    },
    build: (value: { buildId: string; build?: unknown }) =>
      value.build ?? service.getBuild(value.buildId),
    createdAt: (value: { createdAt: Date }) => value.createdAt.toISOString(),
    updatedAt: (value: { updatedAt: Date }) => value.updatedAt.toISOString(),
    finishedAt: (value: { finishedAt: Date | null }) => iso(value.finishedAt),
  },
  BuildDeployment: {
    destination: (value: { destinationJson: string }) =>
      json(value.destinationJson, {}),
    createdAt: (value: { createdAt: Date }) => value.createdAt.toISOString(),
    startedAt: (value: { startedAt: Date | null }) => iso(value.startedAt),
    finishedAt: (value: { finishedAt: Date | null }) => iso(value.finishedAt),
  },
  BuildArtifactTransfer: {
    createdAt: (value: { createdAt: Date }) => value.createdAt.toISOString(),
    updatedAt: (value: { updatedAt: Date }) => value.updatedAt.toISOString(),
    finishedAt: (value: { finishedAt: Date | null }) => iso(value.finishedAt),
  },
  BuildExport: {
    settings: (value: { settingsSnapshotJson: string }) =>
      json(value.settingsSnapshotJson, {}),
    createdAt: (value: { createdAt: Date }) => value.createdAt.toISOString(),
    startedAt: (value: { startedAt: Date | null }) => iso(value.startedAt),
    finishedAt: (value: { finishedAt: Date | null }) => iso(value.finishedAt),
  },
  Build: {
    blockedReason: (value: { status: string; jobId: string | null }) =>
      value.status === "QUEUED" && value.jobId
        ? jobBlockedReason(value.jobId)
        : null,
    reports: (
      value: { id: string; reports?: Array<{ kind?: string }> },
      args: { kind?: "TEST_RESULTS" | "CODE_COVERAGE" | null } = {},
    ) =>
      value.reports
        ? value.reports.filter(
            (report) => !args.kind || report.kind === args.kind,
          )
        : service.reportsForBuild(value.id, args.kind ?? undefined, false),
    destination: (value: { destinationJson: string }) =>
      json(value.destinationJson, {}),
    platform: storedBuildPlatform,
    snapshot: (value: { snapshotJson: string }) => json(value.snapshotJson, {}),
    warnings: (value: { snapshotJson: string }) => {
      const warnings = json(value.snapshotJson, {})?.warnings;
      return Array.isArray(warnings)
        ? warnings.filter(
            (warning): warning is string => typeof warning === "string",
          )
        : [];
    },
    createdAt: (value: { createdAt: Date }) => value.createdAt.toISOString(),
    startedAt: (value: { startedAt: Date | null }) => iso(value.startedAt),
    finishedAt: (value: { finishedAt: Date | null }) => iso(value.finishedAt),
    updatedAt: (value: { updatedAt: Date }) => value.updatedAt.toISOString(),
    durationMs: (value: { startedAt: Date | null; finishedAt: Date | null }) =>
      value.startedAt && value.finishedAt
        ? Math.max(0, value.finishedAt.getTime() - value.startedAt.getTime())
        : null,
    outOfDate: buildOutOfDate,
  },
  BuildLogChunk: {
    createdAt: (value: { createdAt: Date | string }) =>
      value.createdAt instanceof Date
        ? value.createdAt.toISOString()
        : value.createdAt,
  },
  Query: {
    androidAppProject: (
      _: unknown,
      { codebaseId }: { codebaseId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.androidProject(codebaseId);
    },
    androidBuildConfigurations: (
      _: unknown,
      args: { repositoryId?: string | null; appId?: string | null },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.androidConfigurations(args);
    },
    androidBuildConfiguration: (
      _: unknown,
      { id }: { id: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.androidConfiguration(id);
    },
    buildArtifactLinks: async (
      _: unknown,
      {
        buildId,
        artifactId,
        serverUrlKind,
      }: {
        buildId: string;
        artifactId: string;
        serverUrlKind?: ServerUrlKind | null;
      },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      if (!(await service.artifactForInstall(buildId, artifactId)))
        throw new Error("Artifact not found");
      const settings = await serverUrlSettingsService.settings({
        requestOrigin: context.requestOrigin,
      });
      const kind = serverUrlKind ?? settings.defaultServerUrlKind;
      const base = serverBaseUrl(settings, kind);
      const path = `/api/public/builds/${encodeURIComponent(buildId)}/artifacts/${encodeURIComponent(artifactId)}`;
      const { token, expires } = signArtifactToken(artifactId);
      return {
        downloadUrl: `${base}${path}?token=${token}&expires=${expires}`,
        manifestUrl: `${base}${path}/manifest.plist?serverUrlKind=${kind}`,
      };
    },
    buildConfigurations: (
      _root: unknown,
      args: { repositoryId?: string | null; appId?: string | null },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.configurations(args);
    },
    buildConfiguration: (
      _root: unknown,
      { id }: { id: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.configuration(id);
    },
    iosAppProject: (
      _root: unknown,
      { codebaseId }: { codebaseId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.project(codebaseId);
    },
    buildSigningOptions: (
      _root: unknown,
      { buildId }: { buildId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.signingOptionsForBuild(buildId);
    },
    buildScripts: (_root: unknown, _args: unknown, context: GraphQLContext) => {
      requireControlPlane(context);
      return service.scripts();
    },
    builds: (_root: unknown, args: never, context: GraphQLContext) => {
      requireControlPlane(context);
      return service.builds(args);
    },
    buildBranches: (_root: unknown, args: never, context: GraphQLContext) => {
      requireControlPlane(context);
      return service.buildBranches(args);
    },
    build: (
      _root: unknown,
      { id }: { id: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.getBuild(id);
    },
    buildRunAgents: (
      _root: unknown,
      { buildId }: { buildId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.runAgentsForBuild(buildId);
    },
    buildLogChunks: (
      _root: unknown,
      args: {
        buildId: string;
        latest?: boolean | null;
        before?: string | null;
        from?: string | null;
        after?: string | null;
        first?: number;
        knownRanges?: BuildLogRange[] | null;
      },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.logChunks(
        args.buildId,
        args.after,
        args.first,
        args.knownRanges ?? undefined,
        { latest: args.latest, before: args.before, from: args.from },
      );
    },
    worktreeCoverageReports: (
      _root: unknown,
      { worktreeId }: { worktreeId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.coverageHistory(worktreeId);
    },
  },
  Mutation: {
    discoverAndroidBuildSources: (
      _: unknown,
      { worktreeId, requestId }: { worktreeId: string; requestId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.discoverAndroidSources(worktreeId, requestId);
    },
    inspectAndroidBuildSource: (
      _: unknown,
      {
        worktreeId,
        projectPath,
        requestId,
      }: { worktreeId: string; projectPath: string; requestId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.inspectAndroidSource(worktreeId, projectPath, requestId);
    },
    createAndroidAppProject: (
      _: unknown,
      { codebaseId }: { codebaseId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.createAndroidProject(codebaseId);
    },
    deleteAndroidAppProject: (
      _: unknown,
      { id }: { id: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.deleteAndroidProject(id);
    },
    saveAndroidBuildConfiguration: (
      _: unknown,
      { input }: { input: SaveAndroidBuildConfigurationInput },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.saveAndroidConfiguration(input);
    },
    deleteAndroidBuildConfiguration: (
      _: unknown,
      { id }: { id: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.deleteAndroidConfiguration(id);
    },
    startAndroidBuild: (
      _: unknown,
      { input }: { input: StartAndroidBuildInput },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.startAndroidBuild({
        ...input,
        telemetryRequestOrigin: context.requestOrigin,
      });
    },
    deleteIosAppProject: (
      _root: unknown,
      { id }: { id: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.deleteProject(id);
    },
    createIosAppProject: (
      _root: unknown,
      { codebaseId }: { codebaseId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.createProject(codebaseId);
    },
    updateIosAppProject: (
      _root: unknown,
      {
        id,
        defaultDestinationType,
      }: { id: string; defaultDestinationType: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.updateProject(id, defaultDestinationType);
    },
    saveBuildConfiguration: (
      _root: unknown,
      { input }: { input: SaveBuildConfigurationInput },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.saveConfiguration(input);
    },
    deleteBuildConfiguration: (
      _root: unknown,
      { id }: { id: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.deleteConfiguration(id);
    },
    discoverBuildXcodes: (
      _root: unknown,
      args: { worktreeId: string; requestId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.discoverXcodes(args.worktreeId, args.requestId);
    },
    resolveBuildXcode: (
      _root: unknown,
      args: { worktreeId: string; xcodeDeveloperDir?: string | null },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.resolveXcode(
        args.worktreeId,
        args.xcodeDeveloperDir ?? null,
      );
    },
    discoverBuildSources: (
      _root: unknown,
      args: { worktreeId: string; requestId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.discoverSources(args.worktreeId, args.requestId);
    },
    inspectBuildSource: (
      _root: unknown,
      { input }: { input: never },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.inspectSource(input);
    },
    reparseBuildConfiguration: (
      _root: unknown,
      args: { configurationId: string; worktreeId: string; requestId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.reparse(
        args.configurationId,
        args.worktreeId,
        args.requestId,
      );
    },
    inspectBuildDestinations: (
      _root: unknown,
      { input }: { input: never },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.destinations(input);
    },
    inspectBuildRunDestinations: (
      _root: unknown,
      args: { buildId: string; agentId?: string | null; requestId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.destinationsForBuild(
        args.buildId,
        args.requestId,
        args.agentId,
      );
    },
    saveBuildScript: (
      _root: unknown,
      { input }: { input: SaveBuildScriptInput },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.saveScript(input);
    },
    deleteBuildScript: (
      _root: unknown,
      { id }: { id: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.deleteScript(id);
    },
    setCodebaseBuildScripts: (
      _root: unknown,
      args: { codebaseId: string; scriptIds: string[] },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.setAllowedScripts(args.codebaseId, args.scriptIds);
    },
    startBuild: (
      _root: unknown,
      { input }: { input: Parameters<BuildsService["startBuild"]>[0] },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return resolveBuildSubmission(service, input, () =>
        service.startBuild({
          ...input,
          telemetryRequestOrigin: context.requestOrigin,
        }),
      );
    },
    startBuilds: (
      _root: unknown,
      { input }: { input: Parameters<BuildsService["startBuilds"]>[0] },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.startBuilds({
        ...input,
        telemetryRequestOrigin: context.requestOrigin,
      });
    },
    rebuildBuild: (
      _root: unknown,
      { id, requestId }: { id: string; requestId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.rebuildBuild(id, requestId, context.requestOrigin);
    },
    cancelBuild: (
      _root: unknown,
      { id }: { id: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.cancelBuild(id);
    },
    deleteBuilds: (
      _root: unknown,
      { ids }: { ids: string[] },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.deleteBuilds(ids);
    },
    runBuild: (
      _root: unknown,
      { input }: { input: never },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.runBuild(input);
    },
    exportBuildArchive: (
      _root: unknown,
      { input }: { input: never },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.exportArchive(input);
    },
    parseBuildTestResults: (
      _root: unknown,
      args: { buildId: string; requestId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.generateReport(
        args.buildId,
        "TEST_RESULTS",
        args.requestId,
      );
    },
    generateBuildCoverageReport: (
      _root: unknown,
      args: { buildId: string; requestId: string },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return service.generateReport(
        args.buildId,
        "CODE_COVERAGE",
        args.requestId,
      );
    },
    startWorktreeCoverage: (
      _root: unknown,
      {
        input,
      }: { input: Parameters<BuildsService["startWorktreeCoverage"]>[0] },
      context: GraphQLContext,
    ) => {
      requireControlPlane(context);
      return resolveBuildSubmission(service, input, () =>
        service.startWorktreeCoverage({
          ...input,
          telemetryRequestOrigin: context.requestOrigin,
        }),
      );
    },
    reportBuildDeploymentLaunched: (
      _root: unknown,
      input: { jobId: string; deploymentId: string; launchedAt: string },
      context: GraphQLContext,
    ) => service.reportDeploymentLaunched(requireAgent(context), input),
    reportBuildProgress: (
      _root: unknown,
      { input }: { input: never },
      context: GraphQLContext,
    ) => service.reportProgress(requireAgent(context), input),
    appendBuildLogChunks: (
      _root: unknown,
      { buildId, chunks }: { buildId: string; chunks: never[] },
      context: GraphQLContext,
    ) => service.appendLogChunks(requireAgent(context), buildId, chunks),
  },
  Subscription: {
    buildScriptsChanged: {
      subscribe: (_root: unknown, _args: unknown, context: GraphQLContext) => {
        requireControlPlane(context);
        return agentEventBus.iterate(BUILD_SCRIPTS_CHANGED_TOPIC);
      },
    },
    buildsChanged: {
      subscribe: (
        _root: unknown,
        {
          appId,
          worktreeId,
        }: { appId?: string | null; worktreeId?: string | null },
        context: GraphQLContext,
      ) => {
        requireControlPlane(context);
        return service.subscribeBuildChanges(appId, worktreeId);
      },
    },
    buildSnapshotChanged: {
      subscribe: (
        _root: unknown,
        { id }: { id: string },
        context: GraphQLContext,
      ) => {
        requireControlPlane(context);
        return agentEventBus.iterate(buildTopic(id));
      },
      resolve: (payload: { buildChanged: { id: string } }) =>
        service.getBuild(payload.buildChanged.id),
    },
    buildChanged: {
      subscribe: (
        _root: unknown,
        { id }: { id: string },
        context: GraphQLContext,
      ) => {
        requireControlPlane(context);
        return agentEventBus.iterate(buildTopic(id));
      },
    },
    buildLogChunkAdded: {
      subscribe: (
        _root: unknown,
        { buildId }: { buildId: string },
        context: GraphQLContext,
      ) => {
        requireControlPlane(context);
        return agentEventBus.iterate(buildLogChunkTopic(buildId));
      },
    },
  },
});
