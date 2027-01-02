import type { Item } from "./items.ts";
import { isSpoken } from "../compact-activity/rules.ts";

// What Pi is writing now, as far as every phone may see it (the chat protocol, "Live text").

export const RHYTHM_MS = 400;
const UNBROKEN = 40; // With no space in this many units, the text goes on without one.
const REMEMBERED = 8;

/** What a phone says it has: `<m>.<b>.<n>`. */
export type Have = { m: string; b: number; n: number };
/** `text` as Pi has it so far, which can end in half a character. */
type Text = { b: number; text: string; shown: number };
export type LivePart = { b: number; o: number; n: number; x: string };

export function readHave(value: string): Have | undefined {
  const [, m, b, n] = /^([A-Za-z0-9_-]{1,80})\.(\d{1,9})\.(\d{1,9})$/.exec(value) ?? [];
  return m === undefined ? undefined : { m, b: Number(b), n: Number(n) };
}

/** How far a text that's still being written may be shown: to the end of a word. */
function wordEnd(text: string): number {
  const space = Math.max(text.lastIndexOf(" "), text.lastIndexOf("\n")) + 1;
  if (text.length - space < UNBROKEN) return space;
  return /[\uD800-\uDBFF]$/.test(text) ? text.length - 1 : text.length;
}

export class Live {
  private writing?: { m: string; texts: Text[] };
  private finished: { m: string; entry: string; texts: Text[] }[] = [];
  private lastName = "";
  private movedAt = -Infinity;

  get name(): string | undefined { return this.writing?.m; }

  start(timestamp: unknown): void {
    let m = /^\d{1,20}$/.test(String(timestamp)) ? String(timestamp) : "0";
    while (m === this.lastName || this.finished.some((each) => each.m === m)) m += "x"; // Two replies in one millisecond.
    this.lastName = m;
    this.writing = { m, texts: [] };
  }

  /** Takes in what Pi has written. True when there's more to show. `done` when nothing more comes. */
  write(content: readonly { type: string; text?: string }[], now: number, done = false): boolean {
    if (!this.writing) return false;
    const { texts } = this.writing;
    content.forEach((block, b) => {
      if (!isSpoken(block)) return;
      const known = texts.find((each) => each.b === b);
      const text = block.text!;
      if (!known) texts.push({ b, text, shown: 0 });
      // Phones have what was shown. Words that were changed since come with the finished message, whole.
      else if (text.startsWith(known.text.slice(0, known.shown))) known.text = text;
    });
    let moved = false;
    const last = content.length - 1;
    for (const each of texts) {
      if (!done && each.b === last) continue;
      if (each.shown < each.text.length) { each.shown = each.text.length; moved = true; }
    }
    return this.step(now) || moved;
  }

  /** Shows the text that's still being written up to its last word, when its turn has come. */
  step(now: number): boolean {
    const text = this.writing?.texts.at(-1);
    if (!text || now - this.movedAt < RHYTHM_MS) return false;
    const end = wordEnd(text.text);
    if (end <= text.shown) return false;
    text.shown = end;
    this.movedAt = now;
    return true;
  }

  /** How long until `step` may show more, or undefined when nothing waits for it. */
  due(now: number): number | undefined {
    const text = this.writing?.texts.at(-1);
    return text && wordEnd(text.text) > text.shown ? Math.max(0, this.movedAt + RHYTHM_MS - now) : undefined;
  }

  /** The message is in the record now, as `entry`. Without one it never got there. */
  finish(entry?: string): void {
    if (this.writing && entry !== undefined) {
      this.finished.push({ ...this.writing, entry });
      if (this.finished.length > REMEMBERED) this.finished.shift();
    }
    this.writing = undefined;
  }

  /** What a phone lacks: undefined for nothing, null when the text it has is over. */
  since(have?: Have): { m: string; p: LivePart[] } | null | undefined {
    const live = this.writing;
    const same = live && have?.m === live.m ? have : undefined;
    const p = (live?.texts ?? []).flatMap(({ b, text, shown }) => {
      const o = !same || b > same.b ? 0 : b < same.b ? shown : same.n;
      return shown > o ? [{ b, o, n: shown, x: text.slice(o, shown).toWellFormed() }] : [];
    });
    if (p.length) return { m: live!.m, p };
    return have && !same ? null : undefined;
  }

  /** An item without the part a phone has from when it was live. */
  rest(item: Item, have?: Have): Item {
    const done = item.k === "a" && have ? this.finished.find((each) => each.m === have.m) : undefined;
    if (!done || !item.d.startsWith(`${done.entry}.`)) return item;
    const b = Number(item.d.slice(done.entry.length + 1));
    const text = done.texts.find((each) => each.b === b);
    if (!text || b > have!.b) return item;
    const from = b < have!.b ? text.shown : have!.n;
    // Another extension may have changed the message when it was finished.
    if (!from || from > text.shown || !item.x!.startsWith(text.text.slice(0, from).toWellFormed())) return item;
    return { ...item, x: item.x!.slice(from), from };
  }
}
