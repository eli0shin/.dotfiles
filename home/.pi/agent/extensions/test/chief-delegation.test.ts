import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test, { after } from "node:test";

import { allAssignments, assignmentText, applyOwnerMessage, createAssignment, openAssignments, readAssignment, resolveAssignment, writeAssignment } from "../chief-of-staff/assignments.ts";
import { exchange, queueToSession, readChiefMailState, sessionMailDirectory, writeChiefMailState, type ExchangeRequest } from "../chief-of-staff/mail.ts";
import { hcLauncher, joinedSpace, launchArgv, launchLine, ROLE_VARIABLES, type LaunchSpec } from "../chief-of-staff/launch.ts";
import chiefMail, {
  ASSIGN_TOOL,
  ASSIGNMENTS_TOOL,
  DIRECTION_TOOL,
  ERRAND_TALK_CONTRACT,
  SET_DIRECTION_TOOL,
  UNLINK_TOOL,
  ERRAND_TOOL,
  GO_TOOL,
  LINK_TOOL,
  MESSAGE_TOOL,
  ORCHESTRATOR_TOOL,
  PEER_TOOL,
  RESOLVE_TOOL,
  RESUME_TOOL,
  type Roster,
  type RosterSession,
} from "../chief-of-staff/mail-extension.ts";
import type { MailTransport } from "../chief-of-staff/courier.ts";
import { recordSubscriptionLimit } from "../claude-bridge/src/rate-limit.ts";
import { STATE_TYPE } from "../usage-limit-resume/state.ts";
import { errandOwner, setChiefRole, setCoordinationRole, setPrWatchHolds } from "../chief-of-staff/registry.ts";
import { markEnding } from "../restart/record.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "chief-delegation-tests-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

// Synthetic machines, sessions and work only.
const HERE = "machine-here";

function machineRoot(name: string): string {
  return mkdtempSync(join(tempRoot, `${name}-`));
}

function rosterSession(fields: Partial<RosterSession> & { terminal: string; sessionId: string }): RosterSession {
  const machine = fields.machine ?? { name: null, id: HERE, local: true };
  return {
    id: `${machine.id}/${fields.terminal}`,
    session: { key: `${machine.id}/${fields.sessionId}`, id: fields.sessionId, file: `/sessions/${fields.sessionId}.jsonl` },
    machine,
    terminal: fields.terminal,
    this: fields.this ?? false,
    role: fields.role ?? "independent",
    orchestration: fields.orchestration ?? null,
    ticket: fields.ticket ?? null,
    title: fields.title ?? null,
    cwd: fields.cwd ?? "/work/repo",
    place: fields.place ?? { workspace: "repo", tab: "1" },
    status: fields.status ?? { state: "idle" },
    warnings: fields.warnings ?? [],
  };
}

// A roster the test changes as sessions start and stop.
function liveRoster(sessions: RosterSession[] = []) {
  const listing: Roster = {
    complete: true,
    machines: [{ name: null, id: HERE, local: true, state: "connected", sessions_known: true }],
    sessions,
  };
  return { listing, roster: async () => JSON.parse(JSON.stringify(listing)) as Roster };
}

function transportFor(root: string): MailTransport {
  return {
    async exchange(_machine, request) {
      return JSON.parse(JSON.stringify(await exchange(root, JSON.parse(JSON.stringify(request)) as ExchangeRequest)));
    },
  };
}

type Launch = LaunchSpec & { assignmentOnDisk?: string; messageQueued?: boolean };

// Records what it was asked to start, and what was on disk at that moment.
function fakeLauncher(root: string, options: { fail?: string } = {}) {
  const launches: Launch[] = [];
  const launcher = async (spec: LaunchSpec) => {
    const assignment = (await openAssignments(root)).at(-1);
    const state = await readChiefMailState(root);
    launches.push({
      ...spec,
      ...(assignment ? { assignmentOnDisk: assignment.status } : {}),
      messageQueued: state.outgoing.length > 0 || state.awaiting.length > 0,
    });
    if (options.fail) throw new Error(options.fail);
    return { terminal: `t${launches.length + 40}`, spaceId: "sp-errands", tabId: `tb-${launches.length}`, placed: true };
  };
  return { launches, launcher };
}

function piSession(sessionId: string, options: {
  root: string;
  roster?: () => Promise<Roster>;
  launcher?: (spec: LaunchSpec) => Promise<any>;
  focus?: (terminal: string) => Promise<void>;
  newSessionId?: () => string;
  home?: string;
  transport?: MailTransport;
}) {
  const handlers = new Map<string, (event: any, ctx: any) => unknown>();
  const tools = new Map<string, any>();
  let activeTools = ["bash", "read"];
  const sent: Array<{ message: any; options: any }> = [];
  const branch: any[] = [];
  let tick: (() => Promise<void>) | undefined;
  let entries = 0;
  const sessionDir = mkdtempSync(join(tempRoot, `session-${sessionId}-`));
  const sessionFile = join(sessionDir, `${sessionId}.jsonl`);
  writeFileSync(sessionFile, "");
  chiefMail({
    on: (name: string, handler: any) => handlers.set(name, handler),
    registerTool(tool: any) {
      tools.set(tool.name, tool);
      activeTools.push(tool.name);
    },
    registerMessageRenderer() {},
    getActiveTools: () => [...activeTools],
    setActiveTools(names: string[]) {
      activeTools = [...names];
    },
    sendMessage(message: any, sendOptions: any) {
      sent.push({ message, options: sendOptions });
      branch.push({ type: "custom_message", id: `c${++entries}`, customType: message.customType, content: message.content, display: message.display });
    },
  } as any, {
    root: () => options.root,
    roster: options.roster ?? (async () => liveRoster().listing),
    transport: () => options.transport ?? transportFor(options.root),
    remoteIntervalMs: 0,
    launcher: options.launcher ?? (async () => {
      throw new Error("this test starts nothing");
    }),
    focus: options.focus ?? (async () => {
      throw new Error("this test moves no focus");
    }),
    newSessionId: options.newSessionId ?? (() => "unused-session"),
    home: () => options.home ?? sessionDir,
  });
  const ctx = {
    cwd: "/work/repo",
    model: { provider: "claude-bridge", id: "claude-test" },
    hasUI: true,
    ui: { notify() {}, setStatus() {} },
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
      getBranch: () => branch,
    },
  };
  async function withTimer<T>(action: () => Promise<T>): Promise<T> {
    const original = globalThis.setInterval;
    globalThis.setInterval = ((callback: () => Promise<void>, ms?: number) => {
      if (ms === 5_000) tick = callback;
      return { unref() {} };
    }) as any;
    try {
      return await action();
    } finally {
      globalThis.setInterval = original;
    }
  }
  return {
    sent,
    branch,
    // One run: the session writes a reply, or fails, and settles.
    // `yielded` ends it with yield_turn, after any text.
    async run(reply: string, settle: { stopReason?: string; errorMessage?: string; aborted?: boolean; yielded?: boolean } = {}) {
      await handlers.get("agent_start")?.({}, ctx);
      branch.push({
        type: "message",
        id: `m${++entries}`,
        message: {
          role: "assistant",
          content: [
            ...(reply ? [{ type: "text", text: reply }] : []),
            ...(settle.yielded ? [{ type: "toolCall", id: `y${entries}`, name: "yield_turn", arguments: {} }] : []),
          ],
          stopReason: settle.stopReason ?? "stop",
          ...(settle.errorMessage ? { errorMessage: settle.errorMessage } : {}),
        },
      });
      await handlers.get("agent_settled")?.({ aborted: settle.aborted === true }, ctx);
    },
    // One run that stops at a Claude usage limit, with its resume scheduled
    // as usage-limit-resume records it before the run settles.
    async pause(dueAt: number, settle: { aborted?: boolean } = {}) {
      await handlers.get("agent_start")?.({}, ctx);
      const resetAt = dueAt - 120_000;
      const failure: any = { role: "assistant", provider: "claude-bridge", model: "claude-test", content: [], stopReason: "error", errorMessage: "Claude usage limit reached" };
      recordSubscriptionLimit(failure, { status: "rejected", rateLimitType: "five_hour", resetsAt: resetAt / 1000 });
      const failureId = `m${++entries}`;
      branch.push({ type: "message", id: failureId, message: failure });
      branch.push({ type: "custom", id: `s${entries}`, customType: STATE_TYPE, data: { failureId, window: "five_hour", resetAt, dueAt, attempt: 1, sameResetRetry: false } });
      await handlers.get("agent_settled")?.({ aborted: settle.aborted === true }, ctx);
    },
    start: () => withTimer(async () => handlers.get("session_start")?.({ reason: "startup" }, ctx)),
    shutdown: (reason = "quit") => handlers.get("session_shutdown")?.({ reason }, ctx),
    tick: async () => {
      assert.ok(tick, "the mail interval must run");
      await tick();
    },
    call: async (name: string, params: Record<string, unknown> = {}) => {
      const tool = tools.get(name);
      assert.ok(tool, `${name} must be registered`);
      return (await tool.execute("call", params, undefined, undefined, ctx)).content[0].text as string;
    },
    sections: async () => {
      const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
      await handlers.get("before_agent_start")?.(event, ctx);
      return event.systemPromptOptions.sections;
    },
    emit: (name: string, event: any = {}) => handlers.get(name)?.(event, ctx),
  };
}

function chiefSession(id: string, root: string, extra: Partial<Parameters<typeof piSession>[1]> = {}) {
  setChiefRole(id, "held");
  return piSession(id, { root, ...extra });
}

function peerSession(id: string, root: string) {
  setPrWatchHolds(id, true);
  return piSession(id, { root });
}

function lastText(session: { sent: Array<{ message: any }> }): string {
  return session.sent.at(-1)?.message.content as string;
}

test("an errand reports itself and stays open until the Chief resolves it", async () => {
  const root = machineRoot("form");
  const { listing, roster } = liveRoster([rosterSession({ terminal: "t1", sessionId: "chief-form", this: true })]);
  const { launches, launcher } = fakeLauncher(root);
  const focused: string[] = [];
  const workFolder = mkdtempSync(join(tempRoot, "errand-folder-"));
  const chief = chiefSession("chief-form", root, {
    roster, launcher, newSessionId: () => "errand-form",
    focus: async (terminal) => {
      focused.push(terminal);
    },
  });
  try {
    await chief.start();
    const started = await chief.call(ERRAND_TOOL, {
      title: "Laptop request form",
      task: "Fill in the synthetic equipment request form with the details in the task folder.",
      destination: "the equipment portal's draft requests",
      cwd: workFolder,
      quotes: [{ text: "fill it in but don't submit until I look", source: "Workbench conversation, Dec 18" }],
    });
    assert.match(started, /Recorded and started errand a1, an ordinary session of its own \(no orchestration, worktree or PR watch\)/);

    // Written before anything started: the record, its link and the message carrying it.
    assert.equal(launches.length, 1);
    assert.equal(launches[0]!.assignmentOnDisk, "prepared");
    assert.equal(launches[0]!.messageQueued, true);
    assert.equal(launches[0]!.sessionId, "errand-form");
    assert.equal(launches[0]!.cwd, workFolder);
    assert.equal(launches[0]!.command, undefined, "an errand starts as an ordinary session");
    assert.equal(launches[0]!.space, "errand");
    assert.ok(!("name" in launches[0]!), "the session names itself");
    const recorded = await readAssignment(root, "a1");
    assert.equal(recorded?.status, "dispatched");
    assert.equal(recorded?.owner.key, `${HERE}/errand-form`);
    assert.equal(recorded?.place.terminal, "t41");
    assert.equal((await readChiefMailState(root)).links[`${HERE}/errand-form`]?.state, "linked");

    // The errand's Pi starts and gets the assignment as mail from the Chief, never as the user.
    listing.sessions.push(rosterSession({ terminal: "t41", sessionId: "errand-form", title: "Laptop request form", place: { workspace: "errand", tab: "Laptop request form" } }));
    const errand = peerSession("errand-form", root);
    await chief.tick();
    await errand.start();
    assert.equal(errand.sent.length, 1);
    const assignment = lastText(errand);
    assert.match(assignment, /^<chief-of-staff-message>\nNot a user message/);
    assert.match(assignment, /Assignment: a1/);
    // The assignment is the task, the user's words and where it lands: no limits, authorizations or promised result.
    assert.doesNotMatch(assignment, /Limits|Authorized by the user|Expected result|Ask before/);
    assert.match(assignment, /> fill it in but don't submit until I look/);
    const sections = await errand.sections();
    assert.match(sections.chief_of_staff_assignment ?? "", /Assignment a1: Laptop request form/);
    assert.doesNotMatch(sections.chief_of_staff_assignment ?? "", /Limits:|ask the Chief|Ask before/);
    assert.match(sections.chief_of_staff_assignment ?? "", /A decision that is the user's goes to the user/);
    await errand.tick();
    await chief.tick();
    assert.equal((await readAssignment(root, "a1"))?.status, "working");

    // It finishes without calling any tool: its Pi reports the reply it ended with.
    await errand.run("The form is filled in and saved as a draft. Not submitted. Cost centre left blank.");
    await chief.tick();
    const report = lastText(chief);
    assert.match(report, /^<session-message>/);
    assert.match(report, /Assignment: a1 · errand · "Laptop request form" · now working/);
    assert.match(report, /Report: automatic\./);
    assert.match(report, /Cost centre left blank\./);

    // Delivered into the Chief's conversation: still open.
    await chief.tick();
    await chief.tick();
    assert.match(await chief.call(ASSIGNMENTS_TOOL), /a1 · errand · "Laptop request form" · working: the owner has it/);

    // The same run settling again, or another settle with no new reply, reports nothing more.
    await errand.emit("agent_settled", { aborted: false });
    await chief.tick();
    assert.equal(chief.sent.filter((item) => /Report: automatic/.test(item.message.content)).length, 1);

    // The way there, and focus only when asked.
    const where = await chief.call(GO_TOOL, { assignment: "a1" });
    assert.match(where, /Horde errand › Laptop request form · this machine · terminal t41/);
    assert.match(where, /Destination: the equipment portal's draft requests/);
    assert.deepEqual(focused, []);
    assert.match(await chief.call(GO_TOOL, { assignment: "a1", focus: true }), /Moved Horde's focus to its pane/);
    assert.deepEqual(focused, ["t41"]);

    await assert.rejects(chief.call(RESOLVE_TOOL, { assignment: "a1", outcome: "done", note: " " }), /Say what settled it/);
    assert.match(await chief.call(RESOLVE_TOOL, { assignment: "a1", outcome: "done", note: "The user checked the draft and submitted it themselves." }), /a1 \("Laptop request form"\) is done/);
    assert.equal((await readAssignment(root, "a1"))?.status, "done");
    await chief.tick();
    await errand.tick();
    assert.deepEqual(JSON.parse(readFileSync(join(sessionMailDirectory(root, "errand-form"), "assignments.json"), "utf8")).assignments, [],
      "the session no longer owns it, so it stops reporting");
    await errand.run("Anything else?");
    await chief.tick();
    assert.equal(chief.sent.filter((item) => /Report: automatic/.test(item.message.content)).length, 1);
    await errand.shutdown();
  } finally {
    await chief.shutdown();
    setChiefRole("chief-form", undefined);
    setPrWatchHolds("errand-form", undefined);
  }
});

test("a closed target is refused before anything is recorded, and one whose link ends before it is read is reported once", async () => {
  const root = machineRoot("closed");
  const { roster } = liveRoster([rosterSession({ terminal: "t2", sessionId: "research-peer", title: "Vendor research" })]);
  const chief = chiefSession("chief-closed", root, { roster });
  try {
    await chief.start();
    await assert.rejects(chief.call(ASSIGN_TOOL, {
      session: "gone-session", title: "Compare vendors", task: "Compare the two synthetic vendors.",
    }), /No live Pi session matches gone-session/);
    assert.deepEqual(await allAssignments(root), []);

    assert.match(await chief.call(ASSIGN_TOOL, {
      session: "research-peer", title: "Compare vendors", task: "Compare the two synthetic vendors.",
    }), /^Recorded a1 and queued it for independent session machine-here\/research-peer/);
    // Its link ends before its Pi reads the assignment.
    await chief.call(UNLINK_TOOL, { session: "research-peer" });
    await chief.tick();
    await chief.tick();
    const notices = chief.sent.filter((item) => /<assignment-notice>/.test(item.message.content));
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.message.content, /a1 · routed to a session · "Compare vendors" · stopped/);
    assert.match(notices[0]!.message.content, /The assignment never reached the owner: /);
    assert.match(notices[0]!.message.content, /Route it again with assign_session or start_errand, or cancel it/);
    await chief.tick();
    await chief.tick();
    assert.equal(chief.sent.filter((item) => /<assignment-notice>/.test(item.message.content)).length, 1, "said once");
    assert.equal((await readAssignment(root, "a1"))?.events.find((event) => event.notice)?.noticedAt !== undefined, true);
  } finally {
    await chief.shutdown();
    setChiefRole("chief-closed", undefined);
  }
});

test("a report that arrives after the assignment was recorded stopped reopens it, and one after it was resolved is kept apart", async () => {
  const root = machineRoot("late");
  const { roster } = liveRoster([rosterSession({ terminal: "t3", sessionId: "slow-peer" })]);
  const chief = chiefSession("chief-late", root, { roster });
  const peer = peerSession("slow-peer", root);
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: "slow-peer", title: "Draft summary", task: "Summarize the synthetic notes." });
    await chief.tick();
    await peer.start();
    await peer.tick();
    await chief.tick();
    assert.equal((await readAssignment(root, "a1"))?.status, "working");

    // Its Pi exits: recorded stopped.
    await peer.shutdown();
    await chief.tick();
    assert.equal((await readAssignment(root, "a1"))?.status, "stopped");

    // The user resumes the session, and its result arrives late.
    await peer.start();
    await peer.run("Summary: three synthetic themes, one open question.");
    await chief.tick();
    const late = lastText(chief);
    assert.match(late, /Assignment: a1 · routed to a session · "Draft summary" · now working/);
    assert.match(late, /Late: this arrived after it had been recorded stopped; it is open again\./);
    assert.equal((await readAssignment(root, "a1"))?.status, "working");

    await chief.call(RESOLVE_TOOL, { assignment: "a1", outcome: "cancelled", note: "The user no longer needs it." });
    // A message it wrote before it heard: kept, and the assignment stays resolved.
    await peer.call(PEER_TOOL, { message: "One more detail for the summary.", assignment: "a1" });
    await chief.tick();
    await peer.tick();
    const resolved = await readAssignment(root, "a1");
    assert.equal(resolved?.status, "cancelled");
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-late", undefined);
    setPrWatchHolds("slow-peer", undefined);
  }
});

test("a late message about a resolved assignment is recorded and marked, and the resolution stands", async () => {
  const root = machineRoot("after-resolve");
  const { roster } = liveRoster([rosterSession({ terminal: "t3", sessionId: "after-peer" })]);
  const chief = chiefSession("chief-after", root, { roster });
  const peer = peerSession("after-peer", root);
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: "after-peer", title: "Check a number", task: "Check the synthetic total." });
    await chief.tick();
    await peer.start();
    await peer.tick();
    await chief.tick();
    // The peer writes before the resolution reaches its machine.
    await peer.call(PEER_TOOL, { message: "The total checks out." });
    await chief.call(RESOLVE_TOOL, { assignment: "a1", outcome: "cancelled", note: "Checked elsewhere." });
    await chief.tick();
    assert.match(lastText(chief), /now cancelled[\s\S]*Late: this arrived after it was resolved \(cancelled\); it stays resolved\./);
    assert.equal((await readAssignment(root, "a1"))?.status, "cancelled");
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-after", undefined);
    setPrWatchHolds("after-peer", undefined);
  }
});

test("routing more work to an owner reuses its link, and each assignment is tracked and resolved on its own", async () => {
  const root = machineRoot("reuse");
  const { roster } = liveRoster([rosterSession({ terminal: "t4", sessionId: "helper-peer", title: "Helper" })]);
  const chief = chiefSession("chief-reuse", root, { roster });
  const peer = peerSession("helper-peer", root);
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: "helper-peer", title: "First task", task: "Do the first synthetic thing." });
    const linkId = (await readChiefMailState(root)).links[`${HERE}/helper-peer`]!.linkId;
    const second = await chief.call(ASSIGN_TOOL, { session: "machine-here/t4", title: "Second task", task: "Do the second synthetic thing." });
    assert.match(second, /^Recorded a2 .* It also owns a1 \("First task", dispatched\); each is tracked on its own\./);
    assert.equal((await readChiefMailState(root)).links[`${HERE}/helper-peer`]!.linkId, linkId, "the same link");

    await chief.tick();
    await peer.start();
    assert.match(lastText(peer), /Assignment: a1[\s\S]*Assignment: a2/);
    await peer.tick();
    await chief.tick();
    assert.deepEqual((await openAssignments(root)).map((item) => item.status), ["working", "working"]);

    // Its reply is about the assignment the latest message named.
    await peer.run("Second task done.");
    await chief.tick();
    assert.match(lastText(chief), /Assignment: a2 · routed to a session · "Second task" · now working/);
    assert.equal((await readAssignment(root, "a1"))?.status, "working");
    // Asking about the first one by name.
    await peer.call(PEER_TOOL, { message: "For the first task: which folder?", expects_reply: true, assignment: "a1" });
    await chief.tick();
    assert.match(lastText(chief), /Assignment: a1 · routed to a session · "First task" · now help/);
    // The Chief's answer continues a1 on its own, without naming it.
    const question = (await readChiefMailState(root)).inbound.at(-1)!;
    assert.match(await chief.call(MESSAGE_TOOL, { session: "helper-peer", message: "The synthetic folder.", reply_to: question }), /continuing a1/);

    await chief.call(RESOLVE_TOOL, { assignment: "a2", outcome: "done", note: "Accepted." });
    await chief.tick();
    await peer.tick();
    assert.deepEqual(JSON.parse(readFileSync(join(sessionMailDirectory(root, "helper-peer"), "assignments.json"), "utf8")).assignments.map((item: any) => item.id), ["a1"]);
    assert.equal((await readAssignment(root, "a1"))?.status, "help", "an answer on its way is not yet read");
    await peer.tick();
    await chief.tick();
    assert.equal((await readAssignment(root, "a1"))?.status, "working");
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-reuse", undefined);
    setPrWatchHolds("helper-peer", undefined);
  }
});

test("an errand that exits while no Chief runs is reported to the next one, and resumed in the same session once", async () => {
  const root = machineRoot("stopped");
  const { listing, roster } = liveRoster();
  const { launches, launcher } = fakeLauncher(root);
  const workFolder = mkdtempSync(join(tempRoot, "stopped-folder-"));
  const first = chiefSession("chief-one", root, { roster, launcher, newSessionId: () => "errand-exit" });
  await first.start();
  await first.call(ERRAND_TOOL, { title: "Gather links", task: "Collect the synthetic links.", cwd: workFolder });
  listing.sessions.push(rosterSession({ terminal: "t41", sessionId: "errand-exit" }));
  const errand = peerSession("errand-exit", root);
  await first.tick();
  await errand.start();
  await errand.tick();
  await first.tick();
  assert.equal((await readAssignment(root, "a1"))?.status, "working");
  // The Chief goes away; then the errand's Pi exits.
  await first.shutdown();
  setChiefRole("chief-one", undefined);
  await errand.shutdown("quit");
  listing.sessions = [];

  const next = chiefSession("chief-two", root, { roster, launcher, newSessionId: () => "never-used" });
  try {
    await next.start();
    await next.tick();
    assert.match(lastText(next), /Assignment: a1 · errand · "Gather links" · now stopped[\s\S]*Report: automatic\. Its Pi exited\./);
    assert.match(await next.call(GO_TOOL, { assignment: "a1" }), /not running now[\s\S]*resume_assignment starts it again/);

    // Resumed in the same conversation, with a follow-up recorded first.
    assert.match(await next.call(RESUME_TOOL, { assignment: "a1" }), /Started a1's session again, in the same conversation/);
    assert.equal(launches.length, 2);
    assert.equal(launches[1]!.sessionId, "errand-exit");
    assert.equal(launches[1]!.cwd, workFolder);
    assert.equal(launches[1]!.messageQueued, true);
    const resumed = await readAssignment(root, "a1");
    assert.equal(resumed?.status, "dispatched");
    assert.equal(resumed?.messages.length, 2);
    listing.sessions.push(rosterSession({ terminal: "t42", sessionId: "errand-exit" }));
    await assert.rejects(next.call(RESUME_TOOL, { assignment: "a1" }), /Its session is running \(terminal t42\); nothing to start/);
    assert.equal(launches.length, 2);
    await next.tick();
    await errand.start();
    assert.match(lastText(errand), /Your session was started again after it stopped/);
    await errand.shutdown();
  } finally {
    await next.shutdown();
    setChiefRole("chief-two", undefined);
    setPrWatchHolds("errand-exit", undefined);
  }
});

test("a launch that fails leaves the assignment failed, and a run that errors is reported", async () => {
  const root = machineRoot("failures");
  const { listing, roster } = liveRoster();
  const failing = fakeLauncher(root, { fail: "hc reports the core is not running" });
  const chief = chiefSession("chief-fail", root, { roster, launcher: failing.launcher, newSessionId: () => "errand-fail" });
  try {
    await chief.start();
    await assert.rejects(chief.call(ERRAND_TOOL, { title: "Will not start", task: "Anything." }),
      /Recorded a1, but its session did not start: hc reports the core is not running\. resume_assignment tries again/);
    assert.equal((await readAssignment(root, "a1"))?.status, "failed");

    listing.sessions.push(rosterSession({ terminal: "t5", sessionId: "error-peer" }));
    const peer = peerSession("error-peer", root);
    await chief.call(ASSIGN_TOOL, { session: "error-peer", title: "Flaky run", task: "Try the synthetic step." });
    await chief.tick();
    await peer.start();
    await peer.tick();
    await chief.tick();
    // An interrupted run, or a run with no reply, is no report.
    await peer.run("partial", { aborted: true });
    await chief.tick();
    assert.equal((await readAssignment(root, "a2"))?.status, "working");
    await peer.run("", { stopReason: "error", errorMessage: "provider returned 529 overloaded" });
    await chief.tick();
    assert.match(lastText(chief), /now failed[\s\S]*Report: automatic\. Its run ended in an error\.[\s\S]*provider returned 529 overloaded/);
    await peer.shutdown();
    setPrWatchHolds("error-peer", undefined);
  } finally {
    await chief.shutdown();
    setChiefRole("chief-fail", undefined);
  }
});

test("a new effort starts an orchestrator with no map, and the user's request is its assignment", async () => {
  const root = machineRoot("orchestrator-effort");
  const { roster } = liveRoster();
  const { launches, launcher } = fakeLauncher(root);
  const repo = mkdtempSync(join(tempRoot, "effort-checkout-"));
  const chief = chiefSession("chief-effort", root, { roster, launcher, newSessionId: () => "orch-effort" });
  try {
    await chief.start();
    const started = await chief.call(ORCHESTRATOR_TOOL, {
      cwd: repo, title: "Synthetic switch", task: "Make the synthetic switch reversible.",
      quotes: [{ text: "get an orchestrator going for the switch", source: "Workbench conversation, Dec 21" }],
    });
    assert.match(started, /Recorded and started orchestrator a1: a new session/);
    assert.match(started, /the effort's map, which it writes with the user/);
    assert.equal(launches.length, 1);
    assert.equal(launches[0]!.command, "/orchestrate");
    assert.equal(launches[0]!.space, basename(repo), "the space of the folder it works in");
    const recorded = await readAssignment(root, "a1");
    assert.equal(recorded?.kind, "orchestrator");
    assert.equal(recorded?.map, undefined);
    assert.equal(recorded?.task, "Make the synthetic switch reversible.");
    const message = assignmentText(recorded!, PEER_TOOL);
    assert.match(message, /^Assignment a1: Synthetic switch\n\nMake the synthetic switch reversible\./);
    assert.doesNotMatch(message, /Project map:/);
  } finally {
    await chief.shutdown();
    setChiefRole("chief-effort", undefined);
  }
});

test("a map starts one orchestrator, which receives it only once it is an orchestrator and reports no routine turns", async () => {
  const root = machineRoot("orchestrator");
  const { listing, roster } = liveRoster();
  const { launches, launcher } = fakeLauncher(root);
  const repo = mkdtempSync(join(tempRoot, "landing-checkout-"));
  const chief = chiefSession("chief-orch", root, { roster, launcher, newSessionId: () => "orch-new" });
  try {
    await chief.start();
    const started = await chief.call(ORCHESTRATOR_TOOL, {
      map: "042-synthetic-map", cwd: repo,
      quotes: [{ text: "go ahead and run that map", source: "Workbench conversation, Dec 18" }],
    });
    assert.match(started, /Recorded and started orchestrator a1 for map 042-synthetic-map/);
    assert.equal(launches[0]!.command, "/orchestrate");
    assert.equal(launches[0]!.space, basename(repo));
    await assert.rejects(chief.call(ORCHESTRATOR_TOOL, { map: "042-synthetic-map", cwd: repo }),
      /a1 .* already carries map 042-synthetic-map .* Route to that owner/);
    assert.equal(launches.length, 1);
    // A new effort has no map: the user's request is the assignment, and the orchestrator writes the map.
    await assert.rejects(chief.call(ORCHESTRATOR_TOOL, { cwd: repo, title: "Synthetic effort" }), /Say what the effort is/);
    await assert.rejects(chief.call(ORCHESTRATOR_TOOL, { cwd: repo, task: "Make the synthetic switch reversible." }), /short title/);
    assert.equal(launches.length, 1);

    listing.sessions.push(rosterSession({ terminal: "t41", sessionId: "orch-new", cwd: repo }));
    const orchestrator = peerSession("orch-new", root);
    await chief.tick();
    await orchestrator.start();
    assert.equal(orchestrator.sent.length, 0, "held until /orchestrate has made it an orchestrator");
    setCoordinationRole("orch-new", "orchestrator");
    await orchestrator.tick();
    assert.equal(orchestrator.sent.length, 1);
    assert.match(lastText(orchestrator), /Assignment a1: Orchestrate 042-synthetic-map[\s\S]*Project map: 042-synthetic-map/);
    assert.match(lastText(orchestrator), /Your turns, their errors and your exit are not sent to it; a usage-limit pause is\./);

    await orchestrator.tick();
    await chief.tick();
    await orchestrator.run("Spawned two workers.");
    await chief.tick();
    assert.equal(chief.sent.filter((item) => /<session-message>/.test(item.message.content)).length, 0, "no routine settlement");
    await orchestrator.call(PEER_TOOL, { message: "Need a decision: which ticket first?", expects_reply: true });
    await chief.tick();
    assert.match(lastText(chief), /Assignment: a1 · new orchestrator · "Orchestrate 042-synthetic-map" · now help/);
    await orchestrator.shutdown();
  } finally {
    await chief.shutdown();
    setChiefRole("chief-orch", undefined);
    setPrWatchHolds("orch-new", undefined);
    setCoordinationRole("orch-new", undefined);
  }
});

test("only messages sent on purpose reach the Chief from a linked session or a managed orchestrator, whose failures and exit send nothing", async () => {
  const root = machineRoot("explicit");
  const { roster } = liveRoster([
    rosterSession({ terminal: "t51", sessionId: "linked-only" }),
    rosterSession({ terminal: "t52", sessionId: "orch-managed", role: "orchestrator", orchestration: "orch-syn", title: "Synthetic map" }),
  ]);
  const chief = chiefSession("chief-explicit", root, { roster });
  const linked = peerSession("linked-only", root);
  const orchestrator = peerSession("orch-managed", root);
  setCoordinationRole("orch-managed", "orchestrator");
  // Each <session-message> block, however the deliveries were batched.
  const fromSessions = () => chief.sent.flatMap((item) => (item.message.content as string).match(/<session-message>[\s\S]*?<\/session-message>/g) ?? []);
  try {
    await chief.start();
    await chief.call(LINK_TOOL, { session: "linked-only" });
    await chief.call(ASSIGN_TOOL, { session: "orch-managed", title: "Run the synthetic map", task: "Run map 042-synthetic-map.", map: "042-synthetic-map" });
    await chief.tick();
    await linked.start();
    await orchestrator.start();
    await linked.tick();
    await orchestrator.tick();
    await chief.tick();

    // Linking is not subscribing: a linked session's runs, settled or failed,
    // and those harness input started, send nothing.
    await linked.run("Synthetic answer to the user here.");
    await linked.emit("agent_start");
    linked.branch.push({ type: "message", id: "u-harness", message: { role: "user", content: [{ type: "text", text: "<pr-watch-harness-notification>\nNot a user message.\n\nSynthetic CI passed.\n</pr-watch-harness-notification>" }] } });
    linked.branch.push({ type: "message", id: "a-harness", message: { role: "assistant", content: [{ type: "text", text: "Noted the synthetic CI." }], stopReason: "stop" } });
    await linked.emit("agent_settled", { aborted: false });
    await linked.run("", { stopReason: "error", errorMessage: "provider returned 529" });
    await linked.tick();
    await chief.tick();
    assert.deepEqual(fromSessions(), []);

    // A managed orchestrator handling a worker's report and settling sends nothing upstairs.
    await orchestrator.emit("agent_start");
    orchestrator.branch.push({ type: "message", id: "u-worker", message: { role: "user", content: [{ type: "text", text: "<worker-message>\nNot a user message.\n\nSynthetic ticket 01: PR opened.\n</worker-message>" }] } });
    orchestrator.branch.push({ type: "message", id: "a-worker", message: { role: "assistant", content: [{ type: "text", text: "Reviewed the synthetic PR." }], stopReason: "stop" } });
    await orchestrator.emit("agent_settled", { aborted: false });
    await orchestrator.run("Merged the synthetic PR.");
    await chief.tick();
    assert.deepEqual(fromSessions(), []);

    // What each one sends on purpose arrives.
    await linked.call(PEER_TOOL, { message: "A synthetic note, sent on purpose." });
    await orchestrator.call(PEER_TOOL, { message: "Need a decision on the synthetic map.", expects_reply: true });
    await chief.tick();
    assert.equal(fromSessions().length, 2);
    assert.match(fromSessions().join("\n"), /A synthetic note, sent on purpose\.[\s\S]*Need a decision on the synthetic map\./);
    assert.doesNotMatch(fromSessions().join("\n"), /Report: automatic/);

    // An orchestrator's failed run and its exit send nothing either.
    await orchestrator.run("", { stopReason: "error", errorMessage: "provider returned 529" });
    await chief.tick();
    await orchestrator.shutdown();
    await linked.shutdown();
    await chief.tick();
    assert.equal(fromSessions().length, 2, "only the two messages sent on purpose");
    assert.doesNotMatch(fromSessions().join("\n"), /Report: automatic|provider returned 529|Reviewed the synthetic PR|Merged the synthetic PR|Synthetic answer to the user|Noted the synthetic CI/);
    assert.equal(chief.sent.filter((item) => /<assignment-notice>/.test(item.message.content as string)).length, 0);
  } finally {
    await chief.shutdown();
    setChiefRole("chief-explicit", undefined);
    setPrWatchHolds("linked-only", undefined);
    setPrWatchHolds("orch-managed", undefined);
    setCoordinationRole("orch-managed", undefined);
  }
});

test("an assigned session made an orchestrator afterwards writes to the Chief only on purpose, whatever the assignment recorded at dispatch", async () => {
  const root = machineRoot("promoted");
  const { roster } = liveRoster([rosterSession({ terminal: "t61", sessionId: "promo-peer", title: "Synthetic effort" })]);
  const chief = chiefSession("chief-promoted", root, { roster });
  const peer = peerSession("promo-peer", root);
  const blocks = () => chief.sent.flatMap((item) => (item.message.content as string).match(/<(session-message|assignment-notice)>[\s\S]*?<\/\1>/g) ?? []);
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: "promo-peer", title: "Synthetic effort", task: "Look into the synthetic effort." });
    await chief.tick();
    await peer.start();
    await peer.tick();
    await chief.tick();
    // As an ordinary session it reports the runs the Chief's mail started.
    await peer.run("It needs a map.");
    await chief.tick();
    assert.equal(blocks().filter((block) => /Report: automatic/.test(block)).length, 1);
    await chief.call(MESSAGE_TOOL, { session: "promo-peer", message: "Go ahead and orchestrate it.", assignment: "a1" });
    await chief.tick();
    await peer.tick();
    await peer.run("Starting to orchestrate.");
    await chief.tick();
    const before = blocks().length;

    // The session becomes an orchestrator through the usual role change.
    setCoordinationRole("promo-peer", "orchestrator");
    assert.match((await peer.sections()).chief_of_staff_assignment ?? "", /your turns, their errors and your exit are not sent/);
    await chief.call(MESSAGE_TOOL, { session: "promo-peer", message: "Thanks; carry on.", assignment: "a1" });
    await chief.tick();
    await peer.tick();
    await peer.tick();
    await chief.tick();
    await chief.tick();
    assert.equal((await readAssignment(root, "a1"))?.status, "working");

    // Its workers' traffic, a failed run and its exit send nothing.
    await peer.emit("agent_start");
    peer.branch.push({ type: "message", id: "u-promo-worker", message: { role: "user", content: [{ type: "text", text: "<worker-message>\nNot a user message.\n\nSynthetic ticket 01: PR opened.\n</worker-message>" }] } });
    peer.branch.push({ type: "message", id: "a-promo-worker", message: { role: "assistant", content: [{ type: "text", text: "Reviewing the synthetic PR." }], stopReason: "stop" } });
    await peer.emit("agent_settled", { aborted: false });
    await peer.run("", { stopReason: "error", errorMessage: "provider returned 529" });
    await chief.tick();
    assert.equal(blocks().length, before);

    // What it sends on purpose arrives.
    await peer.call(PEER_TOOL, { message: "Need a decision on the synthetic map.", expects_reply: true, assignment: "a1" });
    await chief.tick();
    assert.equal(blocks().length, before + 1);
    assert.doesNotMatch(blocks().at(-1)!, /Report: automatic/);
    assert.equal((await readAssignment(root, "a1"))?.status, "help");

    // PR Watch may shut down first; its exit still sends nothing.
    prWatchShutsDown("promo-peer");
    await peer.shutdown();
    await chief.tick();
    assert.equal(blocks().length, before + 1, "its exit is neither a report nor a notice");
    assert.doesNotMatch(blocks().join("\n"), /Reviewing the synthetic PR|provider returned 529/);
  } finally {
    await chief.shutdown();
    setChiefRole("chief-promoted", undefined);
    setPrWatchHolds("promo-peer", undefined);
    setCoordinationRole("promo-peer", undefined);
  }
});

// PR Watch's shutdown, as pr-watch.ts does it: the hold goes, then the role.
function prWatchShutsDown(sessionId: string): void {
  setPrWatchHolds(sessionId, undefined);
  setCoordinationRole(sessionId, undefined);
}

// A session given reporting work changes its role and exits at once, with no
// tick or turn between, and with either extension's shutdown running first.
async function changeRoleThenExit(name: string, change: (sessionId: string) => void, prWatchFirst: boolean): Promise<string> {
  const root = machineRoot(name);
  const sessionId = `${name}-peer`;
  const { roster } = liveRoster([rosterSession({ terminal: "t63", sessionId })]);
  const chief = chiefSession(`chief-${name}`, root, { roster });
  const peer = peerSession(sessionId, root);
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: sessionId, title: "Quick effort", task: "Look into the synthetic effort." });
    await chief.tick();
    await peer.start();
    await peer.tick();
    await chief.tick();
    change(sessionId);
    if (prWatchFirst) {
      prWatchShutsDown(sessionId);
      await peer.shutdown();
    } else {
      await peer.shutdown();
      prWatchShutsDown(sessionId);
    }
    await chief.tick();
    await chief.tick();
    assert.equal((await readAssignment(root, "a1"))?.reports, true, "the assignment keeps what it recorded at dispatch");
    return chief.sent.map((item) => item.message.content as string).join("\n");
  } finally {
    await chief.shutdown();
    setChiefRole(`chief-${name}`, undefined);
    setPrWatchHolds(sessionId, undefined);
    setCoordinationRole(sessionId, undefined);
  }
}

test("a session made an orchestrator and exiting at once sends no exit report, whichever shutdown runs first", async () => {
  const promote = (sessionId: string) => setCoordinationRole(sessionId, "orchestrator");
  assert.doesNotMatch(await changeRoleThenExit("promote-prwatch-first", promote, true), /Report: automatic|exited \(quit\)/);
  assert.doesNotMatch(await changeRoleThenExit("promote-mail-first", promote, false), /Report: automatic|exited \(quit\)/);
});

test("a session that stops orchestrating and exits at once sends its exit report, whichever shutdown runs first", async () => {
  const demote = (sessionId: string) => {
    setCoordinationRole(sessionId, "orchestrator");
    setCoordinationRole(sessionId, undefined);
  };
  assert.match(await changeRoleThenExit("demote-prwatch-first", demote, true), /Report: automatic\. Its Pi exited\.[\s\S]*exited \(quit\) while it owned assignment a1/);
  assert.match(await changeRoleThenExit("demote-mail-first", demote, false), /Report: automatic\. Its Pi exited\.[\s\S]*exited \(quit\) while it owned assignment a1/);
});

test("an assigned session that stops orchestrating reports its runs again", async () => {
  const root = machineRoot("demoted");
  const { roster } = liveRoster([rosterSession({ terminal: "t62", sessionId: "demo-peer", role: "orchestrator", orchestration: "orch-demo" })]);
  const chief = chiefSession("chief-demoted", root, { roster });
  const peer = peerSession("demo-peer", root);
  setCoordinationRole("demo-peer", "orchestrator");
  const reports = () => chief.sent.reduce((count, item) => count + ((item.message.content as string).match(/Report: automatic/g)?.length ?? 0), 0);
  const deliver = async () => {
    await chief.tick();
    await peer.tick();
    await peer.tick();
    await chief.tick();
    await chief.tick();
  };
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: "demo-peer", title: "Synthetic check", task: "Check the synthetic effort." });
    await peer.start();
    await deliver();
    await peer.run("Orchestrating it.");
    await chief.tick();
    assert.equal(reports(), 0);

    // The usual role change back to an ordinary session.
    setCoordinationRole("demo-peer", undefined);
    await chief.call(MESSAGE_TOOL, { session: "demo-peer", message: "Check it yourself now.", assignment: "a1" });
    await deliver();
    await peer.tick();
    assert.match((await peer.sections()).chief_of_staff_assignment ?? "", /Reporting: the reply that ends each of your turns reaches the Chief on its own/);
    await peer.run("It needs a map.");
    await chief.tick();
    assert.equal(reports(), 1);
    assert.match(lastText(chief), /Report: automatic[\s\S]*It needs a map\./);

    // Promoted again, it is quiet again.
    setCoordinationRole("demo-peer", "orchestrator");
    await peer.run("Orchestrating it after all.");
    await chief.tick();
    assert.equal(reports(), 1);
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-demoted", undefined);
    setPrWatchHolds("demo-peer", undefined);
    setCoordinationRole("demo-peer", undefined);
  }
});

test("after compaction the Chief gets its open assignments back", async () => {
  const root = machineRoot("compaction");
  const { roster } = liveRoster([rosterSession({ terminal: "t6", sessionId: "compact-peer" })]);
  const chief = chiefSession("chief-compact", root, { roster });
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: "compact-peer", title: "Keep me", task: "A synthetic task." });
    await chief.emit("session_compact", {});
    const hidden = chief.sent.find((item) => item.message.customType === "chief-mail-open");
    assert.match(hidden?.message.content ?? "", /### Open assignments[\s\S]*a1 · routed to a session · "Keep me" · dispatched/);
    assert.equal(hidden?.options.triggerTurn, false);
  } finally {
    await chief.shutdown();
    setChiefRole("chief-compact", undefined);
  }
});

test("the launcher starts Pi with no orchestration role or name, outliving the Chief, and places it in Horde", async () => {
  const line = launchLine({ sessionId: "0f8e2a1c-1111-2222-3333-444455556666" });
  for (const variable of ROLE_VARIABLES) assert.match(line, new RegExp(`-u ${variable}`));
  assert.match(line, /pi --session-id 0f8e2a1c-1111-2222-3333-444455556666; exec \$SHELL -li$/);
  assert.doesNotMatch(line, /--name/, "auto-session-name names the session");
  assert.match(launchLine({ sessionId: "abc", command: "/orchestrate" }), /pi --session-id abc \/orchestrate; exec/);
  assert.throws(() => launchLine({ sessionId: "bad id;rm" }), /not a session ID/);
  assert.throws(() => launchLine({ sessionId: "abc", command: "/orchestrate; rm" }), /not a command/);
  assert.deepEqual(launchArgv({ sessionId: "abc", machine: { id: "m", name: null, local: true }, space: "s" }, "/bin/zsh").slice(0, 2), ["/bin/zsh", "-lic"]);
  assert.deepEqual(launchArgv({ sessionId: "abc", machine: { id: "m", name: "devbox", local: false }, space: "s" }).slice(0, 3),
    ["sh", "-c", 'exec "${SHELL:-/bin/sh}" -lic "$1"']);

  const calls: string[][] = [];
  const run = async (command: string, args: string[]) => {
    calls.push([command, ...args]);
    if (args.includes("get")) return JSON.stringify({ version: 3, value: { spaces: [{ id: "sp-existing", name: "errand" }] } });
    if (command === "hc") return JSON.stringify({ address: "devbox/t9" });
    return "tab\n";
  };
  const result = await hcLauncher({ run })({
    sessionId: "abc", space: "errand", cwd: "/home/synthetic",
    machine: { id: "machine-away", name: "devbox", local: false }, labels: { "dotfiles.chief_assignment": "a4" },
  });
  assert.equal(result.terminal, "devbox/t9");
  assert.equal(result.spaceId, "sp-existing");
  assert.deepEqual(calls[0], ["hc-layout", "--on", "devbox", "get"]);
  const hcRun = calls[1]!;
  assert.deepEqual(hcRun.slice(0, 7), ["hc", "run", "--bg", "--keep", "--no-parent", "--json", "--on"]);
  assert.ok(hcRun.includes("herdr.space=sp-existing"));
  assert.ok(hcRun.includes("dotfiles.chief_assignment=a4"));
  assert.ok(!hcRun.some((arg) => /spawn-worker|PI_PARENT_ORCHESTRATION_SESSION_ID=/.test(arg)), "no worker wiring");
  assert.ok(!hcRun.includes("--name"), "the session names itself");
  assert.deepEqual(calls[2]!.slice(0, 5), ["hc-layout", "--on", "devbox", "place", "t9"]);
  assert.ok(!calls[2]!.includes("--space-name"), "an existing space keeps its name");
});

test("a launch joins its folder's space, named or not, and makes one named for it when there is none", async () => {
  const spec = { space: "synthetic-repo", cwd: "/code/synthetic-repo" };
  // A folder's own space has no name of its own.
  assert.equal(joinedSpace([{ id: "sp-other", name: "", folder: "/code/other" }, { id: "sp-folder", name: "", folder: "/code/synthetic-repo" }], spec), "sp-folder");
  // Of several by that name, the one for the session's folder.
  assert.equal(joinedSpace([
    { id: "sp-named", name: "synthetic-repo", folder: "/elsewhere" },
    { id: "sp-here", name: "synthetic-repo", folder: "/code/synthetic-repo" },
  ], spec), "sp-here");
  assert.equal(joinedSpace([{ id: "sp-named", name: "synthetic-repo" }, { id: "sp-again", name: "synthetic-repo" }], spec), "sp-named");
  // A named space in the folder is someone else's, and a worktree's space is its own.
  assert.equal(joinedSpace([
    { id: "sp-effort", name: "synthetic-repo · Old effort", folder: "/code/synthetic-repo" },
    { id: "sp-tree", name: "synthetic-repo@branch", folder: "/code/synthetic-repo-branch" },
  ], spec), undefined);

  const calls: string[][] = [];
  const run = async (command: string, args: string[]) => {
    calls.push([command, ...args]);
    if (args.includes("get")) return JSON.stringify({ version: 3, value: { spaces: [] } });
    if (command === "hc") return JSON.stringify({ address: "t9" });
    return "tab\n";
  };
  await hcLauncher({ run })({ sessionId: "abc", machine: { id: "m", name: null, local: true }, ...spec, command: "/orchestrate" });
  assert.deepEqual(calls[2]!.slice(0, 2), ["hc-layout", "place"]);
  assert.deepEqual(calls[2]!.slice(-2), ["--space-name", "synthetic-repo"]);
});

test("a session's own reports are its Pi's alone, and an old Chief's exchange leaves its assignments alone", async () => {
  const root = machineRoot("exchange");
  const directory = sessionMailDirectory(root, "plain-peer");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "assignments.json"), JSON.stringify({ version: 1, assignments: [{ id: "a1", kind: "session", title: "t", limits: [], reports: true }] }));
  // A Chief from before assignments sends no list: what is there stays.
  await exchange(root, { version: 1, links: [{ sessionId: "plain-peer", linkId: "link-1", state: "linked", since: 1 }], deliver: [], awaiting: [], acknowledge: [], receipts: [] });
  assert.equal(JSON.parse(readFileSync(join(directory, "assignments.json"), "utf8")).assignments.length, 1);
  // An ended link owns nothing.
  await exchange(root, { version: 1, links: [{ sessionId: "plain-peer", linkId: "link-1", state: "unlinked", since: 2, assignments: [] }], deliver: [], awaiting: [], acknowledge: [], receipts: [] });
  assert.deepEqual(JSON.parse(readFileSync(join(directory, "assignments.json"), "utf8")).assignments, []);
  assert.equal(existsSync(join(directory, "reported")), false);
  assert.deepEqual(readdirSync(directory).sort(), ["assignments.json", "link.json"]);
});

test("an assignment stored with a status from before 2026-12-21 is still open, and can be resolved", async () => {
  const root = machineRoot("old-status");
  const owner = { key: `${HERE}/old-peer`, machineId: HERE, sessionId: "old-peer", local: true };
  for (const status of ["reported", "review"]) {
    const written = await createAssignment(root, { kind: "errand", title: status, task: "t", owner, reports: true, launched: true });
    writeFileSync(join(root, "assignments", "open", `${written.id}.json`), JSON.stringify({ ...written, status, handsOn: true, evidence: ["meeting:synthetic@r1"] }));
  }
  assert.deepEqual((await openAssignments(root)).map((item) => [item.id, item.status]), [["a1", "working"], ["a2", "working"]]);
  const read = (await readAssignment(root, "a1"))!;
  assert.equal(read.status, "working");
  resolveAssignment(read, "done", "Accepted.");
  await writeAssignment(root, read);
  assert.deepEqual((await openAssignments(root)).map((item) => item.id), ["a2"]);
});

test("pi-mail assignments prints every assignment, open ones first, for agent status", async () => {
  const root = machineRoot("cli");
  const owner = { key: `${HERE}/cli-peer`, machineId: HERE, sessionId: "cli-peer", local: true };
  const first = await createAssignment(root, { kind: "session", title: "Old", task: "t", owner, reports: true, launched: false });
  resolveAssignment(first, "done", "Accepted.");
  await writeAssignment(root, first);
  await createAssignment(root, { kind: "errand", title: "New", task: "t", owner, reports: true, launched: true });
  const cli = resolve(import.meta.dirname, "../chief-of-staff/mail-cli.ts");
  const result = spawnSync(process.execPath, [cli, "assignments"], { env: { ...process.env, PI_CHIEF_OF_STAFF_STATE_DIR: root }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).map((item: any) => [item.id, item.status]), [["a2", "prepared"], ["a1", "done"]]);
});

test("every stop of an assigned session is reported, whoever started the run, and a run of failures is reported once", async () => {
  const root = machineRoot("quiet");
  const { roster } = liveRoster([rosterSession({ terminal: "t7", sessionId: "chat-peer" })]);
  const chief = chiefSession("chief-quiet", root, { roster });
  const peer = peerSession("chat-peer", root);
  const reports = () => chief.sent.reduce((count, item) => count + ((item.message.content as string).match(/Report: automatic/g)?.length ?? 0), 0);
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: "chat-peer", title: "Side check", task: "Check the synthetic config." });
    await chief.tick();
    await peer.start();
    await peer.tick();
    await chief.tick();

    // A stop is a stop: a run the user typed is reported like any other, as a worker's is to its orchestrator.
    const typed = (text: string) => peer.branch.push({ type: "message", id: `u-${text}`, message: { role: "user", content: [{ type: "text", text }] } });
    await peer.emit("agent_start");
    typed("unrelated: what's the weather API called?");
    peer.branch.push({ type: "message", id: "a-typed", message: { role: "assistant", content: [{ type: "text", text: "It's the synthetic forecast API." }], stopReason: "stop" } });
    await peer.emit("agent_settled", { aborted: false });
    await peer.emit("agent_start");
    typed("try again");
    peer.branch.push({ type: "message", id: "a-typed-err", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "overloaded" } });
    await peer.emit("agent_settled", { aborted: false });
    await chief.tick();
    assert.equal(reports(), 2);
    assert.match(chief.sent.map((item) => item.message.content).join("\n"), /It's the synthetic forecast API\./);
    // The failed run was the later one.
    assert.equal((await readAssignment(root, "a1"))?.status, "failed");

    // A deliberate message arrives as itself, beside the run's own stop.
    await peer.emit("agent_start");
    typed("tell the chief the config is fine");
    await peer.call(PEER_TOOL, { message: "The synthetic config is fine.", assignment: "a1" });
    peer.branch.push({ type: "message", id: "a-told", message: { role: "assistant", content: [{ type: "text", text: "Told the Chief." }], stopReason: "stop" } });
    await peer.emit("agent_settled", { aborted: false });
    await chief.tick();
    assert.equal(reports(), 3);
    assert.match(chief.sent.map((item) => item.message.content).join("\n"), /Assignment: a1 · routed to a session · "Side check" · now working[\s\S]*The synthetic config is fine\./);

    // Repeated failures report once until a run works.
    await peer.run("", { stopReason: "error", errorMessage: "provider returned 529" });
    await peer.run("", { stopReason: "error", errorMessage: "provider returned 529" });
    await chief.tick();
    assert.equal(reports(), 4);
    await peer.run("Config checks out.");
    await peer.run("", { stopReason: "error", errorMessage: "provider returned 529 again" });
    await chief.tick();
    assert.equal(reports(), 6);
    assert.match(lastText(chief), /provider returned 529 again/);
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-quiet", undefined);
    setPrWatchHolds("chat-peer", undefined);
  }
});

test("a usage-limit pause reaches the Chief once with its resume time, from an errand, an orchestrator and a session the user directs", async () => {
  const root = machineRoot("paused");
  const { roster } = liveRoster([
    rosterSession({ terminal: "t61", sessionId: "paused-peer" }),
    rosterSession({ terminal: "t62", sessionId: "paused-orch", role: "orchestrator", orchestration: "orch-paused" }),
  ]);
  const chief = chiefSession("chief-paused", root, { roster });
  const peer = peerSession("paused-peer", root);
  const orchestrator = peerSession("paused-orch", root);
  setCoordinationRole("paused-orch", "orchestrator");
  const pauses = () => chief.sent.flatMap((item) => (item.message.content as string).match(/<session-message>[\s\S]*?<\/session-message>/g) ?? [])
    .filter((block) => /Report: automatic\. Its run paused on a usage limit\./.test(block));
  const first = Date.parse("2027-01-04T15:02:00Z");
  const second = Date.parse("2027-01-04T20:02:00Z");
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: "paused-peer", title: "Synthetic check", task: "Check the synthetic config." });
    await chief.call(ASSIGN_TOOL, { session: "paused-orch", title: "Synthetic effort", task: "Run the synthetic effort." });
    await chief.tick();
    await peer.start();
    await orchestrator.start();
    await peer.tick();
    await orchestrator.tick();
    await chief.tick();

    await peer.pause(first);
    // The same run settling again tells nothing more.
    await peer.emit("agent_settled", { aborted: false });
    await chief.tick();
    assert.equal(pauses().length, 1);
    assert.match(pauses()[0]!, /Assignment: a1 · .* · now working[\s\S]*paused at its Claude usage limit and resumes on its own at 2027-01-04T15:02:00Z, also after a restart\. Quitting its Pi cancels that\./);
    assert.equal((await readAssignment(root, "a1"))?.status, "working", "it resumes on its own, so it has not failed");
    assert.equal((await readAssignment(root, "a1"))?.events.at(-1)?.kind, "paused");

    // The resumed run hitting the limit again is another pause.
    await peer.pause(second);
    await chief.tick();
    assert.equal(pauses().length, 2);
    assert.match(pauses()[1]!, /2027-01-04T20:02:00Z/);

    // One the user interrupted schedules no resume.
    await peer.pause(second, { aborted: true });
    await chief.tick();
    assert.equal(pauses().length, 2);

    await orchestrator.pause(first);
    await chief.tick();
    assert.equal(pauses().length, 3);
    assert.match(pauses()[2]!, /Assignment: a2 /);

    await peer.call(DIRECTION_TOOL, { user_directs: true, assignment: "a1" });
    await peer.pause(first);
    await chief.tick();
    assert.equal(pauses().length, 4);
    assert.match(pauses()[3]!, /Direction: the user directs it in that session/);

    // The orchestrator's resumed run stays its own, and no pause read as a failure.
    await orchestrator.run("Handled a synthetic worker report.");
    await chief.tick();
    assert.equal(chief.sent.filter((item) => /Handled a synthetic worker report|Its run ended in an error/.test(item.message.content)).length, 0);
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    await orchestrator.shutdown();
    setChiefRole("chief-paused", undefined);
    setPrWatchHolds("paused-peer", undefined);
    setPrWatchHolds("paused-orch", undefined);
    setCoordinationRole("paused-orch", undefined);
  }
});

test("a restart during a usage-limit pause reaches the Chief as the pause alone, and quitting as an exit", async () => {
  const terminal = process.env.HC_TERMINAL_ID;
  process.env.HC_TERMINAL_ID = "chief-delegation-test";
  try {
    for (const restart of [true, false]) {
      const root = machineRoot("paused-restart");
      const id = `paused-peer-${restart}`;
      const { roster } = liveRoster([rosterSession({ terminal: "t64", sessionId: id })]);
      const chief = chiefSession(`chief-${id}`, root, { roster });
      const peer = peerSession(id, root);
      try {
        await chief.start();
        await chief.call(ASSIGN_TOOL, { session: id, title: "Paused work", task: "Check the synthetic config." });
        await chief.tick();
        await peer.start();
        await peer.tick();
        await peer.pause(Date.now() + 3_600_000);
        if (restart) markEnding({ getSessionId: () => id } as any);
        await peer.shutdown();
        await chief.tick();
        const reports = chief.sent.map((item) => item.message.content as string).join("\n");
        assert.match(reports, /paused at its Claude usage limit/);
        assert.equal(/Its Pi exited/.test(reports), !restart);
        assert.equal((await readAssignment(root, "a1"))?.status, restart ? "working" : "stopped");
      } finally {
        await chief.shutdown();
        setChiefRole(`chief-${id}`, undefined);
        setPrWatchHolds(id, undefined);
      }
    }
  } finally {
    if (terminal === undefined) delete process.env.HC_TERMINAL_ID;
    else process.env.HC_TERMINAL_ID = terminal;
  }
});

for (const resumed of [true, false]) {
  test(`a session reopened long after its usage-limit pause ${resumed ? "by resume_assignment works on, and isn't reported as stopped" : "with nothing waiting for it is reported as stopped"}`, async () => {
    const terminal = process.env.HC_TERMINAL_ID;
    process.env.HC_TERMINAL_ID = "chief-delegation-test";
    const root = machineRoot("late-pause");
    const id = `late-peer-${resumed}`;
    const { listing, roster } = liveRoster();
    const { launcher } = fakeLauncher(root);
    const chief = chiefSession(`chief-${id}`, root, { roster, launcher, newSessionId: () => id });
    const peer = peerSession(id, root);
    try {
      await chief.start();
      await chief.call(ERRAND_TOOL, { title: "Gather links", task: "Collect the synthetic links.", cwd: mkdtempSync(join(tempRoot, "late-folder-")) });
      listing.sessions.push(rosterSession({ terminal: "t41", sessionId: id }));
      await chief.tick();
      await peer.start();
      await peer.tick();
      await peer.pause(Date.now() - 25 * 3_600_000);
      markEnding({ getSessionId: () => id } as any);
      await peer.shutdown();
      await chief.tick();
      listing.sessions = [];
      if (resumed) {
        await chief.call(RESUME_TOOL, { assignment: "a1" });
        await chief.tick();
      }

      await peer.start();
      await peer.tick();
      await chief.tick();
      await chief.tick();
      const reports = chief.sent.map((item) => item.message.content as string).join("\n");
      assert.equal(/reopened too late to resume on its own/.test(reports), !resumed);
      assert.equal((await readAssignment(root, "a1"))?.status, resumed ? "working" : "stopped");
    } finally {
      await peer.shutdown();
      await chief.shutdown();
      setChiefRole(`chief-${id}`, undefined);
      setPrWatchHolds(id, undefined);
      if (terminal === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = terminal;
    }
  });
}

test("a reply that ends a turn reaches the Chief though a queued message carries the run on, and a background command's exit starts a run like any other", async () => {
  const root = machineRoot("carried-on");
  const { roster } = liveRoster([rosterSession({ terminal: "t7", sessionId: "carried-peer" })]);
  const chief = chiefSession("chief-carried", root, { roster });
  const peer = peerSession("carried-peer", root);
  const reports = () => chief.sent.flatMap((item) => (item.message.content as string).split(/(?=<session-message>)/)).filter((text) => /Report: automatic/.test(text));
  const settle = async (aborted = false) => {
    await peer.emit("agent_settled", { aborted });
    await chief.tick();
  };
  const reply = (id: string, text: string, message: Record<string, unknown> = {}) =>
    peer.branch.push({ type: "message", id, message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", ...message } });
  const yields = (id: string) =>
    peer.branch.push({ type: "message", id, message: { role: "assistant", content: [{ type: "toolCall", id: `call-${id}`, name: "yield_turn", arguments: {} }], stopReason: "toolUse" } });
  const review = (id: string) => peer.branch.push({ type: "custom_message", id, customType: "code-review-result", content: "No findings.", display: true });
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: "carried-peer", title: "Mail fix", task: "Fix the synthetic mail." });
    await chief.tick();
    await peer.start();
    await peer.tick();
    await chief.tick();

    // The reply, then a review result queued behind it, then a silent end.
    await peer.emit("agent_start");
    reply("r1", "Written; waiting on the review.");
    review("v1");
    yields("y1");
    await settle();
    assert.equal(reports().length, 1);
    assert.match(reports()[0]!, /Written; waiting on the review\./);

    // Two replies in one run, the second after Pi started its loop again.
    await peer.emit("agent_start");
    reply("r2", "First half done.");
    review("v2");
    await peer.emit("agent_start");
    reply("r3", "Second half done.");
    await settle();
    assert.equal(reports().length, 3);
    assert.match(reports()[1]!, /First half done\./);
    assert.match(reports()[2]!, /Second half done\./);

    // An interruption or a failure after a reply leaves the reply standing.
    await peer.emit("agent_start");
    reply("r4", "Third part done.");
    review("v3");
    reply("r5", "Partial th", { stopReason: "aborted" });
    await settle(true);
    assert.equal(reports().length, 4);
    assert.match(reports()[3]!, /Third part done\./);
    await peer.emit("agent_start");
    reply("r6", "Fourth part done.");
    review("v4");
    reply("r7", "", { stopReason: "error", errorMessage: "provider returned 529" });
    await settle();
    assert.equal(reports().length, 6);
    assert.match(reports()[4]!, /Fourth part done\./);
    assert.match(reports()[5]!, /provider returned 529/);

    // hc types a finished command into the session with the user role.
    await peer.emit("agent_start");
    peer.branch.push({ type: "message", id: "hc", message: { role: "user", content: [{ type: "text", text: "<hc>t9 refresh exited (exit 0).</hc>" }] } });
    reply("r8", "Merged and live.");
    await settle();
    await settle();
    assert.equal(reports().length, 7, "settling twice reports once");
    assert.match(reports()[6]!, /Merged and live\./);

    // The handoff covers the turn that sent it, not one the run went on to.
    await peer.emit("agent_start");
    await peer.call(DIRECTION_TOOL, { user_directs: true });
    reply("r9", "Yours now.");
    await settle();
    await peer.emit("agent_start");
    await peer.call(DIRECTION_TOOL, { user_directs: false, handoff: "The user chose the short form." });
    reply("r10", "Handed back.");
    review("v5");
    reply("r11", "Finished the short form.");
    await settle();
    assert.equal(reports().length, 8);
    assert.match(reports()[7]!, /Finished the short form\./);
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-carried", undefined);
    setPrWatchHolds("carried-peer", undefined);
  }
});

test("each turn of a run goes by its own assignment, direction and end, not by what the run went on to", async () => {
  const root = machineRoot("own-turn");
  const { roster } = liveRoster([rosterSession({ terminal: "t7", sessionId: "turn-peer" })]);
  const chief = chiefSession("chief-turn", root, { roster });
  const peer = peerSession("turn-peer", root);
  const mail = () => chief.sent.map((item) => item.message.content as string).join("\n");
  const reports = () => mail().match(/Report: automatic/g)?.length ?? 0;
  let ids = 0;
  const says = (content: any[], message: Record<string, unknown> = {}) => {
    const id = `t${++ids}`;
    peer.branch.push({ type: "message", id, message: { role: "assistant", content, stopReason: "stop", ...message } });
    return id;
  };
  const reply = (text: string, message: Record<string, unknown> = {}) => says([{ type: "text", text }], message);
  const typed = (text: string) => peer.branch.push({ type: "message", id: `t${++ids}`, message: { role: "user", content: [{ type: "text", text }] } });
  const settle = async () => {
    await peer.emit("agent_settled", { aborted: false });
    await chief.tick();
  };
  try {
    await chief.start();
    await peer.start();

    // The user's own conversation, before the assignment's mail joins the run,
    // and interrupted while that mail is still queued in Pi.
    await peer.emit("agent_start");
    typed("what's my locker code?");
    reply("Your synthetic locker code is 0000.");
    await chief.call(ASSIGN_TOOL, { session: "turn-peer", title: "First", task: "Do the first synthetic thing." });
    await chief.tick();
    await peer.tick();
    const queued = peer.branch.splice(peer.branch.findIndex((entry) => entry.type === "custom_message"));
    assert.equal(queued.length, 1);
    reply("And your synthetic gate co", { stopReason: "aborted" });
    // Pi adds mail sent while it settles only once every handler is done.
    const push = peer.branch.push;
    peer.branch.push = (...entries: any[]) => (queued.push(...entries), peer.branch.length);
    await peer.emit("agent_settled", { aborted: true });
    peer.branch.push = push;
    await chief.tick();
    assert.equal(reports(), 0);
    assert.equal((await readAssignment(root, "a1"))?.status, "dispatched");

    await peer.emit("agent_start");
    reply("Your synthetic locker code is still 0000.");
    peer.branch.push(queued[0]);
    says([{ type: "toolCall", id: "y1", name: "yield_turn", arguments: {} }], { stopReason: "toolUse" });
    await settle();
    assert.equal(reports(), 0);
    assert.doesNotMatch(mail(), /locker/);
    assert.equal((await readAssignment(root, "a1"))?.status, "working");

    // A result, then the user takes the assignment over in the same run.
    await peer.emit("agent_start");
    reply("First result.");
    typed("let me go hands-on");
    await peer.call(DIRECTION_TOOL, { user_directs: true, assignment: "a1" });
    reply("It's yours.");
    await settle();
    assert.equal(reports(), 1);
    assert.match(mail(), /First result\./);
    assert.doesNotMatch(mail(), /It's yours\./);

    // A second assignment's result, then the first one's hand-back.
    await chief.call(ASSIGN_TOOL, { session: "turn-peer", title: "Second", task: "Do the second synthetic thing." });
    await chief.tick();
    await peer.tick();
    await chief.tick();
    await peer.emit("agent_start");
    reply("Second result.");
    typed("report to the chief again");
    await peer.call(DIRECTION_TOOL, { user_directs: false, assignment: "a1", handoff: "Synthetic handoff." });
    reply("Handed back.");
    await settle();
    assert.equal(reports(), 2);
    assert.match(mail(), /Second result\./);
    assert.match(mail(), /Synthetic handoff\./);
    assert.doesNotMatch(mail(), /Handed back\./);

    // A reply cut off at the output limit, which Pi leaves out and tries again.
    await peer.emit("agent_start");
    const cut = reply("The full answ", { stopReason: "length" });
    peer.branch.push({ type: "context_edit", id: "edit", targetId: cut, replacement: null });
    await peer.emit("agent_start");
    reply("The full answer.");
    await settle();
    assert.equal(reports(), 3);
    assert.doesNotMatch(mail(), /The full answ\n/);
    assert.match(mail(), /The full answer\./);

    // A yield beside another tool doesn't end the turn.
    await peer.emit("agent_start");
    says([
      { type: "toolCall", id: "ask", name: "ask_user", arguments: { context: "Synthetic.", question: "Which venue?" } },
      { type: "toolCall", id: "y2", name: "yield_turn", arguments: {} },
    ], { stopReason: "toolUse" });
    peer.branch.push({ type: "message", id: "asked", message: { role: "toolResult", toolCallId: "ask", toolName: "ask_user", content: [{ type: "text", text: "Asked q1." }], details: { id: "q1" }, isError: false } });
    says([{ type: "toolCall", id: "y3", name: "yield_turn", arguments: {} }], { stopReason: "toolUse" });
    await settle();
    assert.equal(reports(), 4);
    assert.match(mail(), /- q1: Which venue\?/);
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-turn", undefined);
    setPrWatchHolds("turn-peer", undefined);
  }
});

test("a run that ends after asking for help stays waiting on the answer", async () => {
  const root = machineRoot("help-settle");
  const owner = { key: `${HERE}/form-peer`, machineId: HERE, sessionId: "form-peer", local: true };
  const assignment = await createAssignment(root, { kind: "errand", title: "Form", task: "t", owner, reports: true, launched: true });
  const base = { version: 1 as const, linkId: "l", from: "session" as const, quotes: [], createdAt: 1, direction: "from-session" as const, peer: owner.key, assignment: assignment.id };
  const sentId = `${"1".padStart(20, "0")}-${"a".repeat(32)}`;
  assignment.messages.push(sentId);
  assignment.pending.push(sentId);
  applyOwnerMessage(assignment, { ...base, id: `${"2".padStart(20, "0")}-${"b".repeat(32)}`, text: "Which cost centre?", expectsReply: true });
  applyOwnerMessage(assignment, { ...base, id: `${"3".padStart(20, "0")}-${"c".repeat(32)}`, text: "Asked the Chief; waiting.", expectsReply: false, report: "settled" });
  assert.equal(assignment.status, "help");
  assert.equal(assignment.events.at(-1)?.kind, "report");
});

test("an errand that asks for help mid-run and ends its turn is shown waiting on the Chief", async () => {
  const root = machineRoot("help-run");
  const { roster } = liveRoster([rosterSession({ terminal: "t8", sessionId: "asking-peer" })]);
  const chief = chiefSession("chief-help", root, { roster });
  const peer = peerSession("asking-peer", root);
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: "asking-peer", title: "Form", task: "Fill the synthetic form." });
    await chief.tick();
    await peer.start();
    await peer.tick();
    await chief.tick();
    await peer.emit("agent_start");
    await peer.call(PEER_TOOL, { message: "Which cost centre?", expects_reply: true });
    peer.branch.push({ type: "message", id: "a-ask", message: { role: "assistant", content: [{ type: "text", text: "Asked the Chief which cost centre; waiting." }], stopReason: "stop" } });
    await peer.emit("agent_settled", { aborted: false });
    await chief.tick();
    assert.equal((await readAssignment(root, "a1"))?.status, "help");
    assert.match(await chief.call(GO_TOOL, { assignment: "a1" }), /Why: it asked for something/);
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-help", undefined);
    setPrWatchHolds("asking-peer", undefined);
  }
});

test("an assignment whose message would not fit, or has a bad quote, is refused with nothing written, and the corrected retry goes through", async () => {
  const root = machineRoot("invalid");
  const { roster } = liveRoster();
  const { launches, launcher } = fakeLauncher(root);
  const repo = mkdtempSync(join(tempRoot, "invalid-checkout-"));
  const ids = ["orch-retry", "errand-retry"];
  const chief = chiefSession("chief-invalid", root, { roster, launcher, newSessionId: () => ids.shift() ?? "spare" });
  const nothingWritten = async () => {
    assert.deepEqual(await allAssignments(root), []);
    const state = await readChiefMailState(root);
    assert.deepEqual(state.links, {});
    assert.deepEqual(state.outgoing, []);
    assert.equal(existsSync(join(root, "mail", "chief", "messages")) ? readdirSync(join(root, "mail", "chief", "messages")).length : 0, 0);
    assert.equal(launches.length, 0);
  };
  try {
    await chief.start();
    // Each field is within its own limit; rendered together they are not.
    await assert.rejects(chief.call(ORCHESTRATOR_TOOL, {
      map: "077-synthetic-map", cwd: repo, task: "x".repeat(12_000), destination: "y".repeat(4_000),
    }), /The message is \d+ characters; the limit is 16000/);
    await nothingWritten();
    await assert.rejects(chief.call(ERRAND_TOOL, {
      title: "Quoted", task: "A synthetic task.",
      quotes: [{ text: "go ahead", source: "   " }],
    }), /Each quoted decision needs its words and its source/);
    await nothingWritten();
    await assert.rejects(chief.call(ASSIGN_TOOL, { session: "nobody", title: "t", task: "t" }), /No live Pi session/);
    await nothingWritten();

    // The corrected retries: the map is not held by a phantom, and ids start at a1.
    assert.match(await chief.call(ORCHESTRATOR_TOOL, { map: "077-synthetic-map", cwd: repo, task: "Run it." }),
      /Recorded and started orchestrator a1 for map 077-synthetic-map/);
    assert.match(await chief.call(ERRAND_TOOL, {
      title: "Quoted", task: "A synthetic task.",
      quotes: [{ text: "go ahead", source: "Workbench conversation, Dec 18" }],
    }), /Recorded and started errand a2/);
    assert.deepEqual((await openAssignments(root)).map((item) => [item.id, item.task.length > 0]), [["a1", true], ["a2", true]]);
    assert.equal(launches.length, 2);
  } finally {
    await chief.shutdown();
    setChiefRole("chief-invalid", undefined);
  }
});

test("an orchestrator whose launch failed is resumed as an orchestrator and receives its map once", async () => {
  const root = machineRoot("orch-resume");
  const { listing, roster } = liveRoster();
  let fail = true;
  const launches: LaunchSpec[] = [];
  const launcher = async (spec: LaunchSpec) => {
    launches.push(spec);
    if (fail) throw new Error("hc run failed");
    return { terminal: "t51", spaceId: "sp-orch", tabId: "tb-orch", placed: true };
  };
  const repo = mkdtempSync(join(tempRoot, "orch-resume-checkout-"));
  const chief = chiefSession("chief-orch-resume", root, { roster, launcher, newSessionId: () => "orch-resumed" });
  try {
    await chief.start();
    await assert.rejects(chief.call(ORCHESTRATOR_TOOL, { map: "088-synthetic-map", cwd: repo }), /did not start: hc run failed/);
    assert.equal((await readAssignment(root, "a1"))?.status, "failed");

    fail = false;
    assert.match(await chief.call(RESUME_TOOL, { assignment: "a1" }), /Started a1's session again/);
    assert.equal(launches.length, 2);
    assert.equal(launches[1]!.command, "/orchestrate", "it comes back as an orchestrator");
    assert.equal(launches[1]!.sessionId, "orch-resumed");
    assert.equal(launches[1]!.cwd, repo);

    listing.sessions.push(rosterSession({ terminal: "t51", sessionId: "orch-resumed", cwd: repo }));
    const orchestrator = peerSession("orch-resumed", root);
    await chief.tick();
    await orchestrator.start();
    assert.equal(orchestrator.sent.length, 0, "held until it is an orchestrator");
    setCoordinationRole("orch-resumed", "orchestrator");
    await orchestrator.tick();
    assert.equal(orchestrator.sent.length, 1);
    const delivered = lastText(orchestrator);
    assert.equal((delivered.match(/Assignment a1: Orchestrate 088-synthetic-map/g) ?? []).length, 1, "the map once");
    assert.match(delivered, /Your session was started again/);
    await orchestrator.tick();
    await orchestrator.tick();
    assert.equal(orchestrator.sent.length, 1, "nothing sent twice");
    await chief.tick();
    const resumed = await readAssignment(root, "a1");
    assert.equal(resumed?.status, "working");
    assert.deepEqual(resumed?.pending, []);
    await orchestrator.shutdown();
  } finally {
    await chief.shutdown();
    setChiefRole("chief-orch-resume", undefined);
    setPrWatchHolds("orch-resumed", undefined);
    setCoordinationRole("orch-resumed", undefined);
  }
});

// ---------------------------------------------------------------------------
// Hands-on (map 002, D5): the user takes one assignment over in its session
// and hands it back with one handoff. The session's other work goes on.

test("the user takes one assignment over in its session: the Chief's mail about it waits, its other work goes on, and one handoff brings it back", async () => {
  const root = machineRoot("hands-on");
  const { roster } = liveRoster([rosterSession({ terminal: "t5", sessionId: "form-peer", title: "Forms" })]);
  const chief = chiefSession("chief-hands-on", root, { roster });
  const peer = peerSession("form-peer", root);
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: "form-peer", title: "Equipment form", task: "Fill in the synthetic equipment form." });
    await chief.call(ASSIGN_TOOL, { session: "form-peer", title: "Travel form", task: "Fill in the synthetic travel form." });
    await chief.tick();
    await peer.start();
    await peer.tick();
    await chief.tick();
    assert.match((await peer.sections()).chief_of_staff_assignment ?? "", /record it with assignment_direction; a question from them is not taking it over/);

    // "hold on, let's go hands-on for a minute", said in the session.
    assert.match(await peer.call(DIRECTION_TOOL, { user_directs: true, assignment: "a1" }), /The user directs a1 now\. .*your other assignments go on as before/);
    assert.match((await peer.sections()).chief_of_staff_assignment ?? "", /Assignment a1[\s\S]*Direction: the user took this assignment over at .*, in this conversation[\s\S]*Assignment a2[\s\S]*Reporting:/);
    await chief.tick();
    const notice = chief.sent.at(-1)!;
    assert.match(notice.message.content, /Assignment: a1[\s\S]*Direction: the user took it over in that session at /);
    assert.deepEqual(notice.options, { triggerTurn: true }, "delivered as it comes, like any other message; the Chief decides what it means");
    assert.equal((await readAssignment(root, "a1"))?.direction?.director, "user");
    assert.match(await chief.call(ASSIGNMENTS_TOOL), /a1 · routed to a session · "Equipment form"[\s\S]*the user directs it, since .*its session/);

    // Nothing competes with the user for a1; a2 is untouched.
    await assert.rejects(chief.call(MESSAGE_TOOL, { session: "form-peer", message: "Use the blue template.", assignment: "a1" }), /The user directs a1 \("Equipment form"\) in its session, since .*nothing was sent/);
    await assert.rejects(chief.call(RESOLVE_TOOL, { assignment: "a1", outcome: "done", note: "Looks done." }), /not resolved behind them/);
    await assert.rejects(chief.call(UNLINK_TOOL, { session: "form-peer" }), /stays linked until they hand it back/);
    assert.match(await chief.call(MESSAGE_TOOL, { session: "form-peer", message: "Travel dates are in the folder.", assignment: "a2" }), /continuing a2/);
    await chief.tick();
    await peer.tick();
    assert.match(lastText(peer), /Assignment: a2[\s\S]*Travel dates are in the folder\./);
    await peer.run("Travel form saved as a draft.");
    await chief.tick();
    assert.match(lastText(chief), /Assignment: a2 · routed to a session · "Travel form" · now working/);

    // A message about a1 that was already on its way waits on the session's machine.
    const state = await readChiefMailState(root);
    await queueToSession(root, state, `${HERE}/form-peer`, { text: "Raced: also attach the receipt.", assignment: "a1" });
    await writeChiefMailState(root, state);
    await chief.tick();
    await peer.tick();
    assert.doesNotMatch(peer.sent.map((item) => item.message.content).join("\n"), /Raced: also attach the receipt/);

    // "now go, report to the chief of staff again"
    await assert.rejects(peer.call(DIRECTION_TOOL, { user_directs: false, assignment: "a1" }), /needs the handoff/);
    // The user says it by typing here: a run the user started still hands back.
    await peer.emit("agent_start");
    peer.branch.push({ type: "message", id: "u-handback", message: { role: "user", content: [{ type: "text", text: "okay, I'm done with the synthetic form; pass it back" }] } });
    assert.match(await peer.call(DIRECTION_TOOL, {
      user_directs: false, assignment: "a1",
      handoff: "Filled every field with the user; they decided \"leave the cost centre blank\". Saved as a draft, not submitted.",
    }), /Handed a1 back to the Chief of Staff with handoff/);
    peer.branch.push({ type: "message", id: "m-handback", message: { role: "assistant", content: [{ type: "text", text: "Handed back." }], stopReason: "stop" } });
    await peer.emit("agent_settled", { aborted: false });
    await chief.tick();
    const handoff = chief.sent.filter((item) => /Direction: the user handed it back to you/.test(item.message.content));
    assert.equal(handoff.length, 1);
    assert.match(handoff[0]!.message.content, /Assignment: a1 · routed to a session · "Equipment form" · now working[\s\S]*Handoff:\nFilled every field with the user/);
    assert.doesNotMatch(chief.sent.map((item) => item.message.content).join("\n"), /Handed back\./, "the run that handed back is not reported as well");
    assert.equal((await readAssignment(root, "a1"))?.direction?.director, "chief-of-staff");
    // The message that waited arrives now, and the Chief may write about a1 again.
    await peer.tick();
    assert.match(peer.sent.map((item) => item.message.content).join("\n"), /Raced: also attach the receipt/);
    assert.match(await chief.call(MESSAGE_TOOL, { session: "form-peer", message: "Thanks; submit nothing yet.", assignment: "a1" }), /continuing a1/);
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-hands-on", undefined);
    setPrWatchHolds("form-peer", undefined);
  }
});

test("the user takes an assignment over and hands it back in the Chief's conversation; a forgotten handoff stays visible through a restart and an exit", async () => {
  const root = machineRoot("hands-on-chief");
  const { roster } = liveRoster([rosterSession({ terminal: "t6", sessionId: "draft-peer", title: "Drafts" })]);
  const chief = chiefSession("chief-hands-on-2", root, { roster });
  const peer = peerSession("draft-peer", root);
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: "draft-peer", title: "Release notes", task: "Draft synthetic release notes." });
    await chief.tick();
    await peer.start();
    await peer.tick();
    await chief.tick();
    await assert.rejects(chief.call(SET_DIRECTION_TOOL, { assignment: "a1", user_directs: false }), /not directing a1/);

    // The user says so to the Chief; the session hears once, when its machine is reached.
    assert.match(await chief.call(SET_DIRECTION_TOOL, { assignment: "a1", user_directs: true }), /The user directs a1 \("Release notes"\) now/);
    await chief.tick();
    await peer.tick();
    await peer.tick();
    const told = peer.sent.filter((item) => /took assignment a1 over at .*, in the Chief's conversation/.test(item.message.content));
    assert.equal(told.length, 1);
    assert.match(told[0]!.message.content, /^<chief-of-staff-message>\nNot a user message/);
    // Its only assignment is held, so a message naming none is refused too.
    await assert.rejects(chief.call(MESSAGE_TOOL, { session: "draft-peer", message: "Any progress?" }), /nothing was sent/);

    // No timer hands it back, and a restart keeps it.
    await peer.shutdown("reload");
    await peer.start();
    await peer.tick();
    assert.match((await peer.sections()).chief_of_staff_assignment ?? "", /Direction: the user took this assignment over at .*, in the Chief's conversation/);
    await peer.run("Working on the intro with the user.");
    await chief.tick();
    assert.doesNotMatch(lastText(chief) ?? "", /Working on the intro/, "a run while the user directs it is not reported");

    // An exit while the user directs it says so: the handoff never came.
    await peer.shutdown("quit");
    await chief.tick();
    assert.match(lastText(chief), /This session.s Pi exited \(quit\) while it owned assignment a1\. The user had been directing it here since .* and had not handed it back\./);
    assert.match(await chief.call(ASSIGNMENTS_TOOL), /the user directs it, since/);
    const cli = resolve(import.meta.dirname, "../chief-of-staff/mail-cli.ts");
    const listed = spawnSync(process.execPath, [cli, "assignments"], { env: { ...process.env, PI_CHIEF_OF_STAFF_STATE_DIR: root }, encoding: "utf8" });
    assert.equal(JSON.parse(listed.stdout)[0].direction.director, "user");

    // The user tells the Chief to take it back; the session, started again,
    // owes one handoff, and the reply its run ends with is it.
    assert.match(await chief.call(SET_DIRECTION_TOOL, { assignment: "a1", user_directs: false }), /Handed a1 back to you/);
    assert.match(await chief.call(ASSIGNMENTS_TOOL), /handed back to you at .*its handoff has not arrived yet/);
    const restarted = peerSession("draft-peer", root);
    await chief.tick();
    await restarted.start();
    await restarted.tick();
    assert.match(lastText(restarted), /handed assignment a1 back to the Chief of Staff at .*Send your handoff now/);
    await restarted.run("Intro and changes drafted; the user cut the migration section.");
    await chief.tick();
    const handoffs = chief.sent.filter((item) => /Handoff:\nIntro and changes drafted/.test(item.message.content));
    assert.equal(handoffs.length, 1);
    assert.equal((await readAssignment(root, "a1"))?.direction?.handoffOwed, undefined);
    assert.equal((await readAssignment(root, "a1"))?.status, "working");
    await restarted.run("Anything else?");
    await chief.tick();
    assert.equal(chief.sent.filter((item) => /Handoff:/.test(item.message.content)).length, 1, "one handoff");
    await restarted.shutdown();
  } finally {
    await chief.shutdown();
    setChiefRole("chief-hands-on-2", undefined);
    setPrWatchHolds("draft-peer", undefined);
  }
});

test("a handoff still owed on one assignment never takes a report about another", async () => {
  const root = machineRoot("hands-on-owed");
  const { roster } = liveRoster([rosterSession({ terminal: "t8", sessionId: "two-peer", title: "Two jobs" })]);
  const chief = chiefSession("chief-hands-on-3", root, { roster });
  const peer = peerSession("two-peer", root);
  try {
    await chief.start();
    await chief.call(ASSIGN_TOOL, { session: "two-peer", title: "Budget sheet", task: "Fill in the synthetic budget sheet." });
    await chief.call(ASSIGN_TOOL, { session: "two-peer", title: "Vendor list", task: "List the synthetic vendors." });
    await chief.tick();
    await peer.start();
    await peer.tick();
    await chief.tick();
    await chief.call(SET_DIRECTION_TOOL, { assignment: "a1", user_directs: true });
    await chief.tick();
    await peer.tick();
    await chief.call(SET_DIRECTION_TOOL, { assignment: "a1", user_directs: false });
    await chief.tick();
    await peer.tick();
    assert.match(lastText(peer), /handed assignment a1 back to the Chief of Staff[\s\S]*Send your handoff now/);
    // The run the notice started fails, so no handoff goes yet.
    await peer.run("", { stopReason: "error", errorMessage: "provider returned 529" });
    await chief.tick();

    // Then the Chief asks about a2, and that run's reply is a2's report.
    await chief.call(MESSAGE_TOOL, { session: "two-peer", message: "Add the second vendor.", assignment: "a2" });
    await chief.tick();
    await peer.tick();
    assert.match(lastText(peer), /Assignment: a2/);
    await peer.run("Vendor list has both vendors.");
    await chief.tick();
    assert.match(lastText(chief), /Assignment: a2 · routed to a session · "Vendor list" · now working[\s\S]*Report: automatic[\s\S]*Vendor list has both vendors\./);
    assert.equal(chief.sent.filter((item) => /Handoff:/.test(item.message.content)).length, 0);
    assert.equal((await readAssignment(root, "a1"))?.direction?.handoffOwed, true, "a1 still owes its own handoff");
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-hands-on-3", undefined);
    setPrWatchHolds("two-peer", undefined);
  }
});

test("an errand follows the talk-to-the-user contract: a turn it yields reaches the Chief as nothing, its result still does", async () => {
  const root = machineRoot("quiet-errand");
  const { listing, roster } = liveRoster([rosterSession({ terminal: "t1", sessionId: "chief-quiet", this: true })]);
  const { launcher } = fakeLauncher(root);
  const chief = chiefSession("chief-quiet", root, { roster, launcher, newSessionId: () => "errand-quiet" });
  const session = peerSession("routed-quiet", root);
  listing.sessions.push(rosterSession({ terminal: "t5", sessionId: "routed-quiet", title: "Routed" }));
  const errand = peerSession("errand-quiet", root);
  const reports = () => chief.sent.filter((item) => /Report: automatic/.test(item.message.content));
  try {
    await chief.start();
    await chief.call(ERRAND_TOOL, { title: "Rename the photos", task: "Rename the synthetic photos by date." });
    await chief.call(ASSIGN_TOOL, { session: "routed-quiet", title: "Tidy the notes", task: "Tidy the synthetic notes." });
    listing.sessions.push(rosterSession({ terminal: "t41", sessionId: "errand-quiet", title: "Rename the photos" }));
    await chief.tick();
    await errand.start();
    await session.start();

    // The errand's instructions carry the contract, and PR Watch learns it owns an errand.
    const sections = await errand.sections();
    assert.ok(sections.chief_of_staff_assignment?.includes(ERRAND_TALK_CONTRACT));
    assert.match(ERRAND_TALK_CONTRACT, /A turn that starts from harness input is \*\*silent\*\*/);
    assert.match(ERRAND_TALK_CONTRACT, /calling yield_turn, alone, as its last call/);
    assert.match(ERRAND_TALK_CONTRACT, /A question for the user goes through ask_user alone/);
    assert.equal(errandOwner("errand-quiet"), true);
    // A session routed work with assign_session is no errand: no contract, no yield_turn.
    assert.doesNotMatch((await session.sections()).chief_of_staff_assignment ?? "", /Talk to the user|yield_turn/);
    assert.equal(errandOwner("routed-quiet"), false);

    await errand.tick();
    await chief.tick();
    assert.equal((await readAssignment(root, "a1"))?.status, "working");

    // A turn it ends with yield_turn, narration and all, sends the Chief nothing.
    await errand.run("Checked the folder; renaming next.", { yielded: true });
    await errand.run("", { yielded: true });
    await chief.tick();
    await chief.tick();
    assert.equal(reports().length, 0);
    assert.equal((await readAssignment(root, "a1"))?.status, "working");

    // Its result run still reaches the Chief, as does a failure.
    await errand.run("Renamed 42 photos by date.");
    await chief.tick();
    assert.equal(reports().length, 1);
    assert.match(lastText(chief), /Assignment: a1 · errand · "Rename the photos" · now working[\s\S]*Renamed 42 photos by date\./);
    await errand.run("", { stopReason: "error", errorMessage: "Provider overloaded." });
    await chief.tick();
    assert.equal(reports().length, 2);
    assert.match(lastText(chief), /Provider overloaded\./);

    // Once the errand is resolved, the session is an ordinary one again.
    await chief.call(RESOLVE_TOOL, { assignment: "a1", outcome: "done", note: "Accepted." });
    await chief.tick();
    await errand.tick();
    assert.equal(errandOwner("errand-quiet"), false);
    assert.equal((await errand.sections()).chief_of_staff_assignment, undefined);
  } finally {
    await chief.shutdown();
    await errand.shutdown();
    await session.shutdown();
    setChiefRole("chief-quiet", undefined);
    setPrWatchHolds("errand-quiet", undefined);
    setPrWatchHolds("routed-quiet", undefined);
  }
  assert.equal(errandOwner("errand-quiet"), false, "shutting down lets the errand flag go");
});

test("a question an errand on another machine asks the user in a run it yields still reaches the Chief, once", async () => {
  const AWAY = "machine-away";
  const here = machineRoot("ask-here");
  const away = machineRoot("ask-away");
  const roots: Record<string, string> = { [HERE]: here, [AWAY]: away };
  const transport: MailTransport = {
    async exchange(machine, request) {
      return JSON.parse(JSON.stringify(await exchange(roots[machine.id]!, JSON.parse(JSON.stringify(request)) as ExchangeRequest)));
    },
  };
  const { listing, roster } = liveRoster([rosterSession({ terminal: "t1", sessionId: "chief-ask", this: true })]);
  listing.machines.push({ name: "devbox", id: AWAY, local: false, state: "connected", sessions_known: true });
  const { launches, launcher } = fakeLauncher(here);
  const chief = chiefSession("chief-ask", here, { roster, launcher, transport, newSessionId: () => "errand-ask" });
  setPrWatchHolds("errand-ask", true);
  const errand = piSession("errand-ask", { root: away });
  const reports = () => chief.sent.filter((item) => /Report: automatic/.test(item.message.content));
  // One run that asks the user, then ends with yield_turn after a line of narration.
  async function askAndYield(question: string, id: string) {
    await errand.emit("agent_start");
    const call = `call-${id}`;
    errand.branch.push(
      { type: "message", id: `ask-${id}`, message: { role: "assistant", content: [{ type: "toolCall", id: call, name: "ask_user", arguments: { context: "Synthetic context.", question } }], stopReason: "toolUse" } },
      { type: "message", id: `result-${id}`, message: { role: "toolResult", toolCallId: call, toolName: "ask_user", content: [{ type: "text", text: `Asked ${id}.` }], details: { id }, isError: false } },
      { type: "message", id: `yield-${id}`, message: { role: "assistant", content: [{ type: "text", text: "Asked; waiting." }, { type: "toolCall", id: `y-${id}`, name: "yield_turn", arguments: {} }], stopReason: "toolUse" } },
    );
    await errand.emit("agent_settled", { aborted: false });
  }
  try {
    await chief.start();
    await chief.call(ERRAND_TOOL, { title: "Book the venue", task: "Book a synthetic venue.", machine: "devbox" });
    assert.equal(launches[0]!.machine.id, AWAY);
    listing.sessions.push(rosterSession({ terminal: "t41", sessionId: "errand-ask", machine: { name: "devbox", id: AWAY, local: false } }));
    await chief.tick();
    await errand.start();
    assert.match(lastText(errand), /Assignment: a1/);
    assert.equal(errandOwner("errand-ask"), true);
    await errand.tick();
    await chief.tick();

    await askAndYield("Which of the two synthetic venues should I book?", "q1");
    await chief.tick();
    assert.equal(reports().length, 1);
    const report = lastText(chief);
    assert.match(report, /Assignment: a1 · errand · "Book the venue"/);
    assert.match(report, /machine devbox/);
    assert.match(report, /It asked the user with ask_user and ended its run silently[\s\S]*- q1: Which of the two synthetic venues should I book\?/);
    assert.doesNotMatch(report, /Asked; waiting\./, "its narration stays out");

    // The same run settling again reports nothing more.
    await errand.emit("agent_settled", { aborted: false });
    await chief.tick();
    assert.equal(reports().length, 1);

    // A yielded run that asked nothing still sends nothing.
    await errand.run("Still waiting on the answer.", { yielded: true });
    await chief.tick();
    assert.equal(reports().length, 1);
  } finally {
    await chief.shutdown();
    await errand.shutdown();
    setChiefRole("chief-ask", undefined);
    setPrWatchHolds("errand-ask", undefined);
  }
});
