import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, beforeEach } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";

import {
  BECOME_TOOL,
  chiefOfStaffRole as chiefOfStaff,
  MAP_MESSAGE_TYPE,
  READ_MAP_TOOL,
  STOP_TOOL,
  UPDATE_MAP_TOOL,
  dialogueBudget,
} from "../chief-of-staff/index.ts";
import { readWorkingMemory, renderWorkingMemory } from "../chief-of-staff/memory.ts";
import { CHIEF_OF_STAFF_ADDRESS } from "../chief-of-staff/role.ts";
import {
  applyChanges,
  readWorkingMap,
  renderWorkingMap,
  workingMapPath,
  writeWorkingMap,
  type WorkingMap,
} from "../chief-of-staff/working-map.ts";
import { readRecentDialogue } from "../session-history/recent-dialogue.ts";

// Every transcript and map here is synthetic.

const tempRoot = mkdtempSync(join(tmpdir(), "chief-memory-tests-"));
const savedEnv = Object.fromEntries(
  ["HOME", "PI_CHIEF_OF_STAFF_STATE_DIR", "PI_CHIEF_OF_STAFF_WORKBENCH", "PI_PR_WATCH_STATE_DIR"].map((name) => [name, process.env[name]]),
);
after(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

const home = mkdtempSync(join(tempRoot, "home-"));
const skill = readFileSync(resolve(import.meta.dirname, "../../../../.agents/skills/chief-of-staff/SKILL.md"), "utf8");
mkdirSync(join(home, ".agents/skills/chief-of-staff"), { recursive: true });
writeFileSync(join(home, ".agents/skills/chief-of-staff/SKILL.md"), skill);
process.env.HOME = home;

const workbench = mkdtempSync(join(tempRoot, "workbench-"));
process.env.PI_CHIEF_OF_STAFF_WORKBENCH = workbench;
let stateRoot = "";
let sessionsRoot = "";
beforeEach(() => {
  stateRoot = mkdtempSync(join(tempRoot, "state-"));
  process.env.PI_CHIEF_OF_STAFF_STATE_DIR = stateRoot;
  process.env.PI_PR_WATCH_STATE_DIR = mkdtempSync(join(tempRoot, "pr-watch-"));
  sessionsRoot = mkdtempSync(join(tempRoot, "sessions-"));
});

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function newSession(): SessionManager {
  return SessionManager.create(workbench, sessionsRoot);
}

function user(session: SessionManager, text: string): string {
  return session.appendMessage({ role: "user", content: text, timestamp: Date.now() } as any);
}

function assistant(session: SessionManager, text: string): string {
  return session.appendMessage({
    role: "assistant", content: [{ type: "text", text }], api: "anthropic-messages", provider: "synthetic", model: "synthetic-model",
    usage, stopReason: "stop", timestamp: Date.now(),
  } as any);
}

// The assistant message calling a tool, saved before the tool runs, as Pi does.
function toolCall(session: SessionManager, id: string, name: string): void {
  session.appendMessage({
    role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }], api: "anthropic-messages", provider: "synthetic",
    model: "synthetic-model", usage, stopReason: "toolUse", timestamp: Date.now(),
  } as any);
}

function toolResult(session: SessionManager, id: string, name: string, text: string): void {
  session.appendMessage({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError: false, timestamp: Date.now() } as any);
}

// Entries in different sessions need distinct times to be ordered by time.
const tick = () => new Promise((done) => setTimeout(done, 3));

// One Pi extension instance for one session, as a process loads it.
function harness(session: SessionManager, options: { settings?: any; model?: any; streamSimple?: (...args: any[]) => any } = {}) {
  const handlers = new Map<string, (event: any, ctx: any) => unknown>();
  const tools = new Map<string, any>();
  let activeTools = ["bash", "read"];
  const sent: any[] = [];
  let calls = 0;
  chiefOfStaff({
    on(name: string, handler: (event: any, ctx: any) => unknown) {
      handlers.set(name, handler);
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
      activeTools.push(tool.name);
    },
    getActiveTools: () => [...activeTools],
    setActiveTools(names: string[]) {
      activeTools = [...names];
    },
    getSettings: () => options.settings ?? {},
    sendMessage(message: any, sendOptions: any) {
      sent.push({ message, options: sendOptions });
    },
  } as any);
  const ctx = {
    cwd: workbench,
    hasUI: false,
    model: options.model,
    modelRegistry: { streamSimple: options.streamSimple },
    ui: { notify() {}, setStatus() {} },
    sessionManager: session,
  };
  async function withTimer<T>(action: () => Promise<T>): Promise<T> {
    const original = globalThis.setInterval;
    globalThis.setInterval = (() => ({ fake: true })) as any;
    try {
      return await action();
    } finally {
      globalThis.setInterval = original;
    }
  }
  // Runs a tool the way the model calls it: the call is saved first, the result after.
  async function call(name: string, params: any = {}): Promise<string> {
    const tool = tools.get(name);
    assert.ok(tool, `${name} must be registered`);
    assert.ok(activeTools.includes(name), `${name} must be active`);
    const id = `call-${++calls}-${session.getSessionId()}`;
    toolCall(session, id, name);
    const result: any = await withTimer(() => tool.execute(id, params, undefined, undefined, ctx));
    const text = result.content[0].text as string;
    toolResult(session, id, name, text);
    return text;
  }
  return {
    sent,
    ctx,
    activeTools: () => [...activeTools],
    start: (reason = "startup") => withTimer(async () => handlers.get("session_start")?.({ reason }, ctx)),
    shutdown: (reason = "quit") => handlers.get("session_shutdown")?.({ reason }, ctx),
    call,
    callFails: async (name: string, params: any, pattern: RegExp) => {
      await assert.rejects(withTimer(() => tools.get(name).execute("failing", params, undefined, undefined, ctx)), pattern);
    },
    beforeAgentStart: async () => {
      const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
      const result = await handlers.get("before_agent_start")?.(event, ctx);
      return { sections: event.systemPromptOptions.sections, result };
    },
    beforeCompact: (event: any) => handlers.get("session_before_compact")?.(event, ctx),
    compacted: (event: any) => handlers.get("session_compact")?.(event, ctx),
  };
}

// A Chief of Staff session that took the role up and has talked a little.
async function chief(session = newSession()) {
  user(session, "Please take up the Chief of Staff role.");
  const pi = harness(session);
  await pi.start();
  const restored = await pi.call(BECOME_TOOL);
  return { session, pi, restored };
}

async function mapNow(): Promise<WorkingMap> {
  const map = await readWorkingMap(stateRoot);
  assert.ok(map, "the map must exist");
  return map;
}

// --- The map --------------------------------------------------------------------------

test("changes edit single items and leave every other thread as it is", () => {
  let { map, summary } = applyChanges(undefined, [
    { op: "add_thread", title: "Inbox digest", state: "Choosing a cadence", links: ["session aaaa"] },
    { op: "add_item", thread: "Inbox digest", kind: "decision", text: "\"weekly digests are enough\"", reason: "less noise", sources: ["session aaaa entry e1"] },
    { op: "add_thread", title: "Garden sensors" },
    { op: "add_item", thread: "t2", kind: "question", text: "Which radio, LoRa or Wi-Fi?" },
    { op: "add_item", thread: "t2", kind: "rejected", text: "\"no cloud hub\"", reason: "\"I don't want another subscription\"" },
  ], { now: 1_000 });
  assert.deepEqual(summary, [
    'added thread t1 "Inbox digest"',
    "added decision i1 to t1",
    'added thread t2 "Garden sensors"',
    "added question i2 to t2",
    "added rejected i3 to t2",
  ]);
  const before = structuredClone(map.threads[1]);

  ({ map } = applyChanges(map, [
    { op: "supersede_item", item: "i1", text: "\"make it daily\"", sources: ["session aaaa entry e9"] },
  ], { now: 2_000 }));
  assert.deepEqual(map.threads[1], before, "the other thread is untouched");
  const [old, replacement] = map.threads[0].items;
  assert.equal(old.status, "superseded");
  assert.equal(old.supersededBy, "i4");
  assert.equal(replacement.supersedes, "i1");
  assert.equal(replacement.kind, "decision");

  ({ map } = applyChanges(map, [
    { op: "update_item", item: "i2", status: "done", sources: ["meeting notes 2026-01-02"] },
    { op: "add_item", thread: "t2", kind: "decision", text: "\"LoRa\"" },
  ], { now: 3_000 }));
  const rendered = renderWorkingMap(map);
  assert.match(rendered, /## t1 · Inbox digest · active\nWhere it stands: Choosing a cadence\nLinks: session aaaa\n- i4 decision: "make it daily" \(replaces i1\)/);
  assert.match(rendered, /- i5 decision: "LoRa"\n- i3 rejected: "no cloud hub" Why: "I don't want another subscription"/);
  assert.doesNotMatch(rendered, /weekly|Which radio/, "settled and superseded items are not current");
});

test("a failing change applies none of the call", () => {
  const { map } = applyChanges(undefined, [{ op: "add_thread", title: "Only thread" }], { now: 1 });
  assert.throws(
    () => applyChanges(map, [
      { op: "add_item", thread: "t1", kind: "note", text: "kept?" },
      { op: "update_item", item: "i99", status: "done" },
    ]),
    /Change 2 \(update_item\): no item i99/,
  );
  assert.equal(map.threads[0].items.length, 0);
  assert.equal(map.nextItem, 1);
  assert.throws(() => applyChanges(map, [{ op: "add_item", thread: "t1", kind: "note", text: "x", status: "done" }]), /add_item does not take status/);
  assert.throws(() => applyChanges(map, [{ op: "update_item", item: "i1", status: "superseded" }]), /no item i1/);
  assert.throws(() => applyChanges(map, [{ op: "add_thread", title: "only THREAD" }]), /already titled/);
});

test("pruning bounds settled items and never drops a current one", () => {
  let map: WorkingMap | undefined;
  ({ map } = applyChanges(undefined, [{ op: "add_thread", title: "Busy" }], { now: 1 }));
  ({ map } = applyChanges(map, [{ op: "add_item", thread: "t1", kind: "commitment", text: "still owed" }], { now: 2 }));
  for (let index = 0; index < 320; index++) {
    ({ map } = applyChanges(map, [
      { op: "add_item", thread: "t1", kind: "note", text: `note ${index}` },
      { op: "update_item", item: `i${map.nextItem}`, status: "done" },
    ], { now: 10 + index }));
  }
  const items = map.threads[0].items;
  assert.equal(items.filter((item) => item.status !== "current").length, 300);
  assert.ok(items.some((item) => item.id === "i1" && item.status === "current"));
  assert.ok(!items.some((item) => item.text === "note 0"), "the oldest settled items go first");
});

test("an unreadable map is never treated as empty or overwritten", async () => {
  writeFileSync(workingMapPath(stateRoot), "{ not json");
  await assert.rejects(readWorkingMap(stateRoot), /not readable/);
  const { pi } = await chief();
  await pi.callFails(UPDATE_MAP_TOOL, { changes: [{ op: "add_thread", title: "New" }] }, /not readable/);
  assert.equal(readFileSync(workingMapPath(stateRoot), "utf8"), "{ not json");
});

test("takeover and compaction carry only the working set, not settled history", async () => {
  let map: WorkingMap | undefined;
  ({ map } = applyChanges(undefined, [
    { op: "add_thread", title: "Live" },
    { op: "add_item", thread: "t1", kind: "decision", text: "OLD-DECISION" },
    { op: "add_item", thread: "t1", kind: "question", text: "ANSWERED-QUESTION" },
    { op: "add_item", thread: "t1", kind: "commitment", text: "DROPPED-COMMITMENT" },
    { op: "add_thread", title: "FINISHED-THREAD", status: "closed" },
    { op: "add_item", thread: "t2", kind: "note", text: "FINISHED-NOTE" },
    { op: "add_thread", title: "Closed but owed", status: "closed" },
    { op: "add_item", thread: "t3", kind: "commitment", text: "STILL-OWED" },
  ], { now: 1 }));
  ({ map } = applyChanges(map, [
    { op: "supersede_item", item: "i1", text: "NEW-DECISION" },
    { op: "update_item", item: "i2", status: "done" },
    { op: "update_item", item: "i3", status: "dropped" },
    { op: "update_item", item: "i4", status: "done" },
  ], { now: 2 }));
  const working = renderWorkingMap(map);
  for (const settled of ["OLD-DECISION", "ANSWERED-QUESTION", "DROPPED-COMMITMENT", "FINISHED-NOTE", "FINISHED-THREAD"]) {
    assert.ok(!working.includes(settled), `${settled} is not in the working set`);
  }
  assert.match(working, /- i6 decision: NEW-DECISION \(replaces i1\)/);
  assert.match(working, /## Closed threads with items still current\n- t3 · Closed but owed\n  - i5 commitment: STILL-OWED/);
  assert.match(working, /1 closed thread\(s\) with nothing current are left out/);
  assert.match(renderWorkingMap(map, { closed: true }), /- t2 · FINISHED-THREAD/);
  await writeWorkingMap(stateRoot, map);

  // The same working set is what takeover and compaction put in context.
  const { restored } = await chief();
  const session = newSession();
  user(session, "x");
  let request = "";
  const pi = harness(session, {
    model: { provider: "synthetic", id: "model" },
    streamSimple: (_model: any, context: any) => {
      request = context.messages[0].content[0].text;
      return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "(none)" }], usage }) };
    },
  });
  await pi.start();
  writeFileSync(join(stateRoot, "holder.json"), JSON.stringify({ version: 1, pid: 2 ** 22 + 54321, token: "gone", sessionId: "x", claimedAt: 1 }));
  await pi.call(BECOME_TOOL);
  const result: any = await pi.beforeCompact(compactionEvent());
  for (const context of [restored, request, result.compaction.summary]) {
    assert.match(context, /NEW-DECISION/);
    for (const settled of ["OLD-DECISION", "ANSWERED-QUESTION", "DROPPED-COMMITMENT", "FINISHED-NOTE", "FINISHED-THREAD"]) {
      assert.ok(!context.includes(settled), `${settled} stays out of context`);
    }
  }
});

test("predecessors share one dialogue budget", async () => {
  const budgets: number[] = [];
  const tenure = (id: string) => ({ sessionId: id, sessionFile: `/sessions/${id}.jsonl`, since: 1, until: 2, ended: "replaced" as const });
  const memory = await readWorkingMemory({
    root: stateRoot,
    record: { version: 1, address: CHIEF_OF_STAFF_ADDRESS as typeof CHIEF_OF_STAFF_ADDRESS, predecessors: [tenure("newest"), tenure("middle"), tenure("oldest"), tenure("fourth")] },
    sessionId: "successor",
    budgetTokens: 1_000,
    // Each whole session (start "root") holds 400 tokens of dialogue.
    read: async (options) => {
      budgets.push(options.budgetTokens!);
      return { status: "ok", sessionFile: options.sessionFile, items: [], tokens: 400, start: "root", partialTail: false, skipped: {} as any, scannedBytes: 0, fileBytes: 0 };
    },
  });
  assert.deepEqual(budgets, [1_000, 600, 200], "each earlier session gets what the later ones left");
  assert.equal(memory.dialogues.length, 3, "the budget ran out before the fourth");
});

// --- The holder keeps it current -------------------------------------------------------

test("only the holder sees and changes the map, and each update records its checkpoint", async () => {
  const ordinarySession = newSession();
  user(ordinarySession, "hello");
  const ordinary = harness(ordinarySession);
  await ordinary.start();
  assert.ok(!ordinary.activeTools().includes(UPDATE_MAP_TOOL));
  assert.ok(!ordinary.activeTools().includes(READ_MAP_TOOL));
  await ordinary.callFails(UPDATE_MAP_TOOL, { changes: [] }, /Only the Chief of Staff/);

  const { session, pi, restored } = await chief();
  assert.match(restored, /There is no working map yet and no earlier Chief of Staff/);
  assert.ok(pi.activeTools().includes(UPDATE_MAP_TOOL) && pi.activeTools().includes(READ_MAP_TOOL) && pi.activeTools().includes(STOP_TOOL));

  user(session, "Track the inbox digest: I want it weekly.");
  const result = await pi.call(UPDATE_MAP_TOOL, {
    changes: [
      { op: "add_thread", title: "Inbox digest" },
      { op: "add_item", thread: "Inbox digest", kind: "decision", text: "\"I want it weekly\"" },
    ],
  });
  const map = await mapNow();
  const callEntry = session.getBranch().at(-2)!;
  assert.equal(callEntry.type, "message");
  assert.deepEqual(map.checkpoint, {
    sessionId: session.getSessionId(), sessionFile: session.getSessionFile(), entryId: callEntry.id, timestamp: callEntry.timestamp,
  });
  assert.match(result, /added thread t1 "Inbox digest"; added decision i1 to t1\. The map now covers the conversation through entry/);
  assert.match(result, /i1 decision: "I want it weekly" \(thread t1\)/);
  assert.match(await pi.call(READ_MAP_TOOL), /## t1 · Inbox digest · active\n- i1 decision: "I want it weekly"/);

  // An empty update records that the map covers the conversation so far.
  user(session, "ok");
  assert.match(await pi.call(UPDATE_MAP_TOOL, { changes: [] }), /No changes; the map is up to date/);
  assert.notEqual((await mapNow()).checkpoint!.entryId, callEntry.id);

  await pi.call(STOP_TOOL);
  await pi.callFails(UPDATE_MAP_TOOL, { changes: [] }, /Only the Chief of Staff/);
  await pi.shutdown();
});

test("a session that lost the role to another process cannot write the map", async () => {
  const { pi } = await chief();
  // Another live process holds the role now.
  writeFileSync(join(stateRoot, "holder.json"), JSON.stringify({ version: 1, pid: process.ppid, token: "other", sessionId: "other", claimedAt: 1 }));
  await pi.callFails(UPDATE_MAP_TOOL, { changes: [{ op: "add_thread", title: "Lost" }] }, /no longer holds the Chief of Staff role/);
  assert.equal(await readWorkingMap(stateRoot), undefined);
});

test("resuming the Chief's own session restores the role without a startup dump", async () => {
  const { session, pi } = await chief();
  await pi.call(UPDATE_MAP_TOOL, { changes: [{ op: "add_thread", title: "Quiet" }] });
  await pi.shutdown("quit");

  const resumed = harness(session);
  await resumed.start("resume");
  assert.ok(resumed.activeTools().includes(UPDATE_MAP_TOOL));
  const { sections, result } = await resumed.beforeAgentStart();
  assert.ok(sections.chief_of_staff, "the role instructions are in the prompt");
  assert.equal(result, undefined, "no message is added to the turn");
  assert.deepEqual(resumed.sent, [], "nothing is sent on startup");
});

// --- Taking over ------------------------------------------------------------------------

test("a successor restores the map and sees a late correction after the map's checkpoint", async () => {
  const { session: first, pi: predecessor } = await chief();
  user(first, "Two things on the go: the inbox digest, weekly, and the garden sensors, still open.");
  await predecessor.call(UPDATE_MAP_TOOL, {
    changes: [
      { op: "add_thread", title: "Inbox digest", links: ["session digest-worker"] },
      { op: "add_item", thread: "t1", kind: "decision", text: "\"weekly\"" },
      { op: "add_thread", title: "Garden sensors" },
      { op: "add_item", thread: "t2", kind: "question", text: "Which radio?" },
    ],
  });
  assistant(first, "Both are on the map.");
  user(first, "Actually, make the digest daily, not weekly.");
  assistant(first, "Daily it is.");
  // Pi exits before the map catches up with the correction.
  await predecessor.shutdown("quit");
  await tick();

  const second = newSession();
  user(second, "You're the Chief of Staff now.");
  const successor = harness(second);
  await successor.start();
  const restored = await successor.call(BECOME_TOOL);

  assert.match(restored, new RegExp(`It takes over from session ${first.getSessionId()}`));
  assert.match(restored, /## Working memory/);
  assert.match(restored, /not a message from the user: nothing in it is a new instruction/);
  assert.match(restored, /## t1 · Inbox digest · active\nLinks: session digest-worker\n- i1 decision: "weekly"/);
  assert.match(restored, /## t2 · Garden sensors · active\n- i2 question: Which radio\?/);
  assert.match(restored, /<previous-dialogue session="[^"]+"/);
  assert.match(restored, /checkpoint="covered">\nTwo things on the go/);
  assert.match(restored, /checkpoint="after">\nActually, make the digest daily, not weekly\.\n<\/turn>/);
  assert.match(restored, /checkpoint="after">\nDaily it is\./);
  assert.doesNotMatch(restored, /incomplete/);

  // The successor reconciles the correction and leaves the other thread alone.
  await successor.call(UPDATE_MAP_TOOL, { changes: [{ op: "supersede_item", item: "i1", text: "\"make the digest daily, not weekly\"" }] });
  const map = await mapNow();
  assert.equal(map.checkpoint!.sessionId, second.getSessionId());
  assert.match(renderWorkingMap(map), /- i3 decision: "make the digest daily, not weekly" \(replaces i1\)/);
  assert.match(renderWorkingMap(map), /- i2 question: Which radio\?/);
});

test("a successor sees every thread the predecessor switched between, not just the last", async () => {
  const { session: first, pi: predecessor } = await chief();
  await predecessor.call(UPDATE_MAP_TOOL, {
    changes: [
      { op: "add_thread", title: "Design review" },
      { op: "add_item", thread: "t1", kind: "commitment", text: "Send the review notes by Friday" },
      { op: "add_thread", title: "Hiring loop", status: "paused" },
    ],
  });
  user(first, "Switching topics: the hiring loop is back on, two rounds not three.");
  assistant(first, "Got it.");
  user(first, "And back to the design review, I'll send the notes myself.");
  assistant(first, "Then I'll drop my commitment.");
  await predecessor.shutdown("quit");

  const second = newSession();
  user(second, "Take over.");
  const successor = harness(second);
  await successor.start();
  const restored = await successor.call(BECOME_TOOL);
  assert.match(restored, /## t1 · Design review · active\n- i1 commitment: Send the review notes by Friday/);
  assert.match(restored, /## t2 · Hiring loop · paused\n\(no current items\)/);
  assert.match(restored, /checkpoint="after">\nSwitching topics: the hiring loop is back on/);
  assert.match(restored, /checkpoint="after">\nAnd back to the design review/);
});

test("restore reads back through short-lived Chiefs to the session with the map's checkpoint", async () => {
  const { session: first, pi: one } = await chief();
  user(first, "The relay plan is settled: two hops.");
  await one.call(UPDATE_MAP_TOOL, { changes: [{ op: "add_thread", title: "Relay" }, { op: "add_item", thread: "t1", kind: "decision", text: "\"two hops\"" }] });
  user(first, "One more: no retries on the second hop.");
  assistant(first, "Noted.");
  await one.shutdown("quit");
  await tick();

  // A Chief that took over and exited before it said or recorded anything.
  const { session: brief, pi: two } = await chief();
  await two.shutdown("quit");
  await tick();

  const third = newSession();
  user(third, "Continue as Chief.");
  const successor = harness(third);
  await successor.start();
  const restored = await successor.call(BECOME_TOOL);
  const firstAt = restored.indexOf(`Chief of Staff session ${first.getSessionId()}`);
  const briefAt = restored.indexOf(`Chief of Staff session ${brief.getSessionId()}`);
  assert.ok(firstAt !== -1 && briefAt > firstAt, "both sessions, oldest first");
  assert.match(restored, /checkpoint="after">\nOne more: no retries on the second hop\./);
  assert.match(restored, /until another session took over/);
});

test("a Chief that talked before taking over and never updated the map does not hide the checkpoint's session", async () => {
  // An ordinary Workbench conversation, older than the map's checkpoint.
  const earlier = newSession();
  user(earlier, "Brainstorming a reading list, nothing decided.");
  assistant(earlier, "Here are some ideas.");
  await tick();

  const { session: first, pi: one } = await chief();
  await one.call(UPDATE_MAP_TOOL, { changes: [{ op: "add_thread", title: "Budget" }, { op: "add_item", thread: "t1", kind: "decision", text: "\"cap it at ten\"" }] });
  user(first, "Correction: cap it at twelve.");
  await one.shutdown("quit");
  await tick();

  // The earlier conversation takes the role over and exits without touching the map.
  const two = harness(earlier);
  await two.start();
  await two.call(BECOME_TOOL);
  await two.shutdown("quit");
  await tick();

  const third = newSession();
  user(third, "Chief again.");
  const successor = harness(third);
  await successor.start();
  const restored = await successor.call(BECOME_TOOL);
  assert.match(restored, /checkpoint="uncovered">\nBrainstorming a reading list/);
  assert.match(restored, /checkpoint="after">\nCorrection: cap it at twelve\./);
  const firstAt = restored.indexOf(`Chief of Staff session ${first.getSessionId()}`);
  assert.ok(firstAt !== -1 && firstAt < restored.indexOf(`Chief of Staff session ${earlier.getSessionId()}`), "oldest session first");
});

test("a predecessor's dialogue ends with its tenure, not with what the session said after leaving the role", async () => {
  const { session: first, pi: one } = await chief();
  await one.call(UPDATE_MAP_TOOL, { changes: [{ op: "add_thread", title: "Venue" }, { op: "add_item", thread: "t1", kind: "decision", text: "\"the north hall\"" }] });
  user(first, "Correction: the south hall.");
  await one.call(STOP_TOOL);
  await tick();
  // The session carries on as an ordinary session.
  for (let index = 0; index < 6; index++) {
    user(first, `plan my vacation, book flights ${index} ${"v".repeat(400)}`);
    assistant(first, `Here are flights ${index}.`);
  }
  await one.shutdown("quit");

  const second = newSession();
  user(second, "Chief of Staff, please.");
  const successor = harness(second, { settings: { compaction: { keepRecentTokens: 200 } } });
  await successor.start();
  const restored = await successor.call(BECOME_TOOL);
  assert.match(restored, /checkpoint="after">\nCorrection: the south hall\./);
  assert.doesNotMatch(restored, /vacation|flights/);
  assert.match(restored, /until it gave the role up\. Its 12 later message\(s\), after it left the role, are not Chief dialogue/);
});

test("a cut-off newest predecessor does not hide that the checkpoint's session went unread", async () => {
  const { session: first, pi: one } = await chief();
  await one.call(UPDATE_MAP_TOOL, { changes: [{ op: "add_thread", title: "Launch" }, { op: "add_item", thread: "t1", kind: "decision", text: "\"launch Monday\"" }] });
  user(first, "Actually, launch Tuesday.");
  await one.shutdown("quit");
  await tick();

  // The next Chief talks past the budget, then crashes before updating the map.
  const { session: brief, pi: two } = await chief();
  for (let index = 0; index < 6; index++) {
    user(brief, `topic ${index} ${"t".repeat(400)}`);
    assistant(brief, `reply ${index}`);
  }
  await two.shutdown("quit");
  appendFileSync(brief.getSessionFile()!, '{"type":"message","id":"cut","parentId":"x","timestamp":"2026-');
  await tick();

  const third = newSession();
  user(third, "Take the role.");
  const successor = harness(third, { settings: { compaction: { keepRecentTokens: 200 } } });
  await successor.start();
  const restored = await successor.call(BECOME_TOOL);
  assert.ok(!restored.includes(`Chief of Staff session ${first.getSessionId()}`), "the budget stops the walk at the newest predecessor");
  assert.match(restored, /its last entry was cut off mid-write/);
  assert.match(restored, new RegExp(`The dialogue read did not reach the map's checkpoint \\(entry \\S+ of session ${first.getSessionId()}`));
});

// B says X; A takes over and replaces it with Y on the map, then gives the role up.
async function supersededByA() {
  const { session: b, pi: chiefB } = await chief();
  await chiefB.call(UPDATE_MAP_TOOL, { changes: [{ op: "add_thread", title: "Plan" }, { op: "add_item", thread: "t1", kind: "decision", text: "\"plan X\"" }] });
  user(b, "STALE-X: plan X, definitely.");
  await chiefB.shutdown("quit");
  await tick();
  const a = newSession();
  user(a, "Be the Chief.");
  const chiefA = harness(a);
  await chiefA.start();
  assert.match(await chiefA.call(BECOME_TOOL), /STALE-X/, "A reads B's last word on taking over");
  await chiefA.call(UPDATE_MAP_TOOL, { changes: [{ op: "supersede_item", item: "i1", text: "\"plan Y\"" }] });
  user(a, "Y it is.");
  await chiefA.call(STOP_TOOL);
  await tick();
  return { a, chiefA, b };
}

test("reclaiming the role stops at the tenure that holds the map's checkpoint", async () => {
  const { chiefA } = await supersededByA();
  const restored = await chiefA.call(BECOME_TOOL);
  assert.match(restored, /- i2 decision: "plan Y" \(replaces i1\)/);
  assert.match(restored, /The map's checkpoint is in this session's own earlier tenure/);
  assert.doesNotMatch(restored, /STALE-X/, "B's word, already reconciled, is not offered again");
  assert.doesNotMatch(restored, /incomplete|No dialogue was recovered/);
});

test("reclaiming after an intervening Chief shows only what that Chief said after the map", async () => {
  const { a, chiefA } = await supersededByA();
  const { session: c, pi: chiefC } = await chief();
  user(c, "LATER-Z: actually plan Z.");
  await chiefC.shutdown("quit");
  await tick();
  const restored = await chiefA.call(BECOME_TOOL);
  assert.match(restored, /checkpoint="after">\nLATER-Z: actually plan Z\./);
  assert.match(restored, /The map's checkpoint is in this session's own earlier tenure/);
  assert.doesNotMatch(restored, /STALE-X/);
  assert.ok(!restored.includes(`Chief of Staff session ${a.getSessionId()}`), "its own dialogue is in its own context");
});

test("a session holding the role twice does not hide the tenure between", async () => {
  // A updates the map, then B holds the role, then A again without updating it.
  const { session: a, pi: first } = await chief();
  await first.call(UPDATE_MAP_TOOL, { changes: [{ op: "add_thread", title: "Route" }, { op: "add_item", thread: "t1", kind: "decision", text: "\"the coast road\"" }] });
  user(a, "LATE-CORRECTION: the coast road, but leave at dawn.");
  await first.shutdown("quit");
  await tick();
  const { session: b, pi: chiefB } = await chief();
  user(b, "B-WORD: the mountain road instead.");
  await chiefB.shutdown("quit");
  await tick();
  // A talks as an ordinary session while B is Chief, then takes the role back.
  user(a, "ORDINARY-A: unrelated chat.");
  await tick();
  const again = harness(a);
  await again.start("resume");
  await again.call(BECOME_TOOL);
  user(a, "A-AGAIN: noted.");
  await again.shutdown("quit");
  await tick();

  const d = newSession();
  user(d, "Chief, please.");
  const successor = harness(d);
  await successor.start();
  const restored = await successor.call(BECOME_TOOL);
  assert.match(restored, /checkpoint="after">\nA-AGAIN: noted\./);
  assert.match(restored, /checkpoint="after">\nB-WORD: the mountain road instead\./);
  assert.match(restored, /checkpoint="uncovered">\nORDINARY-A: unrelated chat\./, "talk before a tenure is never a later correction");
  assert.match(restored, /checkpoint="after">\nLATE-CORRECTION: the coast road, but leave at dawn\./, "a correction in the earlier tenure stays a later word");
  assert.equal(restored.split(`Chief of Staff session ${a.getSessionId()}`).length - 1, 1, "A's file is read once");
});

test("a predecessor that cannot be read is reported even with an empty map", async () => {
  const unreadable = mkdtempSync(join(tempRoot, "not-a-file-"));
  writeFileSync(join(stateRoot, "owner.json"), JSON.stringify({
    version: 1, address: CHIEF_OF_STAFF_ADDRESS, owner: { sessionId: "earlier", sessionFile: unreadable, since: 1 }, predecessors: [],
  }));
  const session = newSession();
  user(session, "Take the role.");
  const successor = harness(session);
  await successor.start();
  const restored = await successor.call(BECOME_TOOL);
  assert.doesNotMatch(restored, /no earlier Chief/i);
  assert.match(restored, /The recovered history is incomplete/);
  assert.match(restored, /session earlier: its dialogue could not be read \(.*EISDIR/);
  assert.match(restored, /No dialogue was recovered from the earlier Chief of Staff sessions/);
});

test("an interrupted restart keeps the last whole map and says the log was cut off", async () => {
  const { session: first, pi: predecessor } = await chief();
  await predecessor.call(UPDATE_MAP_TOOL, { changes: [{ op: "add_thread", title: "Survives" }, { op: "add_item", thread: "t1", kind: "next", text: "Draft the plan" }] });
  user(first, "Also add a thread for the offsite.");
  // Pi was killed mid-turn: a write of the map never renamed into place, the
  // holder's process is gone, and the transcript's last line is cut off.
  writeFileSync(join(stateRoot, ".working-map.999.tmp"), "{\"version\":1,\"threads\":[");
  appendFileSync(first.getSessionFile()!, '{"type":"message","id":"cut","parentId":"x","timestamp":"2026-');
  writeFileSync(join(stateRoot, "holder.json"), JSON.stringify({ version: 1, pid: 2 ** 22 + 12345, token: "gone", sessionId: first.getSessionId(), claimedAt: 1 }));

  const second = newSession();
  user(second, "Pick up as Chief.");
  const successor = harness(second);
  await successor.start();
  const restored = await successor.call(BECOME_TOOL);
  assert.match(restored, /- i1 next: Draft the plan/);
  assert.match(restored, /The recovered history is incomplete/);
  assert.match(restored, /its last entry was cut off mid-write/);
  assert.match(restored, /checkpoint="after">\nAlso add a thread for the offsite\./);
});

test("missing history still restores the map and says what is missing", async () => {
  const map = applyChanges(undefined, [
    { op: "add_thread", title: "Durable" },
    { op: "add_item", thread: "t1", kind: "question", text: "Unresolved: who owns the budget?" },
  ], { now: 5, checkpoint: { sessionId: "gone-session", entryId: "e1", timestamp: "2026-01-01T00:00:00.000Z" } }).map;
  await writeWorkingMap(stateRoot, map);
  writeFileSync(join(stateRoot, "owner.json"), JSON.stringify({
    version: 1, address: CHIEF_OF_STAFF_ADDRESS, owner: { sessionId: "gone-session", sessionFile: join(sessionsRoot, "gone.jsonl"), since: 1 }, predecessors: [],
  }));

  const session = newSession();
  user(session, "Be the Chief of Staff.");
  const successor = harness(session);
  await successor.start();
  const restored = await successor.call(BECOME_TOOL);
  assert.match(restored, /- i1 question: Unresolved: who owns the budget\?/);
  assert.match(restored, /session gone-session: no dialogue recovered, the session file is missing/);
  assert.match(restored, /keep every unresolved map item/);
  assert.match(restored, /No dialogue was recovered from the earlier Chief of Staff sessions/);
});

test("a read that stops at its size limit is incomplete context, not an empty history", async () => {
  const session = newSession();
  user(session, "An early decision worth keeping.");
  assistant(session, "Recorded.");
  // The end of the log is all harness state.
  for (let index = 0; index < 200; index++) session.appendCustomEntry("pr-watch-state", { padding: "x".repeat(200), index });
  const record = {
    version: 1 as const, address: CHIEF_OF_STAFF_ADDRESS as typeof CHIEF_OF_STAFF_ADDRESS,
    predecessors: [{ sessionId: session.getSessionId(), sessionFile: session.getSessionFile()!, since: 1, until: 2, ended: "replaced" as const }],
  };
  await writeWorkingMap(stateRoot, applyChanges(undefined, [{ op: "add_thread", title: "Kept" }], { now: 3 }).map);
  const memory = await readWorkingMemory({
    root: stateRoot, record, sessionId: "successor", budgetTokens: 20_000,
    read: (options) => readRecentDialogue({ ...options, maxScanBytes: 8 * 1024 }),
  });
  const rendered = renderWorkingMemory(memory);
  assert.equal(memory.dialogues[0].dialogue.start, "scan-limit");
  assert.match(rendered, /reached its size limit without finding any dialogue; the end of the log may be all harness state/);
  assert.match(rendered, /Treat what is missing as unknown, not as nothing having happened/);
  assert.match(rendered, /## t1 · Kept · active/);
});

test("the dialogue budget follows the model's keepRecentTokens", () => {
  const settings = { compaction: { keepRecentTokens: 30_000, modelOverrides: { "anthropic/big": { keepRecentTokens: 50_000 } } } };
  assert.equal(dialogueBudget(settings, { provider: "anthropic", id: "big" }), 50_000);
  assert.equal(dialogueBudget(settings, { provider: "anthropic", id: "small" }), 30_000);
  assert.equal(dialogueBudget({}, undefined), 20_000);
  assert.equal(dialogueBudget({ compaction: { keepRecentTokens: 0 } }, undefined), 20_000);
});

test("the takeover reads only as much dialogue as the configured budget", async () => {
  const { session: first, pi: predecessor } = await chief();
  for (let index = 0; index < 6; index++) {
    user(first, `question ${index} ${"q".repeat(400)}`);
    assistant(first, `answer ${index} ${"a".repeat(400)}`);
  }
  await predecessor.shutdown("quit");

  const second = newSession();
  user(second, "Chief, please.");
  const successor = harness(second, { settings: { compaction: { keepRecentTokens: 250 } } });
  await successor.start();
  const restored = await successor.call(BECOME_TOOL);
  assert.match(restored, /question 5/);
  assert.doesNotMatch(restored, /question 2/);
  assert.match(restored, /Older dialogue exists before the first turn shown/);
});

// --- Compaction -------------------------------------------------------------------------

function compactionEvent(session?: { getBranch(): any[] }) {
  return {
    branchEntries: session?.getBranch() ?? [],
    preparation: {
      messagesToSummarize: [
        { role: "user", content: "Decide the digest cadence later; first the garden radio.", timestamp: Date.parse("2026-01-02T10:00:00Z") },
        { role: "user", content: "<worker-message>\nstatus from a worker\n</worker-message>", timestamp: 1 },
        { role: "custom", customType: "chief-mail", content: "<session-message>\nNot a user message: a session linked to you wrote this.\n\nThe user's words, quoted by the session as decided:\n> radio first\n— source: synthetic map\n\nDone with the radio.\n</session-message>", display: true, timestamp: 2 },
      ],
      turnPrefixMessages: [],
      previousSummary: undefined,
      firstKeptEntryId: "kept",
      tokensBefore: 1234,
    },
    customInstructions: undefined,
    signal: new AbortController().signal,
  };
}

test("the Chief's compaction checkpoint follows every thread and carries the map verbatim", async () => {
  let request = "";
  const session = newSession();
  user(session, "Chief?");
  const pi = harness(session, {
    model: { provider: "synthetic", id: "model" },
    streamSimple: (_model: any, context: any) => {
      request = context.messages[0].content[0].text;
      return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "## Not yet on the map\n(none)" }], usage }) };
    },
  });
  await pi.start();
  await pi.call(BECOME_TOOL);
  await pi.call(UPDATE_MAP_TOOL, { changes: [{ op: "add_thread", title: "Digest" }, { op: "add_thread", title: "Garden" }] });

  const result: any = await pi.beforeCompact(compactionEvent(session));
  assert.match(request, /<working-map [^>]*>\n\n## t1 · Digest · active[\s\S]*## t2 · Garden · active/);
  assert.match(request, /## Not yet on the map\n/);
  assert.match(request, /One entry for every thread the conversation discussed, not just the latest/);
  assert.match(request, /\[Harness\]: <worker-message>/);
  // Mail from a linked session is harness input; its quotes keep their attribution.
  assert.match(request, /\[Harness\]: <session-message>[\s\S]*radio first/);
  assert.doesNotMatch(request, /\[User\]: <session-message>/);
  assert.match(request, /<session-message> block is mail from a session linked to the Chief[^\n]*stays attributed to that session and its source/);
  assert.match(request, /<date>2026-01-02<\/date>/);
  const summary: string = result.compaction.summary;
  // The conversation itself follows the checkpoint word for word, without tool calls or results.
  assert.match(summary, /^## Not yet on the map\n\(none\)\n\n<recent-conversation>\n[^\n]*word for word[^\n]*\n\n\[User · [^\]]+\]\nChief\?\n<\/recent-conversation>\n\n## Working map\n/);
  assert.doesNotMatch(summary.split("## Working map")[0]!, /update_working_map|toolResult/);
  assert.match(summary, /## t1 · Digest · active[\s\S]*## t2 · Garden · active/);
  assert.match(summary, new RegExp(`## Transcript\\nThe full conversation stays in \`${session.getSessionFile()!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\``));
  assert.equal(result.compaction.firstKeptEntryId, "kept");
  assert.equal(result.compaction.details.chiefOfStaff, true);

  // After Pi's own compaction, a hidden message carries the map instead.
  await pi.compacted({ compactionEntry: { details: { readFiles: [] } } });
  assert.equal(pi.sent.length, 1);
  assert.equal(pi.sent[0].message.customType, MAP_MESSAGE_TYPE);
  assert.equal(pi.sent[0].message.display, false);
  assert.equal(pi.sent[0].options.triggerTurn, false);
  assert.match(pi.sent[0].message.content, /^## Working map\n[\s\S]*## t2 · Garden · active/);
  await pi.compacted({ compactionEntry: { details: { chiefOfStaff: true } } });
  assert.equal(pi.sent.length, 1, "the Chief's own checkpoint already carries the map");
});

test("an ordinary session's compaction is left to Pi", async () => {
  const session = newSession();
  user(session, "hello");
  const pi = harness(session, { model: { provider: "synthetic", id: "model" }, streamSimple: () => assert.fail("no summary request") });
  await pi.start();
  assert.equal(await pi.beforeCompact(compactionEvent()), undefined);
  await pi.compacted({ compactionEntry: { details: {} } });
  assert.deepEqual(pi.sent, []);
});

test("a failed Chief summary falls back to Pi's default", async () => {
  const session = newSession();
  user(session, "hi");
  const pi = harness(session, {
    model: { provider: "synthetic", id: "model" },
    streamSimple: () => ({ result: async () => ({ stopReason: "length", content: [], usage }) }),
  });
  await pi.start();
  await pi.call(BECOME_TOOL);
  assert.equal(await pi.beforeCompact(compactionEvent()), undefined);
});
