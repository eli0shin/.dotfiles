// Acceptance for map 002 (ticket 017): the Chief of Staff's role, working
// map, mail, assignments, hands-on handoffs and background evidence working
// together, the way one Pi process loads them (chief-of-staff/index.ts),
// across messages, compaction, restart and replacement. Each component's own
// tests cover its edge cases; these follow the user's journey through all of
// them at once.
//
// Everything is synthetic and isolated: temporary state roots, a synthetic
// Workbench, real Pi session files in a temporary directory, an in-process
// mail transport, a fake roster and launcher, and a fake `hc` on PATH that
// keeps terminal labels for the real pi-roster and agent-status collector.
// Nothing is sent, started, focused or labelled outside the test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, beforeEach } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";

import { readAssignment } from "../chief-of-staff/assignments.ts";
import chiefOfStaffExtension, { BECOME_TOOL, chiefOfStaffRole, MAP_MESSAGE_TYPE, READ_MAP_TOOL, STOP_TOOL, UPDATE_MAP_TOOL } from "../chief-of-staff/index.ts";
import { intelPath, readIntelState, type CollectorEntry, type IntelSources } from "../chief-of-staff/intel.ts";
import chiefIntel, { BRIEFING_TOOL, INTEL_MESSAGE_TYPE, workbenchSources } from "../chief-of-staff/intel-extension.ts";
import { exchange, readChiefMailState, sessionMailHistory, type ExchangeRequest } from "../chief-of-staff/mail.ts";
import chiefMail, {
  ASSIGN_TOOL,
  ASSIGNMENTS_TOOL,
  DIRECTION_TOOL,
  ERRAND_TOOL,
  LINK_TOOL,
  MESSAGE_TOOL,
  PEER_TOOL,
  RESOLVE_TOOL,
  type Roster,
  type RosterSession,
} from "../chief-of-staff/mail-extension.ts";
import type { MailTransport } from "../chief-of-staff/courier.ts";
import { IDLE_STATUS } from "../chief-of-staff/quiet.ts";
import { chiefRole, setCoordinationRole, setPrWatchHolds } from "../chief-of-staff/registry.ts";
import { handsOnLabelValue, HANDS_ON_LABEL } from "../hands-on/label.ts";
import { askQuestion, orchestrationDirectory, readQuestionHistory, sessionStore, writeAnswer, writeQuestion } from "../questions/store.ts";

const REPO = resolve(import.meta.dirname, "../../../../..");
const tempRoot = mkdtempSync(join(tmpdir(), "chief-acceptance-"));
const SAVED = ["HOME", "PATH", "HC_TERMINAL_ID", "PI_CHIEF_OF_STAFF_STATE_DIR", "PI_CHIEF_OF_STAFF_WORKBENCH", "PI_PR_WATCH_STATE_DIR"];
const savedEnv = Object.fromEntries(SAVED.map((name) => [name, process.env[name]]));
after(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

// The real role instructions, read from HOME as Pi reads them.
const home = mkdtempSync(join(tempRoot, "home-"));
const SKILL = readFileSync(join(REPO, "home/.agents/skills/chief-of-staff/SKILL.md"), "utf8");
mkdirSync(join(home, ".agents/skills/chief-of-staff"), { recursive: true });
writeFileSync(join(home, ".agents/skills/chief-of-staff/SKILL.md"), SKILL);
process.env.HOME = home;

// A fake herdr-core: `hc label` keeps labels per terminal, and `hc connect`
// answers pi-roster from them and from the terminals the test lists.
const hcState = join(tempRoot, "hc-state.json");
const bin = mkdtempSync(join(tempRoot, "bin-"));
writeFileSync(join(bin, "hc"), `#!/usr/bin/env python3
import fcntl, json, os, sys, tempfile
path = ${JSON.stringify(hcState)}
def save(state):
    # Complete JSON only: a reader never sees a truncated or partial file.
    fd, temporary = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".hc-state-")
    with os.fdopen(fd, "w") as handle:
        json.dump(state, handle)
    os.replace(temporary, path)
args = sys.argv[1:]
if args[:1] == ["label"]:
    # Labels from several Pi extensions land at once; herdr-core applies each
    # one, so each read-modify-write here holds the lock.
    lock = open(path + ".lock", "w")
    fcntl.flock(lock, fcntl.LOCK_EX)
state = json.load(open(path)) if os.path.exists(path) else {"terminals": {}, "layouts": {}}
if args[:1] == ["label"] and len(args) == 3:
    key, _, value = args[2].partition("=")
    labels = state["terminals"].setdefault(args[1], {"labels": {}})["labels"]
    state.setdefault("writes", []).append([args[1], key, value])
    if value:
        labels[key] = value
    else:
        labels.pop(key, None)
    save(state)
    sys.exit(0)
if args != ["connect"]:
    sys.exit(2)
for line in sys.stdin:
    request = json.loads(line)
    method = request["method"]
    reply = {"jsonrpc": "2.0", "id": request["id"]}
    if method == "server.status":
        reply["result"] = {"core": {"id": "core-here", "name": "here"}}
    elif method == "terminal.list":
        terminals = []
        for address, terminal in state["terminals"].items():
            row = {"address": address, "state": "live", "cwd": terminal.get("cwd", "/w"), "foreground": {"cwd": terminal.get("cwd", "/w")},
                   "turn": terminal.get("turn", 1), "status_ms": terminal.get("status_ms", 1000), "labels": terminal["labels"]}
            if terminal.get("pi"):
                row["status"] = {"app": "pi", "state": terminal["pi"], "msg": terminal.get("msg", "")}
            terminals.append(row)
        reply["result"] = {"terminals": terminals, "machines": [], "hidden_finished": 0}
    elif method == "doc.get":
        reply["result"] = {"value": state["layouts"].get(request.get("params", {}).get("on") or "", {"spaces": []}), "version": 1}
    else:
        reply["error"] = {"code": -32601, "message": "unexpected", "data": {"kind": "unexpected"}}
    print(json.dumps(reply), flush=True)
`);
chmodSync(join(bin, "hc"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;

// The test's own writes to the fake core's state, atomic like the fake hc's.
let hcWrites = 0;
function saveHcState(state: unknown): void {
  const temporary = join(dirname(hcState), `.hc-state-${process.pid}-${++hcWrites}.tmp`);
  writeFileSync(temporary, JSON.stringify(state));
  renameSync(temporary, hcState);
}

const HERE = "core-here";
const workbench = mkdtempSync(join(tempRoot, "workbench-"));
process.env.PI_CHIEF_OF_STAFF_WORKBENCH = workbench;
const elsewhere = mkdtempSync(join(tempRoot, "repo-"));
let stateRoot = "";
let sessionsDir = "";
beforeEach(() => {
  stateRoot = mkdtempSync(join(tempRoot, "state-"));
  process.env.PI_CHIEF_OF_STAFF_STATE_DIR = stateRoot;
  process.env.PI_PR_WATCH_STATE_DIR = mkdtempSync(join(tempRoot, "pr-watch-"));
  sessionsDir = mkdtempSync(join(tempRoot, "sessions-"));
  saveHcState({ terminals: {}, layouts: {} });
});

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const pause = (ms = 25) => new Promise((done) => setTimeout(done, ms));
// Waits for work an interval started in the background, such as a status read.
async function eventually(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, `never: ${what}`);
    await pause(20);
  }
}

// --- The synthetic Workbench the collectors would leave --------------------------------

function synthWorkbench() {
  const files = new Map<string, unknown>();
  let collectors: CollectorEntry[] = ["agent-status", "daily-evidence", "ffs-changes", "meetings"].map((collector) => ({
    collector, state: "fresh", covers_through: "2026-12-18T15:00:00Z",
  }));
  return {
    files,
    sources: async (): Promise<IntelSources> => ({
      status: { collectors: structuredClone(collectors) },
      readJson: async (path) => structuredClone(files.get(path)),
      questions: [],
    }),
    collector(name: string, change: Partial<CollectorEntry>) {
      collectors = collectors.map((entry) => (entry.collector === name ? { ...entry, ...change } : entry));
    },
    meeting(revision: number, title = "Synthetic widget sync") {
      files.set("meetings/ledger.json", {
        meetings: { "rec-w": { title, recorded: "2026-12-18T14:00:00Z", state: "processed", artifact: "meetings/2026-12-18-1400-w.md", revision, processed: "2026-12-18T15:10:00Z" } },
      });
    },
  };
}

// --- One Pi process for one session --------------------------------------------------

type Machine = { roster: Roster; launched: string[] };

function machine(): Machine {
  return {
    roster: { complete: true, machines: [{ name: null, id: HERE, local: true, state: "connected", sessions_known: true }], sessions: [] },
    launched: [],
  };
}

function rosterRow(sessionId: string, terminal: string, fields: Partial<RosterSession> = {}): RosterSession {
  return {
    id: `${HERE}/${terminal}`,
    session: { key: `${HERE}/${sessionId}`, id: sessionId, file: `/sessions/${sessionId}.jsonl` },
    machine: { name: null, id: HERE, local: true },
    terminal,
    this: false,
    role: "independent",
    orchestration: null,
    ticket: null,
    title: null,
    cwd: elsewhere,
    place: { workspace: "synthetic", tab: terminal },
    status: { state: "idle" },
    warnings: [],
    ...fields,
  };
}

const inProcess: MailTransport = {
  async exchange(_machine, request) {
    return JSON.parse(JSON.stringify(await exchange(stateRoot, JSON.parse(JSON.stringify(request)) as ExchangeRequest)));
  },
};

type Received = { customType: string; content: string; options: any };

// The intel state file's identity: each write replaces it.
function written(): string | undefined {
  const info = statSync(intelPath(stateRoot), { throwIfNoEntry: false });
  return info ? `${info.ino}:${info.mtimeMs}` : undefined;
}

// Loads the role, the mail and the intel in the order index.ts does, with
// test doubles for what reaches outside the process. `session` is the real
// Pi transcript: what Pi writes, the extensions read back.
function pi(options: {
  session: SessionManager;
  cwd: string;
  at: Machine;
  wb: ReturnType<typeof synthWorkbench>;
  clock: { now: number };
  terminal?: string;
  newSessionId?: () => string;
  // The real workbench-intel status and Workbench files, instead of the synthetic sources.
  realSources?: boolean;
}) {
  const { session } = options;
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const tools = new Map<string, any>();
  let activeTools = ["bash", "read"];
  const received: Received[] = [];
  const terminalOutput: string[] = [];
  const intervals: Array<() => unknown> = [];
  let idle = true;
  const api = {
    on: (name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerTool(tool: any) {
      tools.set(tool.name, tool);
      activeTools.push(tool.name);
    },
    registerMessageRenderer() {},
    getActiveTools: () => [...activeTools],
    setActiveTools(names: string[]) {
      activeTools = [...names];
    },
    getSettings: () => ({}),
    // Pi writes a delivered custom message into the transcript.
    sendMessage(message: any, sendOptions: any) {
      received.push({ customType: message.customType, content: message.content, options: sendOptions });
      session.appendCustomMessageEntry(message.customType, message.content, message.display ?? true, message.details);
    },
  } as any;
  chiefOfStaffRole(api);
  chiefMail(api, {
    root: () => stateRoot,
    roster: async () => structuredClone(options.at.roster),
    transport: () => inProcess,
    remoteIntervalMs: 0,
    livenessIntervalMs: 0,
    launchGraceMs: 0,
    launcher: async (spec) => {
      options.at.launched.push(spec.sessionId);
      return { terminal: `t${40 + options.at.launched.length}`, spaceId: "sp-errands", tabId: `tb-${options.at.launched.length}`, placed: true };
    },
    focus: async () => {
      throw new Error("no focus moves in acceptance");
    },
    newSessionId: options.newSessionId ?? (() => "unused"),
    home: () => home,
  });
  // Each evidence round starts by reading its sources and ends by writing
  // the intel state; rounds run one at a time.
  const rounds: Array<string | undefined> = [];
  chiefIntel(api, {
    sources: () => {
      rounds.push(written());
      return options.realSources ? workbenchSources() : options.wb.sources();
    },
    now: () => options.clock.now,
    writeTerminal: (text) => terminalOutput.push(text),
    env: { HC_TERMINAL_ID: options.terminal ?? "t-chief" },
    tickMs: 3_600_000,
  });
  const ctx: any = {
    cwd: options.cwd,
    mode: "tui",
    hasUI: true,
    isIdle: () => idle,
    ui: { notify() {}, setStatus() {} },
    sessionManager: session,
  };
  const emit = async (name: string, event: any = {}) => {
    let result: unknown;
    for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
    return result as any;
  };
  async function withTimers<T>(action: () => Promise<T>): Promise<T> {
    const original = globalThis.setInterval;
    globalThis.setInterval = ((callback: () => unknown) => {
      intervals.push(callback);
      return { unref() {} };
    }) as any;
    try {
      return await action();
    } finally {
      globalThis.setInterval = original;
    }
  }
  let calls = 0;
  const assistant = (content: any[], stopReason = "stop") => {
    const message = { role: "assistant", content, api: "anthropic-messages", provider: "synthetic", model: "synthetic", usage, stopReason, timestamp: Date.now() };
    session.appendMessage(message as any);
    return message;
  };
  return {
    session,
    received,
    terminalOutput,
    id: session.getSessionId(),
    activeTools: () => [...activeTools],
    texts: (type?: string) => received.filter((item) => !type || item.customType === type).map((item) => item.content),
    async start() {
      const previous = process.env.HC_TERMINAL_ID;
      if (options.terminal) process.env.HC_TERMINAL_ID = options.terminal;
      try {
        await withTimers(() => emit("session_start", { reason: "startup" }));
      } finally {
        if (previous === undefined) delete process.env.HC_TERMINAL_ID;
        else process.env.HC_TERMINAL_ID = previous;
      }
      await pause();
    },
    shutdown: async (reason = "quit") => {
      await emit("session_shutdown", { reason });
      await pause();
    },
    // Every interval the extensions started: the role check, the mail
    // courier, and the background evidence round.
    // The evidence round runs in the background: for the holder, wait until
    // the round this tick started has read its sources and written its state.
    async tick() {
      const holds = chiefRole(session.getSessionId()) === "held";
      const round = rounds.length;
      for (const interval of intervals) await withTimers(async () => interval());
      if (holds) {
        await eventually(() => rounds.length > round, "the evidence round to start");
        // Rounds are serialized, so the latest one to start finishes last.
        await eventually(() => written() !== rounds.at(-1), "the evidence round to finish");
      }
      await pause();
    },
    // The model calls a tool: the call is saved first, its result after.
    async call(name: string, params: Record<string, unknown> = {}): Promise<string> {
      const tool = tools.get(name);
      assert.ok(tool, `${name} must be registered`);
      assert.ok(activeTools.includes(name), `${name} must be active here`);
      const id = `call-${++calls}`;
      assistant([{ type: "toolCall", id, name, arguments: params }], "toolUse");
      const result: any = await withTimers(() => tool.execute(id, params, undefined, undefined, ctx));
      const text = result.content[0].text as string;
      session.appendMessage({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError: false, timestamp: Date.now() } as any);
      return text;
    },
    // One run. `user` is what the user typed (absent for a turn harness
    // input started); `during` stands for the run's tool calls, while
    // messages may steer in; `reply` is how it ends, or a yield_turn call.
    async run(turn: { user?: string; during?: () => Promise<unknown>; reply?: string; yields?: boolean }) {
      await emit("agent_start");
      idle = false;
      if (turn.user) session.appendMessage({ role: "user", content: turn.user, timestamp: Date.now() } as any);
      await turn.during?.();
      const message = assistant(turn.yields
        ? [{ type: "toolCall", id: `yield-${++calls}`, name: "yield_turn", arguments: {} }]
        : [{ type: "text", text: turn.reply ?? "" }], turn.yields ? "toolUse" : "stop");
      await emit("message_end", { message });
      idle = true;
      await emit("agent_settled", { aborted: false });
      await pause();
    },
    sections: async () => {
      const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
      await emit("before_agent_start", event);
      return event.systemPromptOptions.sections;
    },
    compact: () => emit("session_compact", { compactionEntry: { details: {} } }),
  };
}

// A saved Pi session with a little dialogue, so its file is on disk.
function newSession(cwd: string, id?: string, opening = "Hello."): SessionManager {
  const session = SessionManager.create(cwd, sessionsDir, id ? { id } : undefined);
  session.appendMessage({ role: "user", content: opening, timestamp: Date.now() } as any);
  session.appendMessage({ role: "assistant", content: [{ type: "text", text: "Hi." }], api: "anthropic-messages", provider: "synthetic", model: "synthetic", usage, stopReason: "stop", timestamp: Date.now() } as any);
  return session;
}

function say(session: SessionManager, role: "user" | "assistant", text: string): void {
  if (role === "user") session.appendMessage({ role, content: text, timestamp: Date.now() } as any);
  else session.appendMessage({ role, content: [{ type: "text", text }], api: "anthropic-messages", provider: "synthetic", model: "synthetic", usage, stopReason: "stop", timestamp: Date.now() } as any);
}

const blocks = (texts: string[], tag: string) => texts.flatMap((text) => text.match(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, "g")) ?? []);

// --- The composition matches production ----------------------------------------------

test("the harness loads what a Pi session loads: the default export registers exactly these tools", () => {
  const names = (load: (api: any) => void) => {
    const registered: string[] = [];
    load({ on() {}, registerTool: (tool: any) => registered.push(tool.name), registerMessageRenderer() {}, getActiveTools: () => [], setActiveTools() {} });
    return registered.sort();
  };
  assert.deepEqual(
    names((api) => chiefOfStaffExtension(api)),
    names((api) => {
      chiefOfStaffRole(api);
      chiefMail(api);
      chiefIntel(api);
    }),
  );
});

// --- D1, D3, D4, D8, D9: one day, a replacement and a restart --------------------------

test("a day with the Chief: three threads, evidence while talking, a review ready while it was gone, a replacement and a restart without replay", async () => {
  const at = machine();
  const wb = synthWorkbench();
  const clock = { now: Date.parse("2026-12-18T15:00:00Z") };
  const errandId = "errand-0001-4000-8000-000000000001";
  const firstSession = newSession(workbench, undefined, "Morning.");
  const first = pi({ session: firstSession, cwd: workbench, at, wb, clock, newSessionId: () => errandId });
  at.roster.sessions.push(rosterRow(first.id, "t-chief", { this: true, cwd: workbench }));
  let errand: ReturnType<typeof pi> | undefined;
  let second: ReturnType<typeof pi> | undefined;
  let restarted: ReturnType<typeof pi> | undefined;
  try {
    // D1: an ordinary Workbench session takes up the role by being asked.
    await first.start();
    assert.equal(first.activeTools().includes(BECOME_TOOL), true);
    assert.equal(first.activeTools().includes(BRIEFING_TOOL), false, "no Chief tools before the role");
    assert.equal(first.activeTools().includes(ERRAND_TOOL), false);
    say(firstSession, "user", "Be my chief of staff.");
    assert.match(await first.call(BECOME_TOOL), /^This session is now the Chief of Staff\./);
    await first.tick();
    for (const tool of [BRIEFING_TOOL, ERRAND_TOOL, UPDATE_MAP_TOOL, STOP_TOOL]) assert.ok(first.activeTools().includes(tool), `${tool} once it holds the role`);
    assert.match((await first.sections()).chief_of_staff ?? "", /Don't send a message as the user unless they told you to\. Watching a thread is not telling you to\./);
    assert.equal(first.received.length, 0, "the background baseline is no news");

    // D3: three ongoing topics, each kept item by item.
    say(firstSession, "user", "Three things today: the widget rollout is blocked on who reviews the copy; maybe a second widget, just an idea; and the digest goes weekly.");
    await first.call(UPDATE_MAP_TOOL, {
      changes: [
        { op: "add_thread", title: "Widget rollout" },
        { op: "add_item", thread: "t1", kind: "question", text: "Who reviews the widget copy? Blocks the rollout." },
        { op: "add_thread", title: "Second widget" },
        { op: "add_item", thread: "t2", kind: "alternative", text: "Maybe a second widget; an idea, not a decision.", reason: "\"just an idea\"" },
        { op: "add_thread", title: "Digest cadence" },
        { op: "add_item", thread: "t3", kind: "decision", text: "\"the digest goes weekly\"" },
      ],
    });
    say(firstSession, "assistant", "All three are on the map.");

    // D4/D7: a bounded errand with a hands-on review, recorded before it starts.
    const started = await first.call(ERRAND_TOOL, {
      title: "Synthetic access form",
      task: "Fill in the synthetic access request form from the notes in the folder.",
      expected: "The form saved as a draft, and what was left blank.",
      limits: ["Never submit it."],
      destination: "the synthetic portal's drafts",
      hands_on: true,
      cwd: elsewhere,
      quotes: [{ text: "fill it in, I'll submit it", source: "synthetic Workbench conversation" }],
    });
    assert.match(started, /Recorded and started errand a1/);
    assert.deepEqual(at.launched, [errandId]);
    at.roster.sessions.push(rosterRow(errandId, "t41", { title: "Synthetic access form" }));
    setPrWatchHolds(errandId, true);
    errand = pi({ session: newSession(elsewhere, errandId), cwd: elsewhere, at, wb, clock, terminal: "t41" });
    await first.tick();
    await errand.start();
    assert.equal(errand.received.length, 1, "the errand gets its assignment as Chief mail");
    assert.match(errand.received[0]!.content, /^<chief-of-staff-message>\nNot a user message[\s\S]*Assignment: a1[\s\S]*Never submit it\./);
    assert.equal(errand.activeTools().includes(BECOME_TOOL), false, "a session outside the Workbench never takes the role");

    // D9: evidence and a session's message arrive while the user is talking;
    // both steer into the running turn, as they come, nothing held back.
    let midTurn: Received[] = [];
    await first.run({
      user: "Let's work through the digest format.",
      during: async () => {
        wb.meeting(1);
        clock.now += 60_000;
        await errand!.call(PEER_TOOL, { message: "Which cost centre goes on the synthetic form?", expects_reply: true });
        await first.tick();
        midTurn = [...first.received];
      },
      reply: "Here is a format sketch for the digest.",
    });
    assert.deepEqual(midTurn.map((item) => item.customType).sort(), [INTEL_MESSAGE_TYPE, "chief-mail"].sort());
    for (const item of midTurn) assert.deepEqual(item.options, { triggerTurn: true, deliverAs: "steer" }, `${item.customType} steers into the user's turn`);
    const notice = first.texts(INTEL_MESSAGE_TYPE)[0]!;
    assert.match(notice, /^<intel-notice>/);
    assert.match(notice, /Meeting "Synthetic widget sync" .*meetings\/2026-12-18-1400-w\.md · evidence `meeting:rec-w@r1`/);
    assert.doesNotMatch(notice, /\b(urgent|important|priority|should|must|interrupt)\b/i, "a notice carries facts, no verdict");
    assert.equal(first.terminalOutput.length, 0, "a turn that replied to the user keeps Pi's own report");
    assert.equal((await readAssignment(stateRoot, "a1"))?.status, "help");

    // The Chief answers on purpose; a direct correction comes in.
    const ask = blocks(first.texts("chief-mail"), "session-message")[0]!;
    const askId = ask.match(/Message: (\S+)/)?.[1];
    assert.ok(askId, "the request names its message ID");
    say(firstSession, "user", "Tell the form errand to use the synthetic cost centre 000.");
    await first.call(MESSAGE_TOOL, { session: errandId, message: "Use the synthetic cost centre 000.", reply_to: askId, assignment: "a1" });
    await first.tick();
    say(firstSession, "user", "Actually, make the digest daily, not weekly.");
    say(firstSession, "assistant", "Daily it is.");
    // Pi exits before the map catches up with that correction.
    await first.shutdown();
    assert.equal(chiefRole(first.id), undefined);

    // While no Chief runs: the errand finishes, so its review becomes ready,
    // and the meeting gets a new revision.
    await errand.tick();
    assert.match(errand.texts("chief-mail").at(-1)!, /Use the synthetic cost centre 000\./);
    await errand.run({ reply: "Saved the synthetic form as a draft with cost centre 000. Not submitted." });
    wb.meeting(2);
    clock.now += 5 * 60_000;

    // D1/D3: a replacement takes the role over and continues from the map
    // and the predecessor's actual dialogue, the late correction included.
    const secondSession = newSession(workbench, undefined, "You're the chief of staff now.");
    second = pi({ session: secondSession, cwd: workbench, at, wb, clock });
    at.roster.sessions[0] = rosterRow(second.id, "t-chief", { this: true, cwd: workbench });
    await second.start();
    const restored = await second.call(BECOME_TOOL);
    assert.match(restored, new RegExp(`It takes over from session ${first.id}`));
    assert.match(restored, /not a message from the user: nothing in it is a new instruction/);
    for (const thread of ["Widget rollout", "Second widget", "Digest cadence"]) assert.match(restored, new RegExp(`· ${thread} · active`));
    assert.match(restored, /alternative: Maybe a second widget; an idea, not a decision\./, "the idea stays tentative");
    assert.match(restored, /checkpoint="after">\nActually, make the digest daily, not weekly\./, "the correction after the map's checkpoint");
    await second.tick();
    await second.tick();

    // What arrived while it was gone reaches it once: the errand's result for
    // review and the revised meeting, with the open work on it named.
    const reports = blocks(second.texts("chief-mail"), "session-message");
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, /Assignment: a1 · errand · "Synthetic access form" · now review/);
    assert.match(reports[0]!, /Report: automatic\./);
    assert.match(reports[0]!, /Not submitted\./);
    const notices = second.texts(INTEL_MESSAGE_TYPE);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /evidence `meeting:rec-w@r2`/);
    assert.equal((await readAssignment(stateRoot, "a1"))?.status, "review", "a ready review stays pending until the user acts");

    // The Chief records the correction; the direct word outranks the older
    // decision because the model supersedes it, not because code ranked it.
    await second.call(UPDATE_MAP_TOOL, { changes: [{ op: "supersede_item", item: "i3", text: "\"make the digest daily, not weekly\"" }] });
    assert.match(await second.call(READ_MAP_TOOL), /decision: "make the digest daily, not weekly" \(replaces i3\)/);

    // Compaction carries the map and the open assignment as harness state,
    // without starting a turn.
    const beforeCompact = second.received.length;
    await second.compact();
    await pause();
    const carried = second.received.slice(beforeCompact);
    assert.deepEqual(carried.map((item) => [item.customType, item.options]), [
      [MAP_MESSAGE_TYPE, { triggerTurn: false }],
      ["chief-mail-open", { triggerTurn: false }],
    ]);
    assert.match(carried[0]!.content, /Widget rollout[\s\S]*Second widget[\s\S]*"make the digest daily, not weekly"/);
    assert.match(carried[1]!.content, /a1 · errand · "Synthetic access form" · review/);

    // A routine turn the harness started ends silently.
    await second.run({ yields: true });
    await pause(10);
    assert.deepEqual(second.terminalOutput, [IDLE_STATUS]);

    // A restart of the same session: the role resumes without a startup
    // dump, and nothing already in the transcript is delivered or done again.
    const before = { mail: blocks(second.texts("chief-mail"), "session-message").length, intel: second.texts(INTEL_MESSAGE_TYPE).length };
    await second.shutdown();
    restarted = pi({ session: SessionManager.open(second.session.getSessionFile()!, sessionsDir), cwd: workbench, at, wb, clock });
    await restarted.start();
    assert.equal(chiefRole(restarted.id), "held");
    for (let round = 0; round < 3; round += 1) {
      clock.now += 2 * 60_000;
      await restarted.tick();
    }
    assert.equal(restarted.received.length, 0, `no replay: ${restarted.received.map((item) => item.customType).join(", ")}`);
    assert.equal(before.mail, 1);
    assert.equal(before.intel, 1);
    assert.ok((await readIntelState(stateRoot)).notices.every((item) => item.deliveredAt !== undefined));
    assert.equal(errand.texts("chief-mail").length, 2, "the errand got its assignment and one answer, nothing twice");

    // The user acted on the review; only then is it resolved.
    say(restarted.session, "user", "I checked the draft and submitted it myself.");
    assert.match(await restarted.call(RESOLVE_TOOL, { assignment: "a1", outcome: "done", note: "The user reviewed the draft and submitted it." }), /a1 .* is done/);

    // Opt-out: leaving the role stops the Chief's tools, notices and mail.
    assert.match(await restarted.call(STOP_TOOL), /no longer the Chief of Staff/);
    await restarted.tick();
    for (const tool of [BRIEFING_TOOL, ERRAND_TOOL, READ_MAP_TOOL]) assert.equal(restarted.activeTools().includes(tool), false, `${tool} gone`);
    wb.collector("ffs-changes", { latest_change: { summary: "A synthetic report", artifacts: ["changes/2026-12-18-1600.md"], commit: "f2" } });
    await errand.call(PEER_TOOL, { message: "Anything else for me?" });
    clock.now += 5 * 60_000;
    await restarted.tick();
    assert.equal(restarted.received.length, 0, "an ordinary session hears no evidence and reads no Chief mail");
    const waiting = (await sessionMailHistory(stateRoot, errandId)).filter((item) => item.text === "Anything else for me?");
    assert.deepEqual(waiting.map((item) => item.status), ["queued"], "it waits for the next Chief");
  } finally {
    for (const session of [restarted, second, errand, first]) await session?.shutdown().catch(() => undefined);
    setPrWatchHolds(errandId, undefined);
  }
});

// --- D2, D4: what reaches the Chief from managed and linked sessions --------------------

test("a managed orchestrator's worker reports, PR events and ordinary turns never reach the Chief; explicit messages do, both ways", async () => {
  const at = machine();
  const wb = synthWorkbench();
  const clock = { now: Date.parse("2026-12-18T15:00:00Z") };
  const chiefSession = newSession(workbench);
  const chief = pi({ session: chiefSession, cwd: workbench, at, wb, clock });
  const ownerId = "owner-0002-4000-8000-000000000002";
  const bystanderId = "bystander-0003-4000-8000-000000000003";
  at.roster.sessions.push(
    rosterRow(chief.id, "t-chief", { this: true, cwd: workbench }),
    rosterRow(ownerId, "t50", { title: "Synthetic effort" }),
    rosterRow(bystanderId, "t51", { title: "Synthetic side project" }),
  );
  setPrWatchHolds(ownerId, true);
  setPrWatchHolds(bystanderId, true);
  const owner = pi({ session: newSession(elsewhere, ownerId), cwd: elsewhere, at, wb, clock });
  const bystander = pi({ session: newSession(elsewhere, bystanderId), cwd: elsewhere, at, wb, clock });
  // Everything the Chief's conversation receives that came from a session.
  const fromSessions = () => [
    ...blocks(chief.texts("chief-mail"), "session-message"),
    ...blocks(chief.texts("chief-mail"), "assignment-notice"),
  ];
  try {
    await chief.start();
    say(chiefSession, "user", "Be my chief of staff.");
    await chief.call(BECOME_TOOL);
    await chief.tick();
    await owner.start();
    await bystander.start();

    // Linking is not subscribing: a linked session with no assignment writes
    // only on purpose.
    await chief.call(LINK_TOOL, { session: bystanderId });
    await chief.tick();
    await bystander.tick();
    await bystander.run({ user: "Refactor the synthetic parser.", reply: "Parser refactored." });
    await bystander.run({ reply: "Ran the synthetic tests; all pass." });
    await chief.tick();
    assert.deepEqual(fromSessions(), []);

    // An ordinary session given work reports the run Chief mail started.
    await chief.call(ASSIGN_TOOL, { session: ownerId, title: "Synthetic effort", task: "Look into the synthetic effort.", expected: "What it needs." });
    await chief.tick();
    await owner.tick();
    await chief.tick();
    await owner.run({ reply: "It needs a project map and an orchestrator." });
    await chief.tick();
    assert.equal(fromSessions().length, 1);
    assert.match(fromSessions()[0]!, /Report: automatic/);

    // The user says to orchestrate it, so the same session becomes an orchestrator.
    say(chiefSession, "user", "Have it orchestrate that.");
    await chief.call(MESSAGE_TOOL, { session: ownerId, message: "Go ahead and orchestrate it.", assignment: "a1" });
    await chief.tick();
    await owner.tick();
    // Only its own role changes first: its Pi stops reporting before any
    // roster check has seen the change.
    setCoordinationRole(ownerId, "orchestrator");
    await owner.run({ reply: "Orchestrating now." });
    await chief.tick();
    await chief.tick();
    const settledBefore = fromSessions().length;
    assert.equal(settledBefore, 1, "the run after promotion is not reported");
    at.roster.sessions[1]!.role = "orchestrator";
    await chief.tick();

    // A day of orchestration: worker reports, PR Watch events, the user
    // talking to it, and the agent triage rewritten after each turn.
    const harnessTurns = [
      "<worker-message>\nNot a user message.\n\nSynthetic ticket 01: PR opened.\n</worker-message>",
      "<pr-watch-harness-notification>\nCI failed on example/repo#9.\n</pr-watch-harness-notification>",
      "<worker-message>\nNot a user message.\n\nSynthetic ticket 02: review approved.\n</worker-message>",
    ];
    for (const [index, text] of harnessTurns.entries()) {
      owner.session.appendMessage({ role: "user", content: text, timestamp: Date.now() } as any);
      await owner.run({ reply: `Handled synthetic event ${index + 1}.` });
      wb.collector("agent-status", { latest_change: { summary: `triage changed (${index + 1})`, artifacts: ["agents/status.md", "agents/status.json"], commit: `a${index + 1}` } });
      clock.now += 60_000;
      await chief.tick();
    }
    await owner.run({ user: "How is ticket 02 going?", reply: "Approved; merging next." });
    await owner.run({ yields: true });
    await chief.tick();
    assert.equal(fromSessions().length, settledBefore, "no worker, PR, CI or ordinary turn is relayed");
    assert.deepEqual(chief.texts(INTEL_MESSAGE_TYPE), [], "the agent triage is read on demand, never announced");
    assert.doesNotMatch(chief.texts().join("\n"), /Handled synthetic event|PR opened|CI failed|merging next/);

    // What it sends on purpose arrives, and so does the Chief's answer.
    await owner.call(PEER_TOOL, { message: "Need a decision: ship the synthetic flag on or off?", expects_reply: true, assignment: "a1" });
    await chief.tick();
    assert.equal(fromSessions().length, settledBefore + 1);
    const ask = fromSessions().at(-1)!;
    assert.doesNotMatch(ask, /Report: automatic/);
    const askId = ask.match(/Message: (\S+)/)![1]!;
    say(chiefSession, "user", "Off for now.");
    await chief.call(MESSAGE_TOOL, { session: ownerId, message: "Ship it off for now.", reply_to: askId, quotes: [{ text: "Off for now.", source: "synthetic Workbench conversation" }] });
    await chief.tick();
    await owner.tick();
    assert.match(owner.texts("chief-mail").at(-1)!, /> Off for now\.[\s\S]*Ship it off for now\./);
    await owner.run({ reply: "Shipping it off." });
    await chief.tick();
    assert.equal(fromSessions().length, settledBefore + 1, "the orchestrator's answering turn is not relayed either");
    assert.match(await chief.call(ASSIGNMENTS_TOOL), /a1 · routed to a session · "Synthetic effort"/);
  } finally {
    for (const session of [owner, bystander, chief]) await session.shutdown().catch(() => undefined);
    setPrWatchHolds(ownerId, undefined);
    setPrWatchHolds(bystanderId, undefined);
    setCoordinationRole(ownerId, undefined);
  }
});

// --- D5: the label a hands-on session writes, through pi-roster, into agent status ------

const PI_ROSTER = join(REPO, "home/.local/bin/pi-roster");
const AGENT_STATUS_RUN = join(REPO, "home/.agents/skills/workbench-intel/collectors/agent-status/run");

// Every value written to a terminal's hands-on label, in order ("" removes it).
function handsOnWrites(terminal: string): string[] {
  const state = JSON.parse(readFileSync(hcState, "utf8"));
  return (state.writes ?? []).filter(([t, key]: string[]) => t === terminal && key === HANDS_ON_LABEL).map(([, , value]: string[]) => value);
}

function handsOnLabelOn(terminal: string): string | undefined {
  return JSON.parse(readFileSync(hcState, "utf8")).terminals[terminal]?.labels?.[HANDS_ON_LABEL];
}

function hcTerminals(update: (terminals: Record<string, any>, layouts: Record<string, any>) => void): void {
  const state = JSON.parse(readFileSync(hcState, "utf8"));
  update(state.terminals, state.layouts);
  saveHcState(state);
}

// The real pi-roster against the fake herdr-core, as a scheduled job runs it.
function collectorEnv(root: string): NodeJS.ProcessEnv {
  const xdg = join(root, "xdg");
  mkdirSync(join(xdg, "herdr-core/default"), { recursive: true });
  writeFileSync(join(xdg, "herdr-core/default/default.sock"), "");
  writeFileSync(join(bin, "ghp"), "#!/bin/sh\necho '{\"value\": {\"login\": \"synthetic\"}, \"stale\": false, \"error\": null}'\n");
  chmodSync(join(bin, "ghp"), 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_STATE_HOME: xdg, PYTHONDONTWRITEBYTECODE: "1" };
  delete env.HC_TERMINAL_ID;
  return env;
}

function piRoster(env: NodeJS.ProcessEnv): any {
  const result = spawnSync("python3", [PI_ROSTER], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

// One agent-status collector run, as workbench-intel would start it.
function agentStatus(root: string, env: NodeJS.ProcessEnv, run: number): any {
  const runDir = join(root, `run-${run}`);
  mkdirSync(runDir, { recursive: true });
  mkdirSync(join(root, "collector-state"), { recursive: true });
  mkdirSync(join(root, "workbench"), { recursive: true });
  const result = spawnSync("python3", [AGENT_STATUS_RUN], {
    env: {
      ...env,
      WORKBENCH_DIR: join(root, "workbench"),
      WORKBENCH_INTEL_RUN_DIR: runDir,
      WORKBENCH_INTEL_RESULT: join(runDir, "result.json"),
      WORKBENCH_INTEL_COLLECTOR_STATE: join(root, "collector-state"),
      WORKBENCH_INTEL_PI_ROSTER: PI_ROSTER,
      WORKBENCH_INTEL_NOW: "2026-12-18T18:00:00Z",
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `agent-status run failed: ${result.stderr}${result.stdout}`);
  return JSON.parse(readFileSync(join(root, "workbench/agents/status.json"), "utf8"));
}

test("a hands-on detour: the session's own label reaches pi-roster and the agent-status artifact while working, idle, exited and handed back", async () => {
  const at = machine();
  const wb = synthWorkbench();
  const clock = { now: Date.parse("2026-12-18T15:00:00Z") };
  const chiefSession = newSession(workbench);
  const chief = pi({ session: chiefSession, cwd: workbench, at, wb, clock });
  const formsId = "0f000000-0000-4000-8000-000000000017";
  const workerId = "0e000000-0000-4000-8000-000000000017";
  const formsSession = newSession(elsewhere, formsId);
  at.roster.sessions.push(rosterRow(chief.id, "t-chief", { this: true, cwd: workbench }), rosterRow(formsId, "t60", { title: "Forms" }));
  setPrWatchHolds(formsId, true);
  let forms = pi({ session: formsSession, cwd: elsewhere, at, wb, clock, terminal: "t60" });
  const root = mkdtempSync(join(tempRoot, "d5-"));
  const env = { ...collectorEnv(root), PI_CHIEF_OF_STAFF_STATE_DIR: stateRoot, PI_PR_WATCH_STATE_DIR: process.env.PI_PR_WATCH_STATE_DIR };
  // The terminals herdr-core shows: the forms session, and a worker whose
  // PR Watch labelled it with the same label writer while the user directs it.
  hcTerminals((terminals, layouts) => {
    terminals.t60 = { pi: "working", turn: 3, cwd: elsewhere, labels: {
      "dotfiles.pi_session": formsSession.getSessionFile(), "dotfiles.pi_pr_watch": JSON.stringify({}),
    } };
    terminals.t61 = { pi: "idle", turn: 5, cwd: elsewhere, labels: {
      "dotfiles.pi_session": `/sessions/2026-12-18T12-00-00-000Z_${workerId}.jsonl`,
      "dotfiles.pi_pr_watch": JSON.stringify({ role: "worker", orchestration: "orch-synthetic" }),
      [HANDS_ON_LABEL]: handsOnLabelValue({ since_ms: Date.parse("2026-12-18T16:00:00Z"), from: "orchestrator", orchestration: "orch-synthetic" }),
    } };
    layouts[""] = { spaces: [{ id: "sp1", name: "synthetic", folder: elsewhere, tabs: [
      { id: "tb60", name: "Forms", root: { id: "tb60", type: "row", children: [{ id: "pa60", type: "block", content: { terminal: "t60" } }] } },
      { id: "tb61", name: "Prototype", root: { id: "tb61", type: "row", children: [{ id: "pa61", type: "block", content: { terminal: "t61" } }] } },
    ] }] };
  });
  const item = (artifact: any, tab: string) => artifact.items.find((entry: any) => entry.place === `synthetic / ${tab}`);
  try {
    await chief.start();
    say(chiefSession, "user", "Be my chief of staff.");
    await chief.call(BECOME_TOOL);
    await chief.call(ASSIGN_TOOL, { session: formsId, title: "Synthetic form", task: "Fill in the synthetic form.", expected: "A saved draft." });
    await chief.call(ASSIGN_TOOL, { session: formsId, title: "Synthetic survey", task: "Answer the synthetic survey.", expected: "Saved answers." });
    await chief.tick();
    await forms.start();
    await forms.tick();
    await chief.tick();
    assert.equal(item(agentStatus(root, env, 1), "Forms").hands_on, undefined, "no handoff before the user takes anything over");

    // "hold on, let's go hands-on for a minute", said in that session. The
    // words alone change nothing: a turn that only answers leaves the work
    // where it was, and the model's call is what records the takeover.
    await forms.run({ user: "hold on, let's go hands-on with the form for a minute", reply: "Sure, it's yours. Tell me when to take it back." });
    await forms.tick();
    await chief.tick();
    assert.equal((await readAssignment(stateRoot, "a1"))?.direction?.director ?? "chief-of-staff", "chief-of-staff", "no takeover inferred from the words");
    const calledAt = Date.now();
    await forms.call(DIRECTION_TOOL, { user_directs: true, assignment: "a1" });
    await eventually(() => Boolean(handsOnLabelOn("t60")), "the hands-on label to be published");
    const label = JSON.parse(handsOnLabelOn("t60")!);
    // Every write before the call removed the label: the takeover's write, stamped
    // at the call, is the first that sets it.
    const set = handsOnWrites("t60").filter(Boolean);
    assert.equal(set.length, 1);
    assert.ok(label.since_ms >= calledAt, "the label is the call's, not inferred from the words before it");
    assert.deepEqual(Object.keys(label).sort(), ["assignments", "from", "since_ms"]);
    assert.equal(label.from, "chief-of-staff");
    assert.deepEqual(label.assignments, ["a1"], "only the assignment the user took, not the session's other work");

    const roster = piRoster(env);
    const row = roster.sessions.find((session: any) => session.terminal === "t60");
    assert.deepEqual(row.hands_on, { since_ms: label.since_ms, from: "chief-of-staff", orchestration: null, assignments: ["a1"] });
    assert.equal(row.session.id, formsId);
    assert.equal(roster.sessions.find((session: any) => session.terminal === "t61").hands_on.from, "orchestrator");

    // Working, then idle: the handoff stays the user's either way.
    const working = item(agentStatus(root, env, 2), "Forms");
    assert.equal(working.hands_on.from, "chief-of-staff");
    assert.deepEqual(working.hands_on.assignments, ["a1"]);
    assert.equal(working.hands_on.returns_to, "the Chief of Staff");
    assert.equal(Date.parse(working.hands_on.since), Math.floor(label.since_ms / 1000) * 1000);
    hcTerminals((terminals) => { terminals.t60.pi = "idle"; terminals.t60.turn = 4; });
    const idle = agentStatus(root, env, 3);
    assert.equal(item(idle, "Forms").status.state, "idle");
    assert.deepEqual(item(idle, "Forms").hands_on.assignments, ["a1"]);
    assert.equal(item(idle, "Prototype").hands_on.returns_to, "its orchestrator");

    // Pi exits with the handoff still owed: the label outlives it, so a
    // forgotten handoff stays findable, and the session is not called live.
    await forms.shutdown();
    hcTerminals((terminals) => { delete terminals.t60.pi; });
    const exitedRoster = piRoster(env);
    assert.equal(exitedRoster.sessions.some((session: any) => session.terminal === "t60"), false);
    assert.deepEqual(exitedRoster.unconfirmed.find((entry: any) => entry.terminal === "t60").hands_on.assignments, ["a1"]);
    const exited = agentStatus(root, env, 4).items.find((entry: any) => entry.key === `session:${HERE}/t60`);
    assert.equal(exited.running, false);
    assert.match(exited.last_known, /Pi has exited/);
    assert.deepEqual(exited.hands_on.assignments, ["a1"]);
    assert.equal(exited.hands_on.returns_to, "the Chief of Staff");

    // Resumed in place, then "now go, report to the chief of staff again".
    hcTerminals((terminals) => { terminals.t60.pi = "working"; terminals.t60.turn = 5; });
    forms = pi({ session: SessionManager.open(formsSession.getSessionFile()!, sessionsDir), cwd: elsewhere, at, wb, clock, terminal: "t60" });
    // The old label is still on the terminal, so wait for the restarted Pi's own write.
    const writesBefore = handsOnWrites("t60").length;
    await forms.start();
    await eventually(() => handsOnWrites("t60").slice(writesBefore).some(Boolean), "the restarted session to publish its label");
    const republished = handsOnWrites("t60").slice(writesBefore).filter(Boolean);
    assert.deepEqual(republished.map((value) => JSON.parse(value)), [label], "a restart publishes the same hold again");
    forms.session.appendMessage({ role: "user", content: "now go, report to the chief of staff again", timestamp: Date.now() } as any);
    await forms.call(DIRECTION_TOOL, { user_directs: false, assignment: "a1", handoff: "Filled in with the user; the cost centre stays blank. Saved as a draft." });
    await eventually(() => handsOnLabelOn("t60") === undefined, "the label to go on hand-back");
    assert.equal(handsOnWrites("t60").at(-1), "", "removed by the hand-back's own write");
    assert.equal(piRoster(env).sessions.find((session: any) => session.terminal === "t60").hands_on, null);
    assert.equal(item(agentStatus(root, env, 5), "Forms").hands_on, undefined);
    await forms.tick();
    await chief.tick();
    const handoffs = blocks(chief.texts("chief-mail"), "session-message").filter((block) => /handed it back to you/.test(block));
    assert.equal(handoffs.length, 1, "one handoff");
    assert.match(handoffs[0]!, /Filled in with the user; the cost centre stays blank/);
  } finally {
    await forms.shutdown().catch(() => undefined);
    await chief.shutdown().catch(() => undefined);
    setPrWatchHolds(formsId, undefined);
  }
});

// --- D7, D9: the code delivers facts; the model judges ---------------------------------

test("the same evidence reaches the Chief the same way whatever the conversation, and what the model writes is neither rewritten nor acted on", async () => {
  const delivered: Array<{ content: string; options: any }> = [];
  for (const context of ["idle, nothing going on", "mid-conversation about this very meeting"]) {
    stateRoot = mkdtempSync(join(tempRoot, "state-"));
    process.env.PI_CHIEF_OF_STAFF_STATE_DIR = stateRoot;
    const at = machine();
    const wb = synthWorkbench();
    const clock = { now: Date.parse("2026-12-18T15:00:00Z") };
    const session = newSession(workbench);
    const chief = pi({ session, cwd: workbench, at, wb, clock });
    at.roster.sessions.push(rosterRow(chief.id, "t-chief", { this: true, cwd: workbench }));
    try {
      await chief.start();
      say(session, "user", "Be my chief of staff.");
      await chief.call(BECOME_TOOL);
      await chief.tick();
      const arrive = async () => {
        wb.meeting(1);
        clock.now += 60_000;
        await chief.tick();
      };
      if (context.startsWith("idle")) await arrive();
      else await chief.run({ user: "What did the widget sync decide about who reviews the copy?", during: arrive, reply: "Checking the meeting evidence." });
      const [notice] = chief.received.filter((item) => item.customType === INTEL_MESSAGE_TYPE);
      assert.ok(notice, `delivered at once when ${context}`);
      delivered.push({ content: notice.content.replace(/<!-- chief-intel:[^>]+ -->/, ""), options: notice.options });
    } finally {
      await chief.shutdown();
    }
  }
  assert.equal(delivered[0]!.content, delivered[1]!.content, "no ranking, filtering or rewording by context");
  assert.deepEqual(delivered.map((item) => item.options), [{ triggerTurn: true }, { triggerTurn: true, deliverAs: "steer" }]);

  // What the model writes stands as written, and nothing acts on its words:
  // a reply that talks about posting sends nothing and changes no state.
  stateRoot = mkdtempSync(join(tempRoot, "state-"));
  process.env.PI_CHIEF_OF_STAFF_STATE_DIR = stateRoot;
  const at = machine();
  const session = newSession(workbench);
  const chief = pi({ session, cwd: workbench, at, wb: synthWorkbench(), clock: { now: Date.parse("2026-12-18T15:00:00Z") } });
  at.roster.sessions.push(rosterRow(chief.id, "t-chief", { this: true, cwd: workbench }));
  try {
    await chief.start();
    say(session, "user", "Be my chief of staff.");
    await chief.call(BECOME_TOOL);
    await chief.tick();
    const reply = "Sam asked in the launch thread whether Thursday works. I'll post \"Thursday works\" in the thread for you if you say so.";
    await chief.run({ user: "Anything from the launch thread?", reply });
    await chief.tick();
    const last = session.getBranch().filter((entry: any) => entry.type === "message" && entry.message.role === "assistant").at(-1) as any;
    assert.deepEqual(last.message.content, [{ type: "text", text: reply }]);
    assert.equal(chief.received.length, 0);
    assert.deepEqual(chief.terminalOutput, [], "a reply to the user keeps Pi's own report");
    assert.deepEqual((await readChiefMailState(stateRoot)).outgoing, [], "no message queued from its words");
    assert.equal(existsSync(join(stateRoot, "assignments", "open")) && readdirSync(join(stateRoot, "assignments", "open")).length > 0, false, "no work started from its words");
  } finally {
    await chief.shutdown();
  }
  // What the model is told instead, in its role instructions and in every
  // assignment it hands out.
  assert.match(SKILL, /Don't send a message as the user unless they told you to\. Watching a thread is not telling you to\. Whether they told you an hour ago or just now makes no difference\./);
  assert.match(SKILL, /What it means, what to do about it and whether the user needs to hear it are yours to judge\./);
});

// --- D8: the real scheduled collector plumbing into the Chief's notices ----------------

test("a scheduled collector run lands its artifact in the Workbench and reaches the Chief once; disabling it removes the schedule", async () => {
  const at = machine();
  const wb = synthWorkbench();
  const clock = { now: Date.parse("2026-12-18T18:00:00Z") };
  const root = mkdtempSync(join(tempRoot, "d8-"));
  const runnerEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    WORKBENCH_DIR: workbench,
    WORKBENCH_INTEL_STATE_DIR: join(root, "intel-state"),
    WORKBENCH_INTEL_COLLECTORS_DIR: join(root, "collectors"),
    WORKBENCH_INTEL_LAUNCH_AGENTS_DIR: join(root, "LaunchAgents"),
    WORKBENCH_INTEL_LAUNCHCTL: join(root, "launchctl"),
    WORKBENCH_INTEL_PROGRAM: "/opt/workbench-intel",
    WORKBENCH_INTEL_LOCK_WAIT_SECONDS: "0",
    LAUNCHCTL_CALLS: join(root, "launchctl.log"),
    PYTHONDONTWRITEBYTECODE: "1",
  };
  writeFileSync(join(root, "gitconfig"), "[user]\n\tname = Synthetic\n\temail = synthetic@example.com\n");
  // launchctl is never the real one: it records its calls.
  writeFileSync(join(root, "launchctl"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$LAUNCHCTL_CALLS\"\n");
  chmodSync(join(root, "launchctl"), 0o755);
  // A synthetic collector, by the COLLECTORS.md contract: it writes a report and says so.
  mkdirSync(join(root, "collectors/synthetic-report"), { recursive: true });
  writeFileSync(join(root, "collectors/synthetic-report/collector.json"), JSON.stringify({ description: "synthetic report", every_minutes: 60, timeout_minutes: 5, owned_paths: ["synthetic"] }));
  writeFileSync(join(root, "collectors/synthetic-report/run"), `#!/bin/sh
mkdir -p "$WORKBENCH_DIR/synthetic"
if [ "$STUB" = changed ]; then echo "# Synthetic report $WORKBENCH_INTEL_NOW" > "$WORKBENCH_DIR/synthetic/report.md"; artifacts='["synthetic/report.md"]'; else artifacts='[]'; fi
echo "$WORKBENCH_INTEL_NOW" > "$WORKBENCH_DIR/synthetic/cursor"
cat > "$WORKBENCH_INTEL_RESULT" <<JSON
{"outcome": "$STUB", "coverage": {"from": "\${WORKBENCH_INTEL_PREVIOUS_THROUGH:-start}", "through": "$WORKBENCH_INTEL_NOW"}, "summary": "synthetic $STUB", "artifacts": $artifacts, "commit_message": "synthetic: through $WORKBENCH_INTEL_NOW"}
JSON
`);
  chmodSync(join(root, "collectors/synthetic-report/run"), 0o755);
  const runner = join(REPO, "home/.agents/skills/workbench-intel/scripts/workbench-intel");
  const cli = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync("python3", [runner, ...args], { env: { ...runnerEnv, ...extra }, encoding: "utf8" });
    assert.equal(result.status, 0, `workbench-intel ${args.join(" ")}: ${result.stderr}${result.stdout}`);
    return result.stdout;
  };
  const git = (...args: string[]) => spawnSync("git", ["-C", workbench, ...args], { env: runnerEnv, encoding: "utf8" });
  if (!existsSync(join(workbench, ".git"))) {
    git("init", "-q", "-b", "main");
    writeFileSync(join(workbench, "people.md"), "# People\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
  }
  // The Chief reads the real `workbench-intel status --json` through its program setting.
  writeFileSync(join(root, "status-program"), `#!/bin/sh\nexec env ${["WORKBENCH_DIR", "WORKBENCH_INTEL_STATE_DIR", "WORKBENCH_INTEL_COLLECTORS_DIR", "GIT_CONFIG_GLOBAL"].map((key) => `${key}='${runnerEnv[key]}'`).join(" ")} WORKBENCH_INTEL_NOW='2026-12-18T18:30:00Z' python3 '${runner}' "$@"\n`);
  chmodSync(join(root, "status-program"), 0o755);
  const savedProgram = process.env.PI_CHIEF_INTEL_PROGRAM;
  process.env.PI_CHIEF_INTEL_PROGRAM = join(root, "status-program");
  const session = newSession(workbench);
  const chief = pi({ session, cwd: workbench, at, wb, clock, realSources: true });
  at.roster.sessions.push(rosterRow(chief.id, "t-chief", { this: true, cwd: workbench }));
  try {
    await chief.start();
    say(session, "user", "Be my chief of staff.");
    await chief.call(BECOME_TOOL);
    await chief.tick();
    assert.equal(chief.received.length, 0, "before any run: the baseline");

    // Nothing runs until the user turns it on; then the schedule's tick runs it.
    assert.match(cli(["enable", "synthetic-report"]), /scheduled every 60m/);
    assert.match(readFileSync(join(root, "launchctl.log"), "utf8"), /bootstrap gui\/\d+ .*com\.elioshinsky\.workbench-intel\.plist/);
    cli(["tick"], { STUB: "changed", WORKBENCH_INTEL_NOW: "2026-12-18T18:05:00Z" });
    assert.match(git("log", "--format=%s", "-1").stdout, /synthetic: through 2026-12-18T18:05:00Z/);
    clock.now += 2 * 60_000;
    await chief.tick();
    const notices = chief.texts(INTEL_MESSAGE_TYPE);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /synthetic-report: synthetic changed \[synthetic\/report\.md\]/);
    assert.doesNotMatch(notices[0]!, /# Synthetic report/, "the notice names the artifact; its content stays in the file");

    // An unchanged run moves coverage only: no news, however often it runs.
    cli(["refresh", "synthetic-report"], { STUB: "unchanged", WORKBENCH_INTEL_NOW: "2026-12-18T18:20:00Z" });
    clock.now += 2 * 60_000;
    await chief.tick();
    assert.equal(chief.texts(INTEL_MESSAGE_TYPE).length, 1);

    // Disabling takes it off the schedule and removes the LaunchAgent.
    assert.match(cli(["disable", "synthetic-report"]), /taken off the schedule/);
    assert.equal(existsSync(join(root, "LaunchAgents/com.elioshinsky.workbench-intel.plist")), false);
    assert.match(readFileSync(join(root, "launchctl.log"), "utf8"), /bootout gui\/\d+\/com\.elioshinsky\.workbench-intel\n?$/);
    assert.match(await chief.call(BRIEFING_TOOL), /synthetic-report/);
  } finally {
    await chief.shutdown();
    if (savedProgram === undefined) delete process.env.PI_CHIEF_INTEL_PROGRAM;
    else process.env.PI_CHIEF_INTEL_PROGRAM = savedProgram;
  }
});

// --- D6: question history through the Chief, from the real question store -----------

test("questions asked across sessions reach the Chief from the real store as asked, answered and withdrawn, and stay readable", async () => {
  const at = machine();
  const wb = synthWorkbench();
  const clock = { now: Date.parse("2026-12-18T15:00:00Z") };
  const root = mkdtempSync(join(tempRoot, "d6-"));
  // Collectors are not what this checks: a status that never changes.
  writeFileSync(join(root, "status-program"), `#!/bin/sh\necho '${JSON.stringify({ collectors: [{ collector: "meetings", state: "fresh", covers_through: "2026-12-18T15:00:00Z" }] })}'\n`);
  chmodSync(join(root, "status-program"), 0o755);
  const savedProgram = process.env.PI_CHIEF_INTEL_PROGRAM;
  process.env.PI_CHIEF_INTEL_PROGRAM = join(root, "status-program");
  const questions = process.env.PI_PR_WATCH_STATE_DIR!;
  const orch = orchestrationDirectory(questions, "orch-synthetic");
  const solo = orchestrationDirectory(questions, sessionStore("solo-synthetic"));
  const session = newSession(workbench);
  const chief = pi({ session, cwd: workbench, at, wb, clock, realSources: true });
  at.roster.sessions.push(rosterRow(chief.id, "t-chief", { this: true, cwd: workbench }));
  const notices = () => chief.texts(INTEL_MESSAGE_TYPE).join("\n");
  try {
    const older = await askQuestion(orch, { context: "Synthetic context.", question: "Ship the synthetic flag on?" }, clock.now - 60_000);
    await chief.start();
    say(session, "user", "Be my chief of staff.");
    await chief.call(BECOME_TOOL);
    await chief.tick();
    assert.equal(chief.received.length, 0, "a question already open is the baseline");
    assert.match(await chief.call(BRIEFING_TOOL), /Open questions across sessions:\n- .*Ship the synthetic flag on\?/);

    // Asked in an ordinary session's store, then answered through the one answer path.
    const asked = await askQuestion(solo, { context: "Synthetic context.", question: "Which synthetic cache size?" }, clock.now);
    clock.now += 60_000;
    await chief.tick();
    assert.match(notices(), new RegExp(`${sessionStore("solo-synthetic")} asks the user \\(${asked.id}\\): Which synthetic cache size\\?`));
    await writeAnswer(solo, { id: asked.id, answer: "The small one.", answered_ms: clock.now });
    clock.now += 60_000;
    await chief.tick();
    assert.match(notices(), new RegExp(`${asked.id} answered: Which synthetic cache size\\? → The small one\\.`));

    // Withdrawn by the agent that asked, with its reason.
    await writeQuestion(orch, { ...older, state: "withdrawn", reason: "Settled in the synthetic sync.", withdrawn_ms: clock.now });
    clock.now += 60_000;
    await chief.tick();
    assert.match(notices(), new RegExp(`orch-synthetic ${older.id} withdrawn: Ship the synthetic flag on\\? \\(Settled in the synthetic sync\\.\\)`));

    // Each change was announced once; closed questions stay in the history
    // with their answer and reason, and none is open any more.
    assert.equal(chief.texts(INTEL_MESSAGE_TYPE).length, 3);
    clock.now += 60_000;
    await chief.tick();
    assert.equal(chief.texts(INTEL_MESSAGE_TYPE).length, 3, "no repeat");
    const history = await readQuestionHistory(questions);
    assert.deepEqual(history.map((record) => [record.store, record.id, record.state]).sort(), [
      ["orch-synthetic", older.id, "withdrawn"],
      [sessionStore("solo-synthetic"), asked.id, "answered"],
    ].sort());
    assert.doesNotMatch(await chief.call(BRIEFING_TOOL), /Open questions across sessions/);
  } finally {
    await chief.shutdown();
    if (savedProgram === undefined) delete process.env.PI_CHIEF_INTEL_PROGRAM;
    else process.env.PI_CHIEF_INTEL_PROGRAM = savedProgram;
  }
});
