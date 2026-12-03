export function SourceControlRequestBadgeLabel({
  label,
  otherAuthorUsername,
}: {
  label: string;
  otherAuthorUsername?: string | null;
}) {
  const text = otherAuthorUsername
    ? `${label} · @${otherAuthorUsername}`
    : label;
  return (
    <span className="truncate" title={otherAuthorUsername ? text : undefined}>
      {text}
    </span>
  );
}
