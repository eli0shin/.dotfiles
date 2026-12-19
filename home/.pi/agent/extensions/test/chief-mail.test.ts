import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";

import { hcTransport, REMOTE_EXCHANGE, runCourier, type MailTransport } from "../chief-of-staff/courier.ts";
import {
  closeFromChief,
  endedFromChief,
  exchange,
  linkPeer,
  markDeliveredFromChief,
  mailHistory,
  queueToChief,
  queueToSession,
  readChiefMailState,
  sessionMailDirectory,
  sessionMailHistory,
  unlinkPeer,
  writeChiefMailState,
  type ExchangeRequest,
} from "../chief-of-staff/mail.ts";
import chiefMail, {
  HISTORY_TOOL,
  LINK_TOOL,
  LIST_TOOL,
  MAIL_MESSAGE_TYPE,
  MESSAGE_TOOL,
  PEER_TOOL,
  UNLINK_TOOL,
  type Roster,
  type RosterSession,
} from "../chief-of-staff/mail-extension.ts";
import { setChiefRole, setCoordinationRole, setPrWatchHolds } from "../chief-of-staff/registry.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "chief-mail-tests-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

// Synthetic machine IDs; one root per machine stands in for its state.
const HERE = "machine-here";
const AWAY = "machine-away";
const CHIEF_TOOLS = [LIST_TOOL, LINK_TOOL, UNLINK_TOOL, MESSAGE_TOOL, HISTORY_TOOL];

function machineRoot(name: string): string {
  return mkdtempSync(join(tempRoot, `${name}-`));
}

function rosterSession(fields: Partial<RosterSession> & { terminal: string; sessionId: string | null; machine?: RosterSession["machine"] }): RosterSession {
  const machine = fields.machine ?? { name: null, id: HERE, local: true };
  return {
    id: `${machine.id}/${fields.terminal}`,
    session: {
      key: fields.sessionId ? `${machine.id}/${fields.sessionId}` : null,
      id: fields.sessionId,
      file: fields.sessionId ? `/sessions/${fields.sessionId}.jsonl` : null,
    },
    machine,
    terminal: machine.name ? `${machine.name}/${fields.terminal}` : fields.terminal,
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

function roster(sessions: RosterSession[], machines?: Roster["machines"]): Roster {
  return {
    complete: true,
    machines: machines ?? [{ name: null, id: HERE, local: true, state: "connected", sessions_known: true }],
    sessions,
  };
}

// Every machine reached in process, through a JSON round trip as hc would;
// a machine in `down` fails as an unreachable one does.
function fakeTransport(roots: Record<string, string>, down = new Set<string>()): MailTransport & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async exchange(machine, request) {
      calls.push(machine.id);
      if (down.has(machine.id)) throw new Error(`hc reports ${machine.id} unreachable`);
      const root = roots[machine.id];
      assert.ok(root, `no root for ${machine.id}`);
      return JSON.parse(JSON.stringify(await exchange(root, JSON.parse(JSON.stringify(request)))));
    },
  };
}

const unlocked = <T>(work: () => Promise<T>) => work();

test("a message goes to a linked session and its reply comes back, with queued, delivered and answered apart", async () => {
  const root = machineRoot("round-trip");
  const transport = fakeTransport({ [HERE]: root });
  const state = await readChiefMailState(root);
  const { link } = linkPeer(state, { machineId: HERE, sessionId: "peer-1", local: true, label: { role: "orchestrator" } });
  const { record } = await queueToSession(root, state, link.key, {
    text: "Does the cutover still need the overlap window?",
    expectsReply: true,
    quotes: [{ text: "keep the overlap window until the gateway is verified", source: "design session, Dec 18" }],
  });
  await writeChiefMailState(root, state);
  assert.equal((await mailHistory(root))[0]?.status, "queued");

  await runCourier(root, transport, { lock: unlocked });
  assert.equal((await mailHistory(root))[0]?.status, "on-its-machine");
  const peerDir = sessionMailDirectory(root, "peer-1");
  assert.deepEqual(JSON.parse(readFileSync(join(peerDir, "link.json"), "utf8")).state, "linked");
  assert.ok(existsSync(join(peerDir, "inbox", `${record.id}.json`)));

  // The session's Pi delivers it; the next round tells the Chief.
  mkdirSync(join(peerDir, "delivered"), { recursive: true });
  writeFileSync(join(peerDir, "delivered", `${record.id}.json`), JSON.stringify({ id: record.id, delivered_ms: 5 }), { flag: "w" });
  await runCourier(root, transport, { lock: unlocked });
  const delivered = (await mailHistory(root))[0];
  assert.equal(delivered?.status, "delivered");
  assert.equal(delivered?.deliveredAt, 5);

  const reply = await queueToChief(root, "peer-1", { text: "Yes, until verification lands.", replyTo: record.id });
  assert.equal((await sessionMailHistory(root, "peer-1")).find((item) => item.id === reply.id)?.status, "queued");
  await runCourier(root, transport, { lock: unlocked });
  const after = await readChiefMailState(root);
  assert.deepEqual(after.inbound, [reply.id]);
  const history = await mailHistory(root);
  assert.equal(history.find((item) => item.id === record.id)?.status, "answered");
  assert.equal(history.find((item) => item.id === record.id)?.answeredBy, reply.id);
  const received = history.find((item) => item.id === reply.id);
  assert.equal(received?.direction, "from-session");
  assert.equal(received?.peer, link.key);
  assert.equal(received?.status, "queued");
  // Stored by the Chief: the next round moves it out of the outbox.
  await runCourier(root, transport, { lock: unlocked });
  assert.deepEqual(readdirSync(join(peerDir, "outbox")), []);
  assert.ok(existsSync(join(peerDir, "sent", `${reply.id}.json`)));
});

test("mail to a machine that is unreachable stays queued in order and arrives once it reconnects", async () => {
  const here = machineRoot("chief-machine");
  const away = machineRoot("remote-machine");
  const down = new Set([AWAY]);
  const transport = fakeTransport({ [HERE]: here, [AWAY]: away }, down);
  const state = await readChiefMailState(here);
  const { link } = linkPeer(state, { machineId: AWAY, sessionId: "remote-peer", local: false, label: { role: "independent", machineName: "devbox" } });
  const first = await queueToSession(here, state, link.key, { text: "first" });
  const second = await queueToSession(here, state, link.key, { text: "second" });
  await writeChiefMailState(here, state);

  await runCourier(here, transport, { lock: unlocked, now: () => 1_000 });
  let current = await readChiefMailState(here);
  assert.deepEqual(current.outgoing, [first.record.id, second.record.id]);
  assert.equal(current.machines[AWAY]?.state, "unreachable");
  assert.equal(current.machines[AWAY]?.since, 1_000);
  await runCourier(here, transport, { lock: unlocked, now: () => 2_000 });
  assert.equal((await readChiefMailState(here)).machines[AWAY]?.since, 1_000, "the outage keeps its start");

  down.delete(AWAY);
  await runCourier(here, transport, { lock: unlocked, now: () => 3_000 });
  current = await readChiefMailState(here);
  assert.deepEqual(current.outgoing, []);
  assert.deepEqual(current.awaiting, [first.record.id, second.record.id]);
  assert.equal(current.machines[AWAY]?.state, "reachable");
  assert.deepEqual(readdirSync(join(sessionMailDirectory(away, "remote-peer"), "inbox")).sort(),
    [`${first.record.id}.json`, `${second.record.id}.json`]);
  // Nothing was written into the Chief's machine for the remote session.
  assert.equal(existsSync(sessionMailDirectory(here, "remote-peer")), false);

  // Its reply, written while the Chief's machine could not reach it, comes back too.
  const reply = await queueToChief(away, "remote-peer", { text: "got both" });
  down.add(AWAY);
  await runCourier(here, transport, { lock: unlocked, now: () => 4_000 });
  assert.deepEqual((await readChiefMailState(here)).inbound, []);
  down.delete(AWAY);
  await runCourier(here, transport, { lock: unlocked, now: () => 5_000 });
  assert.deepEqual((await readChiefMailState(here)).inbound, [reply.id]);
});

test("an exchange repeated after a lost answer neither loses nor doubles a message", async () => {
  const root = machineRoot("idempotent");
  const state = await readChiefMailState(root);
  const { link } = linkPeer(state, { machineId: HERE, sessionId: "peer-2", local: true, label: { role: "independent" } });
  await queueToSession(root, state, link.key, { text: "once" });
  await writeChiefMailState(root, state);
  // Linked on its machine first, as the Chief's next round does.
  await exchange(root, { version: 1, links: [{ sessionId: "peer-2", linkId: link.linkId, state: "linked", since: link.since }], deliver: [], awaiting: [], acknowledge: [], receipts: [] });
  const reply = await queueToChief(root, "peer-2", { text: "from the session" });
  // The exchange runs but its answer never reaches the Chief.
  const lost: MailTransport = {
    async exchange(_machine, request) {
      await exchange(root, request);
      throw new Error("connection dropped");
    },
  };
  await runCourier(root, lost, { lock: unlocked });
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  assert.equal(readdirSync(join(sessionMailDirectory(root, "peer-2"), "inbox")).length, 1);
  const history = await mailHistory(root);
  assert.equal(history.filter((item) => item.id === reply.id).length, 1);
  assert.deepEqual((await readChiefMailState(root)).inbound, [reply.id]);
});

test("a session's message names no sender of its own: one filed elsewhere or under another link is dropped", async () => {
  const root = machineRoot("spoof");
  const state = await readChiefMailState(root);
  const { link: a } = linkPeer(state, { machineId: HERE, sessionId: "peer-a", local: true, label: { role: "independent" } });
  linkPeer(state, { machineId: HERE, sessionId: "peer-b", local: true, label: { role: "independent" } });
  await writeChiefMailState(root, state);
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  const real = await queueToChief(root, "peer-a", { text: "real" });
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  // peer-b reuses peer-a's message ID, and writes a message claiming to be the Chief.
  const outboxB = join(sessionMailDirectory(root, "peer-b"), "outbox");
  mkdirSync(outboxB, { recursive: true });
  const linkB = JSON.parse(readFileSync(join(sessionMailDirectory(root, "peer-b"), "link.json"), "utf8")).linkId;
  writeFileSync(join(outboxB, `${real.id}.json`), JSON.stringify({ ...real, linkId: linkB, text: "spoofed" }));
  const forged = { ...real, id: real.id.replace(/.$/, real.id.endsWith("0") ? "1" : "0"), from: "chief-of-staff", linkId: linkB };
  writeFileSync(join(outboxB, `${forged.id}.json`), JSON.stringify(forged));
  const result = await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  const history = await mailHistory(root);
  assert.equal(history.find((item) => item.id === real.id)?.text, "real");
  assert.equal(history.find((item) => item.id === real.id)?.peer, a.key);
  assert.equal(history.some((item) => item.id === forged.id), false);
  assert.ok(result.problems.some((problem) => /its ID belongs to another message/.test(problem)));
  assert.ok(result.problems.some((problem) => /unreadable message/.test(problem)));
});

test("the sender is told no when it replies to a message that asked for no reply, or repeats itself", async () => {
  const root = machineRoot("loops");
  const state = await readChiefMailState(root);
  const { link } = linkPeer(state, { machineId: HERE, sessionId: "peer-3", local: true, label: { role: "orchestrator" } });
  const notice = await queueToSession(root, state, link.key, { text: "FYI: the map has a new decision." });
  const again = await queueToSession(root, state, link.key, { text: "FYI: the map has a new decision." });
  assert.equal(again.duplicateOf?.id, notice.record.id, "a retry before delivery is not queued twice");
  assert.equal(state.outgoing.length, 1);
  await writeChiefMailState(root, state);
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  // On its machine but unread: still a retry.
  const onMachine = await readChiefMailState(root);
  assert.equal((await queueToSession(root, onMachine, link.key, { text: "FYI: the map has a new decision." })).duplicateOf?.id, notice.record.id);
  await assert.rejects(queueToChief(root, "peer-3", { text: "Thanks!", replyTo: notice.record.id }), /asked for no reply/);
  const ack = await queueToChief(root, "peer-3", { text: "Recorded it in the map." });
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  const current = await readChiefMailState(root);
  await assert.rejects(queueToSession(root, current, link.key, { text: "👍", replyTo: ack.id }), /asked for no reply/);
});

test("unlinking cancels what has not reached the session, and what has once the session says it never read it", async () => {
  const root = machineRoot("unlink");
  const state = await readChiefMailState(root);
  const { link } = linkPeer(state, { machineId: HERE, sessionId: "peer-4", local: true, label: { role: "independent" } });
  const reached = await queueToSession(root, state, link.key, { text: "reached its machine" });
  await writeChiefMailState(root, state);
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  const late = await queueToChief(root, "peer-4", { text: "sent before the unlink" });
  const current = await readChiefMailState(root);
  const queued = await queueToSession(root, current, link.key, { text: "still here" });
  await unlinkPeer(root, current, link.key);
  await writeChiefMailState(root, current);
  assert.equal((await mailHistory(root)).find((item) => item.id === queued.record.id)?.status, "queued",
    "only its machine can say it never got there");
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  let history = await mailHistory(root);
  assert.equal(history.find((item) => item.id === queued.record.id)?.status, "cancelled");
  assert.equal(history.find((item) => item.id === queued.record.id)?.cancelReason, "unlinked before it reached the session's machine");
  assert.equal(existsSync(join(sessionMailDirectory(root, "peer-4"), "inbox", `${queued.record.id}.json`)), false);
  assert.equal(history.find((item) => item.id === reached.record.id)?.status, "on-its-machine",
    "on its machine: only the session can say whether it read it");
  assert.equal(history.find((item) => item.id === late.id)?.status, "queued", "its last message still arrives");
  assert.equal(JSON.parse(readFileSync(join(sessionMailDirectory(root, "peer-4"), "link.json"), "utf8")).state, "unlinked");
  await assert.rejects(queueToChief(root, "peer-4", { text: "anyone?" }), /not linked/);
  // The session's Pi had not read it, and closes it.
  assert.deepEqual((await endedFromChief(root, "peer-4", undefined)).map((envelope) => envelope.id), [reached.record.id]);
  await closeFromChief(root, "peer-4", reached.record.id);
  const calls = fakeTransport({ [HERE]: root });
  await runCourier(root, calls, { lock: unlocked });
  history = await mailHistory(root);
  assert.equal(history.find((item) => item.id === reached.record.id)?.status, "cancelled");
  assert.match(history.find((item) => item.id === reached.record.id)?.cancelReason ?? "", /link ended before the session read it/);
  assert.equal((await sessionMailHistory(root, "peer-4")).find((item) => item.id === reached.record.id)?.status, "cancelled");
  // Nothing is left for that machine: it is not asked again.
  await runCourier(root, calls, { lock: unlocked });
  assert.deepEqual(calls.calls, [HERE], "the receipt for its last message went back in the same round");
});

test("a message the session read stays delivered when the unlink reaches its machine in the same round as the receipt", async () => {
  const root = machineRoot("unlink-receipt");
  const state = await readChiefMailState(root);
  const { link } = linkPeer(state, { machineId: HERE, sessionId: "peer-read", local: true, label: { role: "independent" } });
  const { record } = await queueToSession(root, state, link.key, { text: "read just before the unlink", expectsReply: true });
  await writeChiefMailState(root, state);
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  await markDeliveredFromChief(root, "peer-read", record.id, 7);
  const current = await readChiefMailState(root);
  await unlinkPeer(root, current, link.key);
  await writeChiefMailState(root, current);
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  const item = (await mailHistory(root)).find((other) => other.id === record.id);
  assert.equal(item?.status, "delivered");
  assert.equal(item?.deliveredAt, 7);
  assert.equal(item?.cancelledAt, undefined);
});

test("a message whose exchange lost its answer before an unlink is settled by the session, not called cancelled", async () => {
  const root = machineRoot("unlink-lost-answer");
  const state = await readChiefMailState(root);
  const { link } = linkPeer(state, { machineId: HERE, sessionId: "peer-lost", local: true, label: { role: "independent" } });
  const { record } = await queueToSession(root, state, link.key, { text: "delivered, answer lost" });
  await writeChiefMailState(root, state);
  const lost: MailTransport = {
    async exchange(_machine, request) {
      await exchange(root, request);
      throw new Error("hc exec timed out");
    },
  };
  await runCourier(root, lost, { lock: unlocked });
  const current = await readChiefMailState(root);
  assert.deepEqual(current.outgoing, [record.id]);
  await unlinkPeer(root, current, link.key);
  await writeChiefMailState(root, current);
  // The session's link still read linked, so its Pi read the message.
  await markDeliveredFromChief(root, "peer-lost", record.id, 11);
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  const item = (await mailHistory(root)).find((other) => other.id === record.id);
  assert.equal(item?.status, "delivered");
  assert.equal(item?.deliveredAt, 11);
  assert.equal(item?.cancelledAt, undefined);
  const after = await readChiefMailState(root);
  assert.deepEqual([after.outgoing, after.awaiting], [[], []]);
});

test("a message an unlink overtook while an exchange was delivering it is settled by the session, not lost", async () => {
  const root = machineRoot("unlink-race");
  const state = await readChiefMailState(root);
  const { link } = linkPeer(state, { machineId: HERE, sessionId: "peer-race", local: true, label: { role: "independent" } });
  const { record } = await queueToSession(root, state, link.key, { text: "in flight" });
  await writeChiefMailState(root, state);
  // The Chief unlinks while this exchange runs outside the lock.
  const racing: MailTransport = {
    async exchange(_machine, request) {
      const response = await exchange(root, request);
      const during = await readChiefMailState(root);
      await unlinkPeer(root, during, link.key);
      await writeChiefMailState(root, during);
      return response;
    },
  };
  await runCourier(root, racing, { lock: unlocked });
  let item = (await mailHistory(root)).find((other) => other.id === record.id);
  assert.equal(item?.status, "on-its-machine", "it is in the session's inbox, so it is not called cancelled yet");
  assert.deepEqual((await readChiefMailState(root)).awaiting, [record.id]);
  // The session's Pi had already read it.
  await markDeliveredFromChief(root, "peer-race", record.id, 9);
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  item = (await mailHistory(root)).find((other) => other.id === record.id);
  assert.equal(item?.status, "delivered");
});

test("hcTransport runs pi-mail on the other machine by its current hc name, and reports one that is down", async () => {
  const here = machineRoot("hc-here");
  const away = machineRoot("hc-away");
  const bin = mkdtempSync(join(tempRoot, "bin-"));
  const log = join(bin, "calls.log");
  const machines = join(bin, "machines.json");
  const cli = resolve(import.meta.dirname, "../chief-of-staff/mail-cli.ts");
  // A fake hc: machine ls prints machines.json; exec --on devbox runs the
  // real pi-mail CLI against the remote machine's root, as hc would there.
  writeFileSync(join(bin, "hc"), `#!/bin/sh
echo "$*" >> "${log}"
if [ "$1" = machine ] && [ "$2" = ls ]; then cat "${machines}"; exit 0; fi
if [ "$1" = exec ] && [ "$3" = devbox ]; then
  shift 6
  [ "$*" = '${REMOTE_EXCHANGE.join(" ")}' ] || { echo "unexpected command: $*" >&2; exit 2; }
  PI_CHIEF_OF_STAFF_STATE_DIR="${away}" exec "${process.execPath}" "${cli}" exchange
fi
echo "machine_unknown" >&2; exit 1
`);
  chmodSync(join(bin, "hc"), 0o755);
  const transport = hcTransport(here, { hc: join(bin, "hc"), timeoutS: 20 });
  const state = await readChiefMailState(here);
  const { link } = linkPeer(state, { machineId: AWAY, sessionId: "remote-hc", local: false, label: { role: "independent" } });
  const { record } = await queueToSession(here, state, link.key, { text: "over hc" });
  await writeChiefMailState(here, state);

  writeFileSync(machines, JSON.stringify({ machines: [{ name: "devbox", id: AWAY, state: "unreachable" }] }));
  await runCourier(here, transport, { lock: unlocked });
  let current = await readChiefMailState(here);
  assert.equal(current.machines[AWAY]?.state, "unreachable");
  assert.match(current.machines[AWAY]?.error ?? "", /devbox unreachable/);
  assert.deepEqual(current.outgoing, [record.id]);

  writeFileSync(machines, JSON.stringify({ machines: [{ name: "devbox", id: AWAY, state: "connected" }] }));
  await runCourier(here, transport, { lock: unlocked });
  current = await readChiefMailState(here);
  assert.deepEqual(current.awaiting, [record.id]);
  assert.ok(existsSync(join(sessionMailDirectory(away, "remote-hc"), "inbox", `${record.id}.json`)));
  assert.match(readFileSync(log, "utf8"), /exec --on devbox --timeout 20 -i sh -c/);

  // Renamed in hc: found again by its permanent ID.
  writeFileSync(machines, JSON.stringify({ machines: [{ name: "renamed", id: AWAY, state: "connected" }] }));
  await runCourier(here, transport, { lock: unlocked });
  assert.match((await readChiefMailState(here)).machines[AWAY]?.error ?? "", /machine_unknown/);
});

// ---------------------------------------------------------------------------
// The Pi extension, one instance per Pi process running one session.

type Sent = { message: any; options: any };

function piSession(sessionId: string, options: {
  root: string;
  roster?: () => Promise<Roster>;
  transport?: MailTransport;
  remoteIntervalMs?: number;
  persisted?: boolean;
}) {
  const handlers = new Map<string, (event: any, ctx: any) => unknown>();
  const tools = new Map<string, any>();
  let activeTools = ["bash", "read"];
  const sent: Sent[] = [];
  const branch: any[] = [];
  let idle = true;
  let receives = true;
  let tick: (() => Promise<void>) | undefined;
  const sessionDir = mkdtempSync(join(tempRoot, `session-${sessionId}-`));
  const sessionFile = join(sessionDir, `${sessionId}.jsonl`);
  if (options.persisted !== false) writeFileSync(sessionFile, "");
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
      if (receives) branch.push({ type: "custom_message", customType: message.customType, content: message.content, display: message.display });
    },
  } as any, {
    root: () => options.root,
    roster: options.roster ?? (async () => roster([])),
    transport: () => options.transport ?? fakeTransport({ [HERE]: options.root }),
    remoteIntervalMs: options.remoteIntervalMs ?? 0,
  });
  const ctx = {
    cwd: "/work/repo",
    hasUI: true,
    ui: { notify() {}, setStatus() {} },
    isIdle: () => idle,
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
    sessionFile,
    mailTools: () => activeTools.filter((name) => [...CHIEF_TOOLS, PEER_TOOL].includes(name)),
    setIdle(value: boolean) {
      idle = value;
    },
    // Pi drops what it was sent, as an aborted steer.
    drop(value: boolean) {
      receives = !value;
    },
    start: () => withTimer(async () => handlers.get("session_start")?.({ reason: "startup" }, ctx)),
    shutdown: (reason = "quit") => handlers.get("session_shutdown")?.({ reason }, ctx),
    tick: async () => {
      assert.ok(tick, "the mail interval must run");
      await tick();
    },
    emit: (name: string, event: any = {}) => handlers.get(name)?.(event, ctx),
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
  };
}

function chiefSession(id: string, root: string, extra: Partial<Parameters<typeof piSession>[1]> = {}) {
  setChiefRole(id, "held");
  return piSession(id, { root, ...extra });
}

function peerSession(id: string, root: string, extra: Partial<Parameters<typeof piSession>[1]> = {}) {
  setPrWatchHolds(id, true);
  return piSession(id, { root, ...extra });
}

function idsIn(text: string): string[] {
  return [...text.matchAll(/(\d{20}-[0-9a-f]{32})/g)].map((match) => match[1]!);
}

test("the Chief links an orchestrator by voice-friendly reference and both sides talk natively, never as the user", async () => {
  const root = machineRoot("extension");
  const listing = roster([
    rosterSession({ terminal: "t1", sessionId: "chief-ext", this: true }),
    rosterSession({ terminal: "t2", sessionId: "orch-ext", role: "orchestrator", orchestration: "orch-1", ticket: "SYN-1", title: "Gateway cutover" }),
    rosterSession({ terminal: "t3", sessionId: "worker-ext", role: "worker", orchestration: "orch-1" }),
  ]);
  const chief = chiefSession("chief-ext", root, { roster: async () => listing });
  const peer = peerSession("orch-ext", root);
  setCoordinationRole("orch-ext", "orchestrator");
  try {
    await chief.start();
    await peer.start();
    assert.deepEqual(chief.mailTools(), CHIEF_TOOLS);
    assert.deepEqual(peer.mailTools(), [], "an unlinked session has no mail tool");

    const list = await chief.call(LIST_TOOL);
    assert.match(list, /machine-here\/t2 · orchestrator · ticket SYN-1 · "Gateway cutover" .* not linked · key machine-here\/orch-ext/);
    assert.match(list, /worker: reach it through its orchestrator/);
    assert.doesNotMatch(list, /chief-ext/, "the Chief is not in its own list");
    await assert.rejects(chief.call(LINK_TOOL, { session: "machine-here/t3" }), /worker; its orchestrator directs it/);
    await assert.rejects(chief.call(LINK_TOOL, { session: "chief-ext" }), /this session/);

    // The orchestration ID names the orchestrator.
    assert.match(await chief.call(LINK_TOOL, { session: "orch-1" }), /^Linked orchestrator session machine-here\/orch-ext · ticket SYN-1/);
    assert.match(await chief.call(LINK_TOOL, { session: "machine-here/t2" }), /already linked/);
    const queued = await chief.call(MESSAGE_TOOL, {
      session: "orch-1",
      message: "Hold the cutover date until the overlap window is verified.",
      expects_reply: true,
      quotes: [{ text: "don't move the date until we verify the overlap", source: "Workbench conversation, Dec 18" }],
    });
    const [sentId] = idsIn(queued);
    assert.ok(sentId);

    await chief.tick();
    await peer.tick();
    assert.deepEqual(peer.mailTools(), [PEER_TOOL]);
    assert.match((await peer.sections()).chief_of_staff_link ?? "", /linked to the user's Chief of Staff/);
    assert.equal(peer.sent.length, 1);
    const delivery = peer.sent[0]!;
    assert.equal(delivery.message.customType, MAIL_MESSAGE_TYPE);
    assert.deepEqual(delivery.options, { triggerTurn: true });
    assert.match(delivery.message.content, /^<chief-of-staff-message>\nNot a user message/);
    assert.match(delivery.message.content, /Reply requested: yes\. Answer with message_chief_of_staff, reply_to /);
    assert.match(delivery.message.content, /> don't move the date until we verify the overlap\n— source: Workbench conversation, Dec 18/);

    // Delivered once in the transcript on disk; the Chief hears so.
    await peer.tick();
    assert.equal(peer.sent.length, 1, "not delivered twice");
    await chief.tick();
    assert.match(await chief.call(HISTORY_TOOL), /to orchestrator session machine-here\/orch-ext.* · asks for a reply · delivered/);

    const replied = await peer.call(PEER_TOOL, {
      message: "Holding it. The overlap check runs tomorrow.",
      reply_to: sentId,
    });
    const [replyId] = idsIn(replied);
    await chief.tick();
    assert.equal(chief.sent.length, 1);
    const inbound = chief.sent[0]!.message.content as string;
    assert.match(inbound, /^<session-message>\nNot a user message/);
    assert.match(inbound, /From: orchestrator session machine-here\/orch-ext · ticket SYN-1 · "Gateway cutover"/);
    assert.match(inbound, new RegExp(`In reply to: ${sentId} \\(your message: "Hold the cutover date`));
    assert.match(inbound, /Reply requested: no\./);
    await chief.tick();
    assert.match(await chief.call(HISTORY_TOOL, { session: "orch-1" }), new RegExp(`asks for a reply · answered by ${replyId}`));
    await chief.tick();
    const sent = await sessionMailHistory(root, "orch-ext");
    assert.equal(sent.find((item) => item.id === replyId)?.deliveredAt !== undefined, true, "the session learns its reply was delivered");
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-ext", undefined);
    setPrWatchHolds("orch-ext", undefined);
    setCoordinationRole("orch-ext", undefined);
  }
});

test("only the copy holding an orchestrator reads its mail, whichever terminal the roster lists first", async () => {
  const root = machineRoot("duplicates");
  // An orchestrator and its resumed standby copy publish the same label.
  const listing = roster([
    rosterSession({ terminal: "t5", sessionId: "orch-dup", role: "orchestrator", orchestration: "orch-dup-1", warnings: ["several terminals label this orchestration as orchestrator; one is on standby"] }),
    rosterSession({ terminal: "t4", sessionId: "orch-dup", role: "orchestrator", orchestration: "orch-dup-1", warnings: ["several terminals label this orchestration as orchestrator; one is on standby"] }),
    rosterSession({ terminal: "t6", sessionId: "other-orch", role: "orchestrator", orchestration: "orch-split" }),
    rosterSession({ terminal: "t7", sessionId: "other-orch-2", role: "orchestrator", orchestration: "orch-split" }),
  ]);
  const chief = chiefSession("chief-dup", root, { roster: async () => listing });
  // This process's copy is on standby: PR Watch says another process holds the role.
  setPrWatchHolds("orch-dup", false);
  const standby = piSession("orch-dup", { root });
  try {
    await chief.start();
    assert.match(await chief.call(LINK_TOOL, { session: "orch-dup-1" }), /^Linked orchestrator session machine-here\/orch-dup/);
    await assert.rejects(chief.call(LINK_TOOL, { session: "orch-split" }), /matches 2 different sessions/);
    await chief.call(MESSAGE_TOOL, { session: "orch-dup-1", message: "Which branch lands first?", expects_reply: true });
    await chief.tick();

    await standby.start();
    await standby.tick();
    assert.equal(standby.sent.length, 0, "the standby copy reads nothing");
    assert.deepEqual(standby.mailTools(), []);
    assert.equal(existsSync(join(sessionMailDirectory(root, "orch-dup"), "holder.json")), false);

    // Another live process holds the session's mail: this one waits too.
    setPrWatchHolds("orch-dup", true);
    writeFileSync(join(sessionMailDirectory(root, "orch-dup"), "holder.json"),
      JSON.stringify({ version: 1, pid: process.ppid, token: "other-process", sessionId: "orch-dup", claimedAt: 1 }));
    await standby.tick();
    assert.equal(standby.sent.length, 0);
    assert.deepEqual(standby.mailTools(), []);

    // The holder exits; this copy takes over and reads the message once.
    rmSync(join(sessionMailDirectory(root, "orch-dup"), "holder.json"));
    await standby.tick();
    assert.equal(standby.sent.length, 1);
    assert.deepEqual(standby.mailTools(), [PEER_TOOL]);
  } finally {
    await chief.shutdown();
    await standby.shutdown();
    setChiefRole("chief-dup", undefined);
    setPrWatchHolds("orch-dup", undefined);
  }
});

test("a running session is steered, a dropped steer is sent again, and nothing counts as delivered before the transcript is on disk", async () => {
  const root = machineRoot("steer");
  const listing = roster([rosterSession({ terminal: "t2", sessionId: "busy-peer" })]);
  const chief = chiefSession("chief-steer", root, { roster: async () => listing });
  const peer = peerSession("busy-peer", root, { persisted: false });
  try {
    await chief.start();
    await peer.start();
    await chief.call(LINK_TOOL, { session: "busy-peer" });
    await chief.call(MESSAGE_TOOL, { session: "busy-peer", message: "Correction: use the staging cluster." });
    await chief.tick();

    await peer.emit("agent_start");
    peer.setIdle(false);
    peer.drop(true);
    await peer.tick();
    assert.equal(peer.sent.length, 1);
    assert.deepEqual(peer.sent[0]!.options, { triggerTurn: true, deliverAs: "steer" });
    await peer.tick();
    assert.equal(peer.sent.length, 1, "on its way: not sent twice");

    // Aborted: the steer never reached the transcript, so it goes again.
    peer.drop(false);
    peer.setIdle(true);
    await peer.emit("agent_settled");
    await peer.tick();
    assert.equal(peer.sent.length, 2);
    assert.deepEqual(peer.sent[1]!.options, { triggerTurn: true });
    await peer.tick();
    const id = idsIn(peer.sent[1]!.message.content)[0]!;
    assert.equal(existsSync(join(sessionMailDirectory(root, "busy-peer"), "delivered", `${id}.json`)), false,
      "in the transcript, but Pi has not written the session file yet");
    await peer.emit("agent_settled");
    await peer.tick();
    assert.equal(peer.sent.length, 2, "in the branch: not sent again while the file is not written");
    writeFileSync(peer.sessionFile, "");
    await peer.tick();
    assert.ok(existsSync(join(sessionMailDirectory(root, "busy-peer"), "delivered", `${id}.json`)));
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-steer", undefined);
    setPrWatchHolds("busy-peer", undefined);
  }
});

test("a replacement Chief receives what arrived while no Chief ran, and its links", async () => {
  const root = machineRoot("replacement");
  const listing = roster([rosterSession({ terminal: "t2", sessionId: "errand-peer", title: "IT form" })]);
  const first = chiefSession("chief-first", root, { roster: async () => listing });
  const peer = peerSession("errand-peer", root);
  try {
    await first.start();
    await peer.start();
    await first.call(LINK_TOOL, { session: "errand-peer" });
    const asked = idsIn(await first.call(MESSAGE_TOOL, { session: "errand-peer", message: "Tell me when the form is ready. Do not submit it.", expects_reply: true }))[0]!;
    await first.tick();
    await peer.tick();
    await first.shutdown();
    setChiefRole("chief-first", undefined);

    // No Chief runs: the reply waits on its machine.
    await peer.call(PEER_TOOL, { message: "The form is filled in, not submitted.", reply_to: asked });
    await peer.tick();

    const next = chiefSession("chief-next", root, { roster: async () => listing });
    try {
      await next.start();
      assert.deepEqual(next.mailTools(), CHIEF_TOOLS);
      assert.equal(next.sent.length, 1);
      assert.match(next.sent[0]!.message.content, /The form is filled in, not submitted\./);
      assert.match(next.sent[0]!.message.content, /your message: "Tell me when the form is ready\. Do not submit it\."/);
      assert.match(await next.call(LIST_TOOL), /LINKED/);
    } finally {
      await next.shutdown();
      setChiefRole("chief-next", undefined);
    }
  } finally {
    await peer.shutdown();
    setPrWatchHolds("errand-peer", undefined);
  }
});

test("after compaction each side gets the open threads back with their IDs, senders and quoted decisions", async () => {
  const root = machineRoot("compaction");
  const listing = roster([rosterSession({ terminal: "t2", sessionId: "compact-peer", role: "orchestrator", orchestration: "orch-c", ticket: "SYN-2" })]);
  const chief = chiefSession("chief-compact", root, { roster: async () => listing });
  const peer = peerSession("compact-peer", root);
  try {
    await chief.start();
    await peer.start();
    await chief.call(LINK_TOOL, { session: "orch-c" });
    await chief.call(MESSAGE_TOOL, {
      session: "orch-c",
      message: "Can the spike start before the stories?",
      expects_reply: true,
      quotes: [{ text: "no stories until after the spike", source: "Workbench, Dec 15" }],
    });
    await chief.tick();
    await peer.tick();
    await peer.call(PEER_TOOL, { message: "Need the prerequisite first; can you confirm it's ready?", expects_reply: true });
    await chief.tick();

    await chief.emit("session_compact", {});
    const hidden = chief.sent.at(-1)!;
    assert.equal(hidden.message.display, false);
    assert.deepEqual(hidden.options, { triggerTurn: false });
    assert.match(hidden.message.content, /### Linked sessions\n- orchestrator session machine-here\/compact-peer · ticket SYN-2/);
    assert.match(hidden.message.content, /Your messages waiting on a reply[\s\S]*"Can the spike start before the stories\?"\n  - quoted as the user's decision \(source: Workbench, Dec 15\): "no stories until after the spike"/);
    assert.match(hidden.message.content, /Messages waiting on your reply[\s\S]*"Need the prerequisite first/);

    await peer.emit("session_compact", {});
    assert.match(peer.sent.at(-1)!.message.content, /Your messages waiting on the Chief's reply\n- \d{20}-[0-9a-f]{32} \((queued|delivered)\): "Need the prerequisite first/);
    assert.match(peer.sent.at(-1)!.message.content, /The Chief's messages waiting on your reply[\s\S]*"Can the spike start before the stories\?"/);
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-compact", undefined);
    setPrWatchHolds("compact-peer", undefined);
  }
});

test("an unlinked session loses its mail tool and reads nothing more from the Chief", async () => {
  const root = machineRoot("unlink-extension");
  const listing = roster([rosterSession({ terminal: "t2", sessionId: "gone-peer" })]);
  const chief = chiefSession("chief-unlink", root, { roster: async () => listing });
  const peer = peerSession("gone-peer", root);
  try {
    await chief.start();
    await peer.start();
    await chief.call(LINK_TOOL, { session: "gone-peer" });
    await chief.tick();
    await peer.tick();
    assert.deepEqual(peer.mailTools(), [PEER_TOOL]);
    await chief.call(MESSAGE_TOOL, { session: "gone-peer", message: "One more thing." });
    await chief.tick();
    assert.match(await chief.call(UNLINK_TOOL, { session: "gone-peer" }), /^Unlinked/);
    await chief.tick();
    await peer.tick();
    assert.deepEqual(peer.mailTools(), []);
    assert.equal(peer.sent.length, 0);
    assert.deepEqual(await peer.sections(), {});
    await assert.rejects(peer.call(PEER_TOOL, { message: "hello?" }), /not linked/);
    await assert.rejects(chief.call(MESSAGE_TOOL, { session: "gone-peer", message: "again" }), /No linked session matches/);
    // Its Pi never read the message, so it closed it; the Chief hears so.
    assert.match(await chief.call(HISTORY_TOOL), /its link ended, waiting for the session's Pi/);
    await chief.tick();
    assert.match(await chief.call(HISTORY_TOOL), /cancelled: its link ended before the session read it/);
    assert.equal(existsSync(join(sessionMailDirectory(root, "gone-peer"), "holder.json")), false, "settled, it lets its mail go");
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-unlink", undefined);
    setPrWatchHolds("gone-peer", undefined);
  }
});

test("a worker and a session PR Watch has not resolved read no Chief mail, and an ordinary session has no mail tools", async () => {
  const root = machineRoot("not-peers");
  const worker = "worker-peer";
  const unresolved = "unresolved-peer";
  for (const sessionId of [worker, unresolved]) {
    const dir = sessionMailDirectory(root, sessionId);
    mkdirSync(join(dir, "inbox"), { recursive: true });
    writeFileSync(join(dir, "link.json"), JSON.stringify({ version: 1, linkId: "link", state: "linked", since: 1 }));
  }
  setCoordinationRole(worker, "worker");
  setPrWatchHolds(worker, true);
  const workerSession = piSession(worker, { root });
  const unresolvedSession = piSession(unresolved, { root });
  const ordinary = piSession("ordinary-peer", { root });
  try {
    await workerSession.start();
    await unresolvedSession.start();
    await ordinary.start();
    for (const session of [workerSession, unresolvedSession, ordinary]) {
      assert.deepEqual(session.mailTools(), []);
      await assert.rejects(session.call(LIST_TOOL), /Only the Chief of Staff/);
    }
  } finally {
    await workerSession.shutdown();
    await unresolvedSession.shutdown();
    await ordinary.shutdown();
    setCoordinationRole(worker, undefined);
    setPrWatchHolds(worker, undefined);
  }
});

test("a remote session's mail waits while its machine is down and is delivered on the next round after it reconnects", async () => {
  const here = machineRoot("ext-here");
  const away = machineRoot("ext-away");
  const down = new Set<string>();
  const transport = fakeTransport({ [HERE]: here, [AWAY]: away }, down);
  const listing = roster([
    rosterSession({ terminal: "t3", sessionId: "far-peer", machine: { name: "devbox", id: AWAY, local: false } }),
  ], [
    { name: null, id: HERE, local: true, state: "connected", sessions_known: true },
    { name: "devbox", id: AWAY, local: false, state: "connected", sessions_known: true },
  ]);
  const chief = chiefSession("chief-remote", here, { roster: async () => listing, transport });
  const peer = peerSession("far-peer", away);
  try {
    await chief.start();
    await peer.start();
    assert.match(await chief.call(LINK_TOOL, { session: "devbox/t3" }), /machine devbox/);
    down.add(AWAY);
    await chief.call(MESSAGE_TOOL, { session: "far-peer", message: "Ping from the Chief." });
    await chief.tick();
    assert.match(await chief.call(HISTORY_TOOL), /queued here: its machine is unreachable since/);
    await peer.tick();
    assert.equal(peer.sent.length, 0);

    down.delete(AWAY);
    await chief.tick();
    await peer.tick();
    assert.equal(peer.sent.length, 1);
    assert.match(peer.sent[0]!.message.content, /Ping from the Chief\./);
    await peer.tick();
    await chief.tick();
    assert.match(await chief.call(HISTORY_TOOL), /· delivered/);
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-remote", undefined);
    setPrWatchHolds("far-peer", undefined);
  }
});

test("pi-mail exchange reads its request from stdin and refuses anything else", () => {
  const root = machineRoot("cli");
  const cli = resolve(import.meta.dirname, "../chief-of-staff/mail-cli.ts");
  const env = { ...process.env, PI_CHIEF_OF_STAFF_STATE_DIR: root };
  const request: ExchangeRequest = {
    version: 1, links: [{ sessionId: "cli-peer", linkId: "link-1", state: "linked", since: 1 }],
    deliver: [], awaiting: [], acknowledge: [], receipts: [],
  };
  const ok = spawnSync(process.execPath, [cli, "exchange"], { input: JSON.stringify(request), env, encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout).linked, request.links);
  const bad = spawnSync(process.execPath, [cli, "exchange"], { input: "{}", env, encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not readable/);
  const history = spawnSync(process.execPath, [cli, "history", "cli-peer"], { env, encoding: "utf8" });
  assert.equal(history.status, 0);
  assert.deepEqual(JSON.parse(history.stdout), []);
});

test("a courier round whose holder let go meanwhile records nothing, and the next holder's round does the work once", async () => {
  const root = machineRoot("stale-round");
  const state = await readChiefMailState(root);
  const { link } = linkPeer(state, { machineId: HERE, sessionId: "peer-stale", local: true, label: { role: "independent" } });
  const { record } = await queueToSession(root, state, link.key, { text: "after a reload" });
  await writeChiefMailState(root, state);
  let stale = false;
  const slow: MailTransport = {
    async exchange(_machine, request) {
      const response = await exchange(root, request);
      stale = true;
      return response;
    },
  };
  await runCourier(root, slow, { lock: unlocked, stale: () => stale });
  assert.deepEqual((await readChiefMailState(root)).outgoing, [record.id], "the old holder recorded nothing");
  await runCourier(root, fakeTransport({ [HERE]: root }), { lock: unlocked });
  const current = await readChiefMailState(root);
  assert.deepEqual(current.outgoing, []);
  assert.deepEqual(current.awaiting, [record.id]);
  assert.equal(readdirSync(join(sessionMailDirectory(root, "peer-stale"), "inbox")).length, 1);
});

test("the same words sent after the first copy was delivered and answered are a new request", async () => {
  const root = machineRoot("repeat-request");
  const transport = fakeTransport({ [HERE]: root });
  const state = await readChiefMailState(root);
  const { link } = linkPeer(state, { machineId: HERE, sessionId: "peer-repeat", local: true, label: { role: "orchestrator" } });
  const first = await queueToSession(root, state, link.key, { text: "What changed?", expectsReply: true });
  await writeChiefMailState(root, state);
  await runCourier(root, transport, { lock: unlocked });
  const peerDir = sessionMailDirectory(root, "peer-repeat");
  mkdirSync(join(peerDir, "delivered"), { recursive: true });
  writeFileSync(join(peerDir, "delivered", `${first.record.id}.json`), JSON.stringify({ id: first.record.id, delivered_ms: 5 }));
  await queueToChief(root, "peer-repeat", { text: "The parser moved.", replyTo: first.record.id });
  await runCourier(root, transport, { lock: unlocked });

  // Asked again right after the reply: queued as its own message.
  const current = await readChiefMailState(root);
  const second = await queueToSession(root, current, link.key, { text: "What changed?", expectsReply: true });
  assert.equal(second.duplicateOf, undefined);
  assert.notEqual(second.record.id, first.record.id);
  await writeChiefMailState(root, current);
  await runCourier(root, transport, { lock: unlocked });
  assert.equal(readdirSync(join(peerDir, "inbox")).length, 2);
  const history = await mailHistory(root, link.key);
  assert.equal(history.find((item) => item.id === first.record.id)?.status, "answered");
  assert.equal(history.find((item) => item.id === second.record.id)?.status, "on-its-machine");

  // Delivered but unanswered counts too: a deliberate repeat is sent.
  writeFileSync(join(peerDir, "delivered", `${second.record.id}.json`), JSON.stringify({ id: second.record.id, delivered_ms: 6 }));
  await runCourier(root, transport, { lock: unlocked });
  const later = await readChiefMailState(root);
  assert.equal((await queueToSession(root, later, link.key, { text: "What changed?", expectsReply: true })).duplicateOf, undefined);
});

test("a message the session has in its transcript when the unlink arrives is reported delivered, not cancelled", async () => {
  const root = machineRoot("unlink-in-transcript");
  const listing = roster([rosterSession({ terminal: "t2", sessionId: "read-peer" })]);
  const chief = chiefSession("chief-read", root, { roster: async () => listing });
  const peer = peerSession("read-peer", root);
  try {
    await chief.start();
    await peer.start();
    await chief.call(LINK_TOOL, { session: "read-peer" });
    const id = idsIn(await chief.call(MESSAGE_TOOL, { session: "read-peer", message: "Please pause the rollout.", expects_reply: true }))[0]!;
    await chief.tick();
    // In the session's transcript; its receipt would be written next round.
    await peer.tick();
    assert.equal(peer.sent.length, 1);
    await chief.call(UNLINK_TOOL, { session: "read-peer" });
    await chief.tick();
    await peer.tick();
    assert.deepEqual(peer.mailTools(), []);
    await chief.tick();
    const item = (await mailHistory(root)).find((other) => other.id === id);
    assert.equal(item?.status, "delivered");
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-read", undefined);
    setPrWatchHolds("read-peer", undefined);
  }
});

test("unlinking and relinking before the unlink reaches the session settles the old link's mail and delivers the new", async () => {
  const root = machineRoot("relink");
  const listing = roster([rosterSession({ terminal: "t2", sessionId: "relink-peer", role: "orchestrator", orchestration: "orch-r" })]);
  const chief = chiefSession("chief-relink", root, { roster: async () => listing });
  const peer = peerSession("relink-peer", root);
  try {
    await chief.start();
    await peer.start();
    await chief.call(LINK_TOOL, { session: "orch-r" });
    const old = idsIn(await chief.call(MESSAGE_TOOL, { session: "orch-r", message: "Old question?", expects_reply: true }))[0]!;
    await chief.tick();
    // The session reads nothing in between; the Chief unlinks and links again.
    await chief.call(UNLINK_TOOL, { session: "orch-r" });
    assert.match(await chief.call(LINK_TOOL, { session: "orch-r" }), /^Linked/);
    const fresh = idsIn(await chief.call(MESSAGE_TOOL, { session: "orch-r", message: "New question?", expects_reply: true }))[0]!;
    await chief.tick();
    await peer.tick();
    assert.equal(peer.sent.length, 1);
    assert.match(peer.sent[0]!.message.content, /New question\?/);
    assert.doesNotMatch(peer.sent[0]!.message.content, /Old question\?/);
    await peer.tick();
    await chief.tick();
    const history = await mailHistory(root);
    assert.equal(history.find((item) => item.id === old)?.status, "cancelled");
    assert.equal(history.find((item) => item.id === fresh)?.status, "delivered");
    assert.deepEqual((await readChiefMailState(root)).awaiting, []);
    await chief.emit("session_compact", {});
    assert.doesNotMatch(chief.sent.at(-1)!.message.content, /Old question\?/, "no stale thread survives compaction");
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-relink", undefined);
    setPrWatchHolds("relink-peer", undefined);
  }
});

test("a recipient owes replies only to requests that reached its conversation: not cancelled ones, not unread ones", async () => {
  const root = machineRoot("owed-replies");
  const listing = roster([rosterSession({ terminal: "t2", sessionId: "owing-peer", role: "orchestrator", orchestration: "orch-o" })]);
  const chief = chiefSession("chief-owed", root, { roster: async () => listing });
  const peer = peerSession("owing-peer", root);
  try {
    await chief.start();
    await peer.start();
    await chief.call(LINK_TOOL, { session: "orch-o" });
    // L1: a request the session never reads, then unlink, settle, relink.
    const cancelled = idsIn(await chief.call(MESSAGE_TOOL, { session: "orch-o", message: "Old request?", expects_reply: true }))[0]!;
    await chief.tick();
    await chief.call(UNLINK_TOOL, { session: "orch-o" });
    await chief.tick();
    await peer.tick();
    assert.equal((await sessionMailHistory(root, "owing-peer")).find((item) => item.id === cancelled)?.status, "cancelled");
    await chief.call(LINK_TOOL, { session: "orch-o" });
    await chief.tick();
    await peer.tick();
    assert.deepEqual(peer.mailTools(), [PEER_TOOL]);

    // L2: one request delivered, one in the transcript this turn, one still unread on the machine.
    const delivered = idsIn(await chief.call(MESSAGE_TOOL, { session: "orch-o", message: "Delivered request?", expects_reply: true }))[0]!;
    await chief.tick();
    await peer.tick();
    await peer.tick();
    assert.equal((await sessionMailHistory(root, "owing-peer")).find((item) => item.id === delivered)?.status, "delivered");
    const inTurn = idsIn(await chief.call(MESSAGE_TOOL, { session: "orch-o", message: "Arrived this turn?", expects_reply: true }))[0]!;
    await chief.tick();
    await peer.tick();
    assert.equal((await sessionMailHistory(root, "owing-peer")).find((item) => item.id === inTurn)?.status, "on-its-machine",
      "in the transcript; its delivery is recorded next round");
    // Pi is compacting: nothing more reaches the transcript.
    peer.setIdle(false);
    const unread = idsIn(await chief.call(MESSAGE_TOOL, { session: "orch-o", message: "Unread request?", expects_reply: true }))[0]!;
    await chief.tick();
    await peer.tick();
    assert.equal(peer.branch.some((entry) => String(entry.content).includes("Unread request?")), false);

    await peer.emit("session_compact", {});
    const open = peer.sent.at(-1)!.message.content as string;
    const owed = open.slice(open.indexOf("The Chief's messages waiting on your reply"));
    assert.match(owed, new RegExp(delivered));
    assert.match(owed, new RegExp(inTurn));
    assert.doesNotMatch(open, new RegExp(cancelled), "a cancelled request is owed nothing");
    assert.doesNotMatch(open, new RegExp(unread), "an unread request is not owed yet");

    await assert.rejects(peer.call(PEER_TOOL, { message: "late answer", reply_to: cancelled }), /was cancelled/);
    await assert.rejects(peer.call(PEER_TOOL, { message: "premature", reply_to: unread }), /has not reached this conversation/);
    assert.match(await peer.call(PEER_TOOL, { message: "Answer in the same turn.", reply_to: inTurn }), /^Queued message/);
    assert.match(await peer.call(PEER_TOOL, { message: "Answer.", reply_to: delivered }), /^Queued message/);
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-owed", undefined);
    setPrWatchHolds("owing-peer", undefined);
  }
});

test("the Chief replies only to session messages that reached its conversation, and its compaction lists only those", async () => {
  const root = machineRoot("chief-owed");
  const listing = roster([rosterSession({ terminal: "t2", sessionId: "asking-peer" })]);
  const chief = chiefSession("chief-owes", root, { roster: async () => listing });
  const peer = peerSession("asking-peer", root);
  try {
    await chief.start();
    await peer.start();
    await chief.call(LINK_TOOL, { session: "asking-peer" });
    await chief.tick();
    await peer.tick();
    // Collected by the Chief, but the Chief's Pi is compacting.
    chief.setIdle(false);
    const asked = idsIn(await peer.call(PEER_TOOL, { message: "Is the spike approved?", expects_reply: true }))[0]!;
    await chief.tick();
    assert.equal(chief.sent.length, 0);
    await assert.rejects(chief.call(MESSAGE_TOOL, { session: "asking-peer", message: "Yes.", reply_to: asked }), /has not reached your conversation/);
    await chief.emit("session_compact", {});
    assert.doesNotMatch(chief.sent.at(-1)!.message.content, /Messages waiting on your reply/);

    chief.setIdle(true);
    await chief.tick();
    assert.match(chief.sent.at(-1)!.message.content, /Is the spike approved\?/);
    // In the transcript this turn, before its delivery is recorded.
    assert.match(await chief.call(MESSAGE_TOOL, { session: "asking-peer", message: "Yes, it is approved.", reply_to: asked }), /^Queued message/);
  } finally {
    await chief.shutdown();
    await peer.shutdown();
    setChiefRole("chief-owes", undefined);
    setPrWatchHolds("asking-peer", undefined);
  }
});
