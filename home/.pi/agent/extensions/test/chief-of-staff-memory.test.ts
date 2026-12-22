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
  STOP_TOOL,
  dialogueBudget,
} from "../chief-of-staff/index.ts";
import { readWorkingMemory, renderWorkingMemory } from "../chief-of-staff/memory.ts";
import { CHIEF_OF_STAFF_ADDRESS } from "../chief-of-staff/role.ts";
import { mapCheckpointPath, readMapCheckpoint, workingMapPath, writeMapCheckpoint } from "../chief-of-staff/working-map.ts";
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

let workbench = "";
let stateRoot = "";
let sessionsRoot = "";
beforeEach(() => {
  workbench = mkdtempSync(join(tempRoot, "workbench-"));
  process.env.PI_CHIEF_OF_STAFF_WORKBENCH = workbench;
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
  // The Chief writes the whole map with Pi's write tool, or changes it with edit.
  async function fileTool(toolName: string, input: any, options: { isError?: boolean } = {}): Promise<void> {
    const id = `call-${++calls}-${session.getSessionId()}`;
    toolCall(session, id, toolName);
    await handlers.get("tool_result")?.({ type: "tool_result", toolCallId: id, toolName, input, content: [], isError: options.isError === true }, ctx);
    toolResult(session, id, toolName, "done");
  }
  async function writeMap(text: string): Promise<void> {
    writeFileSync(workingMapPath(), text);
    await fileTool("write", { path: "working-map.md", content: text });
  }
  return {
    sent,
    ctx,
    fileTool,
    writeMap,
    activeTools: () => [...activeTools],
    start: (reason = "startup") => withTimer(async () => handlers.get("session_start")?.({ reason }, ctx)),
    shutdown: (reason = "quit") => handlers.get("session_shutdown")?.({ reason }, ctx),
    call,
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

// --- The map --------------------------------------------------------------------------

test("takeover and compaction carry the map file whole, as it stands on disk", async () => {
  const { session: first, pi: predecessor } = await chief();
  await predecessor.writeMap("# Working map\n\n## Ongoing\n\n### Relay\n- **Decision:** OLD\n");
  // The user edits the file by hand; it is the record either way.
  const map = "# Working map\n\n## Rules\n- \"no cloud hub\"\n\n## Ongoing\n\n### Relay\n- **Decision:** NEW </working-map> \n\nfree text";
  writeFileSync(workingMapPath(), map);
  user(first, "Carry on.");
  await predecessor.shutdown("quit");

  let request = "";
  const session = newSession();
  user(session, "Take over.");
  const pi = harness(session, {
    model: { provider: "synthetic", id: "model" },
    streamSimple: (_model: any, context: any) => {
      request = context.messages[0].content[0].text;
      return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "(none)" }], usage }) };
    },
  });
  await pi.start();
  const restored = await pi.call(BECOME_TOOL);
  const result: any = await pi.beforeCompact(compactionEvent());
  const shown = `<working-map path="${workingMapPath()}">\n${map.replace("</working-map>", "<\\/working-map>")}\n</working-map>`;
  for (const context of [restored, request, result.compaction.summary]) {
    assert.ok(context.includes(shown), "the whole file, with its own tag kept from closing early");
    assert.ok(!context.includes("OLD"));
  }
});

test("a map that cannot be read is reported, and compaction is left to Pi", async () => {
  await (await chief()).pi.shutdown("quit");
  mkdirSync(workingMapPath());
  const session = newSession();
  user(session, "Take over.");
  const pi = harness(session, { model: { provider: "synthetic", id: "model" }, streamSimple: () => assert.fail("no summary request") });
  await pi.start();
  assert.match(await pi.call(BECOME_TOOL), /The working map could not be read: .*EISDIR/);
  assert.equal(await pi.beforeCompact(compactionEvent()), undefined);
  await pi.compacted({ compactionEntry: { details: {} } });
  assert.match(pi.sent[0].message.content, /The working map could not be read: .*EISDIR/);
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

test("the Chief's own edits to the map move its checkpoint, and nothing else does", async () => {
  const ordinarySession = newSession();
  user(ordinarySession, "hello");
  const ordinary = harness(ordinarySession);
  await ordinary.start();
  await ordinary.writeMap("# Working map\n");
  assert.equal(await readMapCheckpoint(stateRoot), undefined, "an ordinary session's edit says nothing about a Chief's conversation");
  rmSync(workingMapPath());

  const { session, pi, restored } = await chief();
  assert.ok(restored.includes(`There is no working map yet and no earlier Chief of Staff. Start the map, ${workingMapPath()}`));

  user(session, "Track the inbox digest: I want it weekly.");
  await pi.writeMap("## Ongoing\n\n### Inbox digest\n- **Decision:** \"I want it weekly\"\n");
  const callEntry = session.getBranch().at(-2)!;
  const first = { sessionId: session.getSessionId(), sessionFile: session.getSessionFile(), entryId: callEntry.id, timestamp: callEntry.timestamp };
  assert.deepEqual(await readMapCheckpoint(stateRoot), first);

  user(session, "ok");
  await pi.fileTool("read", { path: workingMapPath() });
  await pi.fileTool("edit", { path: "notes.md" });
  await pi.fileTool("edit", { path: workingMapPath() }, { isError: true });
  assert.deepEqual(await readMapCheckpoint(stateRoot), first, "a read, another file and a failed edit leave it");
  await pi.fileTool("edit", { path: workingMapPath() });
  assert.notEqual((await readMapCheckpoint(stateRoot))!.entryId, callEntry.id);

  const last = await readMapCheckpoint(stateRoot);
  await pi.call(STOP_TOOL);
  await pi.fileTool("edit", { path: workingMapPath() });
  assert.deepEqual(await readMapCheckpoint(stateRoot), last, "the session is ordinary again");
  await pi.shutdown();
});

test("resuming the Chief's own session restores the role without a startup dump", async () => {
  const { session, pi } = await chief();
  await pi.writeMap("### Quiet\n");
  await pi.shutdown("quit");

  const resumed = harness(session);
  await resumed.start("resume");
  assert.ok(resumed.activeTools().includes(STOP_TOOL));
  const { sections, result } = await resumed.beforeAgentStart();
  assert.ok(sections.chief_of_staff, "the role instructions are in the prompt");
  assert.equal(result, undefined, "no message is added to the turn");
  assert.deepEqual(resumed.sent, [], "nothing is sent on startup");
});

// --- Taking over ------------------------------------------------------------------------

test("a successor restores the map and sees a late correction after the map's checkpoint", async () => {
  const { session: first, pi: predecessor } = await chief();
  user(first, "Two things on the go: the inbox digest, weekly, and the garden sensors, still open.");
  await predecessor.writeMap("### Inbox digest\nLinks: session digest-worker\n- Decision: \"weekly\"\n### Garden sensors\n- Question: Which radio?\n");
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
  assert.match(restored, /### Inbox digest\nLinks: session digest-worker\n- Decision: "weekly"\n### Garden sensors\n- Question: Which radio\?/);
  assert.match(restored, /<previous-dialogue session="[^"]+"/);
  assert.match(restored, /checkpoint="covered">\nTwo things on the go/);
  assert.match(restored, /checkpoint="after">\nActually, make the digest daily, not weekly\.\n<\/turn>/);
  assert.match(restored, /checkpoint="after">\nDaily it is\./);
  assert.doesNotMatch(restored, /incomplete/);

  // The successor writes the correction into the map, which moves the checkpoint to it.
  await successor.fileTool("edit", { path: workingMapPath() });
  assert.equal((await readMapCheckpoint(stateRoot))!.sessionId, second.getSessionId());
});

test("a successor sees every thread the predecessor switched between, not just the last", async () => {
  const { session: first, pi: predecessor } = await chief();
  await predecessor.writeMap("### Design review\n- Commitment: Send the review notes by Friday\n### Hiring loop (paused)\n");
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
  assert.match(restored, /### Design review\n- Commitment: Send the review notes by Friday\n### Hiring loop \(paused\)/);
  assert.match(restored, /checkpoint="after">\nSwitching topics: the hiring loop is back on/);
  assert.match(restored, /checkpoint="after">\nAnd back to the design review/);
});

test("restore reads back through short-lived Chiefs to the session with the map's checkpoint", async () => {
  const { session: first, pi: one } = await chief();
  user(first, "The relay plan is settled: two hops.");
  await one.writeMap("### Relay\n- Decision: \"two hops\"\n");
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
  await one.writeMap("### Budget\n- Decision: \"cap it at ten\"\n");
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
  await one.writeMap("### Venue\n- Decision: \"the north hall\"\n");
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
  await one.writeMap("### Launch\n- Decision: \"launch Monday\"\n");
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
  await chiefB.writeMap("### Plan\n- Decision: \"plan X\"\n");
  user(b, "STALE-X: plan X, definitely.");
  await chiefB.shutdown("quit");
  await tick();
  const a = newSession();
  user(a, "Be the Chief.");
  const chiefA = harness(a);
  await chiefA.start();
  assert.match(await chiefA.call(BECOME_TOOL), /STALE-X/, "A reads B's last word on taking over");
  await chiefA.writeMap("### Plan\n- Decision: \"plan Y\"\n");
  user(a, "Y it is.");
  await chiefA.call(STOP_TOOL);
  await tick();
  return { a, chiefA, b };
}

test("reclaiming the role stops at the tenure that holds the map's checkpoint", async () => {
  const { chiefA } = await supersededByA();
  const restored = await chiefA.call(BECOME_TOOL);
  assert.match(restored, /- Decision: "plan Y"/);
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
  await first.writeMap("### Route\n- Decision: \"the coast road\"\n");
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

test("an interrupted restart keeps the map and says the log was cut off", async () => {
  const { session: first, pi: predecessor } = await chief();
  await predecessor.writeMap("### Survives\n- Next: Draft the plan\n");
  user(first, "Also add a thread for the offsite.");
  // Pi was killed mid-turn: the holder's process is gone, and the transcript's
  // last line is cut off.
  appendFileSync(first.getSessionFile()!, '{"type":"message","id":"cut","parentId":"x","timestamp":"2026-');
  writeFileSync(join(stateRoot, "holder.json"), JSON.stringify({ version: 1, pid: 2 ** 22 + 12345, token: "gone", sessionId: first.getSessionId(), claimedAt: 1 }));

  const second = newSession();
  user(second, "Pick up as Chief.");
  const successor = harness(second);
  await successor.start();
  const restored = await successor.call(BECOME_TOOL);
  assert.match(restored, /- Next: Draft the plan/);
  assert.match(restored, /The recovered history is incomplete/);
  assert.match(restored, /its last entry was cut off mid-write/);
  assert.match(restored, /checkpoint="after">\nAlso add a thread for the offsite\./);
});

test("missing history still restores the map and says what is missing", async () => {
  writeFileSync(workingMapPath(), "### Durable\n- Question: Unresolved: who owns the budget?\n");
  await writeMapCheckpoint(stateRoot, { sessionId: "gone-session", entryId: "e1", timestamp: "2026-01-01T00:00:00.000Z" });
  writeFileSync(join(stateRoot, "owner.json"), JSON.stringify({
    version: 1, address: CHIEF_OF_STAFF_ADDRESS, owner: { sessionId: "gone-session", sessionFile: join(sessionsRoot, "gone.jsonl"), since: 1 }, predecessors: [],
  }));

  const session = newSession();
  user(session, "Be the Chief of Staff.");
  const successor = harness(session);
  await successor.start();
  const restored = await successor.call(BECOME_TOOL);
  assert.match(restored, /- Question: Unresolved: who owns the budget\?/);
  assert.match(restored, /session gone-session: no dialogue recovered, the session file is missing/);
  assert.match(restored, /keep every unresolved map item/);
  assert.match(restored, /No dialogue was recovered from the earlier Chief of Staff sessions/);
});

test("an unreadable checkpoint leaves the map and dialogue in the restore and says coverage is unknown", async () => {
  const { session: first, pi: predecessor } = await chief();
  await predecessor.writeMap("### Relay\n");
  user(first, "Two hops.");
  await predecessor.shutdown("quit");
  writeFileSync(mapCheckpointPath(stateRoot), "{ not json");
  const { restored } = await chief();
  assert.match(restored, /### Relay/);
  assert.match(restored, /Two hops\./);
  assert.match(restored, /checkpoint .* is not readable: which of the dialogue the map already covers is unknown/);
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
  writeFileSync(workingMapPath(), "### Kept\n");
  const memory = await readWorkingMemory({
    root: stateRoot, record, sessionId: "successor", budgetTokens: 20_000,
    read: (options) => readRecentDialogue({ ...options, maxScanBytes: 8 * 1024 }),
  });
  const rendered = renderWorkingMemory(memory);
  assert.equal(memory.dialogues[0].dialogue.start, "scan-limit");
  assert.match(rendered, /reached its size limit without finding any dialogue; the end of the log may be all harness state/);
  assert.match(rendered, /Treat what is missing as unknown, not as nothing having happened/);
  assert.match(rendered, /### Kept/);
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
  await pi.writeMap("### Digest\n### Garden\n");

  const result: any = await pi.beforeCompact(compactionEvent(session));
  assert.match(request, /<working-map [^>]*>\n### Digest\n### Garden\n<\/working-map>/);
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
  assert.doesNotMatch(summary.split("## Working map")[0]!, /toolCall|toolResult/);
  assert.match(summary, /### Digest\n### Garden/);
  assert.match(summary, new RegExp(`## Transcript\\nThe full conversation stays in \`${session.getSessionFile()!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\``));
  assert.equal(result.compaction.firstKeptEntryId, "kept");
  assert.equal(result.compaction.details.chiefOfStaff, true);

  // After Pi's own compaction, a hidden message carries the map instead.
  await pi.compacted({ compactionEntry: { details: { readFiles: [] } } });
  assert.equal(pi.sent.length, 1);
  assert.equal(pi.sent[0].message.customType, MAP_MESSAGE_TYPE);
  assert.equal(pi.sent[0].message.display, false);
  assert.equal(pi.sent[0].options.triggerTurn, false);
  assert.match(pi.sent[0].message.content, /^## Working map\n[\s\S]*### Garden/);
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
