import { z } from "zod";

export const actions = [
  "retryBuild",
  "cancelBuild",
  "cancelAgentJob",
  "pauseRun",
  "resumeRun",
  "cancelRun",
  "cancelWorkflow",
  "terminateCommand",
  "dismissNotification",
  "jiraSummary",
  "jiraUpdate",
  "jiraAssign",
  "jiraComment",
  "jiraTransition",
  "assignReviewers",
  "setLabels",
  "replyThread",
  "resolveThread",
  "reopenThread",
  "gitlabReview",
  "retryCIJob",
  "retryCI",
  "cancelCI",
] as const;

export class IntentError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

export function requireCurrent(
  condition: unknown,
  message = "The item changed or this action is unavailable. Refresh in AI Dev.",
): asserts condition {
  if (!condition) throw new IntentError(message);
}

const target = z.string().trim().min(1).max(1024);
export const intentRequest = z.strictObject({
  phase: z.enum(["preview", "commit"]),
  requestId: z.uuid().transform((id) => id.toLowerCase()),
  action: z.enum(actions),
  target,
  value: z.string().max(12000).nullish(),
  values: z.array(z.string().max(8000)).max(100).nullish(),
  token: z.string().max(256).nullish(),
});

export type Action = z.infer<typeof intentRequest>;
export type Outcome = {
  status: "submitted" | "partial" | "unchanged" | "uncertain";
  resultId?: string;
};
export type Prepared = {
  summary: string;
  state: unknown;
  perform: () => Promise<Outcome>;
};

export const entityRequest = z.strictObject({
  keys: z.array(target).max(100).optional(),
  query: z.string().trim().max(200).optional(),
  kind: z.string().max(512).optional(),
  status: z.string().max(256).optional(),
  limit: z.number().int().positive().max(100).optional(),
  optionsFor: z
    .enum(["jiraAssign", "jiraTransition", "assignReviewers"])
    .optional(),
  target: target.optional(),
});
export type EntityRequest = z.infer<typeof entityRequest>;

export function parts(key: string, prefix: string, count = 1) {
  const [kind, ...raw] = key.split(":");
  if (kind === prefix && raw.length === count) {
    try {
      const decoded = raw.map(decodeURIComponent);
      if (
        decoded.every(
          (part) =>
            part.trim() === part &&
            part.length > 0 &&
            part.length <= 512 &&
            !/[\p{Cc}\p{Cf}]/u.test(part),
        )
      )
        return decoded;
    } catch {
      /* Reject invalid percent escapes. */
    }
  }
  throw new IntentError("Invalid item identifier.", 400);
}

export function positive(value: string) {
  const parsed = Number(value);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < 1 ||
    parsed > 2147483647 ||
    String(parsed) !== value
  )
    throw new IntentError("Invalid item number.", 400);
  return parsed;
}

export function display(value: string) {
  return value
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .trim()
    .slice(0, 125);
}
