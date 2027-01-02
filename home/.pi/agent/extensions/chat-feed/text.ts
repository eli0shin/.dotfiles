import { stripTerminalSequences } from "@earendil-works/pi-tui";

// Lengths are in UTF-16 units, JavaScript's own. Every text that leaves the feed is well formed: one lone half of a
// character would make Horde's JSON reader refuse the whole answer.

const HIGH_HALF = /[\uD800-\uDBFF]/;

/** `text` up to `max` units, never ending inside a character. */
export function head(text: string, max: number): string {
  if (text.length <= max) return text.toWellFormed();
  const at = HIGH_HALF.test(text[max - 1] ?? "") ? max - 1 : max;
  return text.slice(0, at).toWellFormed();
}

/** `{x}`, or `{x, xa}` with the whole length when it was cut. */
export function cut<K extends string>(text: string, max: number, key: K): Record<K, string> & Partial<Record<`${K}a`, number>> {
  const short = head(text, max);
  return { [key]: short, ...(short.length < text.length ? { [`${key}a`]: text.length } : {}) } as never;
}

export const plain = (text: string): string => stripTerminalSequences(text);

type Content = string | readonly { type: string; text?: string }[] | null | undefined;
export const textOf = (content: Content, between = "\n"): string => typeof content === "string" ? content
  : (content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join(between);
