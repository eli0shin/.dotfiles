import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import orchestratorExtension, { ORCHESTRATOR_COMPACT_TOKENS, ORCHESTRATOR_SUMMARY_PROMPT } from "../orchestrator.ts";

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

test("orchestrators compact past the orchestrator threshold and hold new runs until it finishes", async () => {
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  const originalHome = process.env.HOME;
  const home = await mkdtemp(join(tmpdir(), "orchestrator-compact-"));
  await mkdir(join(home, ".agents/skills/orchestrator"), { recursive: true });
  await writeFile(join(home, ".agents/skills/orchestrator/SKILL.md"), "Role\n");
  process.env.HOME = home;
  const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
  orchestratorExtension({
    on(name: string, handler: (event: unknown, ctx?: unknown) => unknown) {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI);
  const settled = handlers.get("agent_settled");
  const beforeStart = handlers.get("before_agent_start");
  assert.ok(settled && beforeStart);

  let tokens: number | null = ORCHESTRATOR_COMPACT_TOKENS;
  const calls: Array<{ customInstructions?: string; onComplete?: () => void; onError?: (error: Error) => void }> = [];
  const notices: string[] = [];
  const ctx = {
    hasUI: true,
    ui: { notify: (message: string) => notices.push(message) },
    getContextUsage: () => ({ tokens }),
    compact: (options: (typeof calls)[number]) => calls.push(options),
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  try {
    // Workers and ordinary sessions keep Pi's own threshold.
    delete process.env.PI_ORCHESTRATION_SESSION_ID;
    settled({}, ctx);
    assert.equal(calls.length, 0);

    process.env.PI_ORCHESTRATION_SESSION_ID = "orchestration-id";
    tokens = ORCHESTRATOR_COMPACT_TOKENS - 1;
    settled({}, ctx);
    tokens = null;
    settled({}, ctx);
    assert.equal(calls.length, 0);

    tokens = ORCHESTRATOR_COMPACT_TOKENS;
    settled({}, ctx);
    assert.equal(calls.length, 1);
    // The session_before_compact hook writes the orchestrator summary itself.
    assert.equal(calls[0]!.customInstructions, undefined);

    // A compaction in flight is not started twice, and a new run waits for it.
    settled({}, ctx);
    assert.equal(calls.length, 1);
    let started = false;
    const run = Promise.resolve(beforeStart({ systemPromptOptions: { sections: {} } })).then(() => (started = true));
    await tick();
    assert.equal(started, false);

    calls[0]!.onError?.(new Error("summary failed"));
    await run;
    assert.deepEqual(notices, ["Orchestrator compaction failed: summary failed"]);
    await tick();
    settled({}, ctx);
    assert.equal(calls.length, 2);
    calls[1]!.onComplete?.();
    await tick();
    settled({}, ctx);
    assert.equal(calls.length, 3);
  } finally {
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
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
    sessionManager: { getSessionFile: () => "/sessions/orchestrator.jsonl" },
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
        { role: "user", content: [{ type: "text", text: "<pr-watch-harness-notification>\nCI finished\n</pr-watch-harness-notification>" }], timestamp: Date.parse("2026-11-19T18:00:00Z") },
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
