import { CLEAN_WORKTREE_BUILD_CAPABILITY } from "@ai-development-environment/agent-contract/builds";
import { z } from "zod";
import { getPrismaClient } from "@/data/prisma-client";
import type { ServerServices } from "@/services/server-services";
import {
  display,
  IntentError,
  parts,
  requireCurrent,
  type Action,
  type Prepared,
} from "./contract";
import { digest } from "./confirmation";
import { prepareProviderAction } from "./providers";

const snapshotSchema = z.object({
  configuration: z.object({
    name: z.string().optional(),
    kind: z.string().optional(),
    autoExport: z.boolean().optional(),
  }),
  scripts: z.array(z.unknown()).length(0),
  worktreeCoverage: z.boolean().optional(),
});

export async function prepareAction(
  input: Action,
  services: ServerServices,
  ip: string | null,
): Promise<Prepared> {
  const { action, target } = input;
  const db = await getPrismaClient();
  switch (action) {
    case "retryBuild":
    case "cancelBuild": {
      const [id] = parts(target, "build");
      const row = await db.build.findUnique({
        where: { id },
        select: {
          status: true,
          action: true,
          updatedAt: true,
          destinationType: true,
          configurationId: true,
          androidConfigurationId: true,
          snapshotJson: true,
          worktree: {
            select: {
              id: true,
              headSha: true,
              branch: true,
              cleanForAutoBuild: true,
              missingAt: true,
              availability: true,
              codebase: {
                select: {
                  agent: { select: { capabilitiesJson: true } },
                  repository: { select: { name: true } },
                },
              },
            },
          },
        },
      });
      requireCurrent(row);
      const state = [id, row.status, row.updatedAt];
      if (action === "cancelBuild") {
        requireCurrent(["QUEUED", "PREPARING", "RUNNING"].includes(row.status));
        return {
          summary: "Cancel build " + display(id.slice(0, 8)) + "?",
          state,
          perform: async () => {
            const result = await services.buildsService.cancelBuild(
              id,
              row.updatedAt,
            );
            return {
              status:
                result?.status === "CANCELLED" ? "submitted" : "unchanged",
            };
          },
        };
      }
      const tree = row.worktree;
      const retryRequestId = "ios-retry:" + digest(id);
      if (tree) {
        const previous = await db.build.findFirst({
          where: { worktreeId: tree.id, requestId: retryRequestId },
          select: { id: true },
        });
        if (previous)
          throw new IntentError(
            "This build was already retried. Open build " +
              display(previous.id.slice(0, 8)) +
              " in AI Dev to check its result.",
          );
      }
      const snapshot = snapshotSchema.safeParse(JSON.parse(row.snapshotJson));
      requireCurrent(
        row.status === "FAILED" &&
          (row.configurationId || row.androidConfigurationId) &&
          ["BUILD", "TEST"].includes(row.action) &&
          (row.destinationType !== "HOST" || row.androidConfigurationId) &&
          snapshot.success &&
          !snapshot.data.worktreeCoverage &&
          !snapshot.data.configuration.autoExport &&
          snapshot.data.configuration.kind !== "CUSTOM" &&
          tree?.headSha &&
          tree.cleanForAutoBuild &&
          !tree.missingAt &&
          tree.availability === "AVAILABLE" &&
          JSON.parse(tree.codebase.agent.capabilitiesJson).includes(
            CLEAN_WORKTREE_BUILD_CAPABILITY,
          ),
        "Open AI Dev to review this build. Shortcuts can retry failed saved builds on a clean checkout without scripts or export.",
      );
      const checkout = { headSha: tree.headSha, branch: tree.branch };
      const label = [
        tree.codebase.repository.name,
        snapshot.data.configuration.name,
        tree.branch,
        tree.headSha.slice(0, 8),
      ]
        .filter(Boolean)
        .map((name) => display(name!))
        .join(" · ");
      return {
        summary:
          "Retry " +
          row.action +
          " on the agent using the current checkout " +
          label +
          "?",
        state: [...state, tree.id, checkout, digest(row.snapshotJson)],
        perform: async () => {
          // Each failed build has one successor, even if two devices confirm concurrently.
          const next = await services.buildsService.rebuildBuild(
            id,
            retryRequestId,
            undefined,
            checkout,
          );
          return {
            status:
              next.alreadySubmitted ||
              ["FAILED", "CANCELLED"].includes(next.status)
                ? "unchanged"
                : "submitted",
            resultId: next.id,
          };
        },
      };
    }
    case "pauseRun":
    case "resumeRun":
    case "cancelRun": {
      const kind = target.startsWith("plan:") ? "PLAN" : "SESSION";
      const [id] = parts(target, kind.toLowerCase());
      const run = await db.agentRun.findUnique({
        where: { id },
        select: {
          kind: true,
          displayNumber: true,
          status: true,
          phase: true,
          updatedAt: true,
          origin: true,
          provider: true,
          agentId: true,
          archivedAt: true,
          questionBatches: {
            where: { status: "PENDING" },
            select: { id: true },
          },
        },
      });
      requireCurrent(
        run &&
          run.kind === kind &&
          run.origin === "MANAGED" &&
          run.agentId &&
          !run.archivedAt &&
          !["CANCEL_REQUESTED", "PAUSE_REQUESTED", "DELETE_REQUESTED"].includes(
            run.phase,
          ),
      );
      const operation =
        action === "pauseRun"
          ? "PAUSE"
          : action === "resumeRun"
            ? "CONTINUE"
            : "CANCEL";
      if (operation === "CANCEL") {
        requireCurrent(
          ["IN_PROGRESS", "QUEUED", "PAUSED"].includes(run.status),
        );
      } else {
        requireCurrent(
          run.status === (operation === "PAUSE" ? "IN_PROGRESS" : "PAUSED") &&
            !run.questionBatches.length,
        );
        const catalog = await services.runsService.providerCatalog({
          runId: id,
        });
        const provider = catalog.find((entry) => entry.key === run.provider);
        requireCurrent(
          provider?.available &&
            (operation === "PAUSE"
              ? provider.supportsPause
              : provider.supportsResume),
        );
      }
      const name = kind.toLowerCase() + " #" + run.displayNumber;
      const summary =
        operation === "PAUSE"
          ? "Pause " + name + "?"
          : operation === "CONTINUE"
            ? "Resume " +
              name +
              "? Agent work may change files and incur usage charges."
            : "Cancel " + name + " and discard any pending questions?";
      return {
        summary,
        state: run,
        perform: async () => {
          await services.runsService.lifecycle(id, operation, run);
          return { status: "submitted" };
        },
      };
    }
    case "cancelWorkflow": {
      const [id] = parts(target, "workflow-run");
      const row = await db.workflowRun.findUnique({
        where: { id },
        select: {
          displayNumber: true,
          status: true,
          generation: true,
          updatedAt: true,
        },
      });
      requireCurrent(
        row &&
          [
            "QUEUED",
            "RUNNING",
            "PAUSING",
            "PAUSED",
            "WAITING",
            "BLOCKED",
          ].includes(row.status),
      );
      return {
        summary:
          "Cancel workflow run #" +
          row.displayNumber +
          " and its linked runs, commands, waits and simulator jobs?",
        state: row,
        perform: async () => {
          const result = await services.workflowsService.lifecycle(
            id,
            "CANCEL",
          );
          return {
            status: result?.status === "CANCELLED" ? "submitted" : "unchanged",
          };
        },
      };
    }
    case "cancelAgentJob": {
      const [id] = parts(target, "agent-job");
      const job = await db.agentJob.findUnique({
        where: { id },
        select: {
          kind: true,
          status: true,
          visibility: true,
          startedAt: true,
          agentId: true,
        },
      });
      requireCurrent(
        job?.visibility === "USER" &&
          ["QUEUED", "RUNNING"].includes(job.status),
      );
      return {
        summary:
          "Cancel " +
          display(job.kind) +
          " job " +
          display(id.slice(0, 8)) +
          "?",
        state: job,
        perform: async () => {
          const result = await services.agentControlService.cancelJob(id);
          return {
            status: ["CANCELLING", "CANCELLED"].includes(result.status)
              ? "submitted"
              : "unchanged",
          };
        },
      };
    }
    case "terminateCommand": {
      const [id] = parts(target, "command-run");
      const row = await db.commandRun.findUnique({
        where: { id },
        select: {
          displayNumber: true,
          status: true,
          restartCount: true,
          stopRequested: true,
          updatedAt: true,
        },
      });
      requireCurrent(
        row &&
          !row.stopRequested &&
          ["QUEUED", "RUNNING", "RESTARTING"].includes(row.status),
      );
      return {
        summary:
          "Stop command run #" +
          row.displayNumber +
          " and prevent further restarts?",
        state: row,
        perform: async () => {
          const result = await services.commandsService.terminateRun(id);
          return {
            status:
              result?.stopRequested || result?.status === "CANCELLED"
                ? "submitted"
                : "unchanged",
          };
        },
      };
    }
    case "dismissNotification": {
      const [id] = parts(target, "notification");
      const row = await db.appNotification.findUnique({
        where: { id },
        select: {
          sidebarRequested: true,
          sidebarDismissedAt: true,
          updatedAt: true,
        },
      });
      requireCurrent(row?.sidebarRequested && !row.sidebarDismissedAt);
      return {
        summary:
          "Dismiss this shared sidebar notification for everyone? History will remain.",
        state: row,
        perform: async () => ({
          status: (await services.notificationsService.dismiss(id))
            ? "submitted"
            : "unchanged",
        }),
      };
    }
    default:
      return prepareProviderAction(input, services, ip);
  }
}
