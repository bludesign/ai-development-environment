import { GitHubWorkflowRunCache } from "@/services/github/github-workflow-run-cache";
import { RepositoryCloneService } from "@/services/repository-transfer/clone.service";
import { RepositoryTransferService } from "@/services/repository-transfer/repository-transfer.service";
import { ReviewersService } from "@/services/reviewers/service";
import { ReviewerProviders } from "@/services/reviewers/providers";
import "server-only";

import { AgentControlService } from "@/services/agent-control";
import { CcusageService } from "@/services/ccusage";
import { BuildDataService } from "@/services/build-data";
import { SimulatorsService } from "@/services/simulators/simulators.service";
import { BuildsService } from "@/services/builds";
import { CodebasesService, CodebaseToolsService } from "@/services/codebases";
import { CrashesService } from "@/services/crashes/crashes.service";
import {
  GitHubActionsNotificationsService,
  GitHubPipelineStatusService,
  GitHubService,
} from "@/services/github";
import { GitLabService } from "@/services/gitlab";
import { GitLabMergeService } from "@/services/gitlab/gitlab-merge.service";
import { CacheServerService } from "@/services/cache-server";
import { JiraService, JiraWebhookService } from "@/services/jira";
import { IosDevicesService } from "@/services/ios-devices";
import { PrismaService } from "@/services/prisma";
import { ToolsService } from "@/services/tools";
import {
  WorktreeAutomationService,
  WorktreesService,
} from "@/services/worktrees";
import { WorktreeMergeService } from "@/services/worktrees/worktree-merge.service";
import { SkillsService } from "@/services/skills";
import { TelemetryService } from "@/services/telemetry";
import { SigningAssetsService } from "@/services/signing-assets";
import { PushNotificationsService } from "@/services/push-notifications";
import { CredentialService } from "@/services/credentials";
import { NotificationsService } from "@/services/notifications";
import { IosStatusService } from "@/services/ios-status/ios-status.service";
import { PollingService } from "@/services/polling";
import { ModelCostsService } from "@/services/model-costs";
import { RunsService } from "@/services/runs";
import { CommandsService } from "@/services/commands";
import { DiskSpaceService } from "@/services/disk-space";
import { SystemStatusService } from "@/services/system-status";
import { SidebarIntegrationsService } from "@/services/system-status/sidebar-integrations.service";
import { ActionCenterRequests } from "@/services/action-center/action-center-requests";
import { ActionCenterService } from "@/services/action-center";
import { AppsService } from "@/services/apps";
import { GlobalSearchService } from "@/services/global-search";
import { CliHealthService } from "@/services/cli-health";
import { TailscaleServeService } from "@/services/tailscale";
import { SseService } from "@/services/sse";
import {
  WorkflowEventsService,
  WorkflowsService,
  WorkflowStepExecutor,
  WorkflowEventBridge,
  registerWorkflowAdapters,
} from "@/services/workflows";

export type ServerServices = {
  prismaService: PrismaService;
  credentialService: CredentialService;
  agentControlService: AgentControlService;
  ccusageService: CcusageService;
  buildDataService: BuildDataService;
  simulatorsService: SimulatorsService;
  buildsService: BuildsService;
  codebasesService: CodebasesService;
  codebaseToolsService: CodebaseToolsService;
  crashesService: CrashesService;
  jiraService: JiraService;
  jiraWebhookService: JiraWebhookService;
  iosDevicesService: IosDevicesService;
  gitHubService: GitHubService;
  gitLabService: GitLabService;
  gitHubPipelineStatusService: GitHubPipelineStatusService;
  gitHubActionsNotificationsService: GitHubActionsNotificationsService;
  cacheServerService: CacheServerService;
  toolsService: ToolsService;
  worktreesService: WorktreesService;
  worktreeAutomationService: WorktreeAutomationService;
  worktreeMergeService: WorktreeMergeService;
  skillsService: SkillsService;
  telemetryService: TelemetryService;
  signingAssetsService: SigningAssetsService;
  pushNotificationsService: PushNotificationsService;
  notificationsService: NotificationsService;
  iosStatusService: IosStatusService;
  pollingService: PollingService;
  modelCostsService: ModelCostsService;
  runsService: RunsService;
  commandsService: CommandsService;
  diskSpaceService: DiskSpaceService;
  systemStatusService: SystemStatusService;
  actionCenterService: ActionCenterService;
  appsService: AppsService;
  repositoryTransferService: RepositoryTransferService;
  reviewersService: ReviewersService;
  globalSearchService: GlobalSearchService;
  cliHealthService: CliHealthService;
  tailscaleServeService: TailscaleServeService;
  sseService: SseService;
  workflowEventsService: WorkflowEventsService;
  workflowsService: WorkflowsService;
  workflowEventBridge: WorkflowEventBridge;
};

function createServerServices(): ServerServices {
  const prismaService = new PrismaService();
  const credentialService = new CredentialService();
  const workflowEventsService = new WorkflowEventsService();
  const sseService = new SseService(workflowEventsService);
  sseService.startRuntime();
  const agentControlService = new AgentControlService();
  const notificationsService = new NotificationsService(credentialService);
  const pollingService = new PollingService();
  const diskSpaceService = new DiskSpaceService(agentControlService);
  const commandsService = new CommandsService(
    agentControlService,
    notificationsService,
  );
  commandsService.startRuntime();
  const ccusageService = new CcusageService(agentControlService);
  const buildDataService = new BuildDataService(agentControlService);
  const simulatorsService = new SimulatorsService(agentControlService);
  const tailscaleServeService = new TailscaleServeService(agentControlService);
  const telemetryService = new TelemetryService();
  const crashesService = new CrashesService(
    agentControlService,
    pollingService,
  );
  crashesService.startRuntime();
  const signingAssetsService = new SigningAssetsService(
    agentControlService,
    undefined,
    credentialService,
  );
  const modelCostsService = new ModelCostsService();
  const pushNotificationsService = new PushNotificationsService(
    undefined,
    credentialService,
    pollingService,
  );
  const runsService = new RunsService(
    notificationsService,
    agentControlService,
    diskSpaceService,
  );
  runsService.startReaper();
  const buildsService = new BuildsService(
    agentControlService,
    telemetryService,
    notificationsService,
    diskSpaceService,
  );
  const skillsService = new SkillsService(agentControlService);
  const codebasesService = new CodebasesService(
    agentControlService,
    skillsService,
  );
  const codebaseToolsService = new CodebaseToolsService(codebasesService);
  const jiraService = new JiraService(credentialService, workflowEventsService);
  const jiraWebhookService = new JiraWebhookService(
    jiraService,
    credentialService,
    workflowEventsService,
  );
  const iosDevicesService = new IosDevicesService(undefined, credentialService);
  const gitHubPipelineStatusService = new GitHubPipelineStatusService();
  const gitHubWorkflowRunCache = new GitHubWorkflowRunCache();
  const gitHubActionsNotificationsService =
    new GitHubActionsNotificationsService(
      credentialService,
      notificationsService,
      pollingService,
      true,
      workflowEventsService,
      undefined,
      gitHubPipelineStatusService,
      gitHubWorkflowRunCache,
    );
  const gitHubService = new GitHubService(
    true,
    credentialService,
    pollingService,
    () => gitHubActionsNotificationsService.configurationChanged(),
    gitHubPipelineStatusService,
    gitHubWorkflowRunCache,
  );
  const gitLabService = new GitLabService(
    credentialService,
    workflowEventsService,
    pollingService,
    notificationsService,
  );
  const cliHealthService = new CliHealthService(
    agentControlService,
    gitHubService,
    gitLabService,
  );
  const cacheServerService = new CacheServerService(credentialService);
  const worktreesService = new WorktreesService(
    agentControlService,
    jiraService,
    gitHubService,
    skillsService,
    workflowEventsService,
    gitHubPipelineStatusService,
    gitLabService,
    notificationsService,
    buildsService,
  );
  const reviewersService = new ReviewersService(
    new ReviewerProviders(gitHubService, gitLabService),
    (id) => worktreesService.refreshPullRequest(id),
    async (id, expectedBranch) => {
      const ticketKey = await worktreesService.ticketKeyForWorktree(
        id,
        expectedBranch,
      );
      if (ticketKey)
        await jiraService.transitionTicketToConfiguredInReview(ticketKey);
    },
  );
  const actionCenterRequests = new ActionCenterRequests(
    gitHubService,
    gitLabService,
    pollingService,
    notificationsService,
    worktreesService,
  );
  const systemStatusService = new SystemStatusService(
    ccusageService,
    diskSpaceService,
    pollingService,
    new SidebarIntegrationsService(
      gitHubService,
      gitLabService,
      pollingService,
      actionCenterRequests,
    ),
  );
  const actionCenterService = new ActionCenterService(actionCenterRequests);
  const iosStatusService = new IosStatusService(
    systemStatusService,
    actionCenterService,
    credentialService,
    undefined,
    diskSpaceService,
  );
  const appsService = new AppsService();
  const repositoryCloneService = new RepositoryCloneService(
    agentControlService,
  );
  const repositoryTransferService = new RepositoryTransferService(
    repositoryCloneService,
    commandsService,
    gitHubService,
    skillsService,
    reviewersService,
  );
  void repositoryCloneService
    .recover()
    .catch((error) => console.error("Repository clone recovery failed", error));
  const globalSearchService = new GlobalSearchService();
  const toolsService = new ToolsService(
    codebaseToolsService,
    buildsService,
    {
      actionCenter: actionCenterService,
      apps: appsService,
      cliHealth: cliHealthService,
      crashes: crashesService,
      repositoryTransfer: repositoryTransferService,
      globalSearch: globalSearchService,
      codebases: codebasesService,
      telemetry: telemetryService,
      pushNotifications: pushNotificationsService,
      agents: agentControlService,
      diskSpace: diskSpaceService,
      worktrees: worktreesService,
      runs: runsService,
      commands: commandsService,
      jira: jiraService,
      jiraWebhooks: jiraWebhookService,
      github: gitHubService,
      gitlab: gitLabService,
      buildData: buildDataService,
      simulators: simulatorsService,
      tailscale: tailscaleServeService,
      cacheServer: cacheServerService,
      ccusage: ccusageService,
      credentials: credentialService,
      iosDevices: iosDevicesService,
      modelCosts: modelCostsService,
      notifications: notificationsService,
      polling: pollingService,
      signingAssets: signingAssetsService,
      skills: skillsService,
      systemStatus: systemStatusService,
      sse: sseService,
      // A thunk, not the instance: `workflowsService` is constructed below and
      // takes `toolsService` itself. Resolved when a workflow tool is called.
      workflows: () => workflowsService,
      worktreeAutomations: () => worktreeAutomationService,
    },
    credentialService,
  );
  runsService.setMcpPresetResolver((kind, ids) =>
    toolsService.resolveRunMcpPresets(kind, ids),
  );
  const workflowStepExecutor = new WorkflowStepExecutor();
  const workflowsService = new WorkflowsService(
    workflowEventsService,
    workflowStepExecutor,
    undefined,
    credentialService,
    agentControlService,
    notificationsService,
    runsService,
    worktreesService,
    commandsService,
    jiraService,
  );
  const worktreeAutomationService = new WorktreeAutomationService(
    worktreesService,
    gitHubService,
    jiraService,
    workflowsService,
    agentControlService,
    pollingService,
    gitLabService,
  );
  registerWorkflowAdapters(workflowsService, workflowStepExecutor, {
    agentControl: agentControlService,
    jira: jiraService,
    github: gitHubService,
    gitlab: gitLabService,
    worktrees: worktreesService,
    worktreeAutomations: worktreeAutomationService,
    codebases: codebasesService,
    builds: buildsService,
    skills: skillsService,
    runs: runsService,
    commands: commandsService,
    notifications: notificationsService,
    pushNotifications: pushNotificationsService,
    tools: toolsService,
    diskSpace: diskSpaceService,
    buildData: buildDataService,
    simulators: simulatorsService,
    ccusage: ccusageService,
    iosDevices: iosDevicesService,
    modelCosts: modelCostsService,
    signingAssets: signingAssetsService,
    tailscale: tailscaleServeService,
  });
  const workflowEventBridge = new WorkflowEventBridge(
    workflowEventsService,
    agentControlService,
    worktreesService,
    diskSpaceService,
    {
      buildData: buildDataService,
      commands: commandsService,
      credentials: credentialService,
      actionCenter: actionCenterService,
      cliHealth: cliHealthService,
      tailscale: tailscaleServeService,
      iosDevices: iosDevicesService,
      polling: pollingService,
      pushNotifications: pushNotificationsService,
      signingAssets: signingAssetsService,
      skills: skillsService,
    },
  );
  workflowEventBridge.start();
  workflowsService.startRuntime();
  worktreeAutomationService.startRuntime();
  worktreesService.autoBuilds?.startRuntime();
  worktreesService.syncBatches.startRuntime(pollingService);
  worktreesService.branchBatches.startRuntime(pollingService);
  const gitLabMergeService = new GitLabMergeService(
    gitLabService,
    worktreesService,
    jiraService,
    agentControlService,
    workflowsService,
  );
  gitLabMergeService.startRuntime();
  const worktreeMergeService = new WorktreeMergeService(
    gitHubService,
    gitLabService,
    worktreeAutomationService,
    gitLabMergeService,
    actionCenterService,
    worktreesService,
    pollingService,
  );
  worktreeMergeService.startRuntime();
  systemStatusService.startRuntime();
  iosStatusService.startRuntime();
  actionCenterRequests.start();
  return {
    prismaService,
    credentialService,
    agentControlService,
    ccusageService,
    buildDataService,
    simulatorsService,
    buildsService,
    codebasesService,
    codebaseToolsService,
    crashesService,
    jiraService,
    jiraWebhookService,
    iosDevicesService,
    gitHubService,
    gitLabService,
    gitHubPipelineStatusService,
    gitHubActionsNotificationsService,
    cacheServerService,
    worktreesService,
    worktreeAutomationService,
    worktreeMergeService,
    skillsService,
    telemetryService,
    signingAssetsService,
    pushNotificationsService,
    notificationsService,
    iosStatusService,
    pollingService,
    modelCostsService,
    runsService,
    commandsService,
    diskSpaceService,
    systemStatusService,
    actionCenterService,
    appsService,
    repositoryTransferService,
    reviewersService,
    globalSearchService,
    cliHealthService,
    tailscaleServeService,
    sseService,
    toolsService,
    workflowEventsService,
    workflowsService,
    workflowEventBridge,
  };
}

const globalForServerServices = globalThis as typeof globalThis & {
  serverServices?: ServerServices;
};

export function getServerServices(): ServerServices {
  return (
    globalForServerServices.serverServices ??
    (globalForServerServices.serverServices = createServerServices())
  );
}
