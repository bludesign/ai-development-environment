import {
  asRecord,
  formatMethodTitle,
  text,
  type ActivityDetailRow,
} from "./activity-fields";

export const MODERATION_METHOD = "turn/moderationMetadata";

type Check = {
  scope: string;
  provider: string;
  blocked: boolean | null;
  categories: string[];
  flagged: string[];
};

/** Normalize the result independently of key order and empty scopes. */
export function moderationChecks(metadata: unknown): Check[] {
  const checks: Check[] = [];
  const scopes = asRecord(metadata);
  for (const scope of Object.keys(scopes).sort()) {
    const providers = asRecord(scopes[scope]);
    for (const key of Object.keys(providers).sort()) {
      const provider = asRecord(providers[key]);
      if (!Array.isArray(provider.outputs) || !provider.outputs.length)
        continue;
      const outputs = provider.outputs.map(asRecord);
      const blocked = outputs.some((output) => output.is_blocked === true)
        ? true
        : outputs.every((output) => output.is_blocked === false)
          ? false
          : null;
      const categories = new Set<string>();
      const flagged = new Set<string>();
      for (const output of outputs) {
        if (!Array.isArray(output.results)) continue;
        for (const result of output.results) {
          const flags = asRecord(asRecord(result).category_flags);
          for (const [category, flag] of Object.entries(flags)) {
            if (typeof flag !== "boolean") continue;
            categories.add(category);
            if (flag) flagged.add(category);
          }
        }
      }
      if (blocked === null && !categories.size) continue;
      checks.push({
        scope,
        provider: text(provider.protection_type) ?? key,
        blocked,
        categories: [...categories].sort(),
        flagged: [...flagged].sort(),
      });
    }
  }
  return checks;
}

export function describeModeration(
  metadata: unknown,
  number: (value: number) => string,
) {
  const checks = moderationChecks(metadata);
  if (!checks.length) {
    return {
      line: "Moderation metadata received",
      detailRows: [{ label: "Blocking status", value: "Unknown" }],
    };
  }

  const detailRows: ActivityDetailRow[] = [];
  // Lead with blocked or flagged results, even when the prompt was clear.
  const priority = (check: Check) =>
    check.blocked ? 2 : check.flagged.length ? 1 : 0;
  const summaries = checks
    .sort((a, b) => priority(b) - priority(a))
    .map((check) => {
      const scope = formatMethodTitle(check.scope);
      const status =
        check.blocked === null
          ? "Unknown"
          : check.blocked
            ? "Blocked"
            : "Not blocked";
      const count = check.categories.length;
      const parts = [scope];
      if (check.blocked !== null) parts.push(status);
      if (count)
        parts.push(
          `${number(check.flagged.length)} of ${number(count)} ${count === 1 ? "category" : "categories"} flagged`,
        );
      detailRows.push(
        { label: "Scope", value: scope },
        { label: "Protection provider", value: check.provider },
        { label: "Blocking status", value: status },
      );
      if (count) {
        detailRows.push(
          {
            label: "Flagged categories",
            value: check.flagged.join(", ") || "None",
          },
          { label: "Checked categories", value: check.categories.join(", ") },
        );
      }
      return parts.join(" · ");
    });
  return { line: summaries.join(" • "), detailRows };
}
