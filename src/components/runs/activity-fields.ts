export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * Renders a protocol identifier as a title: `mcpServer/startupStatus/updated`
 * becomes `Mcp Server Startup Status Updated`. Segments split on the delimiters
 * providers use (`/._-`) and on camel-case and letter/number boundaries, so a
 * name assembled from any of them reads as words.
 */
export function formatMethodTitle(method: string): string {
  return method
    .split(/[/._-]/)
    .flatMap((segment) =>
      segment
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Za-z])([0-9])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .split(" "),
    )
    .filter((word) => /[a-z0-9]/i.test(word))
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ");
}

export function linePreview(value: string, max = 180): string {
  const line = value.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** One line of parsed detail: a technical field name and its formatted value. */
export type ActivityDetailRow = { label: string; value: string };

const envelopeFields =
  /^(?:id|uuid|type|subtype|applicationID|threadId|turnId|itemId|session_?id|inboxID|assistantMessageID|messageID|credentialID)$/i;
const privateFields =
  /(?:password|secret|api[_-]?key|authorization|^token$|access[_-]?token|refresh[_-]?token)$/i;

/** Keep unfamiliar payloads small even when they contain long arrays or blobs. */
function fieldRows(record: Record<string, unknown>, toolInput = false) {
  const rows: ActivityDetailRow[] = [];
  function visit(value: unknown, label: string, depth: number) {
    if (value == null || rows.length >= 12) return;
    if (typeof value === "object") {
      const list = Array.isArray(value);
      const keys = list ? [] : Object.keys(value);
      const size = list ? value.length : keys.length;
      if (!size) return;
      if (depth >= 3 || (list && size > 8)) {
        rows.push({
          label,
          value: `${size} ${list ? "item" : "field"}${size === 1 ? "" : "s"}`,
        });
        return;
      }
      if (list) {
        value.forEach((entry, index) =>
          visit(entry, `${label} ${index + 1}`, depth + 1),
        );
        return;
      }
      for (const key of keys.slice(0, 32)) {
        if (privateFields.test(key) || (!toolInput && envelopeFields.test(key)))
          continue;
        const name = formatMethodTitle(key) || key;
        visit(
          asRecord(value)[key],
          label ? `${label} · ${name}` : name,
          depth + 1,
        );
      }
      return;
    }
    const display =
      typeof value === "boolean"
        ? value
          ? "Yes"
          : "No"
        : typeof value === "number" && Number.isFinite(value)
          ? String(value)
          : text(value);
    if (display)
      rows.push({
        label,
        value: display.length > 1000 ? `${display.slice(0, 999)}…` : display,
      });
  }
  visit(record, "", 0);
  return rows;
}

export function describeFields(title: string, record: Record<string, unknown>) {
  const detailRows = fieldRows(record);
  const first =
    detailRows.find((row) =>
      /^(message|status|title|name|reason|error)$/i.test(row.label),
    ) ?? detailRows[0];
  return {
    line: first ? linePreview(`${first.label} · ${first.value}`) : title,
    detailRows: first ? detailRows : [{ label: "Event", value: title }],
  };
}

/** Only tool argument fields can be encoded JSON. Message and output text is literal. */
export function describeToolInput(value: unknown) {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      // A live tool may still be building its input. Keep the fragment in Raw.
      return { line: "", detailRows: [] };
    }
  }
  const input = asRecord(value);
  const detailRows = fieldRows(input, true);
  const target =
    text(input.command) ??
    text(input.path) ??
    text(input.file_path) ??
    text(input.filePath) ??
    text(input.query) ??
    text(input.pattern) ??
    text(input.description);
  const first = detailRows[0];
  const line = target ?? (first ? `${first.label} · ${first.value}` : "");
  return { line: linePreview(line), detailRows };
}
