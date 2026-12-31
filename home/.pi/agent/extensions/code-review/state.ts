import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** Custom session entry that records the background reviews this session is waiting for. */
export const STATE_TYPE = "code-review-state";
/** Custom message that delivers a background review's findings or failure to the agent. */
export const RESULT_TYPE = "code-review-result";

export type ActiveReview = {
  /** One run_code_review or continue_code_review call. Continuations reuse the review session ID. */
  runId: string;
  reviewSessionId: string;
  model?: string;
  taskContext?: string;
  startedAt: number;
};

export type ReviewState = { active: ActiveReview[] };

function isActiveReview(value: unknown): value is ActiveReview {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<ActiveReview>;
  return typeof v.runId === "string" && Boolean(v.runId) &&
    typeof v.reviewSessionId === "string" && Boolean(v.reviewSessionId) &&
    (v.model === undefined || typeof v.model === "string") &&
    (v.taskContext === undefined || typeof v.taskContext === "string") &&
    typeof v.startedAt === "number";
}

/**
 * The background reviews recorded as active on this branch: started and not yet
 * delivered to the transcript. A review that stopped without delivering is
 * cleared when its session next starts or, when a restart ended it, when the
 * run that tells the agent starts.
 */
export function activeCodeReviews(branch: readonly SessionEntry[]): ActiveReview[] {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type !== "custom" || entry.customType !== STATE_TYPE) continue;
    const active = (entry.data as Partial<ReviewState> | undefined)?.active;
    return Array.isArray(active) ? active.filter(isActiveReview) : [];
  }
  return [];
}

/** Whether a result message for this run is already in the transcript. */
export function hasDeliveredResult(branch: readonly SessionEntry[], runId: string): boolean {
  return branch.some((entry) =>
    entry.type === "custom_message" && entry.customType === RESULT_TYPE &&
    (entry.details as { runId?: unknown } | undefined)?.runId === runId);
}
