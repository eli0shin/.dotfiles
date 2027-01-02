import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// The messages Horde sent to one session that aren't in its record yet, on disk, so none is lost when Pi is killed and
// none goes in twice. The lines outlive a version of the protocol: fields may be added, never changed.

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 15_000;

/** `f`: the socket of the feed that took it. */
export type Line = { n: string; x: string; f: string };

/** Whether a feed still answers on its socket. Any doubt counts as yes: two feeds must never hand in one message. */
export function answers(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const connection = connect(socket);
    const done = (alive: boolean) => { connection.destroy(); resolve(alive); };
    connection.setTimeout(2000, () => done(true));
    connection.once("connect", () => done(true));
    connection.once("error", (error: NodeJS.ErrnoException) => done(error.code !== "ENOENT" && error.code !== "ECONNREFUSED"));
  });
}

function flush(path: string, text: string, flags: string): void {
  const file = openSync(path, flags, 0o600);
  try {
    writeFileSync(file, text);
    fsyncSync(file);
  } finally { closeSync(file); }
}

export class Inbox {
  private path: string;
  private socket: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(path: string, socket: string) { this.path = path; this.socket = socket; }

  private read(): Line[] {
    let text: string;
    try { text = readFileSync(this.path, "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    // A line that was cut off was never acknowledged, so Horde sends it again.
    return text.split("\n").flatMap((line) => {
      try {
        const read = JSON.parse(line) as Line;
        return typeof read?.n === "string" && typeof read.x === "string" ? [read] : [];
      } catch { return []; }
    });
  }

  private write(lines: Line[]): void {
    if (!lines.length) { rmSync(this.path, { force: true }); return; }
    const next = `${this.path}.next`;
    flush(next, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), "w");
    renameSync(next, this.path);
  }

  /** One at a time, also against another Pi that has the same session open. */
  private locked<T>(work: () => Promise<T>): Promise<T> {
    const run = async () => {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      const lock = `${this.path}.lock`;
      for (const since = Date.now(); ;) {
        try { closeSync(openSync(lock, "wx", 0o600)); break; } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          // A Pi killed in the middle leaves its lock.
          const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
          if (age > LOCK_STALE_MS) rmSync(lock, { force: true });
          else if (Date.now() - since > LOCK_WAIT_MS) throw new Error("the messages' file is locked");
          else await sleep(20);
        }
      }
      try { return await work(); } finally { rmSync(lock, { force: true }); }
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Takes every line whose feed is gone, drops those `done` names, and returns the ones that are this feed's. */
  take(done: (n: string) => boolean): Promise<Line[]> {
    return this.locked(async () => {
      const before = this.read();
      if (!before.length) return [];
      const owners = new Map<string, boolean>();
      for (const { f } of before) {
        if (f !== this.socket && !owners.has(f)) owners.set(f, typeof f === "string" && await answers(f));
      }
      const lines = before.filter(({ n }) => !done(n)).map((line) => owners.get(line.f) ? line : { ...line, f: this.socket });
      if (JSON.stringify(lines) !== JSON.stringify(before)) this.write(lines);
      return lines.filter(({ f }) => f === this.socket);
    });
  }

  /** Writes a message down. Once this resolves it's on disk. False when it was there already. */
  add(n: string, x: string): Promise<boolean> {
    return this.locked(async () => {
      const lines = this.read();
      if (lines.some((line) => line.n === n)) return false;
      this.write([...lines, { n, x, f: this.socket }]);
      return true;
    });
  }

  remove(gone: ReadonlySet<string>): Promise<void> {
    return this.locked(async () => {
      const lines = this.read();
      const left = lines.filter(({ n }) => !gone.has(n));
      if (left.length < lines.length) this.write(left);
    });
  }
}
