/**
 * Code Review extension
 *
 * Adds:
 *   - `/code-review` slash command: runs a review subagent against the current
 *     changes, surfaces findings in a UI overlay, and ONLY sends them to the
 *     main agent if the user chooses "Send to agent".
 *   - `run_code_review` tool: starts a review and returns its persistent review
 *     session ID. In interactive sessions the review runs in the background and
 *     its findings arrive later as a `code-review-result` message; elsewhere the
 *     tool waits and returns the findings.
 *   - `continue_code_review` tool: reuses that review session for a re-review.
 *
 * A review that a restart ended is named in the message the agent gets after it
 * (docs/agents/restart.md).
 *
 * While background reviews run, the session's `code-review-state` entry lists
 * them (PR Watch reads it) and the footer shows "reviewing" from 39 rows up.
 *
 * Reviews run on the "review" role's default model from roles.json, or the
 * caller's model without one. `run_code_review` accepts an eligible model name
 * as an override; a continued review keeps the model it started with.
 *
 * The review runs as an isolated in-process pi session via the SDK (the
 * equivalent of `pi -p "review the current changes"`), uses the
 * code-review skill, and provides a review of the code changes.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { BorderedLoader, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  buildAdvisoryMessage,
  buildContinuedReviewPrompt,
  buildEndedByRestartLines,
  buildFailureMessage,
  buildResultMessage,
  buildReviewPrompt,
  buildStartedMessage,
} from "./code-review-message.ts";
import { registerMessageRenderer } from "../compact-activity/rules.ts";
import { addRestartLines, restartOf } from "../restart/record.ts";
import { isReviewFailure, reviewSessionModel, runReview, startReview } from "./code-review-runner.ts";
import { presentReview } from "./code-review-ui.ts";
import { findRunningJob, jobsFor, type ReviewJob, reviewJobs, trackReviewJob } from "./review-jobs.ts";
import { eligibleModels, modelName, readRoles, resolveRoleModel } from "./role-models.ts";
import {
  type ActiveReview,
  activeCodeReviews,
  hasDeliveredResult,
  RESULT_TYPE,
  type ReviewState,
  STATE_TYPE,
} from "./state.ts";
import type { ReviewResult } from "./types.ts";

const TASK_CONTEXT_DESCRIPTION = "The ticket key or ticket file for this change.";
const WORKTREE_DESCRIPTION =
  "Branch of the worktree holding the changes, as `repos list` names it. Omit it when the changes are in this session's own checkout.";
const STATUS_KEY = "code-review";

function modelDescription(): string {
  const description = [
    "Reviewer model name without its provider, such as gpt-6.2-astra.",
    "Omit it to use the configured review model.",
    "Set it only when the user explicitly asks for a reviewer model.",
  ];
  try {
    const names = eligibleModels(readRoles(), "review").map(modelName);
    if (names.length) description.push(`Eligible: ${names.join(", ")}.`);
  } catch {
    // run_code_review reports an invalid roles.json when it is called.
  }
  return description.join(" ");
}

function findModel(registry: ModelRegistry, provider: string, modelId: string) {
  const model = registry.find(provider, modelId);
  if (!model) throw new Error(`Review model ${provider}/${modelId} is not available`);
  return model;
}

/** The eligible review model the name selects, else the review default, else the caller's model. */
function reviewModel(ctx: ExtensionContext, name?: string) {
  const id = resolveRoleModel(readRoles(), "review", name);
  if (!id) return ctx.model;
  const slash = id.indexOf("/");
  if (slash === -1) throw new Error(`Review model ${id} must be a provider/model ID`);
  return findModel(ctx.modelRegistry, id.slice(0, slash), id.slice(slash + 1));
}

function prepareTaskContextArguments<T>(args: unknown): T {
  if (!args || typeof args !== "object") return args as T;

  const input = args as Record<string, unknown>;
  if (typeof input.focus !== "string" || input.taskContext !== undefined) return args as T;

  const { focus, ...rest } = input;
  return { ...rest, taskContext: focus } as T;
}

// A re-review takes no context: the review session already holds its ticket and
// reads the diff itself. Calls that still pass it have it dropped.
function prepareContinueArguments<T>(args: unknown): T {
  if (!args || typeof args !== "object") return args as T;

  const { focus: _focus, taskContext: _taskContext, ...rest } = args as Record<string, unknown>;
  return rest as T;
}

type ReviewRunner = { startReview: typeof startReview; runReview: typeof runReview };

/** The assistant entry whose tool calls include this call, so reviews it started share a batch. */
function responseEntryId(ctx: ExtensionContext, toolCallId: string | undefined): string | undefined {
  if (!toolCallId) return undefined;
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as { type?: string; id?: string; message?: { role?: string; content?: unknown } };
    if (entry.type !== "message" || entry.message?.role !== "assistant" || !Array.isArray(entry.message.content)) continue;
    if (entry.message.content.some((block: { type?: string; id?: string }) => block.type === "toolCall" && block.id === toolCallId)) {
      return entry.id;
    }
  }
  return undefined;
}

function toActiveReview({ runId, reviewSessionId, model, taskContext, startedAt }: ReviewJob): ActiveReview {
  return {
    runId,
    reviewSessionId,
    ...(model && { model }),
    ...(taskContext && { taskContext }),
    startedAt,
  };
}

export default function (pi: ExtensionAPI) {
  registerCodeReview(pi);
}

/** Registers the extension. Tests pass a runner that needs no reviewer model. */
export function registerCodeReview(
  pi: ExtensionAPI,
  runner: ReviewRunner = { startReview, runReview },
): void {
  // -------- /code-review command --------
  pi.registerCommand("code-review", {
    description: "Review the current changes; choose whether to send the findings to the agent",
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/code-review requires interactive mode", "error");
        return;
      }
      if (!ctx.isIdle()) {
        ctx.ui.notify("Waiting for the current turn to finish before reviewing…", "info");
        await ctx.waitForIdle();
      }

      const prompt = buildReviewPrompt(args);

      // Run inside a modal loader: shows a spinner, captures input (Esc cancels),
      // and never silently swallows typed messages.
      const result = await ctx.ui.custom<ReviewResult | null>((tui, theme, _kb, done) => {
        const loader = new BorderedLoader(tui, theme, "Reviewing current changes…");
        loader.onAbort = () => done(null);
        Promise.resolve()
          .then(() =>
            runner.runReview(prompt, ctx.cwd, {
              signal: loader.signal,
              model: reviewModel(ctx),
              thinkingLevel: pi.getThinkingLevel(),
            }),
          )
          .then(done)
          .catch((error) =>
            done({
              output: "",
              sessionId: "",
              aborted: false,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
        return loader;
      });

      if (result === null || result.aborted) {
        ctx.ui.notify("Review cancelled.", "info");
        return;
      }
      if (isReviewFailure(result)) {
        ctx.ui.notify(`Review failed: ${result.error || "no output"}`, "error");
        return;
      }

      const action = await presentReview(ctx, result.output);
      if (action === "send") {
        pi.sendUserMessage(buildAdvisoryMessage(result.output, result.sessionId, result.model));
        ctx.ui.notify("Review findings sent to the agent.", "info");
      } else if (action === "save") {
        const file = path.join(os.tmpdir(), `pi-code-review-${Date.now()}.md`);
        fs.writeFileSync(
          file,
          `# Code Review\n\n${result.output}\n\nReview session ID: ${result.sessionId}\n`,
          "utf8",
        );
        ctx.ui.notify(`Review saved to ${file}`, "info");
      } else {
        ctx.ui.notify("Review ignored.", "info");
      }
    },
  });

  // -------- background reviews --------
  // Interactive reviews run in the background. The tool records each one as
  // active in this session's state; the result message, delivered when the
  // review finishes, clears it. PR Watch reads that state.
  let currentCtx: ExtensionContext | undefined;
  let currentSessionId: string | undefined;

  function saveState(active: ActiveReview[]): void {
    pi.appendEntry<ReviewState>(STATE_TYPE, { active });
  }

  function updateStatus(): void {
    if (!currentCtx || !currentSessionId) return;
    const running = jobsFor(currentSessionId).some((job) => !job.result);
    currentCtx.ui.setStatus(STATUS_KEY, running ? currentCtx.ui.theme.fg("warning", "reviewing") : undefined);
  }

  /** Reviews the session was waiting for that ended with an earlier Pi. */
  function endedReviews(session: ExtensionContext["sessionManager"]): ActiveReview[] {
    const branch = session.getBranch();
    const running = new Set(jobsFor(session.getSessionId()).map((job) => job.runId));
    return activeCodeReviews(branch).filter(({ runId }) => !running.has(runId) && !hasDeliveredResult(branch, runId));
  }

  // The message about a restart names the reviews it ended (docs/agents/restart.md).
  addRestartLines(pi, (_restart, session) => buildEndedByRestartLines(endedReviews(session)));

  // The run that starts carries that message, so they are no longer active.
  pi.on("agent_start", async (_event, ctx) => {
    const ended = new Set(endedReviews(ctx.sessionManager).map((review) => review.runId));
    if (ended.size === 0) return;
    saveState(activeCodeReviews(ctx.sessionManager.getBranch()).filter((review) => !ended.has(review.runId)));
  });

  /** The result reached the transcript, so the review is no longer active. */
  function settle(runId: string): void {
    reviewJobs().jobs.delete(runId);
    if (!currentCtx) return;
    const active = activeCodeReviews(currentCtx.sessionManager.getBranch());
    if (active.some((review) => review.runId === runId)) {
      saveState(active.filter((review) => review.runId !== runId));
    }
  }

  function deliver(job: ReviewJob, triggerTurn = true): void {
    const result = job.result;
    if (!currentCtx || job.ownerSessionId !== currentSessionId || !result || job.sentAt) return;
    if (hasDeliveredResult(currentCtx.sessionManager.getBranch(), job.runId)) {
      settle(job.runId);
      return;
    }
    job.sentAt = Date.now();
    job.queuedInRun = !currentCtx.isIdle();
    const failed = isReviewFailure(result);
    const content = failed
      ? buildFailureMessage(
          result.error || (result.aborted ? "the review was cancelled" : "no output"),
          job.reviewSessionId,
          job.model,
          job.taskContext,
        )
      : buildResultMessage(result.output, job.reviewSessionId, result.model ?? job.model, job.taskContext);
    pi.sendMessage(
      {
        customType: RESULT_TYPE,
        content,
        display: true,
        details: {
          runId: job.runId,
          reviewSessionId: job.reviewSessionId,
          reviewModel: result.model ?? job.model,
          failed,
          ...(!failed && { findings: result.output }),
        },
      },
      // Wait for any running work to finish; start a turn when idle.
      triggerTurn ? { triggerTurn: true, deliverAs: "followUp" } : { triggerTurn: false },
    );
  }

  /**
   * Make this branch record exactly the reviews still active in this process.
   * That drops reviews that stopped without delivering, such as after Pi quit,
   * and restores running reviews a /tree target branch predates. Reviews that a
   * restart ended stay until the agent has heard about them.
   * Then send finished results that have not reached the transcript and that
   * `retry` selects.
   */
  function reconcile(triggerTurn: boolean, retry: (job: ReviewJob) => boolean): void {
    if (!currentCtx || !currentSessionId) return;
    const branch = currentCtx.sessionManager.getBranch();
    const jobs = jobsFor(currentSessionId);
    const desired = [
      ...(restartOf(currentCtx.sessionManager) ? endedReviews(currentCtx.sessionManager) : []),
      ...jobs.filter((job) => !hasDeliveredResult(branch, job.runId)).map(toActiveReview),
    ];
    const recorded = activeCodeReviews(branch).map((review) => review.runId).sort().join("\n");
    if (desired.map((review) => review.runId).sort().join("\n") !== recorded) saveState(desired);

    const resend = jobs.filter((job) => job.result && (!job.sentAt || retry(job)));
    for (const job of resend) job.sentAt = undefined;
    const batches = new Map(resend.map((job) => [job.batchId, job]));
    for (const job of batches.values()) deliverBatch(job, triggerTurn);
    updateStatus();
  }

  /**
   * Send a batch's results once none of its reviews is still running, so the
   * reviews one response started arrive together. Only the last message starts
   * a turn; the others join it.
   */
  function deliverBatch(job: ReviewJob, triggerTurn: boolean): void {
    if (!currentCtx || job.ownerSessionId !== currentSessionId) return;
    const batch = jobsFor(job.ownerSessionId).filter((other) => other.batchId === job.batchId);
    if (batch.some((other) => !other.result)) return;
    const branch = currentCtx.sessionManager.getBranch();
    const sendable = batch.filter((other) => !other.sentAt && !hasDeliveredResult(branch, other.runId));
    for (const other of batch) if (!other.sentAt && hasDeliveredResult(branch, other.runId)) settle(other.runId);
    sendable.forEach((other, index) => deliver(other, triggerTurn && index === sendable.length - 1));
  }

  function onFinished(job: ReviewJob): void {
    updateStatus();
    deliverBatch(job, true);
  }

  pi.on("session_start", async (_event, ctx) => {
    currentCtx = ctx;
    currentSessionId = ctx.sessionManager.getSessionId();
    reviewJobs().onFinished = onFinished;
    // Results that finished, or were sent but never arrived, while another
    // session or extension instance was bound.
    reconcile(true, () => true);
  });

  // The new branch can record reviews as active that no longer run.
  pi.on("session_tree", async () => {
    reconcile(false, () => currentCtx?.isIdle() === true);
  });

  // Escape, dequeue, and tree navigation clear Pi's queue, dropping a result
  // queued during the run. Resend it; after an abort, add it without a turn.
  pi.on("agent_settled", async (event) => {
    reconcile(!event.aborted, (job) => job.queuedInRun === true);
  });

  pi.on("session_shutdown", async (event) => {
    const registry = reviewJobs();
    if (registry.onFinished === onFinished) registry.onFinished = undefined;
    // Reload and session switches keep reviews running for the next instance.
    if (event.reason === "quit") {
      for (const job of registry.jobs.values()) job.controller.abort();
    }
    currentCtx = undefined;
    currentSessionId = undefined;
  });

  pi.on("message_end", async (event) => {
    const message = event.message as { role: string; customType?: string; details?: { runId?: unknown } };
    if (message.role !== "custom" || message.customType !== RESULT_TYPE) return;
    if (typeof message.details?.runId !== "string") return;
    settle(message.details.runId);
    updateStatus();
  });

  registerMessageRenderer(pi, RESULT_TYPE, (message, { expanded, outputPad }, theme) => {
    const box = new Box(outputPad, 0);
    const details = message.details as { failed?: boolean; reviewModel?: string } | undefined;
    const label = details?.failed ? "code-review-failed" : "code-review-result";
    const model = details?.reviewModel ? theme.fg("dim", ` · ${modelName(details.reviewModel)}`) : "";
    box.addChild(new Text(theme.fg("customMessageLabel", `${expanded ? "▾" : "▸"} ${label}`) + model, 0, 0));
    if (expanded) {
      const text = typeof message.content === "string"
        ? message.content
        : message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
      box.addChild(new Markdown(text, 0, 0, getMarkdownTheme(), {
        color: (text) => theme.fg("customMessageText", text),
      }));
    }
    return box;
  });

  /**
   * Start a review. Interactive sessions get a started message now and the
   * findings later; other modes wait for the findings, because a print run
   * exits when its turn ends.
   */
  async function review(
    ctx: ExtensionContext,
    prompt: string,
    options: {
      model: ReturnType<typeof reviewModel>;
      taskContext?: string;
      sessionId?: string;
      signal?: AbortSignal;
      toolCallId?: string;
    },
  ) {
    const thinkingLevel = pi.getThinkingLevel();
    if (ctx.mode !== "tui") {
      const result = await runner.runReview(prompt, ctx.cwd, {
        signal: options.signal,
        model: options.model,
        thinkingLevel,
        sessionId: options.sessionId,
      });
      if (isReviewFailure(result)) {
        throw new Error(`Review failed: ${result.error || "no output"}`);
      }
      return {
        content: [{ type: "text" as const, text: buildAdvisoryMessage(result.output, result.sessionId, result.model) }],
        details: {
          findings: result.output,
          reviewSessionId: result.sessionId,
          reviewSessionFile: result.sessionFile,
          reviewModel: result.model,
        },
      };
    }

    // The review outlives the tool call, so the turn's abort signal does not stop it.
    const controller = new AbortController();
    const started = await runner.startReview(prompt, ctx.cwd, {
      signal: controller.signal,
      model: options.model,
      thinkingLevel,
      sessionId: options.sessionId,
    });
    const taskContext = options.taskContext?.trim() || undefined;
    const runId = randomUUID();
    const job: ReviewJob = {
      runId,
      reviewSessionId: started.sessionId,
      ...(started.model && { model: started.model }),
      ...(taskContext && { taskContext }),
      startedAt: Date.now(),
      ownerSessionId: ctx.sessionManager.getSessionId(),
      batchId: responseEntryId(ctx, options.toolCallId) ?? runId,
      controller,
    };
    saveState([...activeCodeReviews(ctx.sessionManager.getBranch()), toActiveReview(job)]);
    trackReviewJob(job, started.done);
    updateStatus();
    return {
      content: [{ type: "text" as const, text: buildStartedMessage(started.sessionId, started.model, taskContext) }],
      details: {
        background: true,
        reviewSessionId: started.sessionId,
        reviewSessionFile: started.sessionFile,
        reviewModel: started.model,
      },
    };
  }

  // -------- run_code_review tool --------
  pi.registerTool({
    name: "run_code_review",
    label: "Run Code Review",
    description: [
      "Run a code-review subagent against the current changes.",
      "The subagent uses the code-review skill and provides a review of the code changes.",
      "In interactive sessions the review runs in the background: the tool returns its review session ID at once, and the findings arrive later in a code-review-result message.",
      "Use this after completing non-trivial code changes to self-review before finishing.",
      "It reviews with the configured review model unless `model` names another eligible model.",
    ].join(" "),
    promptSnippet: "Start a code review of the current changes; findings arrive later",
    promptGuidelines: [
      "Use run_code_review after completing non-trivial code changes, and act on its findings before your final response, unless the change is documentation-only, trivial, or the user asked you not to.",
      "run_code_review and continue_code_review return before the review finishes; the findings arrive in a later code-review-result message. Do not wait, sleep, or poll for them; continue other work or end your turn.",
      "Treat run_code_review findings as advisory: verify each against the code and address only valid, in-scope issues.",
      "Omit run_code_review's model to use the configured review model; set it only when the user explicitly asks for a reviewer model.",
      "For reviews from several models, call run_code_review once per model.",
      "Pass run_code_review's worktree whenever your changes are in a worktree other than the session's checkout, as after `repos work` or `repos stack`.",
    ],
    parameters: Type.Object({
      worktree: Type.Optional(Type.String({ description: WORKTREE_DESCRIPTION })),
      taskContext: Type.Optional(Type.String({ description: TASK_CONTEXT_DESCRIPTION })),
      model: Type.Optional(Type.String({ description: modelDescription() })),
    }),
    prepareArguments: prepareTaskContextArguments,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const model = reviewModel(ctx, params.model);
      const reviewer = model ? ` with ${model.id}` : "";
      onUpdate?.({ content: [{ type: "text", text: `Reviewing current changes${reviewer}…` }], details: {} });
      return review(ctx, buildReviewPrompt(params.taskContext, params.worktree), {
        model,
        taskContext: params.taskContext,
        signal,
        toolCallId,
      });
    },
  });

  // -------- continue_code_review tool --------
  pi.registerTool({
    name: "continue_code_review",
    label: "Continue Code Review",
    description: [
      "Continue a prior code-review subagent session to re-review current changes.",
      "Use the full review session ID returned by run_code_review.",
      "The reviewer retains its prior research, tool calls, and findings, and keeps the model it started with.",
      "In interactive sessions the re-review runs in the background and its findings arrive later in a code-review-result message.",
    ].join(" "),
    promptSnippet: "Continue a prior code review by its full review session ID",
    promptGuidelines: [
      "Use continue_code_review only when re-reviewing changes made in response to a prior code review's findings.",
      "Pass the exact full review session ID returned by run_code_review; never guess or select the latest review.",
      "Treat continued review findings as advisory: verify each against the code and address only valid, in-scope issues.",
    ],
    parameters: Type.Object({
      reviewSessionId: Type.String({
        description: "Exact full review session ID returned by run_code_review",
      }),
    }),
    prepareArguments: prepareContinueArguments,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      if (findRunningJob(params.reviewSessionId.trim())) {
        throw new Error(
          `Review ${params.reviewSessionId} is still running; its findings will arrive in a code-review-result message.`,
        );
      }
      onUpdate?.({ content: [{ type: "text", text: "Continuing code review…" }], details: {} });
      const stored = await reviewSessionModel(params.reviewSessionId, ctx.cwd);
      return review(ctx, buildContinuedReviewPrompt(), {
        model: stored ? findModel(ctx.modelRegistry, stored.provider, stored.modelId) : ctx.model,
        sessionId: params.reviewSessionId,
        signal,
        toolCallId,
      });
    },
  });
}
