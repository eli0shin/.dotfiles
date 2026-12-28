import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as piTui from "@earendil-works/pi-tui";

// Fullscreen Pi copies the painted rows of a selection, so every row Pi wrapped becomes a hard newline and the left
// padding of messages, tool boxes, and code blocks lands in the clipboard. This extension tags rows while they render,
// using invisible APC sequences like Pi's own cursor marker, and reads the tags back when a selection is copied:
// - `softWrapMarker(n)` starts a row that continues the previous one, where the wrap dropped `n` spaces;
// - `PAD_MARKER` follows a component's left padding (and a code block's indent).
// The tags are removed before anything reaches the terminal.

type PiTui = Pick<
  typeof piTui,
  "Box" | "Markdown" | "Text" | "TuiAltScreen" | "sliceByColumn" | "stripTerminalSequences" | "wrapTextWithAnsi"
>;

export const PAD_MARKER = "\x1b_pi:pad\x07";
export const softWrapMarker = (droppedSpaces: number) => `\x1b_pi:sw${droppedSpaces}\x07`;
const MARKER_PREFIX = "\x1b_pi:";
const MARKERS = /\x1b_pi:(?:sw\d+|pad)\x07/g;
const SOFT_WRAP = /\x1b_pi:sw(\d+)\x07/g;
const ANSI_AT = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]_][^\x07\x1b]*(?:\x07|\x1b\\))/y;
const IMAGE_PREFIXES = ["\x1b_G", "\x1b]1337;File="];
const INSTALLED = Symbol.for("dotfiles.pi.logical-line-copy");

type Installed = { restore: () => void };
type Global = typeof globalThis & { [INSTALLED]?: Installed };
type Patchable = Record<string, unknown>;

function isImageLine(line: string): boolean {
  return IMAGE_PREFIXES.some((prefix) => line.includes(prefix));
}

export function stripCopyMarkers(line: string): string {
  return line.includes(MARKER_PREFIX) ? line.replace(MARKERS, "") : line;
}

/**
 * Wrap `text` exactly as `wrapTextWithAnsi` does and report, per row, how many spaces the wrap dropped before it,
 * or `undefined` when the row starts a source line. Returns undefined when no row is a soft wrap.
 */
export function softWrapRows(tui: PiTui, text: string, width: number) {
  const rows = tui.wrapTextWithAnsi(text, width);
  const sources = text.split(/\r\n|\r|\n/);
  if (rows.length === sources.length) return undefined;
  const joins: (number | undefined)[] = [];
  for (const source of sources) {
    const start = joins.length;
    const count = tui.wrapTextWithAnsi(source, width).length;
    if (start + count > rows.length) return undefined;
    const plain = tui.stripTerminalSequences(source);
    let cursor = 0;
    for (let index = 0; index < count; index++) {
      const row = tui.stripTerminalSequences(rows[start + index]!);
      let gap = 0;
      if (index > 0) while (plain[cursor + gap] === " ") gap++;
      // An unexpected row means the wrap differs from what this code assumes; leave the hard newlines.
      if (!plain.startsWith(row, cursor + gap)) return undefined;
      joins.push(index > 0 ? gap : undefined);
      cursor += gap + row.length;
    }
  }
  return joins.length === rows.length ? { rows, joins } : undefined;
}

/** Insert `marker` after the first `column` cells of `line` when those cells are only spaces (and escape codes). */
export function insertAfterMargin(line: string, column: number, marker: string): string {
  let index = 0;
  let seen = 0;
  while (seen < column && index < line.length) {
    ANSI_AT.lastIndex = index;
    const ansi = ANSI_AT.exec(line);
    if (ansi) index += ansi[0].length;
    else if (line[index] === " ") {
      seen++;
      index++;
    } else return line;
  }
  return seen === column ? line.slice(0, index) + marker + line.slice(index) : line;
}

/** Turn the copied slice of one row into text, and say whether it joins the previous row with `n` spaces. */
export function readCopiedRow(tui: PiTui, slice: string): { join: number | undefined; text: string } {
  let join: number | undefined;
  let rest = slice;
  let softWrap: RegExpExecArray | undefined;
  for (const match of slice.matchAll(SOFT_WRAP)) softWrap = match;
  if (softWrap) {
    join = Number(softWrap[1]);
    rest = slice.slice(softWrap.index + softWrap[0].length);
    // A code line whose first word overflows leaves its indent alone on the row above, so the spaces this wrap
    // dropped are that indent.
    if (rest.startsWith(PAD_MARKER)) {
      join = 0;
      rest = rest.slice(PAD_MARKER.length);
    }
  } else {
    const pad = slice.lastIndexOf(PAD_MARKER);
    if (pad >= 0 && tui.stripTerminalSequences(slice.slice(0, pad)).trim() === "") {
      rest = slice.slice(pad + PAD_MARKER.length);
    }
  }
  return { join, text: tui.stripTerminalSequences(rest).trimEnd() };
}

type Lines = readonly string[];

function memoize(render: (this: object, width: number) => Lines, mark: (self: any, width: number, lines: Lines) => Lines) {
  const marked = new WeakMap<Lines, Lines>();
  return function (this: object, width: number): Lines {
    const lines = render.call(this, width);
    let result = marked.get(lines);
    if (!result) {
      result = mark(this, width, lines);
      marked.set(lines, result);
    }
    return result;
  };
}

function padRows(lines: Lines, paddingX: number): Lines {
  if (paddingX <= 0) return lines;
  return lines.map((line) => (isImageLine(line) ? line : insertAfterMargin(line, paddingX, PAD_MARKER)));
}

function findScrollViewBox(box: any, scrollView: unknown): any {
  if (!box) return undefined;
  if (box.scrollView === scrollView) return box;
  for (const child of box.children ?? []) {
    const match = findScrollViewBox(child, scrollView);
    if (match) return match;
  }
  return undefined;
}

export function installLogicalLineCopy(tui: PiTui): () => void {
  const global = globalThis as Global;
  global[INSTALLED]?.restore();

  const markdown = tui.Markdown.prototype as unknown as Patchable;
  const text = tui.Text.prototype as unknown as Patchable;
  const box = tui.Box.prototype as unknown as Patchable;
  const altScreen = tui.TuiAltScreen.prototype as unknown as Patchable;
  const tuiBase = Object.getPrototypeOf(altScreen) as Patchable;
  const required: [Patchable, string][] = [
    [markdown, "renderToken"],
    [markdown, "render"],
    [text, "render"],
    [box, "render"],
    [altScreen, "getActiveSelectionText"],
    [altScreen, "getSelectionBounds"],
    [altScreen, "getSelectionColumns"],
    [tuiBase, "applyLineResets"],
  ];
  // A Pi upgrade that renames these keeps its native copy rather than half of this one.
  if (required.some(([target, name]) => typeof target[name] !== "function")) return () => {};

  const originals = required.map(([target, name]) => [target, name, target[name]] as const);
  const restore = () => {
    for (const [target, name, value] of originals) target[name] = value;
    if (global[INSTALLED] === installed) delete global[INSTALLED];
  };
  const installed: Installed = { restore };
  global[INSTALLED] = installed;

  const renderToken = markdown.renderToken as (this: any, token: any, width: number, ...rest: unknown[]) => string[];
  // Every caller wraps renderToken's lines at the same width it passed, so returning rows that already fit leaves the
  // output unchanged while the continuation rows carry their tag.
  markdown.renderToken = function (this: any, token: any, width: number, ...rest: unknown[]): string[] {
    let lines = renderToken.call(this, token, width, ...rest);
    if (token?.type === "code" && lines.length > 2) {
      const indent = this.theme?.codeBlockIndent ?? "  ";
      let last = lines.length - 1;
      while (last > 0 && lines[last] === "") last--;
      lines = lines.map((line, index) =>
        index > 0 && index < last ? insertAfterMargin(line, indent.length, PAD_MARKER) : line,
      );
    }
    return lines.flatMap((line) => {
      if (isImageLine(line)) return [line];
      const wrapped = softWrapRows(tui, line, width);
      if (!wrapped) return [line];
      return wrapped.rows.map((row, index) => {
        const join = wrapped.joins[index];
        return join === undefined ? row : softWrapMarker(join) + row;
      });
    });
  };

  markdown.render = memoize(markdown.render as any, (self, _width, lines) => padRows(lines, self.paddingX ?? 0));

  text.render = memoize(text.render as any, (self, width, lines) => {
    if (typeof self.text !== "string" || self.text.trim() === "") return lines;
    const paddingX = Math.min(self.paddingX ?? 0, Math.max(0, Math.floor((width - 1) / 2)));
    const paddingY = self.paddingY ?? 0;
    const wrapped = softWrapRows(tui, self.text.replace(/\t/g, "   "), Math.max(1, width - paddingX * 2));
    let result = lines;
    if (wrapped && lines.length === wrapped.rows.length + paddingY * 2) {
      result = lines.map((line, index) => {
        const join = wrapped.joins[index - paddingY];
        return join === undefined ? line : insertAfterMargin(line, paddingX, softWrapMarker(join));
      });
    }
    return padRows(result, paddingX);
  });

  box.render = memoize(box.render as any, (self, _width, lines) => padRows(lines, self.paddingX ?? 0));

  altScreen.getActiveSelectionText = function (this: any): string | undefined {
    const selection = this.getSelectionBounds();
    if (!selection) return undefined;
    let sourceLines: string[] = this.previousScreen;
    if (selection.start.scrollView) {
      const scrollBox = findScrollViewBox(this.currentLayout?.root, selection.start.scrollView);
      if (!scrollBox?.scrollContentLines) return undefined;
      sourceLines = scrollBox.scrollContentLines;
    }
    let copied = "";
    for (let row = selection.start.row; row <= selection.end.row; row++) {
      const line = sourceLines[row] ?? "";
      const columns = this.getSelectionColumns(line, row, selection);
      const slice = tui.sliceByColumn(line, columns.start, Math.max(0, columns.end - columns.start), true);
      const { join, text: rowText } = readCopiedRow(tui, slice);
      if (row === selection.start.row) copied = rowText;
      else if (join !== undefined) copied += " ".repeat(join) + rowText;
      else copied += `\n${rowText}`;
    }
    return copied.length === 0 ? undefined : copied;
  };

  const applyLineResets = tuiBase.applyLineResets as (this: unknown, lines: string[]) => string[];
  tuiBase.applyLineResets = function (this: unknown, lines: string[]): string[] {
    for (let index = 0; index < lines.length; index++) lines[index] = stripCopyMarkers(lines[index]!);
    return applyLineResets.call(this, lines);
  };

  return restore;
}

export default function logicalLineCopy(pi: ExtensionAPI): void {
  // Pi copies to the clipboard of the machine it runs on. Also send the copy to the terminal (OSC 52), which puts it on
  // the clipboard of the machine Eli is sitting at.
  process.env.PI_CLIPBOARD_OSC52 ??= "1";
  let restore: (() => void) | undefined;
  pi.on("session_start", async (_event, ctx) => {
    restore?.();
    restore = ctx.mode === "tui" ? installLogicalLineCopy(piTui) : undefined;
  });
  pi.on("session_shutdown", async () => {
    restore?.();
    restore = undefined;
  });
}
