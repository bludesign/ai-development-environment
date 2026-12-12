import { z } from "zod";
import type { JiraTransition } from "@/services/jira/types";
import type { ServerServices } from "@/services/server-services";
import { prepareCI } from "./ci";
import {
  display,
  IntentError,
  parts,
  positive,
  requireCurrent,
  type Action,
  type Prepared,
} from "./contract";

const field = z.string().trim().min(1).max(256);
const list = z.array(field).max(100);
const ticketEdit = z.strictObject({
  summary: field.optional(),
  description: z.string().max(10000).optional(),
  priorityId: field.nullable().optional(),
  labels: list.optional(),
  componentIds: list.optional(),
  fixVersionIds: list.optional(),
  affectedVersionIds: list.optional(),
  dueDate: z.iso.date().nullable().optional(),
});
function editedFields(value: string) {
  try {
    const parsed = ticketEdit.parse(JSON.parse(value));
    if (Object.keys(parsed).length) return parsed;
  } catch {
    /* Do not expose input in validation errors. */
  }
  throw new IntentError("Choose supported Jira fields and values.", 400);
}

function message(value?: string | null) {
  if (!value?.trim()) throw new IntentError("Enter a message.", 400);
  return value.trim();
}

function transitionDefaults(transition: JiraTransition) {
  const fields = Object.entries(transition.resolvedFields ?? {}).map(
    ([id, value]) => {
      const field = transition.fields?.find((entry) => entry.id === id);
      const labels = (Array.isArray(value) ? value : [value]).map((item) => {
        const key = item?.id ?? item?.name ?? item?.value ?? item;
        const option = field?.allowedValues.find((entry) => entry.id === key);
        const name = option?.name ?? item?.name ?? key;
        requireCurrent(
          ["string", "number", "boolean"].includes(typeof name) &&
            String(name).length <= 125,
          "Open AI Dev to review the required Jira fields.",
        );
        return display(String(name));
      });
      return display(field?.name ?? id) + " = " + labels.join(", ");
    },
  );
  return fields.length ? " with " + fields.join(", ") : "";
}

async function prepareTicket(
  input: Action,
  api: ServerServices["jiraService"],
): Promise<Prepared> {
  const [key] = parts(input.target, "ticket");
  const value = input.value?.trim();
  const ticket = await api.ticketActionState(key);
  requireCurrent(ticket.id && ticket.key === key && ticket.updatedAt);
  const state = [
    ticket.id,
    ticket.statusId,
    ticket.updatedAt,
    ticket.assigneeAccountId,
  ];
  const label = display(ticket.key);
  switch (input.action) {
    case "jiraComment": {
      const body = message(value);
      return {
        summary: "Post this comment to " + label + "?",
        state,
        perform: async () => {
          await api.addComment(key, { format: "MARKDOWN", value: body });
          return { status: "submitted" };
        },
      };
    }
    case "jiraAssign": {
      requireCurrent(value !== undefined);
      const assignee = value
        ? (await api.assignableUsers(key, "", value)).find(
            (item) => item.accountId === value,
          )
        : null;
      requireCurrent(!value || assignee);
      return {
        summary: assignee
          ? "Assign " + label + " to " + display(assignee.displayName) + "?"
          : "Unassign " + label + "?",
        state,
        perform: async () => {
          if (ticket.assigneeAccountId === (value || null))
            return { status: "unchanged" };
          await api.assignTicket(key, value || null);
          return { status: "submitted" };
        },
      };
    }
    case "jiraTransition": {
      const transition = (await api.ticketTransitions(key, true)).find(
        (item) => item.id === value,
      );
      requireCurrent(
        transition && !transition.unresolvedRequiredFields?.length,
      );
      return {
        summary:
          "Move " +
          label +
          " to " +
          display(transition.toStatus) +
          transitionDefaults(transition) +
          "?",
        state: [state, transition],
        perform: async () => {
          await api.transitionTicket(key, transition.id, transition);
          return { status: "submitted" };
        },
      };
    }
    case "jiraSummary":
    case "jiraUpdate": {
      const fields = editedFields(
        input.action === "jiraSummary"
          ? JSON.stringify({ summary: message(value) })
          : message(value),
      );
      const { description, ...other } = fields;
      return {
        summary:
          "Update " + Object.keys(fields).join(", ") + " on " + label + "?",
        state,
        perform: async () => {
          await api.updateTicket({
            issueKey: key,
            ...other,
            ...(description === undefined
              ? {}
              : {
                  description: description
                    ? { format: "MARKDOWN" as const, value: description }
                    : null,
                }),
          });
          return { status: "submitted" };
        },
      };
    }
    default:
      throw new IntentError("Invalid Jira action.", 400);
  }
}

export async function prepareProviderAction(
  input: Action,
  services: ServerServices,
  ip: string | null,
): Promise<Prepared> {
  const { action, target, value, values } = input;
  const gh = services.gitHubService;
  const gl = services.gitLabService;
  switch (action) {
    case "retryCI":
    case "retryCIJob":
    case "cancelCI":
      return prepareCI(input, services, ip);
    case "jiraSummary":
    case "jiraUpdate":
    case "jiraAssign":
    case "jiraComment":
    case "jiraTransition":
      return prepareTicket(input, services.jiraService);
    case "assignReviewers": {
      const [id] = parts(target, "worktree");
      const assignment =
        await services.reviewersService.worktreeReviewerAssignment(
          id,
          true,
          false,
          true,
        );
      const candidates = new Set(
        assignment.requirements.flatMap((rule) => rule.candidateReviewerIds),
      );
      const reviewerIds = [...new Set(values)];
      requireCurrent(
        assignment.requestOpen &&
          assignment.requestHeadSha &&
          reviewerIds.length &&
          reviewerIds.every((key) => candidates.has(key)),
      );
      const names = assignment.reviewers
        .filter((person) => reviewerIds.includes(person.id))
        .map((person) => display(person.username));
      requireCurrent(names.length === reviewerIds.length);
      return {
        summary:
          "Request review from " +
          names.join(", ") +
          "? This may move the linked Jira ticket to In Review.",
        state: [
          assignment.requestId,
          assignment.requestHeadSha,
          assignment.currentReviewerIds,
          assignment.approvedReviewerIds,
        ],
        perform: async () => {
          const next = await services.reviewersService.assignWorktreeReviewers({
            worktreeId: id,
            requestId: assignment.requestId,
            reviewedHeadSha: assignment.requestHeadSha,
            reviewerIds,
          });
          return {
            status: next.ticketTransitionError ? "partial" : "submitted",
          };
        },
      };
    }
    case "setLabels": {
      const parsed = list.safeParse(values);
      if (!parsed.success) throw new IntentError("Select labels first.", 400);
      const labels = [...new Set(parsed.data)];
      if (target.startsWith("pull-request:")) {
        const [repository, num] = parts(target, "pull-request", 2);
        const [owner, name, ...extra] = repository.split("/");
        requireCurrent(owner && name && !extra.length);
        const number = positive(num);
        const pr = await gh.pullRequest(
          owner,
          name,
          number,
          "PULL_REQUEST_DETAILS",
          true,
        );
        requireCurrent(pr?.state === "OPEN");
        return {
          summary:
            "Replace all labels on " +
            display(repository) +
            " #" +
            number +
            "?",
          state: [pr.id, pr.headRefOid, pr.labels],
          perform: async () => {
            await gh.setPullRequestLabels({ owner, name, number, labels });
            return { status: "submitted" };
          },
        };
      }
      const [projectId, num] = parts(target, "gitlab-merge-request", 2);
      const iid = positive(num);
      const mr = await gl.mergeRequestState(projectId, iid);
      requireCurrent(
        mr.state === "OPENED" && !labels.some((item) => item.includes(",")),
      );
      return {
        summary:
          "Replace all labels on " + display(projectId) + " !" + iid + "?",
        state: [mr.id, mr.sha, mr.labels],
        perform: async () => {
          await gl.updateMergeRequest({ projectId, iid, labels });
          return { status: "submitted" };
        },
      };
    }
    case "gitlabReview": {
      const [projectId, num] = parts(target, "gitlab-merge-request", 2);
      const iid = positive(num);
      const mr = await gl.mergeRequestState(projectId, iid);
      const outcome = value;
      const body = values?.[0]?.trim();
      requireCurrent(
        mr.state === "OPENED" &&
          mr.sha &&
          (outcome === "APPROVE" ||
            outcome === "REQUEST_CHANGES" ||
            outcome === "COMMENT") &&
          (values?.length ?? 0) <= 1 &&
          (outcome !== "COMMENT" || body) &&
          (outcome !== "REQUEST_CHANGES" || mr.projectPath) &&
          !/^\s*\//m.test(body ?? ""),
      );
      if (outcome !== "COMMENT")
        requireCurrent(
          !(await gl.hasPendingReviewDrafts(projectId, iid)),
          "Finish the pending review in GitLab before submitting a decision.",
        );
      const verb =
        outcome === "COMMENT"
          ? "Post a comment on"
          : outcome === "APPROVE"
            ? "Approve"
            : "Request changes on";
      const subject = `${display(projectId)} !${iid} at ${display(mr.sha.slice(0, 8))}`;
      const note = outcome !== "COMMENT" && body ? " and post a comment" : "";
      return {
        summary: `${verb} ${subject}${note}?`,
        state: [mr.id, mr.sha, mr.updatedAt, mr.projectPath, mr.targetBranch],
        perform: async () => {
          const fresh = await gl.mergeRequestState(projectId, iid);
          if (
            fresh.id !== mr.id ||
            fresh.sha !== mr.sha ||
            fresh.state !== mr.state ||
            fresh.projectPath !== mr.projectPath ||
            fresh.targetBranch !== mr.targetBranch ||
            fresh.updatedAt !== mr.updatedAt ||
            (outcome !== "COMMENT" &&
              (await gl.hasPendingReviewDrafts(projectId, iid)))
          )
            return { status: "unchanged" };
          if (outcome === "APPROVE")
            await gl.approveMergeRequest(projectId, iid, mr.sha);
          else if (outcome === "REQUEST_CHANGES") {
            requireCurrent(mr.projectPath);
            await gl.requestMergeRequestChanges(projectId, iid, mr.projectPath);
          }
          if (body) {
            try {
              await gl.addMergeRequestNote(projectId, iid, body);
            } catch (error) {
              if (outcome === "COMMENT") throw error;
              return { status: "partial" };
            }
          }
          return { status: "submitted" };
        },
      };
    }
    case "replyThread":
    case "resolveThread":
    case "reopenThread": {
      const reply = action === "replyThread";
      const resolved = action === "resolveThread";
      const body = reply ? message(value) : "";
      const verb = reply ? "Post a reply to" : resolved ? "Resolve" : "Reopen";
      if (target.startsWith("github-thread:")) {
        const [id] = parts(target, "github-thread");
        const [thread] = await gh.reviewThreadStates([id]);
        requireCurrent(
          thread?.id === id &&
            thread.pullRequest.state === "OPEN" &&
            (reply
              ? thread.viewerCanReply
              : resolved
                ? thread.viewerCanResolve && !thread.isResolved
                : thread.viewerCanUnresolve && thread.isResolved),
        );
        return {
          summary:
            verb +
            " thread on " +
            display(thread.pullRequest.repository.nameWithOwner) +
            " #" +
            thread.pullRequest.number +
            "?",
          state: thread,
          perform: async () => {
            if (reply) await gh.replyToReviewThread(id, body);
            else await gh.setReviewThreadResolved(id, resolved);
            return { status: "submitted" };
          },
        };
      }
      const [projectId, num, discussionId] = parts(
        target,
        "gitlab-discussion",
        3,
      );
      const location = { projectId, iid: positive(num), discussionId };
      const thread = (
        await gl.comments({
          ...location,
          refresh: true,
          includeOtherAuthors: true,
        })
      ).threads.find(
        (item) =>
          item.discussion.id === discussionId &&
          item.mergeRequest.iid === location.iid &&
          item.mergeRequest.projectId === projectId,
      );
      requireCurrent(
        thread &&
          thread.mergeRequest.state === "OPENED" &&
          (reply
            ? !/^\s*\//m.test(body)
            : thread.discussion.notes.some(
                (note) => note.resolvable && note.resolved !== resolved,
              )),
      );
      return {
        summary:
          verb +
          " discussion on " +
          display(projectId) +
          " !" +
          location.iid +
          "?",
        state: [
          thread.mergeRequest.sha,
          thread.discussion.notes.map((note) => [
            note.id,
            note.updatedAt,
            note.resolved,
          ]),
        ],
        perform: async () => {
          if (reply) await gl.replyToDiscussion({ ...location, body });
          else await gl.setDiscussionResolved({ ...location, resolved });
          return { status: "submitted" };
        },
      };
    }
    default:
      throw new IntentError("Unsupported action.", 400);
  }
}
