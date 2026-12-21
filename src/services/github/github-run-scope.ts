import { z } from "zod/v4";

// A PR number belongs to its base repository. The source (checkout) can be a fork.
const requestRef = z.object({
  repository: z.string(),
  number: z.number().int().positive(),
});
const runScope = z.object({
  headRepository: z.string().nullable(),
  headBranch: z.string().nullable(),
  headSha: z.string(),
  requests: z.array(requestRef),
});

export type GitHubRunScope = z.infer<typeof runScope>;
export type GitHubRequestRef = z.infer<typeof requestRef>;

export function storedRunScope(json: string | null) {
  if (!json) return null;
  try {
    return runScope.safeParse(JSON.parse(json)).data ?? null;
  } catch {
    return null;
  }
}

export function requestRefKey(ref: GitHubRequestRef) {
  return `${ref.repository.toLowerCase()}#${ref.number}`;
}

type RawRepo = { full_name?: string; url?: string; id?: number };
type RawRequest = {
  number?: number;
  url?: string;
  head?: { repo?: RawRepo };
  base?: { repo?: RawRepo };
};

function fullName(repo?: RawRepo | null) {
  if (
    typeof repo?.full_name === "string" &&
    /^[^/]+\/[^/]+$/.test(repo.full_name)
  ) {
    return repo.full_name;
  }
  return /\/repos\/([^/]+\/[^/]+)(?:\/|$)/.exec(repo?.url ?? "")?.[1];
}

export function requestRefs(requests: RawRequest[], repository: string) {
  const result = new Map<string, GitHubRequestRef>();
  for (const request of requests) {
    const number = request?.number;
    if (!number || !Number.isSafeInteger(number) || number < 1) continue;
    const ref = {
      repository:
        fullName(request.base?.repo) ?? fullName(request) ?? repository,
      number,
    };
    result.set(requestRefKey(ref), ref);
  }
  return [...result.values()];
}

/** Keep provider facts only. Authorship depends on the active credential. */
export function workflowRunScope(
  run: {
    head_sha?: unknown;
    head_branch?: unknown;
    head_repository?: unknown;
    repository?: unknown;
    pull_requests?: unknown;
    event?: unknown;
  },
  repository: string,
): GitHubRunScope | undefined {
  if (!run.head_sha || typeof run.head_sha !== "string") return undefined;
  const requests: RawRequest[] = Array.isArray(run.pull_requests)
    ? run.pull_requests
    : [];
  const head = run.head_repository as RawRepo | null | undefined;
  const source = requests.find((request) => request?.head?.repo)?.head?.repo;
  const base = run.repository as RawRepo | null | undefined;
  // Sparse PR events may refer to a fork. Only infer the base repository
  // for a push or if the provider has confirmed the source repository ID.
  const sourceId = head?.id ?? source?.id;
  const sameRepo = sourceId ? sourceId === base?.id : run.event === "push";
  return {
    headRepository:
      fullName(head) ?? fullName(source) ?? (sameRepo ? repository : null),
    headBranch: typeof run.head_branch === "string" ? run.head_branch : null,
    headSha: run.head_sha,
    requests: requestRefs(requests, repository),
  };
}
