import type { ActiveReview } from "./state.ts";
import type { ReviewResult } from "./types.ts";

/**
 * A background review running in this Pi process. Jobs outlive the extension
 * instance that started them: /reload and session switches replace the
 * instance, and the instance bound to the owner session delivers the result.
 */
export type ReviewJob = ActiveReview & {
  /** The Pi session that started the review and receives its result. */
  ownerSessionId: string;
  /** Reviews started in the same assistant response share a batch and are delivered together. */
  batchId: string;
  controller: AbortController;
  /** Set when the review finishes, successfully or not. */
  result?: ReviewResult;
  /** Set when the result message was handed to Pi. */
  sentAt?: number;
  /** The result was queued behind a running agent run, which can drop it. */
  queuedInRun?: boolean;
};

type Registry = {
  jobs: Map<string, ReviewJob>;
  /** Set by the live extension instance; called when a job finishes. */
  onFinished?: (job: ReviewJob) => void;
};

const REGISTRY_KEY = Symbol.for("dotfiles.pi.code-review.jobs");

/** Process-wide, so a reloaded extension instance finds jobs its predecessor started. */
export function reviewJobs(): Registry {
  const global = globalThis as typeof globalThis & { [REGISTRY_KEY]?: Registry };
  global[REGISTRY_KEY] ??= { jobs: new Map() };
  return global[REGISTRY_KEY];
}

/** Track a started review and report it to the live instance when it finishes. */
export function trackReviewJob(job: ReviewJob, done: Promise<ReviewResult>): void {
  const registry = reviewJobs();
  registry.jobs.set(job.runId, job);
  void done
    .catch((error): ReviewResult => ({
      output: "",
      sessionId: job.reviewSessionId,
      model: job.model,
      aborted: false,
      error: error instanceof Error ? error.message : String(error),
    }))
    .then((result) => {
      job.result = result;
      reviewJobs().onFinished?.(job);
    });
}

export function jobsFor(ownerSessionId: string): ReviewJob[] {
  return [...reviewJobs().jobs.values()].filter((job) => job.ownerSessionId === ownerSessionId);
}

export function findRunningJob(reviewSessionId: string): ReviewJob | undefined {
  return [...reviewJobs().jobs.values()].find(
    (job) => job.reviewSessionId === reviewSessionId && !job.result,
  );
}
