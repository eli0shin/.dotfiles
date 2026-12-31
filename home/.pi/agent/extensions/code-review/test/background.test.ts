import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { registerCodeReview } from "../index.ts";
import type { RunReviewOptions, StartedReview } from "../code-review-runner.ts";
import { reviewJobs } from "../review-jobs.ts";
import { activeCodeReviews, RESULT_TYPE } from "../state.ts";
import type { ReviewResult } from "../types.ts";

// No roles.json: reviews use the caller's model.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-code-review-agent-"));

afterEach(() => {
  reviewJobs().jobs.clear();
  reviewJobs().onFinished = undefined;
});

type Sent = { message: { customType: string; content: string; details?: any }; options: unknown };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function createHarness({ mode = "tui" }: { mode?: string } = {}) {
  const handlers = new Map<string, (event: any, ctx: any) => Promise<void>>();
  const tools = new Map<string, any>();
  // Each session has its own transcript.
  const branches = new Map<string, any[]>();
  const branchOf = () => {
    if (!branches.has(sessionId)) branches.set(sessionId, []);
    return branches.get(sessionId)!;
  };
  const sent: Sent[] = [];
  const statuses = new Map<string, string | undefined>();
  const reviews: Array<{ prompt: string; options: RunReviewOptions; result: ReturnType<typeof deferred<ReviewResult>> }> = [];
  let sessionId = "owner-session";
  let idle = true;

  const pi = {
    on: (event: string, handler: any) => handlers.set(event, handler),
    events: { on() {} },
    registerCommand() {},
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerMessageRenderer() {},
    getThinkingLevel: () => "off",
    appendEntry: (customType: string, data: unknown) =>
      branchOf().push({ type: "custom", id: `entry-${branchOf().length}`, customType, data: structuredClone(data) }),
    sendMessage: (message: Sent["message"], options: unknown) => sent.push({ message, options }),
  };
  const ctx = () => ({
    mode,
    cwd: "/repo",
    isIdle: () => idle,
    model: undefined,
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
    sessionManager: { getSessionId: () => sessionId, getBranch: branchOf },
    ui: {
      setStatus: (key: string, value: string | undefined) => statuses.set(key, value),
      theme: { fg: (color: string, text: string) => `<${color}>${text}` },
    },
  });

  let count = 0;
  registerCodeReview(pi as any, {
    async startReview(prompt, _cwd, options = {}): Promise<StartedReview> {
      const result = deferred<ReviewResult>();
      reviews.push({ prompt, options, result });
      const id = options.sessionId ?? `review-${++count}`;
      return { sessionId: id, sessionFile: `/reviews/${id}.jsonl`, model: "openai/gpt-test", done: result.promise };
    },
    async runReview() {
      return { output: "Sync findings", sessionId: "review-sync", model: "openai/gpt-test", aborted: false };
    },
  });

  return {
    get branch() {
      return branchOf();
    },
    sent,
    statuses,
    reviews,
    tools,
    setSessionId: (id: string) => { sessionId = id; },
    setIdle: (value: boolean) => { idle = value; },
    emit: (event: string, payload: unknown = {}) => handlers.get(event)?.(payload, ctx()),
    callTool: (name: string, params: unknown, toolCallId = "call-1") => tools.get(name).execute(toolCallId, params, undefined, undefined, ctx()),
    /** Pi appends the delivered message and emits message_end, as the agent loop does. */
    deliver(sentMessage: Sent) {
      const message = { role: "custom", ...sentMessage.message };
      branchOf().push({ type: "custom_message", id: `entry-${branchOf().length}`, ...sentMessage.message });
      return handlers.get("message_end")?.({ type: "message_end", message }, ctx());
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("run_code_review returns at once and records the review as active until its result arrives", async () => {
  const harness = createHarness();
  await harness.emit("session_start", { reason: "startup" });

  const started = await harness.callTool("run_code_review", { taskContext: "FCC-1 PR #12", worktree: "fcc-1-branch" });
  assert.match(harness.reviews[0]!.prompt, /worktree for branch `fcc-1-branch`/);
  const text = started.content[0].text;
  assert.match(text, /running in the background/);
  assert.match(text, /Review session ID: review-1/);
  assert.match(text, /Task context: FCC-1 PR #12/);
  assert.match(text, /Do not wait, sleep, or poll/);
  assert.equal(started.details.background, true);
  assert.deepEqual(
    activeCodeReviews(harness.branch).map(({ reviewSessionId, taskContext }) => ({ reviewSessionId, taskContext })),
    [{ reviewSessionId: "review-1", taskContext: "FCC-1 PR #12" }],
  );
  assert.equal(harness.statuses.get("code-review"), "<warning>reviewing");
  // The turn's abort signal does not stop a background review.
  assert.ok(harness.reviews[0]!.options.signal);
  assert.equal(harness.reviews[0]!.options.signal!.aborted, false);

  harness.reviews[0]!.result.resolve({ output: "Blocker: a.ts:1", sessionId: "review-1", model: "openai/gpt-test", aborted: false });
  await tick();

  assert.equal(harness.statuses.get("code-review"), undefined);
  assert.equal(harness.sent.length, 1);
  const [delivery] = harness.sent;
  assert.equal(delivery!.message.customType, RESULT_TYPE);
  assert.deepEqual(delivery!.options, { triggerTurn: true, deliverAs: "followUp" });
  assert.match(delivery!.message.content, /background code review you started has finished/);
  assert.match(delivery!.message.content, /Task context: FCC-1 PR #12/);
  assert.match(delivery!.message.content, /Blocker: a\.ts:1/);
  assert.match(delivery!.message.content, /Review session ID: review-1/);
  // Still active until the message reaches the transcript.
  assert.equal(activeCodeReviews(harness.branch).length, 1);

  await harness.deliver(delivery!);
  assert.deepEqual(activeCodeReviews(harness.branch), []);
  assert.equal(reviewJobs().jobs.size, 0);
});

test("a failed background review delivers the failure and clears the active state", async () => {
  const harness = createHarness();
  await harness.emit("session_start", { reason: "startup" });
  await harness.callTool("run_code_review", {});

  harness.reviews[0]!.result.resolve({ output: "", sessionId: "review-1", aborted: false, error: "rate limited" });
  await tick();

  const [delivery] = harness.sent;
  assert.match(delivery!.message.content, /failed: rate limited/);
  assert.equal(delivery!.message.details.failed, true);
  await harness.deliver(delivery!);
  assert.deepEqual(activeCodeReviews(harness.branch), []);
});

test("parallel reviews stay active independently", async () => {
  const harness = createHarness();
  await harness.emit("session_start", { reason: "startup" });
  await Promise.all([
    harness.callTool("run_code_review", { taskContext: "PR 1" }),
    harness.callTool("run_code_review", { taskContext: "PR 2" }),
  ]);
  assert.equal(activeCodeReviews(harness.branch).length, 2);

  harness.reviews[1]!.result.resolve({ output: "ok", sessionId: "review-2", aborted: false });
  await tick();
  await harness.deliver(harness.sent[0]!);
  assert.deepEqual(activeCodeReviews(harness.branch).map((review) => review.taskContext), ["PR 1"]);
  assert.equal(harness.statuses.get("code-review"), "<warning>reviewing");
});

test("a result Pi drops from its queue is resent when the run settles", async () => {
  const harness = createHarness();
  await harness.emit("session_start", { reason: "startup" });
  await harness.callTool("run_code_review", {});

  // The review finishes mid-run; the queued result is lost to Escape.
  harness.setIdle(false);
  harness.reviews[0]!.result.resolve({ output: "findings", sessionId: "review-1", aborted: false });
  await tick();
  assert.deepEqual(harness.sent[0]!.options, { triggerTurn: true, deliverAs: "followUp" });
  harness.setIdle(true);
  await harness.emit("agent_settled", { aborted: true });

  // After an abort the result is added without starting a turn.
  assert.equal(harness.sent.length, 2);
  assert.deepEqual(harness.sent[1]!.options, { triggerTurn: false });
  await harness.deliver(harness.sent[1]!);
  assert.deepEqual(activeCodeReviews(harness.branch), []);

  // Once delivered, a later settlement sends nothing.
  await harness.emit("agent_settled", { aborted: false });
  assert.equal(harness.sent.length, 2);
});

test("a result Pi dropped from a run that settles normally starts a turn", async () => {
  const harness = createHarness();
  await harness.emit("session_start", { reason: "startup" });
  await harness.callTool("run_code_review", {});
  harness.setIdle(false);
  harness.reviews[0]!.result.resolve({ output: "findings", sessionId: "review-1", aborted: false });
  await tick();
  harness.setIdle(true);
  await harness.emit("agent_settled", { aborted: false });
  assert.deepEqual(harness.sent[1]!.options, { triggerTurn: true, deliverAs: "followUp" });
});

test("a result sent while idle is not resent by the settlement that defers it", async () => {
  const harness = createHarness();
  await harness.emit("session_start", { reason: "startup" });
  await harness.callTool("run_code_review", {});
  // Pi is idle during agent_settled and runs the triggered turn afterwards.
  harness.reviews[0]!.result.resolve({ output: "findings", sessionId: "review-1", aborted: false });
  await tick();
  await harness.emit("agent_settled", { aborted: false });
  assert.equal(harness.sent.length, 1);
});

test("tree navigation clears reviews that no longer run", async () => {
  const harness = createHarness();
  await harness.emit("session_start", { reason: "startup" });
  harness.branch.push({
    type: "custom",
    id: "old-branch-state",
    customType: "code-review-state",
    data: { active: [{ runId: "finished-run", reviewSessionId: "review-old", startedAt: 1 }] },
  });
  await harness.emit("session_tree", {});
  assert.deepEqual(activeCodeReviews(harness.branch), []);
});

test("tree navigation restores a running review the target branch predates", async () => {
  const harness = createHarness();
  await harness.emit("session_start", { reason: "startup" });
  await harness.callTool("run_code_review", { taskContext: "PR 7" });
  // /tree to an entry before the review started.
  harness.branch.length = 0;
  await harness.emit("session_tree", {});
  assert.deepEqual(
    activeCodeReviews(harness.branch).map(({ reviewSessionId, taskContext }) => ({ reviewSessionId, taskContext })),
    [{ reviewSessionId: "review-1", taskContext: "PR 7" }],
  );
});

test("continue_code_review rejects a review that is still running", async () => {
  const harness = createHarness();
  await harness.emit("session_start", { reason: "startup" });
  await harness.callTool("run_code_review", {});
  await assert.rejects(
    harness.callTool("continue_code_review", { reviewSessionId: "review-1" }),
    /review-1 is still running/,
  );
});

test("session start clears reviews that no longer run in this process", async () => {
  const harness = createHarness();
  harness.branch.push({
    type: "custom",
    id: "stale",
    customType: "code-review-state",
    data: { active: [{ runId: "dead-run", reviewSessionId: "review-old", startedAt: 1 }] },
  });
  await harness.emit("session_start", { reason: "resume" });
  assert.deepEqual(activeCodeReviews(harness.branch), []);
  assert.equal(harness.statuses.get("code-review"), undefined);
});

test("a review that finishes during a reload or another session is delivered when its session starts", async () => {
  const harness = createHarness();
  await harness.emit("session_start", { reason: "startup" });
  await harness.callTool("run_code_review", {});

  // /new: the review keeps running and must not reach the other session.
  await harness.emit("session_shutdown", { reason: "new" });
  harness.setSessionId("other-session");
  await harness.emit("session_start", { reason: "new" });
  harness.reviews[0]!.result.resolve({ output: "late findings", sessionId: "review-1", aborted: false });
  await tick();
  assert.equal(harness.sent.length, 0);

  await harness.emit("session_shutdown", { reason: "resume" });
  harness.setSessionId("owner-session");
  await harness.emit("session_start", { reason: "resume" });
  assert.equal(harness.sent.length, 1);
  assert.match(harness.sent[0]!.message.content, /late findings/);
  assert.equal(activeCodeReviews(harness.branch).length, 1);
});

test("quitting Pi aborts running reviews", async () => {
  const harness = createHarness();
  await harness.emit("session_start", { reason: "startup" });
  await harness.callTool("run_code_review", {});
  await harness.emit("session_shutdown", { reason: "quit" });
  assert.equal(harness.reviews[0]!.options.signal!.aborted, true);
});

test("non-interactive modes wait for the findings", async () => {
  const harness = createHarness({ mode: "print" });
  await harness.emit("session_start", { reason: "startup" });
  const result = await harness.callTool("run_code_review", {});
  assert.match(result.content[0].text, /Sync findings/);
  assert.equal(harness.reviews.length, 0);
  assert.deepEqual(activeCodeReviews(harness.branch), []);
});

test("continue_code_review takes no task context and drops one a caller still passes", () => {
  const tool = createHarness().tools.get("continue_code_review");
  assert.deepEqual(Object.keys(tool.parameters.properties), ["reviewSessionId"]);
  assert.deepEqual(
    tool.prepareArguments({ reviewSessionId: "review-1", taskContext: "Addressed all findings", focus: "a.ts" }),
    { reviewSessionId: "review-1" },
  );
});

test("reviews started in one response arrive together, with one turn", async () => {
  const harness = createHarness();
  await harness.emit("session_start", { reason: "startup" });
  harness.branch.push({
    type: "message",
    id: "response-1",
    message: { role: "assistant", content: [{ type: "toolCall", id: "call-a" }, { type: "toolCall", id: "call-b" }] },
  });
  await harness.callTool("run_code_review", { taskContext: "PR 1" }, "call-a");
  await harness.callTool("run_code_review", { taskContext: "PR 2" }, "call-b");
  // A review from a later response is its own batch.
  harness.branch.push({ type: "message", id: "response-2", message: { role: "assistant", content: [{ type: "toolCall", id: "call-c" }] } });
  await harness.callTool("run_code_review", { taskContext: "PR 3" }, "call-c");

  harness.reviews[0]!.result.resolve({ output: "PR 1 findings", sessionId: "review-1", aborted: false });
  await tick();
  assert.equal(harness.sent.length, 0);

  harness.reviews[2]!.result.resolve({ output: "PR 3 findings", sessionId: "review-3", aborted: false });
  await tick();
  assert.equal(harness.sent.length, 1);
  assert.match(harness.sent[0]!.message.content, /PR 3 findings/);

  harness.reviews[1]!.result.resolve({ output: "", sessionId: "review-2", aborted: false, error: "rate limited" });
  await tick();
  assert.equal(harness.sent.length, 3);
  assert.match(harness.sent[1]!.message.content, /PR 1 findings/);
  assert.match(harness.sent[2]!.message.content, /failed: rate limited/);
  assert.deepEqual(harness.sent[1]!.options, { triggerTurn: false });
  assert.deepEqual(harness.sent[2]!.options, { triggerTurn: true, deliverAs: "followUp" });

  for (const sent of harness.sent) await harness.deliver(sent);
  assert.deepEqual(activeCodeReviews(harness.branch), []);
});

test("a batch dropped from Pi's queue is resent together when the run settles", async () => {
  const harness = createHarness();
  await harness.emit("session_start", { reason: "startup" });
  harness.branch.push({
    type: "message",
    id: "response-1",
    message: { role: "assistant", content: [{ type: "toolCall", id: "call-a" }, { type: "toolCall", id: "call-b" }] },
  });
  await harness.callTool("run_code_review", {}, "call-a");
  await harness.callTool("run_code_review", {}, "call-b");
  harness.setIdle(false);
  harness.reviews[0]!.result.resolve({ output: "one", sessionId: "review-1", aborted: false });
  harness.reviews[1]!.result.resolve({ output: "two", sessionId: "review-2", aborted: false });
  await tick();
  assert.equal(harness.sent.length, 2);

  harness.setIdle(true);
  await harness.emit("agent_settled", { aborted: false });
  assert.equal(harness.sent.length, 4);
  assert.deepEqual(harness.sent.slice(2).map((sent) => sent.options), [
    { triggerTurn: false },
    { triggerTurn: true, deliverAs: "followUp" },
  ]);
});
