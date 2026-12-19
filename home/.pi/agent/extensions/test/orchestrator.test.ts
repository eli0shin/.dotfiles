import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import orchestratorExtension, { ORCHESTRATOR_SUMMARY_PROMPT } from "../orchestrator.ts";
import { askQuestion, sessionStore, writeQuestion } from "../questions/store.ts";

test("orchestrator system instructions follow the current environment, not conversation history", async () => {
  const home = await mkdtemp(join(tmpdir(), "orchestrator-prompt-"));
  const names = ["HOME", "PI_ORCHESTRATION_SESSION_ID", "PI_PARENT_ORCHESTRATION_SESSION_ID"];
  const saved = names.map((name) => process.env[name]);
  const skillPath = join(home, ".agents/skills/orchestrator/SKILL.md");
  const skill = await readFile(resolve(import.meta.dirname, "../../../../.agents/skills/orchestrator/SKILL.md"), "utf8");
  type BeforeStartEvent = { systemPromptOptions: { sections: Record<string, string> } };
  const handlers = new Map<string, (event: BeforeStartEvent) => Promise<unknown>>();
  try {
    process.env.HOME = home;
    delete process.env.PI_ORCHESTRATION_SESSION_ID;
    process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = "parent-id";
    orchestratorExtension({
      on(name: string, handler: (event: BeforeStartEvent) => Promise<unknown>) {
        handlers.set(name, handler);
      },
    } as unknown as ExtensionAPI);
    const beforeStart = handlers.get("before_agent_start");
    assert.ok(beforeStart);
    // Pi builds each run's sections from the base options, so every run starts without the role.
    const runSections = async () => {
      const event: BeforeStartEvent = { systemPromptOptions: { sections: { earlier: "Earlier extension section" } } };
      assert.equal(await beforeStart(event), undefined);
      return event.systemPromptOptions.sections;
    };

    // A worker does not even need access to the orchestrator skill.
    assert.deepEqual(await runSections(), { earlier: "Earlier extension section" });
    delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    assert.deepEqual(await runSections(), { earlier: "Earlier extension section" });
    process.env.PI_ORCHESTRATION_SESSION_ID = "  ";
    assert.deepEqual(await runSections(), { earlier: "Earlier extension section" });

    await mkdir(dirname(skillPath), { recursive: true });
    await writeFile(skillPath, skill);
    // Simulate PR Watch restoring the variable after extension registration.
    process.env.PI_ORCHESTRATION_SESSION_ID = "restored-id";
    const first = await runSections();
    assert.equal(first.earlier, "Earlier extension section");
    const role = first.orchestrator;
    assert.ok(role);
    assert.ok(role.startsWith("# Orchestrator\n"));
    assert.ok(role.includes("Never implement ticket changes yourself."));
    assert.ok(role.endsWith(skill.trim().split("\n").at(-1)!));
    assert.ok(!role.includes("disable-model-invocation:"));

    // Each new run gets the full role without needing any retained messages.
    assert.deepEqual(await runSections(), first);
    assert.equal(role.split("# Orchestrator\n").length, 2);

    // The canonical file remains the only source of role instructions.
    await writeFile(skillPath, "---\r\nname: orchestrator\r\n---\r\nUpdated role\r\n");
    assert.deepEqual(await runSections(), { earlier: "Earlier extension section", orchestrator: "Updated role" });
    delete process.env.PI_ORCHESTRATION_SESSION_ID;
    assert.deepEqual(await runSections(), { earlier: "Earlier extension section" });
  } finally {
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
    await rm(home, { recursive: true, force: true });
  }
});

function compactionHarness(reply: () => Promise<unknown>) {
  const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
  orchestratorExtension({
    on(name: string, handler: (event: unknown, ctx?: unknown) => unknown) {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI);
  const requests: Array<{ context: any; options: any }> = [];
  const notices: string[] = [];
  const ctx = {
    hasUI: true,
    model: { provider: "claude-bridge", id: "claude-opus-5-5" },
    ui: { notify: (message: string) => notices.push(message) },
    sessionManager: { getSessionFile: () => "/sessions/orchestrator.jsonl", getSessionId: () => "orchestrator-session" },
    modelRegistry: {
      streamSimple: (_model: unknown, context: unknown, options: unknown) => {
        requests.push({ context, options });
        return { result: reply };
      },
    },
  };
  const signal = new AbortController().signal;
  const event = (overrides: Record<string, unknown> = {}) => ({
    type: "session_before_compact",
    reason: "manual",
    signal,
    customInstructions: undefined,
    preparation: {
      firstKeptEntryId: "kept-1",
      tokensBefore: 512_000,
      previousSummary: undefined,
      turnPrefixMessages: [],
      messagesToSummarize: [
        { role: "user", content: [{ type: "text", text: "Ground truth: no fan has two accounts." }], timestamp: Date.parse("2026-11-19T16:00:00Z") },
        { role: "custom", customType: "pr-watch-harness", content: "<worker-message>\nDecision for you\n</worker-message>", display: true, timestamp: Date.parse("2026-11-19T17:00:00Z") },
        { role: "custom", customType: "pr-watch-harness", content: "<user-answer>\nThe user answered a question you asked.\n\nQuestion: Flag it?\n\nAnswer:\nYes, flag it.\n</user-answer>", display: true, timestamp: Date.parse("2026-11-19T17:30:00Z") },
        { role: "user", content: [{ type: "text", text: "<pr-watch-harness-notification>\nCI finished\n</pr-watch-harness-notification>" }], timestamp: Date.parse("2026-11-19T18:00:00Z") },
        { role: "custom", customType: "chief-mail", content: "<chief-of-staff-message>\nNot a user message: the user's Chief of Staff wrote this to you.\n\nThe user's words, quoted by the Chief as decided:\n> ship it after the spike\n— source: Workbench, Nov 19\n\nPlease hold the release.\n</chief-of-staff-message>", display: true, timestamp: Date.parse("2026-11-19T18:30:00Z") },
        { role: "user", content: [{ type: "text", text: "Call it a scratchpad, not a spec." }], timestamp: Date.parse("2026-11-20T09:00:00Z") },
      ],
      ...overrides,
    },
  });
  return { compact: (e: unknown) => handlers.get("session_before_compact")!(e, ctx), requests, notices, event };
}

test("orchestrator compaction writes its own checkpoint, ending with the transcript path", async () => {
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  const usage = { input: 1, output: 2 };
  const harness = compactionHarness(async () => ({ stopReason: "stop", content: [{ type: "text", text: "## Effort\nRelinking." }], usage }));
  try {
    delete process.env.PI_ORCHESTRATION_SESSION_ID;
    assert.equal(await harness.compact(harness.event()), undefined);
    assert.equal(harness.requests.length, 0);

    process.env.PI_ORCHESTRATION_SESSION_ID = "orchestration-id";
    const result = await harness.compact(harness.event({
      previousSummary: "## Effort\nEarlier checkpoint.",
      turnPrefixMessages: [{ role: "user", content: [{ type: "text", text: "Mid-turn request." }], timestamp: Date.parse("2026-11-20T10:00:00Z") }],
    })) as any;
    assert.deepEqual(result.compaction, {
      summary: "## Effort\nRelinking.\n\n## Transcript\nThe full conversation stays in `/sessions/orchestrator.jsonl`. Search it for the user's exact words before acting on a decision this checkpoint does not quote.",
      firstKeptEntryId: "kept-1",
      tokensBefore: 512_000,
      usage,
      details: { orchestrator: true },
    });

    const { context, options } = harness.requests[0]!;
    assert.equal(options.cacheRetention, "none");
    const request: string = context.messages[0].content[0].text;
    // User messages carry their day, and the split turn's prefix joins the one summary.
    assert.match(request, /<date>2026-11-19<\/date>[\s\S]*no fan has two accounts[\s\S]*Decision for you[\s\S]*<date>2026-11-20<\/date>[\s\S]*scratchpad[\s\S]*Mid-turn request\./);
    assert.equal(request.match(/<date>2026-11-20<\/date>/g)?.length, 1);
    // Harness input that Pi converts to the user role is never labeled as the user.
    assert.match(request, /\[Harness\]: <worker-message>/);
    assert.doesNotMatch(request, /\[User\]: <worker-message>/);
    assert.match(request, /\[Harness\]: <pr-watch-harness-notification>/);
    // Mail from the Chief of Staff is an agent's request; its quotes keep their attribution.
    assert.match(request, /\[Harness\]: <chief-of-staff-message>[\s\S]*ship it after the spike/);
    assert.match(request, /<chief-of-staff-message> blocks are mail from the user's Chief of Staff[^\n]*stays attributed to its sender and source/);
    // A user answer arrives through the harness, but its Answer is the user's decision.
    assert.match(request, /\[Harness\]: <user-answer>[\s\S]*Yes, flag it\./);
    assert.match(request, /\[Harness\] <user-answer> block[^\n]*its Answer is the user's decision/);
    assert.match(request, /\[User\]: Call it a scratchpad, not a spec\./);
    assert.match(request, /<previous-summary>\n## Effort\nEarlier checkpoint\.\n<\/previous-summary>[\s\S]*carry forward every decision/);
    assert.ok(request.endsWith(ORCHESTRATOR_SUMMARY_PROMPT));

    await harness.compact(harness.event({ previousSummary: undefined }));
    const focused = harness.compact({ ...harness.event(), customInstructions: "  Keep the release order.  " });
    await focused;
    assert.ok(harness.requests[2]!.context.messages[0].content[0].text.endsWith("Additional focus from the user: Keep the release order."));
    assert.doesNotMatch(harness.requests[1]!.context.messages[0].content[0].text, /previous-summary/);
  } finally {
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("orchestrator compaction lists the open ask_user questions, so they can still be withdrawn", async () => {
  const names = ["PI_ORCHESTRATION_SESSION_ID", "PI_PR_WATCH_STATE_DIR"];
  const saved = names.map((name) => process.env[name]);
  const root = await mkdtemp(join(tmpdir(), "orchestrator-questions-"));
  const harness = compactionHarness(async () => ({ stopReason: "stop", content: [{ type: "text", text: "## Effort\nRelinking." }] }));
  const transcript = "\n\n## Transcript\nThe full conversation stays in `/sessions/orchestrator.jsonl`.";
  const summary = async () => ((await harness.compact(harness.event())) as any).compaction.summary as string;
  try {
    process.env.PI_PR_WATCH_STATE_DIR = root;
    process.env.PI_ORCHESTRATION_SESSION_ID = "orchestration/id";
    // Nothing is listed before any question is asked.
    assert.ok((await summary()).startsWith(`## Effort\nRelinking.${transcript}`));

    const directory = join(root, encodeURIComponent("orchestration/id"));
    const answered = await askQuestion(directory, { context: "Why", question: "Flag it?" });
    const open = await askQuestion(directory, { context: "Why", question: "Ship the relink before the migration?" });
    const withdrawn = await askQuestion(directory, { context: "Why", question: "Rename the column?" });
    const later = await askQuestion(directory, { context: "Why", question: "Keep the old endpoint?" });
    await writeQuestion(directory, { ...answered, state: "answered" });
    await writeQuestion(directory, { ...withdrawn, state: "withdrawn", reason: "CI settled it." });
    assert.ok((await summary()).startsWith(
      "## Effort\nRelinking.\n\n## Open questions\n" +
        "Asked with ask_user and still waiting on the user. Withdraw one with withdraw_question once it no longer needs them.\n" +
        `- ${open.id}: Ship the relink before the migration?\n- ${later.id}: Keep the old endpoint?${transcript}`,
    ));
    // The checkpoint itself leaves ask_user questions to that list.
    assert.match(harness.requests[0]!.context.messages[0].content[0].text, /## Waiting on the user\n[^\n]*in chat[^\n]*Leave out ask_user questions/);

    // So are the questions the session asked before it orchestrated, oldest first.
    const own = join(root, encodeURIComponent(sessionStore("orchestrator-session")));
    await mkdir(join(own, "questions"), { recursive: true });
    await writeQuestion(own, { id: "q1", context: "Why", question: "Asked before orchestrating?", asked_ms: 1, state: "open" });
    await writeQuestion(own, { id: "q2", context: "Why", question: "Answered before?", asked_ms: 2, state: "answered" });
    assert.ok((await summary()).includes(
      `## Open questions\nAsked with ask_user and still waiting on the user. Withdraw one with withdraw_question once it no longer needs them.\n` +
        `- q1: Asked before orchestrating?\n- ${open.id}: Ship the relink before the migration?\n- ${later.id}: Keep the old endpoint?${transcript}`,
    ));
    await rm(own, { recursive: true });

    // Another orchestration's questions are not this one's.
    process.env.PI_ORCHESTRATION_SESSION_ID = "other-orchestration";
    assert.ok((await summary()).startsWith(`## Effort\nRelinking.${transcript}`));
  } finally {
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
    await rm(root, { recursive: true, force: true });
  }
});

test("orchestrator compaction falls back to Pi's summary when its own cannot be trusted", async () => {
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  process.env.PI_ORCHESTRATION_SESSION_ID = "orchestration-id";
  try {
    for (const [reply, reason] of [
      [async () => ({ stopReason: "length", content: [{ type: "text", text: "## Effort\nCut off" }] }), /stopped with length/],
      [async () => ({ stopReason: "error", errorMessage: "provider unavailable", content: [] }), /provider unavailable/],
      [async () => ({ stopReason: "stop", content: [{ type: "text", text: "  " }] }), /empty summary/],
      [async () => { throw new Error("socket closed"); }, /socket closed/],
    ] as const) {
      const harness = compactionHarness(reply);
      assert.equal(await harness.compact(harness.event()), undefined);
      assert.match(harness.notices[0] ?? "", reason);
      assert.match(harness.notices[0] ?? "", /using Pi's default compaction/);
    }
  } finally {
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});
