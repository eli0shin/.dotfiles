import { execFileSync, spawn } from "node:child_process";
import type { Socket } from "node:net";
import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Component, Terminal, TUI } from "@earendil-works/pi-tui";

// Tells Horde what is around the cursor in Pi's prompt box, so an iPhone or iPad keyboard can correct words and move the
// cursor there and nowhere else. Pi to Horde, whenever it changes:
//   ESC ] 7173 ; pid=<pid>:focus=1:ack=<n>:raw=<0|1>:before=<base64>:after=<base64>[:above=<base64>][:below=<base64>] ESC \
//   ESC ] 7173 ; pid=<pid>:focus=0:ack=<n> ESC \
// Horde to Pi, answered at once with ack=<n>:
//   ESC ] 7173 ; ? <n> ESC \
// before and after are the cursor's line. above is the lines before it, up to and with the line break that starts it, and
// below is what follows it, from the line break that ends it. Each touches the cursor's line, so neither is sent past a
// side of it that was cut short. Horde skips a field it doesn't know, and drops a message over 8,192 bytes.
// <pid> is what herdr-core names as the terminal's foreground pid while Pi has it: the leader of Pi's process group.

const WIDGET = "prompt-text";
const REACH = 256;
const LINES_REACH = 512;
const QUESTION = /^\x1b\]7173;\?(\d+)(?:\x1b\\|\x07)$/;
const TERMINAL_FOCUSED = "\x1b[I";
// As Pi's own completion reads it: possibly quoted, possibly behind an opening bracket or backtick.
const FILE_WORD = /(?:^|\s)[([{<`]*@(?:"[^"]*|\S*)$/;
const COMPLETED_FILE_WORD = /^(?:"[^"]*|\S*)$/;

// Reloading makes a new copy of this module in the same process, and Horde still waits for its last question's number.
const answered = globalThis as { [key: symbol]: number | undefined };
const ACK = Symbol.for("dotfiles.prompt-text.ack");

type PiTui = TUI & { getFocusedComponent(): Component | null };

/** The `@` Pi took out of the text when a file was picked, which it keeps to continue the completion. */
type RemovedTrigger = { line: number; col: number; before: string; inserted: string };

/** Whether the word before the cursor is something other than prose. */
function isRaw(editor: CustomEditor, lines: string[], line: number, col: number): boolean {
  if (editor.isShowingAutocomplete()) return true;
  const typed = lines[line]!.slice(0, col);
  if (line === 0 && /^\s*\/\S*$/.test(typed)) return true;
  if (FILE_WORD.test(typed)) return true;
  // Pi runs a prompt that starts with ! or !! as a shell command, whichever line the cursor is on.
  if (lines.find((text) => text.trim())?.trimStart().startsWith("!")) return true;
  const file = (editor as unknown as { removedTrigger?: RemovedTrigger }).removedTrigger;
  return file !== undefined && file.line === line && typed.startsWith(file.before + file.inserted) &&
    COMPLETED_FILE_WORD.test(typed.slice(file.col));
}

// A cut through a surrogate pair would leave half a character, which UTF-8 can't hold.
const encode = (text: string) => Buffer.from(text.replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, "")).toString("base64");

// Pi draws once more after leaving the terminal to another program, so its frames alone don't mean it has it.
const handedOver = () => process.stdin.isRaw === false;

/** Pi's own pid when a shell's prompt started it; with `fish -lic pi`, which `hc run` and spawn-worker use, fish's. */
function processGroup(): number {
  try {
    return Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" })) || process.pid;
  } catch {
    return process.pid;
  }
}

/**
 * Has a helper say the prompt lost focus if Pi is killed. The group's leader can then go on as a shell under the pid
 * Horde trusts. Returns how to call it off.
 */
function reportDeath(group: number): () => void {
  // Its stdin ends when Pi does. In its own session, no signal to Pi's group or terminal ends it first.
  const helper = spawn("/bin/sh", ["-c", `read -r _; printf '\\033]7173;pid=${group}:focus=0:ack=0\\033\\\\'`], {
    stdio: ["pipe", "inherit", "ignore"], detached: true,
  });
  helper.on("error", () => {});
  helper.unref();
  (helper.stdin as Socket).unref();
  return () => { helper.kill("SIGKILL"); };
}

/** The end of the lines above the cursor's, with the line break after them. */
function linesAbove(lines: string[], line: number): string {
  let text = "";
  for (let i = line - 1; i >= 0 && text.length < LINES_REACH; i--) text = `${lines[i]}\n${text}`;
  return text.slice(-LINES_REACH);
}

/** The start of the lines below the cursor's, with the line break before them. */
function linesBelow(lines: string[], line: number): string {
  let text = "";
  for (let i = line + 1; i < lines.length && text.length < LINES_REACH; i++) text += `\n${lines[i]}`;
  return text.slice(0, LINES_REACH);
}

function describe(tui: PiTui, group: number): string {
  const head = (focus: 0 | 1) => `pid=${group}:focus=${focus}:ack=${answered[ACK] ?? 0}`;
  const editor = tui.getFocusedComponent();
  if (!(editor instanceof CustomEditor)) return head(0);
  const { line, col } = editor.getCursor();
  const lines = editor.getLines();
  const text = lines[line]!;
  const above = col <= REACH ? linesAbove(lines, line) : "";
  const below = text.length - col <= REACH ? linesBelow(lines, line) : "";
  return `${head(1)}:raw=${isRaw(editor, lines, line, col) ? 1 : 0}` +
    `:before=${encode(text.slice(Math.max(0, col - REACH), col))}:after=${encode(text.slice(col, col + REACH))}` +
    (above && `:above=${encode(above)}`) + (below && `:below=${encode(below)}`);
}

/** Calls `handingOver` before Pi gives its terminal to the external editor, or to the shell on Ctrl+Z or exit. */
function beforeHandover(terminal: Terminal, handingOver: () => void): () => void {
  const original = terminal.stop;
  const stop: Terminal["stop"] = () => {
    handingOver();
    original.call(terminal);
  };
  terminal.stop = stop;
  return () => { if (terminal.stop === stop) terminal.stop = original; };
}

export default function promptText(pi: ExtensionAPI): void {
  if (!process.env.HC_TERMINAL_ID) return;
  let cleanup: (() => void) | undefined;

  pi.on("session_start", (_event, ctx) => {
    cleanup?.();
    cleanup = undefined;
    if (ctx.mode !== "tui") return;

    const group = processGroup();
    let tui: PiTui | undefined;
    let last = "";
    const send = (body: string) => {
      last = body;
      tui!.terminal.write(`\x1b]7173;${body}\x1b\\`);
    };
    const report = (again = false) => {
      if (!tui || handedOver()) return;
      const body = describe(tui, group);
      if (again || body !== last) send(body);
    };
    const reportNoFocus = () => {
      if (tui && !handedOver()) send(`pid=${group}:focus=0:ack=${answered[ACK] ?? 0}`);
    };

    // Pi draws after every change to the text, the cursor or the focus, so a widget with no lines sees them all.
    ctx.ui.setWidget(WIDGET, (current) => {
      tui = current as PiTui;
      return { render: () => { report(); return []; }, invalidate() {} };
    }, { placement: "belowEditor" });
    if (!tui) return;

    const callOffDeathReport = group === process.pid ? undefined : reportDeath(group);
    const stopWatchingHandover = beforeHandover((tui as PiTui).terminal, reportNoFocus);
    const stopListening = ctx.ui.onTerminalInput((data) => {
      const question = QUESTION.exec(data);
      if (!question) return undefined;
      answered[ACK] = Number(question[1]);
      report(true);
      return { consume: true };
    });
    // Horde reports focus when it attaches again. Fullscreen Pi keeps that event from extensions, so read it from
    // stdin, after Pi has handled the keys that came with it.
    const onInput = (data: Buffer | string) => {
      if (data.includes(TERMINAL_FOCUSED)) queueMicrotask(() => report(true));
    };
    process.stdin.on("data", onInput);

    cleanup = () => {
      process.stdin.off("data", onInput);
      stopListening();
      stopWatchingHandover();
      reportNoFocus();
      callOffDeathReport?.();
      tui = undefined;
    };
  });

  pi.on("session_shutdown", () => {
    cleanup?.();
    cleanup = undefined;
  });
}
