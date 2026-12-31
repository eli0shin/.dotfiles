import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, test, type TestContext } from "node:test";
import { CustomEditor, getSelectListTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Input, KeybindingsManager, stripTerminalSequences, TuiAltScreen, TUI_KEYBINDINGS, type Component, type Terminal } from "@earendil-works/pi-tui";
import promptText from "../prompt-text.ts";

initTheme("dark", false);
const previousTerminal = process.env.HC_TERMINAL_ID;
process.env.HC_TERMINAL_ID = "test";
after(() => {
  // Listening to stdin keeps the process alive.
  process.stdin.pause();
  if (previousTerminal === undefined) delete process.env.HC_TERMINAL_ID;
  else process.env.HC_TERMINAL_ID = previousTerminal;
});

type Message = { pid: number; focus: number; ack: number; raw?: number; before?: string; after?: string; above?: string; below?: string };

function messages(output: string): Message[] {
  return [...output.matchAll(/\x1b\]7173;([^\x1b]*)\x1b\\/g)].map(([, body]) => {
    const fields = Object.fromEntries(body!.split(":").map((field) => [field.slice(0, field.indexOf("=")), field.slice(field.indexOf("=") + 1)]));
    const text = (value: string) => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(value, "base64"));
    return {
      pid: Number(fields.pid), focus: Number(fields.focus), ack: Number(fields.ack),
      ...("raw" in fields ? { raw: Number(fields.raw), before: text(fields.before!), after: text(fields.after!) } : {}),
      ...("above" in fields ? { above: text(fields.above!) } : {}),
      ...("below" in fields ? { below: text(fields.below!) } : {}),
    };
  });
}

/** Pi's fullscreen renderer and prompt box over a recorded terminal, with the extension's session events. */
function session(t: TestContext) {
  let output = "";
  let input: (data: string) => void = () => {};
  const terminal = {
    columns: 80, rows: 24, kittyProtocolActive: false,
    // Raw mode as Pi's own terminal sets it.
    start(onInput: (data: string) => void) { input = onInput; process.stdin.isRaw = true; },
    stop() { output += "<handed over>"; process.stdin.isRaw = false; },
    async drainInput() {}, write(data: string) { output += data; },
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {},
    setTitle() {}, setProgress() {},
  } as unknown as Terminal;
  const originalStop = terminal.stop;
  const tui = new TuiAltScreen(terminal);
  const editor = new CustomEditor(tui, { borderColor: (text) => text, selectList: getSelectListTheme() },
    new KeybindingsManager(TUI_KEYBINDINGS) as never);
  const below = new Container();
  tui.addChild(editor);
  tui.addChild(below);
  tui.setFocus(editor);
  tui.start();

  const load = () => {
    const handlers = new Map<string, Function>();
    promptText({ on: (name: string, handler: Function) => handlers.set(name, handler) } as never);
    return (name: string, mode = "tui") => handlers.get(name)?.({}, { mode, ui: {
      setWidget: (_key: string, factory: (current: TuiAltScreen) => Component) => { below.clear(); below.addChild(factory(tui)); },
      onTerminalInput: (listener: never) => tui.addInputListener(listener),
    } });
  };
  const emit = load();
  t.after(() => { emit("session_shutdown"); tui.stop(); });

  /** What was sent since the last call, after Pi drew. */
  const sent = () => {
    tui.renderNow();
    const found = messages(output);
    output = "";
    return found;
  };
  const screen = () => tui.getScreenLines().map(stripTerminalSequences);
  return {
    tui, editor, terminal, originalStop, emit, load, sent, screen,
    type: (text: string) => { for (const key of text) input(key); },
    input: (data: string) => input(data),
    output: () => output,
  };
}

// What herdr-core names as the foreground pid, which isn't this process when a test runner started it.
const pid = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }));
const prompt = (before: string, afterCursor = "", raw = 0) => ({ pid, focus: 1, raw, before, after: afterCursor });
const withoutAck = (found: Message[]) => found.map(({ ack: _ack, ...rest }) => rest);

test("the text around the cursor is sent when it changes, and only then", (t) => {
  const pi = session(t);
  pi.emit("session_start");
  assert.deepEqual(withoutAck(pi.sent()), [prompt("")]);
  assert.deepEqual(pi.sent(), []);
  pi.type("héllo 👋");
  assert.deepEqual(withoutAck(pi.sent()), [prompt("héllo 👋")]);
  pi.input("\x1b[D");
  assert.deepEqual(withoutAck(pi.sent()), [prompt("héllo ", "👋")]);
  pi.editor.setText("first line\nsecond");
  assert.deepEqual(withoutAck(pi.sent()), [{ ...prompt("second"), above: "first line\n" }]);
});

const LEFT = "\x1b[D";
const LINE_START = "\x01";

test("the lines around the cursor's are sent with the line breaks between, as Left passes them", (t) => {
  const pi = session(t);
  pi.emit("session_start");
  pi.editor.setText("one\n\nthree 👋\nfour");
  assert.deepEqual(withoutAck(pi.sent()), [{ ...prompt("four"), above: "one\n\nthree 👋\n" }]);
  const text = pi.editor.getText();
  let left = [...text].length;
  while (left > 0) {
    pi.input(LEFT);
    left -= 1;
    const { above = "", before, after, below = "" } = pi.sent().at(-1)!;
    assert.equal(above + before, [...text].slice(0, left).join(""));
    assert.equal(after + below, [...text].slice(left).join(""));
  }
});

test("at most 512 characters of the other lines are sent each way, never half of one", (t) => {
  const pi = session(t);
  pi.emit("session_start");
  const long = "👋".repeat(400);
  pi.editor.setText(`${long}\nhere\n${long}`);
  assert.equal(pi.sent().at(-1)!.above, undefined, "the cursor's line was cut short on that side");
  pi.input(LINE_START);
  const last = pi.sent().at(-1)!;
  assert.equal(last.above, `${"👋".repeat(253)}\nhere\n`);
  assert.equal(last.below, undefined);
  pi.input(LEFT);
  const middle = pi.sent().at(-1)!;
  assert.deepEqual([middle.above, middle.before, middle.after, middle.below], [`${"👋".repeat(255)}\n`, "here", "", `\n${"👋".repeat(255)}`]);
});

test("a side of the cursor's line that was cut short has no lines past it", (t) => {
  const pi = session(t);
  pi.emit("session_start");
  pi.editor.setText(`up\n${"x".repeat(257)}`);
  assert.equal(state(pi).above, undefined);
  pi.input(LEFT);
  assert.equal(state(pi).above, "up\n");
  pi.editor.setText(`${"x".repeat(257)}\ndown`);
  pi.input(LINE_START);
  pi.input(LEFT);
  assert.equal(state(pi).below, "\ndown");
  pi.input(LINE_START);
  assert.equal(state(pi).below, undefined);
});

test("the longest message fits what Horde reads", (t) => {
  const pi = session(t);
  pi.emit("session_start");
  pi.editor.setText([1000, 256, 256, 1000].map((length) => "界".repeat(length)).join("\n"));
  pi.input(LINE_START);
  pi.input(LEFT);
  pi.input(LINE_START);
  pi.sent();
  pi.input("\x1b]7173;?4294967295\x1b\\");
  const [message] = /\x1b\]7173;[^\x1b]*\x1b\\/.exec(pi.output())!;
  assert.ok(message.length > 4000 && message.length < 8192, `${message.length} bytes`);
});

test("at most 256 characters are sent each side, never half of one", (t) => {
  const pi = session(t);
  pi.emit("session_start");
  pi.editor.setText(`${"👋".repeat(200)}x`);
  assert.equal(pi.sent().at(-1)!.before, `${"👋".repeat(127)}x`);
  pi.editor.setText(`x${"👋".repeat(200)}`);
  pi.input("\x01");
  assert.equal(pi.sent().at(-1)!.after, `x${"👋".repeat(127)}`);
});

test("a command, a file and a shell line are marked raw, and prose isn't", (t) => {
  const pi = session(t);
  pi.emit("session_start");
  const cases: [string, number][] = [
    ["/", 1], ["/mod", 1], ["/skill:tdd", 1], ["/skill:tdd fix teh", 0], ["see /tmp", 0], ["first\n/mod", 0],
    ["@", 1], ["look at @src/ma", 1], ["look (@src", 1], ['@"my fil', 1], ["@src/main.ts and", 0], ["me@example", 0],
    ["!git statsu", 1], ["!!teh ", 1], ["\n  !teh ", 1], ["!echo a\nmore", 1], ["wait! no", 0], ["wait\n!no", 0], ["teh", 0],
  ];
  for (const [text, expected] of cases) {
    pi.editor.setText(text);
    assert.equal(state(pi).raw, expected, JSON.stringify(text));
  }
});

/** Pi's state now, whether or not it changed. */
function state(pi: ReturnType<typeof session>): Message {
  pi.input("\x1b]7173;?1\x1b\\");
  return pi.sent().at(-1)!;
}

test("a picked file stays raw after Pi drops its @", (t) => {
  const pi = session(t);
  pi.emit("session_start");
  pi.editor.setText("see src/main.ts ");
  Object.assign(pi.editor, { removedTrigger: { trigger: "@", line: 0, col: 4, before: "see ", inserted: "src/main.ts" } });
  assert.equal(state(pi).raw, 0, "past the space after it");
  pi.input("\x7f");
  assert.equal(state(pi).raw, 1);
});

test("an open completion list is raw", async (t) => {
  const pi = session(t);
  pi.editor.setAutocompleteProvider({
    triggerCharacters: ["#"],
    getSuggestions: async () => ({ prefix: "#1", items: [{ value: "#12", label: "#12" }] }),
    applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
  });
  pi.emit("session_start");
  pi.type("#1");
  for (let i = 0; i < 100 && !pi.editor.isShowingAutocomplete(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(state(pi).raw, 1);
});

test("menus and dialogs have no focus and no text, and closing one brings both back", (t) => {
  const pi = session(t);
  pi.emit("session_start");
  pi.type("draft");
  pi.sent();
  pi.tui.setFocus(new Input());
  assert.deepEqual(withoutAck(pi.sent()), [{ pid, focus: 0 }]);
  pi.tui.setFocus(pi.editor);
  assert.deepEqual(withoutAck(pi.sent()), [prompt("draft")]);
  const overlay = pi.tui.showOverlay(new Input());
  assert.deepEqual(withoutAck(pi.sent()), [{ pid, focus: 0 }]);
  overlay.hide();
  assert.deepEqual(withoutAck(pi.sent()), [prompt("draft")]);
});

test("a question is answered at once with its number, after the letters typed before it, and never typed", (t) => {
  const pi = session(t);
  pi.emit("session_start");
  pi.sent();
  pi.type("teh");
  for (const [number, end] of [[7, "\x1b\\"], [8, "\x07"]] as const) {
    pi.input(`\x1b]7173;?${number}${end}`);
    assert.deepEqual(messages(pi.output()).at(-1), { ...prompt("teh"), ack: number });
    pi.sent();
  }
  assert.equal(pi.editor.getText(), "teh");
});

test("the last answered number survives a reload", (t) => {
  const pi = session(t);
  pi.emit("session_start");
  pi.input("\x1b]7173;?41\x1b\\");
  pi.sent();
  pi.emit("session_shutdown");
  assert.deepEqual(pi.sent(), [{ pid, focus: 0, ack: 41 }]);
  const reloaded = pi.load();
  reloaded("session_start");
  t.after(() => reloaded("session_shutdown"));
  assert.deepEqual(pi.sent(), [{ ...prompt(""), ack: 41 }]);
});

test("the state is sent again when the terminal gets focus, with the letters that came along", async (t) => {
  const pi = session(t);
  pi.emit("session_start");
  pi.type("draft");
  pi.sent();
  process.stdin.emit("data", "\x1b[Is");
  pi.type("s");
  await Promise.resolve();
  assert.deepEqual(withoutAck(messages(pi.output())), [prompt("drafts")]);
  pi.sent();
  process.stdin.emit("data", "\x1b[O");
  await Promise.resolve();
  assert.deepEqual(pi.sent(), []);
});

test("focus ends before Pi hands its terminal over, and comes back with it", (t) => {
  const pi = session(t);
  pi.emit("session_start");
  pi.type("draft");
  pi.sent();
  pi.tui.stop();
  assert.match(pi.output(), /focus=0:ack=\d+\x1b\\<handed over>/);
  assert.deepEqual(withoutAck(messages(pi.output())), [{ pid, focus: 0 }], "nor by the last frame Pi leaves in the shell");
  pi.sent();
  pi.editor.setText("edited elsewhere");
  assert.deepEqual(pi.sent(), [], "nothing is sent into another program's screen");
  pi.tui.start();
  assert.deepEqual(withoutAck(pi.sent()), [prompt("edited elsewhere")]);
});

test("shutdown leaves Pi as it was", (t) => {
  const listeners = process.stdin.listenerCount("data");
  const pi = session(t);
  for (let reload = 0; reload < 3; reload++) {
    pi.emit("session_start");
    pi.sent();
    pi.emit("session_shutdown");
    assert.deepEqual(withoutAck(pi.sent()), [{ pid, focus: 0 }]);
  }
  assert.equal(pi.terminal.stop, pi.originalStop);
  assert.equal(process.stdin.listenerCount("data"), listeners);
  pi.type("x");
  assert.deepEqual(pi.sent(), []);
});

test("the screen is the same with it as without it", (t) => {
  const plain = session(t);
  const pi = session(t);
  pi.emit("session_start");
  for (const each of [plain, pi]) { each.type("some text"); each.sent(); }
  assert.deepEqual(pi.screen(), plain.screen());
});

test("outside a herdr-core terminal and outside the TUI nothing is sent", (t) => {
  const pi = session(t);
  for (const mode of ["rpc", "json", "print"]) pi.emit("session_start", mode);
  pi.type("a");
  assert.deepEqual(pi.sent(), []);
  delete process.env.HC_TERMINAL_ID;
  t.after(() => { process.env.HC_TERMINAL_ID = "test"; });
  pi.load()("session_start");
  pi.type("b");
  assert.deepEqual(pi.sent(), []);
});
