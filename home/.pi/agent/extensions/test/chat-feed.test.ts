import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { AssistantMessageComponent, CustomMessageComponent, ToolExecutionComponent, UserMessageComponent, getPackageDir, initTheme,
  type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Box, Container, Spacer, Text, stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import { Feed, pageStart, type Host } from "../chat-feed/feed.ts";
import { Conversation } from "../chat-feed/items.ts";
import { pictureSize, smallCopy } from "../chat-feed/pictures.ts";
import { cut } from "../chat-feed/text.ts";
import { ActivityGroup, installActivityView } from "../compact-activity/index.ts";
import { registerMessageRenderer } from "../compact-activity/rules.ts";
import { Phone, curl, unpack } from "./fixtures/chat-phone.ts";

initTheme("dark");
const photon = createRequire(join(getPackageDir(), "package.json"))("@silvia-odwyer/photon-node");

// The chat protocol's own examples, the same file Horde's tests use.
const examples = JSON.parse(readFileSync(new URL("fixtures/chat-protocol-examples.json", import.meta.url), "utf8"));
const SESSION: string = examples.record.session;

function picture(width: number, height: number, [red, green, blue, alpha] = [200, 30, 30, 255]): string {
  const pixels = new Uint8Array(width * height * 4);
  for (let at = 0; at < pixels.length; at += 4) pixels.set([red, green, blue, alpha], at);
  const image = new photon.PhotonImage(pixels, width, height);
  try { return Buffer.from(image.get_bytes()).toString("base64"); } finally { image.free(); }
}

/** The examples' record, with real pictures of the size they stand for. */
const RECORD: SessionEntry[] = structuredClone(examples.record.entries);
for (const [d, [w, h]] of Object.entries(examples.record.sizes as Record<string, [number, number]>)) {
  const [id, at] = d.split(".");
  (RECORD.find((entry) => entry.id === id) as any).message.content[Number(at)].data = picture(w, h);
}

class FakeSession {
  entries: SessionEntry[] = [];
  leaf: string | null = null;
  id = SESSION;
  getSessionId = () => this.id;
  getLeafId = () => this.leaf;
  getEntry = (id: string) => this.entries.find((entry) => entry.id === id);
  getLeafEntry = () => this.leaf ? this.getEntry(this.leaf) : undefined;
  getEntries = () => [...this.entries];
  append(...entries: any[]): void { this.entries.push(...entries); this.leaf = entries.at(-1).id; }
  private next = 0;
  message(message: object): string {
    const id = `e${String(++this.next).padStart(7, "0")}`;
    this.append({ type: "message", id, parentId: this.leaf, timestamp: "", message });
    return id;
  }
}

const scratch = (t: TestContext) => {
  const folder = mkdtempSync(join(tmpdir(), "feed-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
};

/** A feed on a pretend Pi. */
async function feedOn(t: TestContext, { session = new FakeSession(), folder = scratch(t), clock }:
  { session?: FakeSession; folder?: string; clock?: () => number } = {}) {
  const pi = { idle: true, pending: false, aborted: 0, sent: [] as string[], oneAtATime: false };
  const labels: string[] = [];
  const errors: unknown[] = [];
  const feed = new Feed({
    session: session as unknown as Host["session"], isIdle: () => pi.idle, abort: () => { pi.aborted++; },
    hasPendingMessages: () => pi.pending, send: (text) => { pi.sent.push(text); }, oneAtATime: () => pi.oneAtATime,
  }, { folder, label: async (value) => { labels.push(value); }, report: (error) => { errors.push(error); }, now: clock });
  t.after(() => feed.stop());
  await feed.start();
  const call = (path: string, post?: unknown) => curl(["--unix-socket", feed.socket,
    ...(post === undefined ? [] : ["--data-binary", "@-"]), `http://pi/v1/${path}`], post === undefined ? undefined : JSON.stringify(post));
  const get = async (path: string) => {
    const answer = await call(path);
    assert.equal(answer.code, 0, path);
    return unpack(answer);
  };
  const send = async (n: string, x: string) => unpack(await call("send", { s: session.id, n, x }));
  /** Pi takes a message in: what goes into its record is what the extensions make of it. */
  const takeIn = (text: string) => {
    const message = { role: "user", content: [{ type: "text", text }], timestamp: 1 };
    return session.message(feed.messageEnded(message) ?? message);
  };
  return { feed, session, pi, folder, labels, errors, call, get, send, takeIn };
}

const ID = (number: number) => `message-${String(number).padStart(12, "0")}`;
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
const reply = (text: string, more: object = {}) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 5, ...more });

async function until(what: string, found: () => unknown): Promise<void> {
  for (const end = Date.now() + 10_000; Date.now() < end; await sleep(5)) if (await found()) return;
  assert.fail(`never happened: ${what}`);
}

// ---- The examples

const withoutClock = (answer: any) => answer?.t ? { ...answer, t: { ...answer.t, now: 0 } } : answer;

test("the protocol's conversation, call for call", async (t) => {
  const session = new FakeSession();
  const NOW = 1798867200000;
  let now = NOW;
  const { feed, pi, call, errors } = await feedOn(t, { session, clock: () => now });
  let writtenAt = NOW;
  const extend = (upTo: string, leaf: string) => {
    const from = session.entries.length, to = RECORD.findIndex((entry) => entry.id === upTo) + 1;
    session.entries.push(...RECORD.slice(from, to));
    session.leaf = leaf;
  };
  let live: any = null;
  const finished = RECORD.find((entry) => entry.id === "10000013") as any;
  const ask = async (step: any) => {
    const args = step.argv.slice(4).map((arg: string) => arg === step.argv[step.argv.indexOf("--unix-socket") + 1] ? feed.socket
      : Object.keys(step.answer ?? step).length ? arg : arg.replace("wait=25", "wait=1"));
    assert.deepEqual(step.argv.slice(0, 4), ["curl", "-q", "-s", "--fail-with-body"]);
    return curl(args, step.input && Buffer.from(step.input, "base64").toString("utf8"));
  };
  for (const step of examples.conversation) {
    const before = step.record;
    if (before) {
      if (before.status.w && pi.idle) { pi.idle = false; now = NOW + 1000; feed.runStarted(); now = NOW; }
      if (before.upTo === "10000010") {
        // The ID is put on by the feed, as Pi takes the message in.
        const { hordeId, ...message } = (RECORD.find((entry) => entry.id === "10000010") as any).message;
        assert.equal((feed.messageEnded(message) as any)?.hordeId, hordeId);
      }
      if (before.live) {
        if (!live) feed.messageStarted({ role: "assistant", content: [], timestamp: Number(before.live.m) });
        now = writtenAt += 1000;
        // Pi has written a little more than it may show: up to the last word.
        const content: any[] = [];
        for (const [b, text] of before.live.p) content[b] = { type: "text", text };
        for (let b = 0; b < content.length; b++) content[b] ??= { type: "thinking", thinking: "…" };
        content.at(-1).text += "the";
        feed.messageUpdated({ role: "assistant", content });
        now = NOW;
      } else if (live) feed.messageEnded(finished.message);
      live = before.live;
      extend(before.upTo, before.leaf);
      if (!before.status.w && !pi.idle) { pi.idle = true; feed.runSettled(); }
    }
    const answer = await ask(step);
    assert.equal(answer.code, step.code, step.name);
    assert.deepEqual(withoutClock(unpack(answer)), withoutClock(step.answer), step.name);
  }
  assert.deepEqual(errors, []);

  // The rest of the examples are about the conversation before /tree.
  extend("10000014", "10000013");
  for (const step of [...examples.away]) assert.deepEqual(withoutClock(unpack(await ask(step))), withoutClock(step.answer), step.name);
  session.leaf = "1000000f";
  for (const step of examples.details) {
    if (step.query.d.startsWith("20000001")) continue; // Its record isn't in the examples.
    const answer = await ask(step);
    assert.equal(answer.code, step.code, step.name);
    if (step.bytes) assert.equal(answer.stdout.subarray(0, 2).toString("latin1"), "\xff\xd8", step.name);
    else if (step.call === "file") {
      const { pictures, at } = JSON.parse(readFileSync(unpack(answer).list, "utf8"));
      assert.equal(at, 0);
      assert.deepEqual(pictures.map((path: string) => readFileSync(path).toString("base64")), [picture(1600, 1000), picture(1600, 1000)]);
    } else assert.deepEqual(unpack(answer), step.answer, step.name);
  }
  pi.idle = false; now = NOW + 1000;
  const second = (await feedOn(t, { session, clock: () => now }));
  second.pi.idle = false;
  second.feed.runStarted();
  for (const { body, answer, name } of examples.stop) assert.deepEqual(unpack(await second.call("stop", body)), answer, name);
  assert.equal(second.pi.aborted, 1);
});

test("the protocol's refusals", async (t) => {
  const { call, errors } = await feedOn(t);
  const refused = Object.fromEntries(examples.errors.map((step: any) => [step.answer.e, step]));
  for (const e of ["bad", "call", "gone", "session"]) {
    const { call: name, query, body, code } = refused[e];
    const answer = await call(`${name}?${new URLSearchParams(query)}`, body);
    assert.equal(answer.code, code);
    assert.equal(unpack(answer).e, e);
  }
  const { body } = refused.big;
  const big = async (x: string) => unpack(await call("send", { ...body, x }));
  assert.equal((await big("🌊".repeat(65_537))).e, "big");
  assert.equal((await big("x".repeat(3 * 1024 * 1024))).e, "big");
  assert.deepEqual(await big("🌊".repeat(65_536)), { st: "held" });
  const other = { ...body, n: ID(1) };
  for (const post of [{ ...other, x: " \n" }, { ...other, x: "a\0b" }, { ...other, n: "short" }, { ...other, x: 7 }, [], null, 7]) {
    assert.equal(unpack(await call("send", post)).e, "bad", JSON.stringify(post));
  }
  assert.deepEqual(errors, []);
});

test("an empty conversation waits with h=0, and a run that ended in an error says why", async (t) => {
  const [emptied, ended] = examples.other;
  const { session, get } = await feedOn(t);
  assert.deepEqual(withoutClock(await get("new")), withoutClock(emptied.answer));
  session.append({ type: "model_change", id: "m0000001", parentId: null, timestamp: "" });
  assert.deepEqual(await get(`new?h=0&t=${emptied.answer.t.v}&wait=0`), {});
  session.message(user("Go on"));
  session.message({ role: "assistant", content: [], stopReason: "error", errorMessage: ended.answer.t.e, timestamp: 2 });
  assert.equal((await get("new")).t.e, "usage limit reached");
  session.message(user("Again"));
  session.message({ role: "assistant", content: [], stopReason: "aborted", errorMessage: "aborted", timestamp: 3 });
  assert.equal((await get("new")).t.e, undefined);
});

test("/tree to an entry that shows nothing sends the open group again", async (t) => {
  const { query, record, answer, name } = examples.other[2];
  const { session, get } = await feedOn(t);
  session.entries = record.entries;
  session.leaf = record.leaf;
  assert.deepEqual(withoutClock(await get(`new?${new URLSearchParams(query)}`)), withoutClock(answer), name);
});

test("cuts, pages and broken characters are as in the examples", () => {
  for (const { unit, times, x_units, xa } of examples.cuts) {
    const made = cut(unit.repeat(times), 20_000, "x");
    assert.deepEqual([made.x.length, made.xa], [x_units, xa]);
    assert.ok(made.x.isWellFormed());
  }
  for (const { x_units, n, comes } of examples.pages) {
    assert.equal(x_units.length - pageStart((at) => x_units[at], 0, x_units.length, n), comes);
  }
  for (const { json_in, out } of examples.wellFormed) assert.equal(cut(JSON.parse(json_in), 100, "x").x, out);
});

// ---- The same groups as in the terminal

test("the chat and the terminal fold the same things, into the same counts", () => {
  const fold = (type: string, folds: boolean) => registerMessageRenderer({ registerMessageRenderer() {} }, type, (message, { expanded, outputPad }, theme) => {
    const box = new Box(outputPad, 0);
    box.addChild(new Text(theme.fg("customMessageLabel", `${expanded && folds ? "▾" : "▸"} ${type}`), 0, 0));
    if (expanded) box.addChild(new Text(String(message.content), 0, 0));
    return box;
  });
  fold("parity-note", true);
  fold("parity-line", false);
  const session = new FakeSession();
  const call = (id: string, name: string) => ({ type: "toolCall", id, name, arguments: { path: "a", command: "b" } });
  const thought = { type: "thinking", thinking: "hm" };
  const text = (value: string) => ({ type: "text", text: value });
  const assistant = (content: object[], stopReason = "toolUse") => session.message({ role: "assistant", content, stopReason, timestamp: 1 });
  const custom = (customType: string, display = true) => session.append({ type: "custom_message", id: `c${session.entries.length}`, parentId: session.leaf,
    timestamp: "", customType, content: "hello", display });
  session.message(user("one"));
  assistant([thought, call("1", "read"), call("2", "bash")]);
  for (const toolCallId of ["2", "1"]) session.message({ role: "toolResult", toolCallId, content: [text("ok")] });
  session.message(user('<hc from="t2">\ndone\n</hc>'));
  custom("parity-note");
  custom("parity-note", false);
  assistant([text("  "), thought, text("said"), thought, text("again"), call("3", "edit"), call("4", "write"), call("5", "other")]);
  session.append({ type: "custom", customType: "state", id: "s1", parentId: session.leaf, timestamp: "", data: {} });
  assistant([call("6", "grep")], "aborted");
  custom("parity-line");
  custom("unknown-type");
  assistant([thought], "stop");
  session.message(user("<hc>two</hc> and mine"));
  assistant([thought, text("end")], "stop");
  assistant([], "error");

  // As Pi fills its transcript (interactive-mode's addMessageToChat and renderSessionItems).
  const chat = new Container();
  for (const entry of session.entries as any[]) {
    if (entry.type === "custom_message" && entry.display) {
      const draw = (message: any, options: any, theme: any) => {
        const box = new Box(options.outputPad, 0);
        const folds = entry.customType === "parity-note";
        box.addChild(new Text(theme.fg("customMessageLabel", `${options.expanded && folds ? "▾" : "▸"} ${entry.customType}`), 0, 0));
        return box;
      };
      chat.addChild(new CustomMessageComponent({ role: "custom", ...entry }, entry.customType === "unknown-type" ? undefined : draw));
    }
    const message = entry.message;
    if (message?.role === "user") { chat.addChild(new Spacer(1)); chat.addChild(new UserMessageComponent(message.content[0].text)); }
    if (message?.role !== "assistant") continue;
    chat.addChild(new AssistantMessageComponent(message));
    for (const block of message.content) {
      if (block.type === "toolCall") chat.addChild(new ToolExecutionComponent(block.name, block.id, block.arguments, {}, undefined, { requestRender() {} } as TUI, "/"));
    }
  }
  const { view } = installActivityView(chat, () => {}, (value) => value, () => false);
  const lines = (component: Component) => component.render(200).map((line) => stripTerminalSequences(line).trim()).filter(Boolean);
  view.render(200);
  const terminal = (view.children as Component[]).flatMap((child) => child instanceof ActivityGroup
    ? lines(child).filter((line) => line.startsWith("+")) : child instanceof AssistantMessageComponent ? lines(child)
      : lines(child).length ? [child.constructor.name] : []);

  const conversation = new Conversation(session);
  conversation.update();
  const words = (count: number | undefined, word: string) => count ? [`${count} ${word}${count === 1 ? "" : "s"}`] : [];
  const phone = conversation.list.map(({ item }) => item.k === "g"
    ? `+ ${[...words(item.c, "command"), ...words(item.r, "read"), ...words(item.e, "edit"), ...words(item.m, "message")].join(", ")}`
    : item.k === "a" ? item.x : item.k === "u" ? "UserMessageComponent" : "CustomMessageComponent");
  assert.deepEqual(phone, terminal);
  assert.deepEqual(phone, ["UserMessageComponent", "+ 1 command, 1 read, 2 messages", "said", "again", "+ 2 commands, 2 edits",
    "CustomMessageComponent", "CustomMessageComponent", "UserMessageComponent", "end"]);
});

test("reading on gives what reading from the start gives, at every entry and after /tree", () => {
  const session = new FakeSession();
  const going = new Conversation(session);
  const same = (at: string) => {
    going.update();
    const fresh = new Conversation(session);
    fresh.update();
    assert.deepEqual(going.list.map(({ item, last }) => [item, last]), fresh.list.map(({ item, last }) => [item, last]), at);
  };
  for (const entry of RECORD) { session.append(entry); same(entry.id); }
  for (const leaf of ["10000005", "10000013", "10000002", null, "10000014"]) { session.leaf = leaf; same(String(leaf)); }
});

test("after /tree a phone's copy is what a fresh one gets, wherever the branches part", async (t) => {
  const { feed, session } = await feedOn(t);
  const silent = (id: string) => session.append({ type: "custom", customType: "state", id, parentId: session.leaf, timestamp: "", data: {} });
  const command = (id: string) => session.message({ role: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "toolCall", id, name: "bash",
    arguments: { command: id } }], stopReason: "toolUse", timestamp: 1 });
  session.message(user("one"));
  silent("s1");
  command("c1");
  session.message({ role: "toolResult", toolCallId: "c1", content: [] });
  silent("s2");
  session.message(user("<hc>done</hc>"));
  command("c2");
  silent("s3");
  session.message(reply("said"));
  silent("s4");
  session.message(user("two"));
  const end = session.leaf;
  for (const { id } of [...session.entries]) {
    for (const goesOn of [false, true]) {
      session.leaf = end;
      const phone = new Phone();
      await phone.ask(feed.socket, 0);
      session.leaf = id;
      if (goesOn) command(`after-${id}`);
      await phone.ask(feed.socket, 0);
      const fresh = new Phone();
      await fresh.ask(feed.socket, 0);
      assert.deepEqual(phone.rows, fresh.rows, `${id}, ${goesOn}`);
    }
  }
});

test("a group opens in pieces, and its texts are cut and plain", async (t) => {
  const { session, get, call } = await feedOn(t);
  session.message(user("go"));
  const d = `${session.message({ role: "assistant", content: Array.from({ length: 60 }, (_, at) => ({ type: "toolCall", id: `c${at}`, name: "bash",
    arguments: { command: `\x1b[31mls ${at}\x1b[0m` } })), stopReason: "toolUse", timestamp: 1 })}`;
  for (let at = 0; at < 59; at++) {
    session.message({ role: "toolResult", toolCallId: `c${at}`, isError: at === 1, content: [{ type: "text", text: "x".repeat(at < 20 ? 5000 : 10) }] });
  }
  const rows: any[] = [];
  for (let from = "", more = true; more;) {
    const answer = await get(`open?d=${d}.0${from && `&from=${from}`}`);
    assert.ok(answer.r.length <= 40);
    assert.ok(answer.r.reduce((sum: number, row: any) => sum + row.x.length + (row.o?.length ?? 0), 0) <= 24_000);
    rows.splice(from ? rows.length - 1 : 0, 1, ...answer.r);
    from = answer.r.at(-1).d;
    more = Boolean(answer.more);
  }
  assert.equal(rows.length, 60);
  assert.deepEqual(rows[1], { d: `${d}.1`, k: "t", t: "bash", x: "ls 1", o: "x".repeat(1500), oa: 5000, er: 1 });
  assert.deepEqual(rows[59], { d: `${d}.59`, k: "t", t: "bash", x: "ls 59", run: 1 });
  assert.equal((await get(`full?d=${d}.1`)).o.length, 5000);
  for (const gone of [`open?d=${d}.1`, `open?d=${d}.0&from=x`, "full?d=x", "pic?d=x.0&w=20&h=20", "file?d=x.0", "old?before=x"]) {
    assert.equal(unpack(await call(gone)).e, "gone", gone);
  }
});

// ---- Waiting

test("a waiting request hears of a message, and not of an entry that shows nothing", async (t) => {
  const { feed, session, get } = await feedOn(t);
  session.message(user("one"));
  const { h, t: { v } } = await get("new");
  const quiet = get(`new?h=${h}&t=${v}&wait=1`);
  await sleep(100);
  session.append({ type: "custom", customType: "state", id: "s1", parentId: session.leaf, timestamp: "" });
  feed.changed();
  assert.deepEqual(await quiet, {});
  const waiting = get(`new?h=${h}&t=${v}&wait=20`);
  await sleep(100);
  // Pi writes a message down only after the extensions saw it end, and some are slow.
  feed.messageEnded(reply("two"));
  await sleep(200);
  session.message(reply("two"));
  assert.deepEqual((await waiting).i.map((item: any) => item.x), ["two"]);
});

test("what happens without an event is found within a second or so", async (t) => {
  const { session, pi, get } = await feedOn(t);
  session.message(user("one"));
  const { h, t: { v } } = await get("new");
  const waiting = get(`new?h=${h}&t=${v}&wait=20`);
  await sleep(100);
  session.message({ role: "bashExecution", command: "ls", output: "a" });
  const { i } = await waiting;
  assert.deepEqual(i.map((item: any) => item.x), ["$ ls"]);
  const working = get(`new?h=${session.leaf}&t=${v}&wait=20`);
  await sleep(100);
  pi.idle = false;
  assert.ok((await working).t.w);
});

test("a ninth waiting request ends the oldest, and one whose phone has gone frees its place", async (t) => {
  const { session, get, feed } = await feedOn(t);
  session.message(user("one"));
  const { h, t: { v } } = await get("new");
  const path = `new?h=${h}&t=${v}&wait=20`;
  const gone = spawn("curl", ["-s", "--unix-socket", feed.socket, `http://pi/v1/${path}`]);
  const waiters = () => (feed as unknown as { waiters: Set<unknown> }).waiters.size;
  await until("it waits", () => waiters() === 1);
  gone.kill("SIGKILL");
  await until("its place is free", () => waiters() === 0);
  const answers: number[] = [];
  const all: Promise<unknown>[] = [];
  for (let at = 0; at < 9; at++) {
    all.push(get(path).then((answer) => { answers.push(at); return answer; }));
    await until("it waits", () => waiters() === Math.min(8, at + 1) && (at < 8 || answers.length === 1));
  }
  assert.deepEqual(answers, [0]);
  assert.deepEqual(await all[0], {});
  session.message(reply("two"));
  feed.changed();
  const rest = await Promise.all(all.slice(1)) as any[];
  assert.ok(rest.every(({ i }) => i.length === 1));
});

// ---- Live text

test("live text moves at most every 400 ms and by whole words, and every phone gets what it lacks", async (t) => {
  let now = 1000;
  const { feed, session, get } = await feedOn(t, { clock: () => now });
  session.message(user("one"));
  const { h, t: { v } } = await get("new");
  const write = (text: string, more: object[] = []) => feed.messageUpdated({ role: "assistant", content: [{ type: "text", text }, ...more] });
  const have = async (l = "") => (await get(`new?h=${h}&t=${v}${l && `&l=${l}`}`)).l;
  feed.messageStarted({ role: "assistant", content: [], timestamp: 77 });
  assert.equal(await have(), undefined);
  write("Hello wor");
  assert.deepEqual(await have(), { m: "77", p: [{ b: 0, o: 0, n: 6, x: "Hello " }] });
  now += 399; write("Hello world, this");
  assert.deepEqual(await have("77.0.6"), undefined);
  now += 1; write("Hello world, this");
  assert.deepEqual(await have("77.0.6"), { m: "77", p: [{ b: 0, o: 6, n: 13, x: "world, " }] });
  now += 400; write(`Hello world, ${"x".repeat(39)}`);
  assert.equal(await have("77.0.13"), undefined);
  write(`Hello world, ${"x".repeat(39)}\ud83c`);
  assert.equal((await have("77.0.13"))!.p[0].x, "x".repeat(39)); // Never half a character.
  // A finished text goes to its end at once, and a phone that has nothing gets every text.
  const all = `Hello world, ${"x".repeat(39)}🌊 done`;
  write(all, [{ type: "toolCall" }]);
  assert.equal(await have("old.0.3").then((l) => l.p[0].x), all);
  // The message was changed as it was finished: the whole text comes again.
  const message = { role: "assistant", content: [{ type: "text", text: "Changed" }], stopReason: "stop", timestamp: 77 };
  feed.messageEnded(message);
  assert.equal((await have())!.m, "77", "it stays live until it's in the record");
  session.message(message);
  const end = await get(`new?h=${h}&t=${v}&l=77.0.${all.length}`);
  assert.equal(end.l, null);
  assert.deepEqual(end.i.map(({ x, from }: any) => [x, from]), [["Changed", undefined]]);
});

test("a reply comes live to a waiting phone, and whole once it's done", async (t) => {
  const { feed, session } = await feedOn(t);
  session.message(user("one"));
  const said = Array.from({ length: 120 }, (_, at) => `word${at}`).join(" ");
  const phone = new Phone();
  const follow = (async () => { while (phone.rows.at(-1)?.x !== said) await phone.ask(feed.socket); })();
  feed.messageStarted({ role: "assistant", content: [], timestamp: 5 });
  for (let end = 0; end < said.length; end += 8) {
    feed.messageUpdated(reply(said.slice(0, end)));
    await sleep(10);
  }
  feed.messageEnded(reply(said));
  session.message(reply(said));
  await follow;
  assert.deepEqual(phone.rows.map(({ x }) => x), ["one", said]);
  assert.ok(phone.answers.length >= 3 && phone.answers.length <= 8, `${phone.answers.length} answers`);
  assert.ok(phone.answers.at(-1).i[0].from);
});

// ---- Sending

test("a message goes in once, however often it's sent, with its ID on it", async (t) => {
  const { feed, session, pi, folder, send, takeIn, get } = await feedOn(t);
  const inbox = join(folder, `${SESSION}.inbox.jsonl`);
  const answers = await Promise.all([send(ID(1), "hello"), send(ID(1), "hello"), send(ID(1), "other words")]);
  assert.deepEqual(answers, [{ st: "held" }, { st: "held" }, { st: "held" }]);
  assert.equal(statSync(inbox).mode & 0o777, 0o600);
  await until("Pi has it", () => pi.sent.length);
  assert.deepEqual((await get("new")).t.q, [{ n: ID(1), x: "hello" }]);
  const entry = takeIn(pi.sent[0]);
  assert.deepEqual((await get("new")).i.map(({ n }: any) => n), [ID(1)]);
  assert.deepEqual(await send(ID(1), "hello"), { st: "in", d: entry });
  await until("the file is empty", () => !existsSync(inbox));
  feed.changed();
  await sleep(50);
  assert.deepEqual(pi.sent, [pi.sent[0]]);
  // Words typed in the terminal aren't Horde's.
  assert.equal(feed.messageEnded(user("hello")), undefined);
  // On another branch it's still in the record.
  session.leaf = null;
  assert.deepEqual(await send(ID(1), "hello"), { st: "in", d: entry });
});

test("messages go in by order: one when Pi is idle, the rest at the end of a turn", async (t) => {
  const { feed, pi, send, takeIn } = await feedOn(t);
  pi.idle = false;
  feed.runStarted();
  for (const [at, text] of ["a", "/b", "!c"].entries()) await send(ID(at), text);
  await sleep(50);
  assert.deepEqual(pi.sent, [], "not before the turn ends: a Stop would put them in the prompt");
  await feed.turnEnded("aborted");
  assert.deepEqual(pi.sent, []);
  await feed.turnEnded("completed");
  assert.deepEqual(pi.sent, ["a", "/b", "!c"]);
  for (const text of pi.sent) takeIn(text);
  await feed.turnEnded("completed");
  assert.equal(pi.sent.length, 3);

  // With steering one at a time, the others stay here where a Stop can't reach them.
  pi.oneAtATime = true;
  for (const [at, text] of ["d", "e"].entries()) await send(ID(at + 10), text);
  await feed.turnEnded("completed");
  assert.deepEqual(pi.sent.slice(3), ["d"]);
  takeIn("d");
  pi.idle = true;
  feed.runSettled();
  await until("the next goes in when Pi is idle", () => pi.sent.length === 5);
});

test("two messages that say the same go in once each, with their own IDs", async (t) => {
  const { feed, session, pi, send, takeIn } = await feedOn(t);
  pi.idle = false;
  feed.runStarted();
  for (const at of [1, 2]) await send(ID(at), "yes");
  await feed.turnEnded("completed");
  assert.deepEqual(pi.sent, ["yes", "yes"]);
  for (const text of [...pi.sent]) takeIn(text);
  pi.idle = true;
  feed.runSettled();
  await sleep(50);
  assert.equal(pi.sent.length, 2);
  assert.deepEqual(session.entries.map((entry: any) => entry.message.hordeId), [ID(1), ID(2)]);
});

test("a message that a Stop threw out of Pi's queue goes in next", async (t) => {
  const { feed, pi, send, takeIn } = await feedOn(t);
  pi.idle = false;
  feed.runStarted();
  await send(ID(1), "hello");
  await feed.turnEnded("completed");
  pi.idle = true;
  feed.runSettled();
  await until("it's given again", () => pi.sent.length === 2);
  takeIn("hello");
  feed.runSettled();
  await sleep(50);
  assert.equal(pi.sent.length, 2);
});

test("a message Pi won't take is given again, ever less often, and not while another extension settles the run", async (t) => {
  let now = 1_000_000;
  const { feed, pi, send } = await feedOn(t, { clock: () => now });
  await send(ID(1), "hello");
  await until("Pi has it", () => pi.sent.length === 1);
  feed.runSettled(); // Of the run before.
  await sleep(1200);
  assert.equal(pi.sent.length, 1);
  now += 31_000;
  await until("again", () => pi.sent.length === 2);
  now += 31_000;
  await sleep(1200);
  assert.equal(pi.sent.length, 2);
});

test("a message outlives its feed, and goes in with the next", async (t) => {
  const { feed, folder, session, pi, send } = await feedOn(t);
  pi.idle = false;
  await send(ID(1), "first");
  await send(ID(2), "second");
  session.message({ ...user("first"), hordeId: ID(1) });
  writeFileSync(join(folder, `${SESSION}.inbox.jsonl`), `${readFileSync(join(folder, `${SESSION}.inbox.jsonl`), "utf8")}{"n":"cut o`);
  feed.stop();
  const next = await feedOn(t, { folder, session });
  await until("the next feed hands it in", () => next.pi.sent.length);
  assert.deepEqual(next.pi.sent, ["second"]);
});

test("of two Pis with one session only one hands a message in, and the other takes over when that one is gone", async (t) => {
  const first = await feedOn(t);
  first.pi.idle = false;
  await first.send(ID(1), "hello");
  const second = await feedOn(t, { folder: first.folder });
  assert.deepEqual(await second.send(ID(1), "hello"), { st: "held" });
  await sleep(100);
  assert.deepEqual(second.pi.sent, []);
  first.feed.stop();
  assert.deepEqual(await second.send(ID(1), "hello"), { st: "held" });
  await until("the other hands it in", () => second.pi.sent.length === 1);
});

test("a lock that a killed Pi left is broken", async (t) => {
  const { folder, send } = await feedOn(t);
  const lock = join(folder, `${SESSION}.inbox.jsonl.lock`);
  writeFileSync(lock, "");
  utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  assert.deepEqual(await send(ID(1), "hello"), { st: "held" });
  assert.ok(!existsSync(lock));
});

// ---- Living inside Pi

test("the socket is private, and what killed Pis left is cleared away", async (t) => {
  const folder = scratch(t);
  const dead = createServer().listen(join(folder, "0a1b2c3d.sock"));
  await until("it listens", () => dead.listening);
  // As a killed Pi leaves it: the file is there and nobody answers.
  const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(join(folder, "deadbeef.sock"))}, () => console.log(1))`]);
  await new Promise((resolve) => child.stdout.once("data", resolve));
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  mkdirSync(join(folder, "deadbeef"));
  mkdirSync(join(folder, "0a1b2c3d"));
  writeFileSync(join(folder, `${SESSION}.inbox.jsonl`), "");
  const { feed, labels } = await feedOn(t, { folder });
  assert.deepEqual(readdirSync(folder).sort(), [feed.socket.slice(folder.length + 1), "0a1b2c3d", "0a1b2c3d.sock", `${SESSION}.inbox.jsonl`].sort());
  assert.deepEqual(labels, [`1 ${SESSION} ${feed.socket}`]);
  assert.match(feed.socket, /\/[0-9a-f]{8}\.sock$/);
  assert.deepEqual([folder, feed.socket].map((path) => statSync(path).mode & 0o777), [0o700, 0o600]);
  dead.close();
});

test("when the session ends a waiting phone hears that the feed is gone, and nothing is left", async (t) => {
  const { feed, folder, session, call, get } = await feedOn(t);
  const d = session.message({ role: "user", content: [{ type: "image", mimeType: "image/png", data: picture(30, 20) }], timestamp: 1 });
  await get(`file?d=${d}.0`);
  const waiting = call(`new?h=${d}&t=44136f&wait=20`);
  await sleep(100);
  feed.stop();
  const { code } = await waiting;
  assert.ok([52, 56].includes(code), `curl says ${code}`);
  assert.equal((await call("new")).code, 7);
  assert.deepEqual(readdirSync(folder), []);
});

test("an error stays inside, whatever Pi does", async (t) => {
  const { feed, session, call, get, pi, errors, send } = await feedOn(t);
  session.message(user("one"));
  pi.idle = false;
  feed.runStarted();
  feed.messageStarted({ role: "assistant", content: [], timestamp: 5 });
  await send(ID(1), "hello");
  const waiting = call("new?h=0&t=x&wait=20");
  await waiting;
  // As after /reload: every look at the session throws.
  for (const name of ["getLeafId", "getEntries", "getEntry", "getLeafEntry"] as const) (session as any)[name] = () => { throw new Error("stale"); };
  assert.equal(unpack(await call("new")).e, "broken");
  for (const work of [() => feed.messageStarted({ role: "assistant", content: [] }), () => feed.messageUpdated({ role: "assistant", content: null }),
    () => feed.messageEnded(reply("x")), () => feed.changed(), () => feed.runStarted(), () => feed.runSettled(), () => feed.turnEnded("completed")]) {
    assert.doesNotThrow(() => feed.safely(work));
  }
  await sleep(1200); // The timers that were running, and the ones these started.
  assert.ok(errors.length > 0);
  feed.stop();
  const count = errors.length;
  await sleep(1200);
  assert.equal(errors.length, count, "nothing runs after the end");
  await assert.rejects(get("new"));
});

test("a feed that can't listen, or whose session has an unusable ID, only says so", async (t) => {
  const file = join(scratch(t), "file");
  writeFileSync(file, "");
  const nowhere = await feedOn(t, { folder: join(file, "x") });
  assert.equal(nowhere.errors.length, 1);
  assert.deepEqual(nowhere.labels, []);
  const session = new FakeSession();
  session.id = "../x y";
  const unusable = await feedOn(t, { session });
  assert.equal(unusable.errors.length, 1);
  assert.deepEqual(unusable.labels, []);
});

// ---- Pictures

const read = (bytes: Uint8Array) => {
  const image = photon.PhotonImage.new_from_byteslice(bytes);
  const pixels = image.get_raw_pixels();
  return { w: image.get_width(), h: image.get_height(), at: (x: number, y: number) => [...pixels.slice((y * image.get_width() + x) * 4, (y * image.get_width() + x) * 4 + 3)] as number[] };
};
const near = (found: number[], wanted: number[]) => assert.ok(found.every((value, at) => Math.abs(value - wanted[at]) < 12), `${found} isn't ${wanted}`);

test("a small copy fits its box, on white, and is never bigger than the picture", () => {
  const wide = read(smallCopy(picture(1600, 1000), 498, 312)!);
  assert.deepEqual([wide.w, wide.h], [498, 311]);
  const clear = read(smallCopy(picture(600, 600, [0, 0, 0, 0]), 100, 300)!);
  assert.deepEqual([clear.w, clear.h], [100, 100]);
  near(clear.at(50, 50), [255, 255, 255]);
  // Small already: the original comes, as it's fewer bytes than a JPEG of it.
  const small = picture(20, 10);
  assert.equal(smallCopy(small, 2000, 2000)!.toString("base64"), small);
});

test("a picture lying on its side is shown upright", () => {
  const pixels = new Uint8Array(40 * 20 * 4);
  for (let at = 0; at < 40 * 20; at++) pixels.set(at % 40 < 20 ? [255, 0, 0, 255] : [0, 0, 255, 255], at * 4);
  const jpeg = Buffer.from(new photon.PhotonImage(pixels, 40, 20).get_bytes_jpeg(95));
  // "Turned right": what a phone held upright writes.
  const exif = Buffer.from([0xff, 0xe1, 0, 34, ...Buffer.from("Exif\0\0"), 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]);
  const turned = Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]).toString("base64");
  assert.deepEqual(pictureSize(jpeg.toString("base64")), { w: 40, h: 20 });
  assert.deepEqual(pictureSize(turned), { w: 20, h: 40 });
  const shown = read(smallCopy(turned, 2000, 2000)!);
  assert.deepEqual([shown.w, shown.h], [20, 40]);
  near(shown.at(10, 5), [255, 0, 0]);
  near(shown.at(10, 35), [0, 0, 255]);
});

test("a picture that can't be read, or an install without Pi's picture library, costs only the copy", async (t) => {
  const { session, get, call } = await feedOn(t);
  const d = session.message({ role: "user", content: [{ type: "image", mimeType: "image/png", data: "bm90IGEgcGljdHVyZQ==" }], timestamp: 1 });
  assert.deepEqual((await get("new")).i, [{ d, k: "u", x: "", p: [{ d: `${d}.0`, w: 0, h: 0 }] }]);
  assert.equal(unpack(await call(`pic?d=${d}.0&w=100&h=100`)).e, "nopic");
  assert.equal(readFileSync(JSON.parse(readFileSync((await get(`file?d=${d}.0`)).list, "utf8")).pictures[0], "utf8"), "not a picture");
  assert.equal(smallCopy(picture(20, 10), 100, 100, null as never), undefined);
});
