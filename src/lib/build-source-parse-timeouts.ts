export const BUILD_SOURCE_PARSE_JOB_TIMEOUT_SECONDS = 300;
// Allow time for the agent to pick up the job and report the result.
export const BUILD_SOURCE_PARSE_WAIT_MS =
  BUILD_SOURCE_PARSE_JOB_TIMEOUT_SECONDS * 1_000 + 20_000;

export const BUILD_SOURCE_PARSE_REQUEST_OPTIONS = {
  timeoutMs: BUILD_SOURCE_PARSE_WAIT_MS + 30_000,
};
