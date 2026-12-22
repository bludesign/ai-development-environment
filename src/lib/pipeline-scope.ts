export type PipelineScope = "MINE" | "RELEVANT" | "ALL";

export type PipelineScopeSettings = {
  showAllPipelines: boolean;
  includeCheckedOutBranches: boolean;
};

export function pipelineScope(
  settings?: PipelineScopeSettings | null,
): PipelineScope {
  if (settings?.showAllPipelines) return "ALL";
  return settings?.includeCheckedOutBranches ? "RELEVANT" : "MINE";
}
