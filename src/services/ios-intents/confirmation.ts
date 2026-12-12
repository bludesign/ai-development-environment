import { createHash, randomBytes } from "node:crypto";
import { getPrismaClient } from "@/data/prisma-client";
import type { UserPrincipal } from "@/services/auth";
import {
  IntentError,
  intentRequest,
  requireCurrent,
  type Action,
  type Outcome,
  type Prepared,
} from "./contract";

const fiveMinutes = 300_000;
const messages: Record<string, string> = {
  submitted: "Submitted. Check AI Dev for the latest status.",
  unchanged: "No change was needed.",
  partial: "Part of the action completed. Check AI Dev before retrying.",
  uncertain: "The outcome is unknown. Check AI Dev before retrying.",
};

export function digest(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

function result(status: string, resultId?: string | null) {
  const publicStatus = Object.hasOwn(messages, status) ? status : "uncertain";
  return {
    status: publicStatus,
    summary: messages[publicStatus],
    ...(resultId ? { resultId } : {}),
  };
}

export async function confirmAction(
  user: UserPrincipal,
  body: unknown,
  prepare: (input: Action) => Promise<Prepared>,
) {
  const parsed = intentRequest.safeParse(body);
  if (!parsed.success) throw new IntentError("Invalid action request.", 400);
  const input = parsed.data;
  const { requestId, action, target, value, values, token, phase } = input;
  const userId = user.userId;
  const inputDigest = digest([
    userId,
    user.sessionId,
    action,
    target,
    value,
    values,
  ]);
  const receipt = (await getPrismaClient()).iosIntentReceipt;
  const key = { userId, requestId };
  const where = { userId_requestId: key };
  const existing = await receipt.findUnique({ where });
  const now = Date.now();
  if (existing) {
    requireCurrent(
      existing.inputDigest === inputDigest,
      "This confirmation belongs to another request.",
    );
    if (phase === "commit")
      requireCurrent(token && existing.tokenDigest === digest(token));
    if (existing.status !== "ready")
      return result(existing.status, existing.resultId);
    requireCurrent(
      now - existing.createdAt.getTime() < fiveMinutes,
      "Confirmation expired. Review the action again.",
    );
  }
  if (phase === "commit" && !existing)
    throw new IntentError("Preview the action first.");
  const plan = await prepare(input);
  const stateDigest = digest([plan.summary, plan.state]);
  if (existing) requireCurrent(existing.stateDigest === stateDigest);

  if (phase === "preview") {
    // Unused previews expire rapidly. Retain consumed IDs to deduplicate replays.
    await receipt.deleteMany({
      where: { createdAt: { lt: new Date(now - 30 * 86400000) } },
    });
    const challenge = randomBytes(32).toString("hex");
    const tokenDigest = digest(challenge);
    if (existing) {
      const updated = await receipt.updateMany({
        where: { ...key, status: "ready", tokenDigest: existing.tokenDigest },
        data: { tokenDigest },
      });
      requireCurrent(updated.count === 1);
    } else {
      await receipt.create({
        data: { ...key, inputDigest, stateDigest, tokenDigest },
      });
    }
    return { status: "ready", summary: plan.summary, token: challenge };
  }

  // Claim before dispatch. Concurrent or retried requests must never issue a
  // second external write, even after a crash between dispatch and saving the result.
  const claim = await receipt.updateMany({
    where: {
      ...key,
      status: "ready",
      inputDigest,
      stateDigest,
      tokenDigest: digest(token),
      createdAt: { gt: new Date(Date.now() - fiveMinutes) },
    },
    data: { status: "dispatching" },
  });
  if (!claim.count) {
    const latest = await receipt.findUnique({ where });
    requireCurrent(
      latest &&
        latest.status !== "ready" &&
        latest.tokenDigest === digest(token),
    );
    return result(latest.status, latest.resultId);
  }
  let outcome: Outcome;
  try {
    outcome = await plan.perform();
  } catch {
    outcome = { status: "uncertain" };
  }
  await receipt.update({ where, data: outcome });
  return result(outcome.status, outcome.resultId);
}
