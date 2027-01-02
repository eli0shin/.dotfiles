// What Horde does with the chat protocol, in small: it keeps the messages, says what it has and applies the answers.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { inflateRawSync } from "node:zlib";

export const curl = (args: string[], input?: string): Promise<{ code: number; stdout: Buffer }> => new Promise((resolve) => {
  const child = execFile("curl", ["-q", "-s", "--fail-with-body", ...args], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
    resolve({ code: error ? Number(error.code) : 0, stdout });
  });
  child.stdin!.on("error", () => {});
  child.stdin!.end(input ?? "");
});
export const unpack = ({ stdout }: { stdout: Buffer }) => JSON.parse(inflateRawSync(stdout).toString("utf8"));

type Row = { d: string; k: string; x?: string; from?: number; [field: string]: unknown };
const HOLE = { d: "", k: "hole" };

export class Phone {
  rows: Row[] = [];
  h?: string;
  live?: { m: string; p: { b: number; n: number; x: string }[] };
  status: { v?: string; w?: number; q?: { n: string; x: string }[]; e?: string } = {};
  /** Every answer that had something in it. */
  answers: any[] = [];
  /** What `curl` ended with whenever there was no feed. */
  lost: number[] = [];

  private call(socket: string, path: string, post?: object) {
    return curl(["--unix-socket", socket, ...(post ? ["--data-binary", "@-"] : []), `http://pi/v1/${path}`], post && JSON.stringify(post));
  }

  async post(socket: string, path: "send" | "stop", body: object) { return unpack(await this.call(socket, path, body)); }

  /** One request for what's missing. False when no feed is there. */
  async ask(socket: string, wait = 20, n = 30): Promise<boolean> {
    const query = new URLSearchParams({ wait: String(wait), n: String(n) });
    if (this.h) query.set("h", this.h);
    const last = this.live?.p.at(-1);
    if (this.h && last) query.set("l", `${this.live!.m}.${last.b}.${last.n}`);
    if (this.status.v) query.set("t", this.status.v);
    const answer = await this.call(socket, `new?${query}`);
    if ([7, 52, 56].includes(answer.code)) { this.lost.push(answer.code); return false; }
    assert.equal(answer.code, 0, answer.code === 22 ? JSON.stringify(unpack(answer)) : undefined);
    const news = unpack(answer);
    if (Object.keys(news).length) this.answers.push(news);
    this.apply(news);
    return true;
  }

  /** Fills every hole, as Horde does in the background. */
  async fill(socket: string): Promise<void> {
    for (let at; (at = this.rows.findIndex(({ k }) => k === "hole")) >= 0;) {
      const query = new URLSearchParams({ before: this.rows[at + 1].d, ...(at ? { after: this.rows[at - 1].d } : {}) });
      const { i, more } = unpack(await this.call(socket, `old?${query}`));
      this.rows.splice(at, 1, ...(more ? [HOLE] : []), ...i);
    }
  }

  private apply({ i, a, h, more, l, t }: any): void {
    if (i) {
      const keep = a === null ? 0 : this.rows.findIndex(({ d }) => d === a) + 1;
      assert.ok(a === null || keep, `the phone has no ${a}`);
      this.rows = [...this.rows.slice(0, keep), ...(more ? [HOLE] : []), ...i.map((item: Row) => this.whole(item))];
      this.h = h;
    }
    if (l === null) this.live = undefined;
    else if (l) {
      if (this.live?.m !== l.m) this.live = { m: l.m, p: [] };
      for (const { b, o, n, x } of l.p) {
        const text = this.live!.p.find((each) => each.b === b);
        assert.equal(text?.n ?? 0, o, "live text goes on where it ended");
        if (text) { text.x += x; text.n = n; } else this.live!.p.push({ b, n, x });
        assert.equal(this.live!.p.find((each) => each.b === b)!.x.length, n);
      }
    }
    if (t) this.status = t;
  }

  private whole({ from, ...item }: Row): Row {
    if (from === undefined) return item;
    const text = this.live!.p.find(({ b }) => b === Number(item.d.split(".").at(-1)))!;
    assert.equal(text.n, from, "the live text is as long as the feed thinks");
    return { ...item, x: text.x + item.x };
  }
}
