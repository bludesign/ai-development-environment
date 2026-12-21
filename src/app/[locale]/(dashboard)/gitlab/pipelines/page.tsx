import { GitLabPipelinesPage } from "@/components/gitlab/pages";

export default async function GitLabPipelinesRoute({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const search = new URLSearchParams();
  for (const [key, values] of Object.entries(await searchParams)) {
    for (const value of Array.isArray(values) ? values : [values]) {
      if (value !== undefined) search.append(key, value);
    }
  }
  return <GitLabPipelinesPage initialSearch={search.toString()} />;
}
