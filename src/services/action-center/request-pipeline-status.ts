import { formatEnumLabel } from "@/lib/enum-label";

export const FAILED_REQUEST_PIPELINE_STATUSES = [
  "FAILURE",
  "FAILED",
  "ERROR",
  "TIMED_OUT",
  "STARTUP_FAILURE",
];

/** Action Center can require healthy checks even when a provider allows a merge. */
export function requestStatusBlocker(pipeline: string, approval: string) {
  if (FAILED_REQUEST_PIPELINE_STATUSES.includes(pipeline.toUpperCase()))
    return "The pipeline failed.";
  if (
    !["SUCCESS", "NONE", "SKIPPED", "NEUTRAL"].includes(pipeline.toUpperCase())
  )
    return `Wait for checks to pass (currently ${formatEnumLabel(pipeline).toLowerCase()}).`;
  if (!["APPROVED", "NONE", "NOT_REQUIRED"].includes(approval.toUpperCase()))
    return `Check the approval status (${formatEnumLabel(approval).toLowerCase()}).`;
  return null;
}
