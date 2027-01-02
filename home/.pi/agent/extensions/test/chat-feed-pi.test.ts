// The chat feed in real Pi processes, with a phone that waits while Pi does everything that ends or moves a session.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Phone } from "./fixtures/chat-phone.ts";

// CHAT_TEST_PI runs these against another Pi, such as the installed one.
const PI = process.env.CHAT_TEST_PI ?? resolve(import.meta.dirname, "../node_modules/.bin/pi");
const EXTENSIONS = ["fixtures/chat-feed-pi.ts", "../chat-feed/index.ts", "../compact-activity/index.ts"]
  .flatMap((path) => ["-e", resolve(import.meta.dirname, path)]);

async function until<T>(what: string, found: () => T | undefined | false): Promise<T> {
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(20)) {
    const value = found();
    if (value) return value;
  }
  assert.fail(`never happened: ${what}`);
}

type Logged = { event: string; pid: number; reason?: string; session?: string; file?: string; asked?: string };
const lines = (path: string) => readFileSync(path, "utf8").split("\n").filter(Boolean);
const ID = (number: number) => `message-${String(number).padStart(12, "0")}`;

/** A home of its own for real Pi processes, where `hc` only writes the labels down. */
function machine(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "chat-"));
  const log = join(home, "log"), labelled = join(home, "labels"), state = join(home, ".local/state/pi-chat");
  for (const file of [log, labelled]) writeFileSync(file, "");
  mkdirSync(join(home, "bin"));
  mkdirSync(join(home, "agent"));
  // A few words are enough to compact.
  writeFileSync(join(home, "agent/settings.json"), JSON.stringify({ steeringMode: "all", compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1000 } }));
  writeFileSync(join(home, "bin/hc"), `#!/bin/sh\n[ "$1" = label ] && printf '%s\\n' "$3" >> "${labelled}"\n`, { mode: 0o755 });
  const stops: (() => void)[] = [];
  t.after(async () => {
    for (const stop of stops) stop();
    await sleep(50);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const logged = () => lines(log).map((line) => JSON.parse(line) as Logged);
  const labels = () => lines(labelled).filter((line) => line.startsWith("dotfiles.pi_chat=")).map((line) => line.slice("dotfiles.pi_chat=".length));

  async function open(session?: string) {
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(HC|PI)_/.test(name)));
    Object.assign(env, { HOME: home, PATH: `${join(home, "bin")}:${process.env.PATH}`, PI_CODING_AGENT_DIR: join(home, "agent"), PI_OFFLINE: "1",
      HC_TERMINAL_ID: "t1", CHAT_TEST_LOG: log });
    const [before, labelsBefore] = [logged().length, labels().length];
    const child = spawn("python3", [resolve(import.meta.dirname, "fixtures/terminal.py"), "signal", PI, "--no-extensions", "--no-mcp", "--no-skills",
      "--no-context-files", "--no-approve", "--session-dir", join(home, "sessions"), "--model", "fake/fake", ...EXTENSIONS,
      ...(session ? ["--session", session] : [])], { env, cwd: home, stdio: ["pipe", "pipe", "inherit"] });
    child.stdout.resume();
    child.stdin.on("error", () => {});
    const own = () => logged().slice(before);
    const { pid } = await until("Pi starts", () => own().find(({ event }) => event === "start"));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    stops.push(() => { child.kill("SIGKILL"); if (alive()) process.kill(pid, "SIGKILL"); });
    const count = (event: string) => own().filter((each) => each.event === event).length;
    const current = () => own().filter(({ event }) => event === "start").at(-1)!;
    const feed = (number: number) => until(`feed ${number}`, () => {
      const [versions, id, socket] = labels().slice(labelsBefore)[number - 1]?.split(" ") ?? [];
      return socket ? { versions, session: id, socket } : undefined;
    });
    return {
      pid, alive, count, current, feed,
      requests: () => own().filter(({ event }) => event === "request").map(({ asked }) => asked),
      type: (text: string) => child.stdin.write(`${text}\r`),
      async ask(text: string) { const settled = count("settled"); child.stdin.write(`${text}\r`); await until(`"${text}" is answered`, () => count("settled") > settled); },
      async quit() { child.stdin.write("\x04"); await until("Pi exits", () => !alive()); },
      async kill() { process.kill(pid, "SIGKILL"); await until("Pi is killed", () => !alive()); },
    };
  }
  const errors = () => existsSync(join(state, "errors.log")) ? readFileSync(join(state, "errors.log"), "utf8") : "";
  /** The user messages in the session's own file, with the IDs they were sent with. */
  const recorded = (file: string) => lines(file).map((line) => JSON.parse(line)).filter(({ message }) => message?.role === "user")
    .map(({ message }) => [message.content[0].text, message.hordeId]);
  return { open, labels, state, errors, recorded };
}

/** What the phone pieced together is what one that asks for everything gets. */
async function assertSame(phone: Phone, socket: string) {
  await phone.ask(socket, 0);
  const fresh = new Phone();
  await fresh.ask(socket, 0, 200);
  for (const each of [phone, fresh]) await each.fill(socket);
  assert.deepEqual(phone.rows, fresh.rows);
  assert.deepEqual(phone.live, undefined);
}
const said = (phone: Phone) => phone.rows.filter(({ k }) => k === "u").map(({ x }) => x);

test("a phone follows a reply with its tools, and keeps what it has through /reload", async (t) => {
  const { open, errors, labels } = machine(t);
  const pi = await open();
  const first = await pi.feed(1);
  assert.deepEqual([first.versions, first.session], ["1", pi.current().session]);
  const phone = new Phone();
  await phone.ask(first.socket, 0);
  assert.equal(phone.h, "0");
  pi.type("work");
  await until("Pi works", () => pi.count("request") === 1);
  while (!phone.rows.length || phone.status.w) await phone.ask(first.socket);
  assert.deepEqual(phone.rows.map(({ k, c }) => c ? `${k}${c}` : k), ["u", "a", "g1", "a"]);
  assert.ok(phone.answers.some(({ l }) => l), "it came live");
  assert.ok(phone.answers.some(({ i }) => i?.some(({ from }: { from?: number }) => from)), "only the rest came when it was done");
  await assertSame(phone, first.socket);

  const waiting = phone.ask(first.socket);
  await sleep(200);
  pi.type("/reload");
  assert.equal(await waiting, false);
  const second = await pi.feed(2);
  assert.notEqual(second.socket, first.socket);
  assert.equal(second.session, first.session);
  const { length } = phone.answers;
  await phone.ask(second.socket, 1);
  assert.equal(phone.answers.length, length, "nothing was missing, the status included");
  const more = phone.ask(second.socket);
  await sleep(200);
  await pi.ask("more");
  await more;
  await assertSame(phone, second.socket);
  assert.deepEqual(said(phone), ["work", "more"]);
  // The timers of the old feed have had their time.
  await sleep(1500);
  assert.ok(pi.alive());
  assert.ok(!existsSync(first.socket));
  assert.ok(!labels().includes(""));
  assert.equal(errors(), "");
});

for (const [name, command] of [["/new", () => "/new"], ["/fork", () => "/test-fork"], ["/resume", (earlier: string) => `/test-resume ${earlier}`]] as const) {
  test(`${name} while a phone waits: the phone hears it, and the next feed is another session's`, async (t) => {
    const { open, errors, labels } = machine(t);
    const earlier = await open();
    await earlier.ask("earlier");
    const { file } = earlier.current();
    await earlier.quit();
    const pi = await open();
    const first = await pi.feed(1);
    await pi.ask("one");
    await pi.ask("two");
    const phone = new Phone();
    await phone.ask(first.socket);
    const waiting = phone.ask(first.socket);
    await sleep(200);
    pi.type(command(file!));
    assert.equal(await waiting, false);
    const second = await pi.feed(2);
    assert.equal(second.session, pi.current().session);
    assert.notEqual(second.session, first.session);
    const refused = await phone.post(second.socket, "send", { s: first.session, n: ID(1), x: "for the other one" });
    assert.equal(refused.e, "session");
    const other = new Phone();
    await other.ask(second.socket, 0);
    assert.deepEqual(said(other), { "/new": [], "/fork": ["one"], "/resume": ["earlier"] }[name]);
    const more = other.ask(second.socket);
    await phone.post(second.socket, "send", { s: second.session, n: ID(1), x: "more" });
    await more;
    await until("it's answered", () => pi.requests().includes("more"));
    await assertSameWhenIdle(other, second.socket);
    assert.equal(said(other).at(-1), "more");
    await sleep(1500);
    assert.ok(pi.alive());
    assert.equal(labels().at(-1), `1 ${second.session} ${second.socket}`);
    assert.equal(errors(), "");
  });
}

async function assertSameWhenIdle(phone: Phone, socket: string) {
  for (const end = Date.now() + 20_000; Date.now() < end;) {
    await phone.ask(socket, 1);
    if (!phone.status.w && !phone.status.q) break;
  }
  await assertSame(phone, socket);
}

test("/tree and a compaction while a phone waits: it goes on with the same feed", async (t) => {
  const { open, errors } = machine(t);
  const pi = await open();
  const { socket } = await pi.feed(1);
  for (const text of ["one", "two", "three"]) await pi.ask(text);
  const phone = new Phone();
  await phone.ask(socket);
  const moved = phone.ask(socket);
  await sleep(200);
  pi.type("/test-tree");
  await moved;
  assert.deepEqual(said(phone), ["one"]);
  // Going back to a message puts it in the prompt: this one goes on from there.
  await until("Pi has moved", () => pi.count("moved"));
  await pi.ask(" and a half");
  await phone.ask(socket, 1);
  assert.deepEqual(said(phone), ["one", "two and a half"]);

  pi.type("/compact fail");
  await until("the compaction fails", () => pi.count("not compacted"));
  await assertSameWhenIdle(phone, socket);
  assert.match(phone.status.e ?? "", /no such luck/);

  const compacted = phone.ask(socket);
  await sleep(200);
  pi.type("/compact");
  await compacted;
  await until("it's compacted", () => pi.count("compacted"));
  await assertSameWhenIdle(phone, socket);
  assert.ok(phone.answers.some(({ t }) => t?.w), "compacting is work");
  assert.equal(phone.status.e, undefined, "the one that worked clears the error");
  assert.equal(phone.rows.at(-1)!.k, "z");
  assert.ok(pi.alive());
  assert.equal(errors(), "");
});

test("a message sent while Pi works goes in at the end of the turn, and one Pi was killed with goes in once, after", async (t) => {
  const { open, errors, recorded, state } = machine(t);
  const pi = await open();
  const first = await pi.feed(1);
  pi.type("work");
  await until("Pi works", () => pi.count("request") === 1);
  const phone = new Phone();
  const body = (number: number, x: string) => ({ s: first.session, n: ID(number), x });
  assert.deepEqual(await phone.post(first.socket, "send", body(1, "/new isn't a command here")), { st: "held" });
  for (const at of [4, 5]) assert.deepEqual(await phone.post(first.socket, "send", body(at, "yes")), { st: "held" });
  await until("it's answered", () => pi.count("settled"));
  // They went in before the reply that followed the tool.
  assert.deepEqual(pi.requests(), ["work", "yes"]);

  pi.type("hang");
  await until("Pi hangs", () => pi.requests().at(-1) === "hang");
  for (const at of [2, 2]) assert.deepEqual(await phone.post(first.socket, "send", body(at, `message ${at}`)), { st: "held" });
  assert.deepEqual(await phone.post(first.socket, "send", body(3, "message 3")), { st: "held" });
  const waiting = phone.ask(first.socket, 20).then(() => phone.ask(first.socket, 20));
  await sleep(200);
  await pi.kill();
  assert.equal(await waiting, false);
  assert.ok(existsSync(first.socket), "a killed Pi leaves its socket");

  const again = await open(pi.current().file);
  const second = await again.feed(1);
  await until("both are in", () => again.requests().length === 2);
  await assertSameWhenIdle(phone, second.socket);
  assert.deepEqual((await phone.post(second.socket, "send", body(2, "message 2"))).st, "in");
  assert.deepEqual(recorded(pi.current().file!), [["work", undefined], ["/new isn't a command here", ID(1)],
    ["yes", ID(4)], ["yes", ID(5)], ["hang", undefined], ["message 2", ID(2)], ["message 3", ID(3)]]);
  await until("the old feed is cleared away", () => !existsSync(first.socket));
  assert.deepEqual(readdirSync(state), [second.socket.slice(state.length + 1)]);
  assert.equal(errors(), "");
});

test("a Stop from the phone stops only the work it showed, what's held goes in next, and an error is said", async (t) => {
  const { open, errors, labels, state, recorded } = machine(t);
  const pi = await open();
  const { socket, session } = await pi.feed(1);
  const phone = new Phone();
  await phone.ask(socket, 0);
  pi.type("hang");
  while (!phone.status.w) await phone.ask(socket);
  const { w } = phone.status;
  assert.deepEqual(await phone.post(socket, "stop", { w: w! - 1 }), { st: "late" });
  assert.deepEqual(await phone.post(socket, "send", { s: session, n: ID(1), x: "next" }), { st: "held" });
  assert.deepEqual(await phone.post(socket, "stop", { w }), { st: "stopped" });
  await until("the next one goes in", () => pi.requests().includes("next"));
  await assertSameWhenIdle(phone, socket);
  assert.deepEqual(await phone.post(socket, "stop", { w }), { st: "late" });
  assert.equal(phone.status.e, undefined);
  await pi.ask("fail");
  await assertSameWhenIdle(phone, socket);
  assert.equal(phone.status.e, "no such luck");
  const waiting = phone.ask(socket);
  await sleep(200);
  await pi.quit();
  assert.equal(await waiting, false);
  assert.equal(labels().at(-1), "", "the label is taken off");
  assert.deepEqual(readdirSync(state), []);
  assert.deepEqual(recorded(pi.current().file!), [["hang", undefined], ["next", ID(1)], ["fail", undefined]]);
  assert.equal(errors(), "");
});
