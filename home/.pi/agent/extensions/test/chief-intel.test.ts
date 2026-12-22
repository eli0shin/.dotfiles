import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { createAssignment } from "../chief-of-staff/assignments.ts";
import {
  applyRound,
  confirmNotices,
  emptyState,
  gatherFacts,
  markRead,
  nextNotice,
  readIntelState,
  renderBriefing,
  renderNotice,
  type CollectorEntry,
  type IntelSources,
} from "../chief-of-staff/intel.ts";
import chiefIntel, { BRIEFING_TOOL, INTEL_MESSAGE_TYPE } from "../chief-of-staff/intel-extension.ts";
import { IDLE_STATUS } from "../chief-of-staff/quiet.ts";
import { chiefRole, setChiefRole } from "../chief-of-staff/registry.ts";
import { HARNESS_WRAPPER } from "../orchestrator.ts";

// Synthetic Workbench artifacts, sessions and times only.
const tempRoot = mkdtempSync(join(tmpdir(), "chief-intel-tests-"));
const savedEnv = { state: process.env.PI_CHIEF_OF_STAFF_STATE_DIR, workbench: process.env.PI_CHIEF_OF_STAFF_WORKBENCH };
after(() => {
  if (savedEnv.state === undefined) delete process.env.PI_CHIEF_OF_STAFF_STATE_DIR;
  else process.env.PI_CHIEF_OF_STAFF_STATE_DIR = savedEnv.state;
  if (savedEnv.workbench === undefined) delete process.env.PI_CHIEF_OF_STAFF_WORKBENCH;
  else process.env.PI_CHIEF_OF_STAFF_WORKBENCH = savedEnv.workbench;
  rmSync(tempRoot, { recursive: true, force: true });
});

const T0 = Date.parse("2026-12-18T15:00:00Z");
const minutes = (n: number) => T0 + n * 60_000;

// A Workbench whose artifacts a test rewrites between rounds.
function workbench() {
  const dir = mkdtempSync(join(tempRoot, "workbench-"));
  let collectors: CollectorEntry[] = [
    { collector: "agent-status", state: "fresh", covers_through: "2026-12-18T15:00:00Z" },
    { collector: "daily-evidence", state: "fresh", covers_through: "2026-12-18T15:00:00Z" },
    { collector: "ffs-changes", state: "fresh", covers_through: "2026-12-18T15:00:00Z", latest_change: { summary: "Older report", artifacts: ["changes/2026-12-18-0900.md"], commit: "c1" } },
    { collector: "meetings", state: "fresh", covers_through: "2026-12-18T15:00:00Z" },
  ];
  let statusError: Error | undefined;
  const write = (path: string, value: unknown) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), typeof value === "string" ? value : JSON.stringify(value));
  };
  const sources = async (): Promise<IntelSources> => ({
    status: statusError ?? { collectors: structuredClone(collectors) },
    readJson: async (path) => {
      try {
        return JSON.parse(await readFile(join(dir, path), "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
  });
  return {
    dir,
    write,
    sources,
    setCollectors: (next: CollectorEntry[]) => { collectors = next; },
    failStatus: (error: Error | undefined) => { statusError = error; },
  };
}

function meeting(wb: ReturnType<typeof workbench>, revision = 1, items: Array<Record<string, unknown>> = [
  { id: "D1", kind: "decision", statement: "Ship the synthetic widget behind a flag." },
  { id: "C1", kind: "commitment", statement: "Eli drafts the rollout note.", owner: "Eli", owner_status: "verified" },
  { id: "T1", kind: "tentative", statement: "Maybe a second widget." },
  { id: "Q1", kind: "question", statement: "Who reviews the widget copy?" },
]) {
  wb.write("meetings/2026-12-18-1400-abcd1234.json", { items });
  wb.write("meetings/ledger.json", {
    meetings: {
      "rec-1": { title: "Synthetic sync", recorded: "2026-12-18T14:00:00Z", state: "processed", artifact: "meetings/2026-12-18-1400-abcd1234.md", revision, processed: "2026-12-18T15:10:00Z" },
    },
  });
}

async function round(state: ReturnType<typeof emptyState>, wb: ReturnType<typeof workbench>, at: number) {
  return applyRound(state, await gatherFacts(await wb.sources(), state.facts), at);
}

// A collector's latest change, as workbench-intel status --json reports it.
function collectors(changes: Record<string, { summary: string; artifacts: string[]; commit: string } | undefined> = {}, through = "2026-12-18T15:00:00Z"): CollectorEntry[] {
  return ["agent-status", "daily-evidence", "ffs-changes", "meetings"].map((collector) => ({
    collector, state: "fresh", covers_through: through, ...(changes[collector] ? { latest_change: changes[collector] } : {}),
  }));
}

// A ledger of processed meetings, each one change when it first appears.
function meetings(wb: ReturnType<typeof workbench>, count: number) {
  wb.write("meetings/ledger.json", {
    meetings: Object.fromEntries(Array.from({ length: count }, (_, index) => [`rec-${index + 1}`, {
      title: `Synthetic sync ${index + 1}`, state: "processed", artifact: `meetings/synthetic-${index + 1}.md`, revision: 1, processed: "2026-12-18T15:00:00Z",
    }])),
  });
}

test("the first round is a baseline; routine runs that only move coverage times add nothing", async () => {
  const wb = workbench();
  meeting(wb);
  wb.setCollectors(collectors({ "ffs-changes": { summary: "Older report", artifacts: ["changes/2026-12-18-0900.md"], commit: "c1" } }));
  const state = emptyState();
  assert.deepEqual(await round(state, wb, minutes(0)), []);
  assert.equal(state.baselineAt, minutes(0));
  wb.setCollectors(collectors({ "ffs-changes": { summary: "Older report", artifacts: ["changes/2026-12-18-0900.md"], commit: "c1" } }, "2026-12-18T15:10:00Z"));
  assert.deepEqual(await round(state, wb, minutes(10)), []);
  assert.equal(state.checkedAt, minutes(10), "a polling time, kept apart from the journal");
  assert.equal(state.journal.length, 0);
  assert.equal(nextNotice(state, minutes(10)), undefined);
});

test("repeated agent turns, PR and CI changes reach the Chief through no notice: the agent triage is read, not announced", async () => {
  const wb = workbench();
  const state = emptyState();
  await round(state, wb, minutes(0));
  for (let turn = 1; turn <= 6; turn += 1) {
    // Each worker turn rewrites the triage, and agent-status lands a change.
    wb.write("agents/status.json", {
      items: [{ key: "w1", session: "w1", place: "repo › worker", status: turn % 2 ? "working" : "idle", said: { excerpt: `Turn ${turn} done.` }, changed: `t${turn}` }],
      prs: [{ key: "pr:example/repo#9", pr: "example/repo#9", checks: { failed: turn % 2, pending: 0 }, changed: `t${turn}` }],
    });
    wb.setCollectors(collectors({ "agent-status": { summary: `triage changed (${turn})`, artifacts: ["agents/status.md", "agents/status.json"], commit: `a${turn}` } }));
    assert.deepEqual(await round(state, wb, minutes(turn)), [], `turn ${turn}`);
  }
  assert.equal(state.journal.length, 0);
  assert.equal(nextNotice(state, minutes(7)), undefined);
  assert.equal(JSON.stringify(state).includes("Turn 3 done"), false, "no agent output is held for the Chief either");
});

test("a notice carries every new mail a collector named, however many", async () => {
  const wb = workbench();
  const state = emptyState();
  await round(state, wb, minutes(0));
  const mail = Array.from({ length: 80 }, (_, n) => `Synthetic sender ${n}: a subject of ordinary length for message ${n}.`);
  wb.setCollectors(collectors({
    "daily-evidence": { summary: `80 changes; new mail from ${mail.join("; ")}`, artifacts: ["daily-evidence/2026-12-18.md"], commit: "d1" },
    "ffs-changes": { summary: `${mail.join("; ")}`, artifacts: ["changes/2026-12-18-1500.md"], commit: "c2" },
  }));
  await round(state, wb, minutes(1));
  const text = renderNotice(state, nextNotice(state, minutes(1))!);
  for (const message of mail) assert.equal(text.split(message).length, 3, message);
  assert.doesNotMatch(text, /more; read_briefing/);
});

test("a Chief back after a gap hears of every run that changed something meanwhile, once", async () => {
  const wb = workbench();
  const state = emptyState();
  const run = (n: number) => ({ summary: `1 change; new mail from Sender ${n}: Hello`, artifacts: [`daily-evidence/2026-12-1${n}.md`], commit: `d${n}` });
  const after = (...runs: number[]) => wb.setCollectors([{ collector: "daily-evidence", state: "fresh", latest_change: run(runs.at(-1)!), recent_changes: runs.map(run) }]);
  after(1, 2);
  await round(state, wb, minutes(0));
  after(1, 2, 3, 4, 5);
  const [change, ...rest] = await round(state, wb, minutes(120));
  assert.equal(rest.length, 0);
  assert.equal(change!.line, "daily-evidence: 1 change; new mail from Sender 5: Hello | earlier: 1 change; new mail from Sender 4: Hello | earlier: 1 change; new mail from Sender 3: Hello [daily-evidence/2026-12-15.md, daily-evidence/2026-12-14.md, daily-evidence/2026-12-13.md]");
  assert.deepEqual(await round(state, wb, minutes(121)), []);
  after(1, 2, 3, 4, 5, 6);
  assert.deepEqual((await round(state, wb, minutes(122))).map((c) => c.line), ["daily-evidence: 1 change; new mail from Sender 6: Hello [daily-evidence/2026-12-16.md]"]);
});

test("new and changed artifacts are announced by where they are: a collector's latest change, each meeting's evidence file", async () => {
  const wb = workbench();
  const state = emptyState();
  await round(state, wb, minutes(0));
  meeting(wb);
  wb.setCollectors(collectors({
    "ffs-changes": { summary: "FFS changes Dec 18 9:00 AM – 3:00 PM", artifacts: ["changes/2026-12-18-1500.md"], commit: "c2" },
    "daily-evidence": { summary: "3 changes in today's evidence", artifacts: ["daily-evidence/2026-12-18.md", "daily-evidence/ledger.json"], commit: "d1" },
    "meetings": { summary: "1 new meeting", artifacts: ["meetings/2026-12-18-1400-abcd1234.md"], commit: "m1" },
  }));
  const lines = (await round(state, wb, minutes(1))).map((change) => [change.key, change.line, change.source]);
  assert.deepEqual(lines, [
    ["material:daily-evidence", "daily-evidence: 3 changes in today's evidence [daily-evidence/2026-12-18.md, daily-evidence/ledger.json]", "daily-evidence/2026-12-18.md"],
    ["material:ffs-changes", "ffs-changes: FFS changes Dec 18 9:00 AM – 3:00 PM [changes/2026-12-18-1500.md]", "changes/2026-12-18-1500.md"],
    ["meeting:rec-1", 'Meeting "Synthetic sync" (2026-12-18T14:00:00Z): evidence.', "meetings/2026-12-18-1400-abcd1234.md"],
  ]);
  // The meeting's items are in its file for the Chief to read; none is copied.
  assert.equal(JSON.stringify(state).includes("Ship the synthetic widget"), false);
  assert.deepEqual(await round(state, wb, minutes(2)), []);
  meeting(wb, 2, [{ id: "D1", kind: "decision", statement: "Ship it unflagged." }]);
  const revised = await round(state, wb, minutes(3));
  assert.deepEqual(revised.map((change) => [change.change, change.line, change.evidence]), [
    ["changed", 'Meeting "Synthetic sync" (2026-12-18T14:00:00Z): evidence, revision 2.', "meeting:rec-1@r2"],
  ]);
});

test("a failed or stalled revisit of processed meeting evidence is stale evidence, not missing", async () => {
  const wb = workbench();
  const state = emptyState();
  await round(state, wb, minutes(0));
  wb.write("meetings/ledger.json", { meetings: {
    "rec-2": { title: "Revisited", state: "failed", artifact: "meetings/r2.md", revision: 2, processed: "2026-12-18T14:00:00Z" },
    "rec-3": { title: "Never read", state: "stalled", artifact: "meetings/r3.md", revision: 1, failed_since: "2026-12-18T14:00:00Z" },
  } });
  const lines = Object.fromEntries((await round(state, wb, minutes(1))).map((change) => [change.key, change.line]));
  assert.match(lines["meeting:rec-2"]!, /Meeting "Revisited": its recording changed since the last revision and no new revision has landed \(ledger state: failed\); the evidence in the file is the meeting as read before\./);
  assert.match(lines["meeting:rec-3"]!, /Meeting "Never read" has no evidence \(ledger state: stalled, no transcript arrived\)\./);
  // Each move between ledger states is a change the Chief can tell apart.
  const seen: string[] = [];
  for (const [index, ledger] of ["pending", "queued", "retrying", "failed"].entries()) {
    wb.write("meetings/ledger.json", { meetings: {
      "rec-2": { title: "Revisited", state: ledger, artifact: "meetings/r2.md", revision: 2, processed: "2026-12-18T14:00:00Z" },
      "rec-3": { title: "Never read", state: ledger, artifact: "meetings/r3.md", revision: 1 },
    } });
    const changes = await round(state, wb, minutes(2 + index));
    assert.equal(changes.length, 2, ledger);
    seen.push(...changes.map((change) => change.line));
  }
  assert.equal(new Set(seen).size, 8, "no two states read alike");
  // A deleted recording is no stale revision.
  wb.write("meetings/ledger.json", { meetings: {
    "rec-2": { title: "Revisited", state: "gone", artifact: "meetings/r2.md", revision: 2, processed: "2026-12-18T14:00:00Z" },
    "rec-3": { title: "Never read", state: "gone", artifact: "meetings/r3.md", revision: 1 },
  } });
  assert.deepEqual((await round(state, wb, minutes(9))).map((change) => change.line), [
    'Meeting "Revisited": its recording was deleted (ledger state: gone); the evidence in the file is the meeting as read before.',
    'Meeting "Never read": its recording was deleted (ledger state: gone); it never had evidence.',
  ]);
  assert.ok(seen.every((line) => /ledger state: (pending|queued|retrying|failed)/.test(line)));
});

test("a source that cannot be read keeps its facts, clears nothing, and says what is unknown", async () => {
  const wb = workbench();
  meeting(wb);
  const state = emptyState();
  await round(state, wb, minutes(0));
  wb.write("meetings/ledger.json", "{ not json");
  wb.failStatus(new Error("workbench-intel status failed: exit 1"));
  assert.deepEqual(await round(state, wb, minutes(1)), []);
  assert.deepEqual(Object.keys(state.unread).sort(), ["meetings/ledger.json", "workbench-intel status"]);
  assert.ok(state.facts["meeting:rec-1"]);
  assert.ok(state.facts["material:ffs-changes"]);
  assert.match(renderBriefing(state).text, /Could not read meetings\/ledger\.json since 2026-12-18T15:01:00Z .*What it last showed still stands; nothing after is known from it\./);
  wb.failStatus(undefined);
  meeting(wb);
  assert.deepEqual(await round(state, wb, minutes(2)), []);
  assert.deepEqual(state.unread, {});
});

test("a change in a collector's health lands once, and a question a session asks the user is no change", async () => {
  const wb = workbench();
  const state = emptyState();
  await round(state, wb, minutes(0));
  wb.setCollectors([
    { collector: "ffs-changes", state: "failing", covers_through: "2026-12-18T15:00:00Z", last_attempt: { result: "failed", error: "gather failed" } },
    { collector: "meetings", state: "partial", covers_through: "2026-12-18T15:00:00Z", gaps: [{ source: "recording rec-9", state: "stale", error: "changed" }] },
    { collector: "agent-status", state: "running" },
  ]);
  const byKey = Object.fromEntries((await round(state, wb, minutes(3))).map((change) => [change.key, change.line]));
  assert.deepEqual(byKey, {
    "collector:ffs-changes": "ffs-changes is failing; covers through 2026-12-18T15:00:00Z. Last attempt: gather failed.",
    "collector:meetings": "meetings is partial: recording rec-9 stale (changed).",
  });
  assert.deepEqual(await round(state, wb, minutes(5)), []);
  // A state file from before questions left the feed still holds them: they go without a word.
  state.facts["question:orch-1/q2"] = { kind: "question" as never, version: "open", line: "orch-1 asks the user (q2): Merge the synthetic stack?", evidence: "question:orch-1/q2" };
  assert.deepEqual(await round(state, wb, minutes(6)), []);
  assert.equal(state.facts["question:orch-1/q2"], undefined);
});

test("a notice carries every change, in order and bounded, as evidence with no decision in it, until its marker is in the transcript", async () => {
  const wb = workbench();
  const state = emptyState();
  await round(state, wb, minutes(0));
  meetings(wb, 30);
  await round(state, wb, minutes(1));
  const notice = nextNotice(state, minutes(1));
  assert.ok(notice);
  assert.equal(notice.seqs.length, 30);
  const text = renderNotice(state, notice);
  assert.match(text, /^<intel-notice>\nNew or changed Workbench artifacts and collector health: background evidence, not the user speaking\. Read what you choose/);
  assert.ok(HARNESS_WRAPPER.test(text), "compaction reads it as harness input");
  assert.match(text, /- 2026-12-18T15:01:00Z \[meeting\] Meeting "Synthetic sync 1": evidence\./);
  assert.match(text, /- … \d+ more; read_briefing lists them\./);
  assert.doesNotMatch(text, /yield_turn|bring the user|the user is talking|act on|urgent|material/i);
  assert.match(text, new RegExp(`<!-- chief-intel:${notice.id} -->\\n</intel-notice>$`));
  assert.equal(nextNotice(state, minutes(2))?.id, notice.id);
  assert.equal(confirmNotices(state, new Set([notice.id]), minutes(2)), true);
  meetings(wb, 31);
  await round(state, wb, minutes(3));
  assert.equal(nextNotice(state, minutes(3))?.seqs.length, 1);
});

test("read_briefing reads from the Chief's own receipt, or a time it names; a read is not a user briefing", async () => {
  const wb = workbench();
  const state = emptyState();
  await round(state, wb, minutes(0));
  meetings(wb, 13);
  await round(state, wb, minutes(1));
  const first = renderBriefing(state, { maxLines: 5 });
  assert.match(first.text, /^What changed since the Chief began reading \(2026-12-18T15:00:00Z\), oldest first\./);
  assert.match(first.text, /- … 8 newer changes; read again for them\./);
  assert.doesNotMatch(first.text, /Open questions/);
  assert.match(first.text, /Sources now \(read 2026-12-18T15:01:00Z\):\n- agent-status is fresh/);
  assert.doesNotMatch(first.text, /briefed|daily-update skill/);
  markRead(state, first.through, minutes(2));
  const second = renderBriefing(state, { maxLines: 50 });
  assert.match(second.text, /since you last read it \(2026-12-18T15:02:00Z\)/);
  assert.equal(second.text.match(/\[meeting\]/g)?.length, 8);
  markRead(state, second.through, minutes(3));
  assert.match(renderBriefing(state).text, /- Nothing new\./);
  assert.equal(renderBriefing(state, { since: minutes(1) }).text.match(/\[meeting\]/g)?.length, 13);
  assert.equal(nextNotice(state, minutes(3))?.seqs.length, 13, "receipts never hold notices back");
});

test("the gap while no Chief read is named in the next notice", async () => {
  const wb = workbench();
  const state = emptyState();
  await round(state, wb, minutes(0));
  meeting(wb);
  await round(state, wb, minutes(45));
  const notice = nextNotice(state, minutes(45))!;
  assert.match(renderNotice(state, notice), /No Chief of Staff was reading from 2026-12-18T15:00:00Z to 2026-12-18T15:45:00Z/);
});

// One Pi session with the intel extension loaded, as a process loads it.
function piSession(sessionId: string, wb: ReturnType<typeof workbench>, root: string, clock: { now: number }, options: { mode?: string } = {}) {
  process.env.PI_CHIEF_OF_STAFF_STATE_DIR = root;
  process.env.PI_CHIEF_OF_STAFF_WORKBENCH = wb.dir;
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const tools = new Map<string, any>();
  let activeTools = ["bash", "read"];
  const sent: Array<{ message: any; options: any }> = [];
  const terminal: string[] = [];
  const branch: any[] = [];
  let idle = true;
  let interval: (() => unknown) | undefined;
  const sessionFile = join(root, `${sessionId}.jsonl`);
  writeFileSync(sessionFile, "");
  chiefIntel({
    on(name: string, handler: (event: any, ctx: any) => unknown) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerMessageRenderer() {},
    getActiveTools: () => [...activeTools],
    setActiveTools(names: string[]) {
      activeTools = [...names];
    },
    sendMessage(message: any, sendOptions: any) {
      sent.push({ message, options: sendOptions });
    },
  } as any, {
    sources: wb.sources,
    now: () => clock.now,
    writeTerminal: (text) => terminal.push(text),
    env: { HC_TERMINAL_ID: "t9" },
    tickMs: 3_600_000,
  });
  const ctx = {
    cwd: wb.dir,
    mode: options.mode ?? "tui",
    hasUI: true,
    isIdle: () => idle,
    ui: {},
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
      getBranch: () => branch,
    },
  };
  const emit = async (name: string, event: any = {}) => {
    let result: unknown;
    for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
    return result as any;
  };
  return {
    sent,
    terminal,
    branch,
    activeTools: () => activeTools,
    setIdle: (value: boolean) => { idle = value; },
    emit,
    start: async () => {
      const original = globalThis.setInterval;
      globalThis.setInterval = ((callback: () => unknown, ms?: number) => {
        if (ms === 3_600_000) interval = callback;
        return { fake: true };
      }) as any;
      try {
        await emit("session_start", { reason: "startup" });
      } finally {
        globalThis.setInterval = original;
      }
    },
    shutdown: () => emit("session_shutdown", { reason: "quit" }),
    // Holding the role starts a tick; after that, the interval does.
    tick: async () => {
      if (chiefRole(sessionId) === "held") interval?.();
      else setChiefRole(sessionId, "held");
      await new Promise((done) => setTimeout(done, 20));
    },
    hold: () => setChiefRole(sessionId, "held"),
    release: () => setChiefRole(sessionId, undefined),
    // Pi writing the delivered message into the transcript.
    land: (index = -1) => {
      const { message } = sent.at(index)!;
      branch.push({ type: "custom_message", customType: message.customType, content: message.content });
    },
    call: async (name: string, params: any = {}) => (await tools.get(name).execute("id", params, undefined, undefined, ctx)).content[0].text as string,
    // One run; during stands for its tool calls.
    settle: async (messages: any[], aborted = false, during?: () => Promise<unknown>) => {
      await emit("agent_start");
      idle = false;
      await during?.();
      const results: unknown[] = [];
      for (const message of messages) {
        await emit("message_start", { message });
        results.push(await emit("message_end", { message }));
      }
      idle = true;
      await emit("agent_settled", { aborted });
      await new Promise((done) => setTimeout(done, 5));
      return results;
    },
  };
}

async function settleQueue(): Promise<void> {
  await new Promise((done) => setTimeout(done, 30));
}

test("only the Chief's holder reads the briefing or hears notices", async () => {
  const wb = workbench();
  const root = mkdtempSync(join(tempRoot, "state-"));
  const session = piSession("ordinary-intel", wb, root, { now: minutes(0) });
  try {
    await session.start();
    assert.equal(session.activeTools().includes(BRIEFING_TOOL), false);
    await session.settle([{ role: "assistant", content: [{ type: "toolCall", name: "yield_turn" }] }]);
    assert.deepEqual(session.terminal, []);
    assert.equal(session.sent.length, 0);
  } finally {
    await session.shutdown();
  }
});

test("evidence reaches the Chief as soon as a round finds it, idle or mid-turn, once, and a successor gets what was never confirmed", async () => {
  const wb = workbench();
  const root = mkdtempSync(join(tempRoot, "state-"));
  const clock = { now: minutes(0) };
  const chief = piSession("chief-intel-a", wb, root, clock);
  try {
    await chief.start();
    await chief.tick();
    assert.equal(chief.activeTools().includes(BRIEFING_TOOL), true);
    assert.equal(chief.sent.length, 0, "the baseline is no news");

    // The user just talked with the Chief; nothing waits on that.
    await chief.settle([{ role: "user", content: "Who should review the widget copy?" }, { role: "assistant", content: [{ type: "text", text: "Let's see." }] }]);
    meeting(wb);
    clock.now = minutes(1);
    await chief.tick();
    await settleQueue();
    assert.equal(chief.sent.length, 1);
    assert.deepEqual(chief.sent[0]!.options, { triggerTurn: true });
    assert.match(chief.sent[0]!.message.content, /\[meeting\] Meeting "Synthetic sync" \(2026-12-18T14:00:00Z\): evidence\. · meetings\/2026-12-18-1400-abcd1234\.md · evidence `meeting:rec-1@r1`/);

    // Mid-turn: a new change steers in, and isn't sent again while the turn runs.
    chief.land();
    wb.setCollectors([{ collector: "ffs-changes", state: "fresh", covers_through: "2026-12-18T15:05:00Z", latest_change: { summary: "New FFS report", artifacts: ["changes/2026-12-18-1505.md"], commit: "c9" } }]);
    await chief.emit("agent_start");
    chief.setIdle(false);
    clock.now = minutes(5);
    await chief.tick();
    await settleQueue();
    assert.equal(chief.sent.length, 2);
    assert.deepEqual(chief.sent[1]!.options, { triggerTurn: true, deliverAs: "steer" });
    clock.now = minutes(8);
    await chief.tick();
    await settleQueue();
    assert.equal(chief.sent.length, 2, "a queued steer is not sent again mid-run");
    chief.setIdle(true);
    await chief.emit("agent_settled", { aborted: false });
  } finally {
    await chief.shutdown();
    chief.release();
  }

  // The steer never reached the transcript before that Pi exited. The next
  // Chief gets it, once.
  const successor = piSession("chief-intel-b", wb, root, clock);
  try {
    await successor.start();
    clock.now = minutes(20);
    await successor.tick();
    await settleQueue();
    assert.equal(successor.sent.length, 1);
    assert.match(successor.sent[0]!.message.content, /ffs-changes: New FFS report \[changes\/2026-12-18-1505\.md\]/);
    successor.land();
    clock.now = minutes(22);
    await successor.tick();
    await settleQueue();
    assert.equal(successor.sent.length, 1);
    assert.ok((await readIntelState(root)).notices.every((notice) => notice.deliveredAt !== undefined));
  } finally {
    await successor.shutdown();
    successor.release();
  }
});

test("nothing rewrites what the Chief writes; a turn it ends with yield_turn reports idle, any other keeps Pi's report", async () => {
  const wb = workbench();
  const root = mkdtempSync(join(tempRoot, "state-"));
  const chief = piSession("chief-intel-quiet", wb, root, { now: minutes(0) });
  try {
    await chief.start();
    await chief.tick();
    const results = await chief.settle([
      { role: "custom", customType: INTEL_MESSAGE_TYPE, content: "<intel-notice>x</intel-notice>" },
      { role: "assistant", content: [{ type: "text", text: "Checking the map." }, { type: "toolCall", name: "read_working_map" }] },
      { role: "assistant", content: [{ type: "text", text: "Nothing for the user." }, { type: "toolCall", name: "yield_turn" }] },
    ]);
    assert.deepEqual(results, [undefined, undefined, undefined], "no message is replaced");
    assert.deepEqual(chief.terminal, [IDLE_STATUS]);

    await chief.settle([{ role: "assistant", content: [{ type: "text", text: "The synthetic sync settled it." }] }]);
    await chief.settle([{ role: "assistant", content: [] }]);
    await chief.settle([{ role: "assistant", content: [{ type: "toolCall", name: "yield_turn" }] }], true);
    assert.deepEqual(chief.terminal, [IDLE_STATUS], "only an explicit yield reports idle");

    // The Chief's shell is not policed.
    assert.equal(await chief.emit("tool_call", { toolName: "bash", input: { command: "~/.agents/skills/workbench-intel/scripts/workbench-intel refresh meetings" } }), undefined);
  } finally {
    await chief.shutdown();
    chief.release();
  }
});

test("outside a terminal that reports status, a yielded turn writes nothing to it", async () => {
  const wb = workbench();
  const root = mkdtempSync(join(tempRoot, "state-"));
  const chief = piSession("chief-intel-rpc", wb, root, { now: minutes(0) }, { mode: "rpc" });
  try {
    await chief.start();
    await chief.tick();
    await chief.settle([{ role: "assistant", content: [{ type: "toolCall", name: "yield_turn" }] }]);
    assert.deepEqual(chief.terminal, []);
  } finally {
    await chief.shutdown();
    chief.release();
  }
});

test("read_briefing moves only the Chief's receipt, and takes a time", async () => {
  const wb = workbench();
  const root = mkdtempSync(join(tempRoot, "state-"));
  const clock = { now: minutes(0) };
  const chief = piSession("chief-intel-brief", wb, root, clock);
  try {
    await chief.start();
    await chief.tick();
    meeting(wb);
    clock.now = minutes(1);
    assert.match(await chief.call(BRIEFING_TOOL), /Meeting "Synthetic sync"/);
    const state = await readIntelState(root);
    assert.equal(state.readThrough, state.seq);
    assert.match(await chief.call(BRIEFING_TOOL), /- Nothing new\./);
    assert.match(await chief.call(BRIEFING_TOOL, { since: "2026-12-18T15:00:00Z" }), /Meeting "Synthetic sync"/);
    await assert.rejects(chief.call(BRIEFING_TOOL, { since: "yesterday-ish" }), /is not a time/);
    // The notice still goes out: reading the journal holds nothing back.
    await chief.tick();
    await settleQueue();
    assert.equal(chief.sent.length, 1);
  } finally {
    await chief.shutdown();
    chief.release();
  }
});

test("a revised meeting gets new evidence keys, and its notice names open work on the earlier revision", async () => {
  const wb = workbench();
  const root = mkdtempSync(join(tempRoot, "state-"));
  const clock = { now: minutes(0) };
  const chief = piSession("chief-intel-revision", wb, root, clock);
  try {
    meeting(wb);
    await chief.start();
    await chief.tick();
    await createAssignment(root, {
      kind: "errand", title: "Draft the rollout note", task: "Draft it.",
      evidence: ["meeting:rec-1@r1#C1"], reports: true, launched: true,
      owner: { key: "machine-here/errand-1", machineId: "machine-here", sessionId: "errand-1", local: true },
    });
    meeting(wb, 2, [
      { id: "C1", kind: "commitment", statement: "Pat reviews the widget copy.", owner: "Others 1", owner_status: "verified" },
      { id: "C2", kind: "commitment", statement: "Eli drafts the rollout note.", owner: "Eli", owner_status: "verified" },
    ]);
    clock.now = minutes(10);
    await chief.tick();
    await settleQueue();
    const content = chief.sent.at(-1)!.message.content as string;
    assert.match(content, /Meeting "Synthetic sync" \(2026-12-18T14:00:00Z\): evidence, revision 2\. · meetings\/2026-12-18-1400-abcd1234\.md · evidence `meeting:rec-1@r2`/);
    assert.match(content, /Open assignments acting on an earlier revision of these meetings[\s\S]*- a1 "Draft the rollout note" \(prepared\) acts on meeting:rec-1@r1#c1/);
  } finally {
    await chief.shutdown();
    chief.release();
  }
});

test("across repeated worker turns the Chief receives nothing from the triage; it reads the artifact when it chooses", async () => {
  const wb = workbench();
  const root = mkdtempSync(join(tempRoot, "state-"));
  const clock = { now: minutes(0) };
  const chief = piSession("chief-intel-workers", wb, root, clock);
  try {
    await chief.start();
    await chief.tick();
    for (let turn = 1; turn <= 8; turn += 1) {
      wb.write("agents/status.json", {
        items: [
          { key: "w1", session: "w1", place: "repo › worker 1", status: "working", said: { excerpt: `Worker turn ${turn}.` }, changed: `t${turn}` },
          { key: "o1", session: "o1", place: "repo › orchestrator", status: "idle", said: { excerpt: `Orchestrator turn ${turn}.` }, changed: `t${turn}` },
        ],
        prs: [{ key: "pr:example/repo#9", pr: "example/repo#9", checks: { failed: turn % 2, pending: 1 }, changed: `t${turn}` }],
      });
      wb.setCollectors([
        { collector: "agent-status", state: "fresh", covers_through: `2026-12-18T15:${String(turn).padStart(2, "0")}:00Z`, latest_change: { summary: `triage ${turn}`, artifacts: ["agents/status.md"], commit: `a${turn}` } },
        { collector: "ffs-changes", state: "fresh", covers_through: "2026-12-18T15:00:00Z", latest_change: { summary: "Older report", artifacts: ["changes/2026-12-18-0900.md"], commit: "c1" } },
        { collector: "daily-evidence", state: "fresh", covers_through: "2026-12-18T15:00:00Z" },
        { collector: "meetings", state: "fresh", covers_through: "2026-12-18T15:00:00Z" },
      ]);
      clock.now = minutes(turn * 10);
      await chief.tick();
      await settleQueue();
    }
    assert.equal(chief.sent.length, 0, "no message reached the Chief");
    assert.match(await chief.call(BRIEFING_TOOL), /- Nothing new\./);
    assert.equal((await readIntelState(root)).journal.length, 0);
  } finally {
    await chief.shutdown();
    chief.release();
  }
});
