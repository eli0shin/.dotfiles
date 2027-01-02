import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { OriginalFiles } from "../compact-activity/open-picture.ts";
import { Inbox, answers } from "./inbox.ts";
import { Conversation, type Item } from "./items.ts";
import { Live, readHave, type Have, type LivePart } from "./live.ts";
import { smallCopy } from "./pictures.ts";
import { Refusal, serve, type Call } from "./server.ts";
import { head, plain, textOf } from "./text.ts";

// The Pi side of Horde's chat view: one session's messages on a socket, and the messages Horde sends into it. The
// contract is the chat protocol, version 1; Horde's half is built and tested from the same examples
// (../test/fixtures/chat-protocol-examples.json).
//
// It runs inside Pi, where an error nobody catches ends the session. So work starts in only three places, and each
// catches everything: `safely` for Pi's events, `later` for timers, and the server for requests.

const PAGE_UNITS = 12_000;
const TOGETHER_MS = 50;
const TICK_MS = 1000;
const WAITING_MAX = 8;
const TEXT_MAX_BYTES = 262_144;
const RECORD_TRIES = 100;
const LOST_MS = 30_000;
const LOST_MAX_MS = 600_000;
const COPIES_MAX_BYTES = 8 * 1024 * 1024;

/** What the feed needs from Pi. After its session ends every one of these may throw. */
export type Host = {
  session: ExtensionContext["sessionManager"];
  isIdle(): boolean;
  abort(): void;
  hasPendingMessages(): boolean;
  /** Puts a message in as Enter does: at once when Pi is idle, or at the end of the turn. */
  send(text: string): void;
  oneAtATime(): boolean;
};
export type Options = {
  folder: string;
  /** Puts the feed's address on the terminal, or takes it off. */
  label(value: string): Promise<void>;
  now?(): number;
  report?(error: unknown): void;
};

type Query = { h?: string; have?: Have; t?: string; n: number };
type Status = { w?: number; q?: { n: string; x: string }[]; e?: string };
type News = { i?: Item[]; a?: string | null; h?: string; more?: 1; l?: { m: string; p: LivePart[] } | null; t?: Status & { v: string; now: number } };
/** `given`: when Pi got it. It stays here until it's in the record. */
type Held = { n: string; x: string; given?: number; tries: number; run: number; steered: boolean };
type Message = { role: string; content?: unknown; timestamp?: number; stopReason?: string; errorMessage?: string };
type Waiter = { query: Query; answer(news: News): void };

function number(query: URLSearchParams, name: string, min: number, max: number, usual?: number): number {
  const value = query.get(name);
  if (value === null && usual !== undefined) return usual;
  if (value === null || !/^-?\d+$/.test(value)) throw new Refusal("bad", `${name} is ${value === null ? "missing" : "no number"}`);
  return Math.min(max, Math.max(min, Number(value)));
}

function id(query: URLSearchParams, name: string): string {
  const value = query.get(name);
  if (!value) throw new Refusal("bad", `${name} is missing`);
  return value;
}

/** The newest `n` from `from` up to `to` that fit in a page, at least one: where they start. */
export function pageStart(sizes: (at: number) => number, from: number, to: number, n: number): number {
  let at = to;
  for (let units = 0; at > from && to - at < n; at--) {
    units += sizes(at - 1);
    if (at < to && units > PAGE_UNITS) break;
  }
  return at;
}

export class Feed {
  readonly socket: string;
  private name = randomBytes(4).toString("hex");
  private host: Host;
  private options: Options;
  private sessionId: string;
  private dead = false;
  private server?: Server;
  private timers = new Set<NodeJS.Timeout>();

  private conversation: Conversation;
  private live = new Live();
  /** Pi finished the live message, and it isn't in the record yet. `after`: the record's end before it. */
  private finishing?: { after: string | null };
  private liveTimer?: NodeJS.Timeout;

  private waiters = new Set<Waiter>();
  private wakeTimer?: NodeJS.Timeout;
  private ticking = false;
  private seenLeaf?: string | null;

  private since?: number;
  private lastSince = 0;
  private compactionError?: string;

  private inbox: Inbox;
  private held = new Map<string, Held>();
  private recorded = new Map<string, string>();
  private scanned = 0;
  private scannedLeaf?: string | null;
  private loaded = false;
  private runs = 0;

  private originals: OriginalFiles;
  private copies = new Map<string, Buffer>();

  constructor(host: Host, options: Options) {
    this.host = host;
    this.options = options;
    this.sessionId = host.session.getSessionId();
    this.socket = join(options.folder, `${this.name}.sock`);
    this.conversation = new Conversation(host.session);
    this.inbox = new Inbox(join(options.folder, `${this.sessionId}.inbox.jsonl`), this.socket);
    this.originals = new OriginalFiles(() => join(options.folder, this.name));
  }

  // ---- Starting and stopping

  async start(): Promise<void> {
    try {
      // Both are part of an address or a file's name.
      if (!/^[A-Za-z0-9._-]{1,80}$/.test(this.sessionId)) throw new Error("the session's ID can't be used");
      mkdirSync(this.options.folder, { recursive: true, mode: 0o700 });
      chmodSync(this.options.folder, 0o700);
      const server = await serve(this.socket, (call) => this.handle(call));
      if (this.dead) { server.close(); rmSync(this.socket, { force: true }); return; }
      this.server = server;
      await this.options.label(`1 ${this.sessionId} ${this.socket}`);
    } catch (error) {
      // Without a socket nobody could tell that this feed holds a message, so it takes none.
      this.report(error);
      return;
    }
    await this.load();
    await this.sweep();
  }

  /** At once: Pi goes on to the next session, or exits, right after. */
  stop(): void {
    if (this.dead) return;
    this.dead = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.waiters.clear();
    for (const work of [() => this.server?.close(), () => this.server?.closeAllConnections(),
      () => rmSync(this.socket, { force: true }), () => this.originals.remove()]) {
      try { work(); } catch (error) { this.report(error); }
    }
  }

  /** Clears away what Pis that were killed left. */
  private async sweep(): Promise<void> {
    try {
      for (const file of readdirSync(this.options.folder)) {
        const name = /^([0-9a-f]{8})(?:\.sock)?$/.exec(file)?.[1];
        if (!name || name === this.name || await answers(join(this.options.folder, `${name}.sock`))) continue;
        rmSync(join(this.options.folder, file), { recursive: true, force: true });
      }
    } catch (error) { this.report(error); }
  }

  private report(error: unknown): void {
    if (this.dead) return; // After the session ends Pi refuses every look at it, which is no mistake.
    try { this.options.report?.(error); } catch { /* There's nowhere left to say it. */ }
  }

  /** Runs `work` for one of Pi's events. An error stays here. */
  safely<T>(work: () => T): T | undefined {
    if (this.dead) return undefined;
    try {
      const done = work();
      return done instanceof Promise ? done.catch((error: unknown) => { this.report(error); }) as T : done;
    } catch (error) { this.report(error); return undefined; }
  }

  private later(ms: number, work: () => void): NodeJS.Timeout {
    const timer = setTimeout(() => { this.timers.delete(timer); this.safely(work); }, ms);
    timer.unref();
    this.timers.add(timer);
    return timer;
  }

  // ---- What Pi tells

  messageStarted(message: Message): void {
    if (message.role !== "assistant") return;
    this.sync();
    this.finishing = undefined;
    this.live.start(message.timestamp);
    this.messageUpdated(message);
  }

  messageUpdated(message: Message, textEnded = false): void {
    if (this.finishing || !Array.isArray(message.content)) return;
    if (this.live.write(message.content, this.now(), textEnded)) this.wake(0);
    this.paceLive();
  }

  /** The message with its ID on it, when it's one from Horde. */
  messageEnded(message: Message): object | undefined {
    if (message.role === "assistant" && this.live.name !== undefined) {
      if (Array.isArray(message.content) && this.live.write(message.content, this.now(), true)) this.wake(0);
      this.finishing = { after: this.host.session.getLeafId() };
    }
    this.followRecord(this.host.session.getLeafId(), RECORD_TRIES);
    return message.role === "user" ? this.tagged(message) : undefined;
  }

  /** Something may have changed that only the record shows. */
  changed(): void {
    this.look();
    this.wake(TOGETHER_MS);
  }

  runStarted(): void {
    this.runs++;
    this.compactionError = undefined;
    this.changed();
  }

  /** `error`: why it failed. One that worked, or was stopped, clears what the one before it said. */
  compactionEnded(error?: string): void {
    this.compactionError = error;
    this.changed();
  }

  /** Pi writes a message down only after every extension has seen it end. */
  private followRecord(before: string | null, tries: number): void {
    this.later(TOGETHER_MS, () => {
      if (this.host.session.getLeafId() === before && tries > 0) this.followRecord(before, tries - 1);
      else this.changed();
    });
  }

  private paceLive(): void {
    if (this.liveTimer && this.timers.has(this.liveTimer)) return;
    const due = this.live.due(this.now());
    if (due === undefined) return;
    this.liveTimer = this.later(due, () => {
      if (this.live.step(this.now())) this.wake(0);
      this.paceLive();
    });
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }

  // ---- Keeping up with Pi

  /** Reads what's new in the record. Everything that answers calls this first, so an answer is all from one moment. */
  private sync(): void {
    const { session } = this.host;
    this.conversation.update();
    if (this.finishing) {
      let entry = session.getLeafEntry() as SessionEntry | undefined;
      while (entry && entry.id !== this.finishing.after && !(entry.type === "message" && entry.message.role === "assistant")) {
        entry = entry.parentId ? session.getEntry(entry.parentId) : undefined;
      }
      if (entry && entry.id !== this.finishing.after) { this.live.finish(entry.id); this.finishing = undefined; }
    }
    const leaf = session.getLeafId();
    if (leaf === this.scannedLeaf) return;
    this.scannedLeaf = leaf;
    const entries = session.getEntries();
    for (const entry of entries.slice(Math.min(this.scanned, entries.length))) {
      const n = entry.type === "message" ? (entry.message as { hordeId?: unknown }).hordeId : undefined;
      if (typeof n === "string") this.recorded.set(n, entry.id);
    }
    this.scanned = entries.length;
    const done = new Set([...this.held.keys()].filter((n) => this.recorded.has(n)));
    if (!done.size) return;
    for (const n of done) this.held.delete(n);
    // One that stays in the file is taken out at the next start.
    this.inbox.remove(done).catch((error: unknown) => { this.report(error); });
  }

  /** Sees whether Pi works. Not every beginning and ending has an event, so a tick looks again. */
  private look(): void {
    if (this.host.isIdle()) this.since = undefined;
    else if (this.since === undefined) this.since = this.lastSince = Math.max(this.now(), this.lastSince + 1);
    this.tick();
  }

  private tick(): void {
    if (this.ticking || !(this.since !== undefined || this.waiters.size || this.held.size)) return;
    this.ticking = true;
    this.later(TICK_MS, () => {
      this.ticking = false;
      const before = this.since;
      this.look();
      if (this.since !== before || this.host.session.getLeafId() !== this.seenLeaf) this.wake(TOGETHER_MS);
      this.handIn();
    });
  }

  private status(): Status {
    const q = [...this.held.values()].slice(0, 20).map(({ n, x }) => ({ n, x: head(x, 200) }));
    const e = this.since === undefined ? this.failure() : undefined;
    return { ...(this.since === undefined ? {} : { w: this.since }), ...(q.length ? { q } : {}), ...(e ? { e: head(plain(e), 500) } : {}) };
  }

  /** Why the last run ended, when that was an error. Read from the record, so it's still right after `/reload`. */
  private failure(): string | undefined {
    if (this.compactionError) return this.compactionError;
    const { session } = this.host;
    let entry = session.getLeafEntry() as SessionEntry | undefined;
    for (; entry; entry = entry.parentId ? session.getEntry(entry.parentId) as SessionEntry : undefined) {
      if (entry.type === "compaction" || entry.type === "branch_summary") return undefined;
      if (entry.type !== "message" || entry.message.role === "bashExecution" || entry.message.role === "system") continue;
      const message = entry.message as Message;
      return message.role === "assistant" && message.stopReason === "error" ? message.errorMessage || "Error" : undefined;
    }
    return undefined;
  }

  // ---- Answering

  private async handle(call: Call): Promise<object | Buffer> {
    if (this.dead) throw new Error("the session has ended");
    const { query } = call;
    switch (call.name) {
      case "new": return this.new(call);
      case "old": return this.old(id(query, "before"), query.get("after") || undefined, number(query, "n", 1, 200, 30));
      case "open": {
        const d = id(query, "d");
        this.sync();
        const rows = this.conversation.rows(d, query.get("from") || undefined);
        if (!rows) throw new Refusal("gone", `no group ${d}`);
        return rows;
      }
      case "full": {
        const d = id(query, "d");
        this.sync();
        const full = this.conversation.full(d);
        if (!full) throw new Refusal("gone", `no ${d}`);
        return full;
      }
      case "pic": return this.copy(id(query, "d"), number(query, "w", 16, 2000), number(query, "h", 16, 2000));
      case "file": return this.file(id(query, "d"));
      case "send": return this.send(await call.body());
      case "stop": return this.stopWork(await call.body());
      default: throw new Refusal("call", "no such call");
    }
  }

  private async new({ query: asked, onGone }: Call): Promise<News> {
    const h = asked.get("h") || undefined;
    const l = asked.get("l") || undefined;
    const have = h !== undefined && l !== undefined ? readHave(l) : undefined;
    if (h !== undefined && l !== undefined && !have) throw new Refusal("bad", "l can't be read");
    const query: Query = { h, have, t: asked.get("t") ?? undefined, n: number(asked, "n", 1, 200, 30) };
    const wait = number(asked, "wait", 0, 25, 0);
    const news = this.news(query);
    // What just happened is answered together with what comes with it.
    if (!wait || (Object.keys(news).length && !this.wakeTimer)) return news;
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout;
      const done = (answer: News) => {
        this.waiters.delete(waiter);
        clearTimeout(timer);
        this.timers.delete(timer);
        resolve(answer);
      };
      const waiter: Waiter = { query, answer: done };
      timer = this.later(wait * 1000, () => done({}));
      onGone(() => done({}));
      this.waiters.add(waiter);
      if (this.waiters.size > WAITING_MAX) [...this.waiters][0].answer({});
      this.tick();
    });
  }

  /** Answers the waiting requests that lack something, in `ms`. An earlier wake stays. */
  private wake(ms: number): void {
    if (this.wakeTimer) {
      if (ms > 0) return;
      clearTimeout(this.wakeTimer);
      this.timers.delete(this.wakeTimer);
    }
    this.wakeTimer = this.later(ms, () => {
      this.wakeTimer = undefined;
      this.seenLeaf = this.host.session.getLeafId();
      if (this.held.size) this.sync();
      for (const waiter of [...this.waiters]) {
        const news = this.news(waiter.query);
        if (Object.keys(news).length) waiter.answer(news);
      }
    });
  }

  private news({ h, have, t, n }: Query): News {
    this.sync();
    this.look();
    const news: News = this.missing(h, have, n);
    const l = this.live.since(have);
    if (l !== undefined) news.l = l;
    const status = this.status();
    const v = createHash("sha256").update(JSON.stringify(status)).digest("hex").slice(0, 6);
    if (t !== v) news.t = { v, now: this.now(), ...status };
    return news;
  }

  private missing(h: string | undefined, have: Have | undefined, n: number): News {
    const { session } = this.host;
    const { list } = this.conversation;
    let keep = 0;
    if (h !== undefined && (h === "0" || session.getEntry(h))) {
      // The newest entry the phone has that is still in the conversation: `/tree` may have left some behind.
      let common = h === "0" ? undefined : h;
      while (common !== undefined && this.conversation.place(common) === undefined) common = session.getEntry(common)?.parentId ?? undefined;
      const moved = h !== "0" && common !== h;
      const place = common === undefined ? -1 : this.conversation.place(common)!;
      keep = list.findIndex(({ last }) => last > (moved ? place - 1 : place));
      if (keep < 0) keep = list.length;
      // An entry that shows nothing ends no group: one that was open there may have lost what the other branch added.
      if (moved && keep > 0 && list[keep - 1].item.k === "g" && (keep === list.length || this.conversation.start(keep) > place)) keep--;
      if (!moved && keep === list.length) return {};
    }
    const from = this.page(keep, list.length, n);
    return { i: list.slice(from).map(({ item }) => this.live.rest(item, have)), a: keep ? list[keep - 1].item.d : null,
      h: list.length ? session.getLeafId() ?? "0" : "0", ...(from > keep ? { more: 1 } : {}) };
  }

  private page(from: number, to: number, n: number): number {
    return pageStart((at) => this.conversation.list[at].item.x?.length ?? 40, from, to, n);
  }

  private old(before: string, after: string | undefined, n: number): { i: Item[]; more?: 1 } {
    this.sync();
    const to = this.conversation.item(before);
    const last = after === undefined ? -1 : this.conversation.item(after);
    if (to === undefined || last === undefined) throw new Refusal("gone", `no message ${to === undefined ? before : after}`);
    const from = this.page(last + 1, to, n);
    return { i: this.conversation.list.slice(from, to).map(({ item }) => item), ...(from > last + 1 ? { more: 1 } : {}) };
  }

  private copy(d: string, w: number, h: number): Buffer {
    this.sync();
    const picture = this.conversation.picture(d);
    if (!picture) throw new Refusal("gone", `no picture ${d}`);
    const key = `${d} ${w} ${h}`;
    const copy = this.copies.get(key) ?? smallCopy(picture.data, w, h);
    if (!copy) throw new Refusal("nopic", "no small copy can be made");
    this.copies.delete(key);
    this.copies.set(key, copy);
    let bytes = [...this.copies.values()].reduce((sum, each) => sum + each.length, 0);
    for (const [oldest, each] of this.copies) {
      if (bytes <= COPIES_MAX_BYTES) break;
      this.copies.delete(oldest);
      bytes -= each.length;
    }
    return copy;
  }

  private async file(d: string): Promise<{ list: string }> {
    this.sync();
    const pictures = this.conversation.originals;
    const at = pictures.findIndex((picture) => picture.d === d);
    if (at < 0) throw new Refusal("gone", `no picture ${d}`);
    const { path } = await this.originals.list(pictures, at);
    if (this.dead) this.originals.remove();
    return { list: path };
  }

  // ---- Messages from Horde

  private async send(body: unknown): Promise<{ st: "held" } | { st: "in"; d: string }> {
    const { s, n, x } = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    if (typeof s !== "string" || typeof n !== "string" || typeof x !== "string" || !/^[A-Za-z0-9_-]{16,40}$/.test(n)) {
      throw new Refusal("bad", "s, n or x makes no sense");
    }
    if (s !== this.sessionId) throw new Refusal("session", "this is another session");
    const known = () => {
      this.sync();
      const d = this.recorded.get(n);
      return d !== undefined ? { st: "in" as const, d } : this.held.has(n) ? { st: "held" as const } : undefined;
    };
    const before = known();
    if (before) return before;
    if (!x.trim() || x.includes("\0")) throw new Refusal("bad", "x is blank or has a NUL");
    if (Buffer.byteLength(x) > TEXT_MAX_BYTES) throw new Refusal("big", `at most ${TEXT_MAX_BYTES} bytes`);
    const text = x.toWellFormed();
    const added = await this.inbox.add(n, text);
    if (this.dead) throw new Error("the session has ended"); // It's on disk, and the next feed hands it in.
    const since = known();
    if (since) return since;
    if (added) this.hold({ n, x: text });
    else await this.load(); // Another Pi with this session has it, unless that one is gone.
    this.changed();
    this.later(0, () => this.handIn());
    return { st: "held" };
  }

  private hold({ n, x }: { n: string; x: string }): void {
    if (!this.held.has(n) && !this.recorded.has(n)) this.held.set(n, { n, x, tries: 0, run: 0, steered: false });
  }

  /** Takes over the messages an earlier feed of this session was still holding. */
  private async load(): Promise<void> {
    if (this.dead) return;
    try {
      this.sync();
      const lines = await this.inbox.take((n) => this.recorded.has(n));
      if (this.dead) return;
      for (const line of lines) this.hold(line);
      this.loaded = true;
      if (!lines.length) return;
      this.changed();
      this.later(0, () => this.handIn());
    } catch (error) { this.report(error); }
  }

  /** Gives Pi the next message, when it's idle. The ones after it go in at the end of a turn. */
  private handIn(): void {
    if (!this.loaded || !this.held.size) return;
    this.sync();
    const next = this.held.values().next().value;
    if (!next || !this.host.isIdle()) return;
    for (const held of this.held.values()) {
      if (held.given === undefined) continue;
      // Pi has it and hasn't begun. It never will if there's no model or key, so it gets it again, ever less often.
      if (this.now() - held.given < Math.min(LOST_MAX_MS, LOST_MS * 2 ** (held.tries - 1))) return;
      held.given = undefined;
    }
    this.give(next);
  }

  private give(held: Held): void {
    held.given = this.now();
    held.tries++;
    held.run = this.runs;
    held.steered = !this.host.isIdle();
    this.host.send(held.x);
  }

  /** As Enter in the terminal: a message goes in at the end of a turn. Sooner, a Stop would put it in Pi's prompt. */
  async turnEnded(outcome: string): Promise<void> {
    this.changed();
    if (!this.loaded || outcome !== "completed") return;
    this.sync();
    let waiting = [...this.held.values()].filter(({ given }) => given === undefined);
    if (this.host.oneAtATime()) waiting = this.host.hasPendingMessages() ? [] : waiting.slice(0, 1);
    for (const held of waiting) {
      const others = this.host.hasPendingMessages();
      this.give(held);
      // Pi queues it a moment later, and looks at the queue as soon as this returns.
      for (let turn = 0; turn < 50 && !this.dead; turn++) {
        await new Promise((resolve) => setImmediate(resolve));
        if (this.dead || (others ? turn >= 5 : this.host.hasPendingMessages())) break;
      }
    }
  }

  runSettled(): void {
    this.sync();
    // A reply that never got to the record isn't being written any more.
    if (!this.finishing) this.live.finish();
    for (const held of this.held.values()) {
      // A Stop emptied Pi's queue. After a few times something else is wrong, and it waits as above.
      if (held.given !== undefined && (held.steered || this.runs > held.run) && held.tries < 3) held.given = undefined;
    }
    this.changed();
    this.later(0, () => this.handIn());
  }

  /** Its ID goes on the message in Pi's record: that's how a message is known to be in after Pi was killed. */
  private tagged(message: Message): object | undefined {
    this.sync(); // The one before it may say the same, and is in the record by now.
    const text = textOf(message.content as never, "");
    const given = [...this.held.values()].filter((held) => held.given !== undefined);
    // Another extension may have put something before or after it.
    const held = given.find(({ x }) => x === text) ?? given.find(({ x }) => x.length >= 20 && text.includes(x));
    return held && { ...message, hordeId: held.n };
  }

  private async stopWork(body: unknown): Promise<{ st: "stopped" | "late" }> {
    const w = (body as { w?: unknown } | null)?.w;
    if (typeof w !== "number") throw new Refusal("bad", "w is no number");
    this.look();
    if (this.since === undefined || w !== this.since) return { st: "late" };
    this.host.abort();
    this.changed();
    return { st: "stopped" };
  }
}
