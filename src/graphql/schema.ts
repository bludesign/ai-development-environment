import type { RepositoryTransferService } from "@/services/repository-transfer/repository-transfer.service";
import { createRepositoryTransferResolvers } from "./resolvers/repository-transfer";
import { createReviewerResolvers } from "./resolvers/reviewers";
import type { ReviewersService } from "@/services/reviewers/service";
import {
  buildSubgraphSchema,
  type BuildSubgraphSchemaInput,
} from "@apollo/subgraph";
import { mergeResolvers } from "@graphql-tools/merge";
import { concatAST, type DocumentNode, type GraphQLSchema } from "graphql";
import { gql } from "graphql-tag";

import { schemaDefinitions } from "@/generated/schema-definitions";
import { PrismaService } from "@/services/prisma";
import { AgentControlService } from "@/services/agent-control";

import { createAgentResolvers } from "./resolvers/agents";
import { createHealthResolvers } from "./resolvers/health";
import { createCcusageResolvers } from "./resolvers/ccusage";
import { createBuildDataResolvers } from "./resolvers/build-data";
import { createSimulatorResolvers } from "./resolvers/simulators";
import type { SimulatorsService } from "@/services/simulators/simulators.service";
import { createJiraResolvers } from "./resolvers/jira";
import { createGitHubResolvers } from "./resolvers/github";
import { createGitLabResolvers } from "./resolvers/gitlab";
import { createCacheServerResolvers } from "./resolvers/cache-server";
import { GitHubService } from "@/services/github";
import type { GitLabService } from "@/services/gitlab";
import type { CacheServerService } from "@/services/cache-server";
import { JiraService, JiraWebhookService } from "@/services/jira";
import { CcusageService } from "@/services/ccusage";
import { BuildDataService } from "@/services/build-data";
import { CodebasesService } from "@/services/codebases";
import { createCodebaseResolvers } from "./resolvers/codebases";
import { createToolsResolvers } from "./resolvers/tools";
import type { ToolsService } from "@/services/tools";
import type {
  WorktreeAutomationService,
  WorktreesService,
} from "@/services/worktrees";
import { createWorktreeResolvers } from "./resolvers/worktrees";
import { createWorktreeMergeResolvers } from "./resolvers/worktree-merge";
import type { WorktreeMergeService } from "@/services/worktrees/worktree-merge.service";
import { createSkillResolvers } from "./resolvers/skills";
import type { SkillsService } from "@/services/skills";
import type { BuildsService } from "@/services/builds";
import { createBuildResolvers } from "./resolvers/builds";
import { createIosDeviceResolvers } from "./resolvers/devices";
import type { IosDevicesService } from "@/services/ios-devices";
import type { TelemetryService } from "@/services/telemetry";
import { createServerUrlResolvers } from "./resolvers/server-urls";
import { createTelemetryResolvers } from "./resolvers/telemetry";
import { createSigningAssetsResolvers } from "./resolvers/signing-assets";
import type { SigningAssetsService } from "@/services/signing-assets";
import { createPushNotificationsResolvers } from "./resolvers/push-notifications";
import type { PushNotificationsService } from "@/services/push-notifications";
import type { CredentialService } from "@/services/credentials";
import { createCredentialResolvers } from "./resolvers/credentials";
import { createNotificationsResolvers } from "./resolvers/notifications";
import { createLiveActivitySettingsResolvers } from "./resolvers/live-activity-settings";
import type { NotificationsService } from "@/services/notifications";
import type { PollingService } from "@/services/polling";
import { createPollingResolvers } from "./resolvers/polling";
import { createRunResolvers } from "./resolvers/runs";
import type { RunsService } from "@/services/runs";
import { createModelCostResolvers } from "./resolvers/model-costs";
import type { ModelCostsService } from "@/services/model-costs";
import { createWorkflowResolvers } from "./resolvers/workflows";
import type { WorkflowsService } from "@/services/workflows";
import { createCommandResolvers } from "./resolvers/commands";
import type { CommandsService } from "@/services/commands";
import { createDiskSpaceResolvers } from "./resolvers/disk-space";
import type { DiskSpaceService } from "@/services/disk-space";
import type { SystemStatusService } from "@/services/system-status";
import type { ActionCenterService } from "@/services/action-center";
import { createActionCenterResolvers } from "./resolvers/action-center";
import { createGlobalSearchResolvers } from "./resolvers/global-search";
import type { GlobalSearchService } from "@/services/global-search";
import type { AppsService } from "@/services/apps";
import { createAppResolvers } from "./resolvers/apps";
import { createCliHealthResolvers } from "./resolvers/cli-health";
import type { CliHealthService } from "@/services/cli-health";
import type { TailscaleServeService } from "@/services/tailscale";
import { createTailscaleResolvers } from "./resolvers/tailscale";
import type { SseService } from "@/services/sse";
import { createSseResolvers } from "./resolvers/sse";
import type { CrashesService } from "@/services/crashes/crashes.service";
import { createCrashResolvers } from "./resolvers/crashes";
import { createHistoryCleanupResolvers } from "./resolvers/history-cleanup";
import { HistoryCleanupService } from "@/services/history-cleanup/history-cleanup.service";

// Pre-generated SDL strings (see scripts/prebuild-schema.ts) → DocumentNodes for the subgraph.
const typeDefs = concatAST(schemaDefinitions.map((schema) => gql(schema)));
type SubgraphSchemaModule = Exclude<
  Extract<BuildSubgraphSchemaInput, unknown[]>[number],
  DocumentNode
>;
type SubgraphResolvers = NonNullable<SubgraphSchemaModule["resolvers"]>;

// Builds the Apollo Federation subgraph schema. Resolver factories receive their services
// here and are merged into one resolver map.
export const createSchema = (
  prismaService: PrismaService,
  agentControlService: AgentControlService,
  jiraService: JiraService,
  jiraWebhookService: JiraWebhookService,
  gitHubService: GitHubService,
  gitLabService: GitLabService,
  ccusageService: CcusageService,
  codebasesService: CodebasesService,
  toolsService: ToolsService,
  worktreesService: WorktreesService,
  worktreeAutomationService: WorktreeAutomationService,
  worktreeMergeService: WorktreeMergeService,
  buildDataService: BuildDataService,
  simulatorsService: SimulatorsService,
  skillsService: SkillsService,
  buildsService: BuildsService,
  iosDevicesService: IosDevicesService,
  telemetryService: TelemetryService,
  signingAssetsService: SigningAssetsService,
  pushNotificationsService: PushNotificationsService,
  cacheServerService: CacheServerService,
  credentialService: CredentialService,
  notificationsService: NotificationsService,
  pollingService: PollingService,
  modelCostsService: ModelCostsService,
  runsService: RunsService,
  workflowsService: WorkflowsService,
  commandsService: CommandsService,
  diskSpaceService: DiskSpaceService,
  systemStatusService: SystemStatusService,
  actionCenterService: ActionCenterService,
  globalSearchService: GlobalSearchService,
  appsService: AppsService,
  cliHealthService: CliHealthService,
  tailscaleServeService: TailscaleServeService,
  sseService: SseService,
  crashesService: CrashesService,
  repositoryTransferService: RepositoryTransferService,
  reviewersService: ReviewersService,
): GraphQLSchema => {
  const resolvers = mergeResolvers([
    createHealthResolvers(prismaService),
    createAgentResolvers(agentControlService),
    createJiraResolvers(jiraService, jiraWebhookService),
    createGitHubResolvers(
      gitHubService,
      worktreesService,
      worktreeAutomationService,
    ),
    createGitLabResolvers(gitLabService, gitHubService),
    createCcusageResolvers(ccusageService),
    createBuildDataResolvers(buildDataService),
    createSimulatorResolvers(simulatorsService),
    createCodebaseResolvers(codebasesService),
    createToolsResolvers(toolsService),
    createWorktreeResolvers(worktreesService, worktreeAutomationService),
    createWorktreeMergeResolvers(worktreeMergeService),
    createSkillResolvers(skillsService),
    createBuildResolvers(buildsService),
    createIosDeviceResolvers(iosDevicesService),
    createTelemetryResolvers(telemetryService),
    createServerUrlResolvers(),
    createSigningAssetsResolvers(signingAssetsService),
    createPushNotificationsResolvers(pushNotificationsService),
    createCacheServerResolvers(cacheServerService),
    createCredentialResolvers(credentialService),
    createNotificationsResolvers(notificationsService),
    createLiveActivitySettingsResolvers(),
    createPollingResolvers(pollingService),
    createModelCostResolvers(modelCostsService),
    createRunResolvers(runsService),
    createWorkflowResolvers(workflowsService),
    createCommandResolvers(commandsService),
    createDiskSpaceResolvers(diskSpaceService, systemStatusService),
    createActionCenterResolvers(actionCenterService),
    createGlobalSearchResolvers(globalSearchService),
    createAppResolvers(appsService),
    createCliHealthResolvers(cliHealthService),
    createTailscaleResolvers(tailscaleServeService),
    createSseResolvers(sseService),
    createCrashResolvers(crashesService),
    createHistoryCleanupResolvers(
      new HistoryCleanupService({
        builds: buildsService,
        crashes: crashesService,
        runs: runsService,
        telemetry: telemetryService,
      }),
    ),
    createRepositoryTransferResolvers(repositoryTransferService),
    createReviewerResolvers(reviewersService),
  ]);

  return buildSubgraphSchema([
    { typeDefs, resolvers: resolvers as SubgraphResolvers },
  ]);
};
