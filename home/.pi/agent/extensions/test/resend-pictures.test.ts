import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { getCapabilities, Image, setCapabilities, Text, TuiAltScreen, TuiMainScreen, type Terminal } from "@earendil-works/pi-tui";
import resendPictures from "../resend-pictures.ts";

const capabilities = getCapabilities();
setCapabilities({ ...capabilities, images: "kitty" });
const previousTerminal = process.env.HC_TERMINAL_ID;
process.env.HC_TERMINAL_ID = "test";
after(() => {
  setCapabilities(capabilities);
  // Listening to stdin keeps the process alive.
  process.stdin.pause();
  if (previousTerminal === undefined) delete process.env.HC_TERMINAL_ID;
  else process.env.HC_TERMINAL_ID = previousTerminal;
});

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const FIRST = 101;
const LAST = 102;

/** Pi's renderer over a recorded terminal: a picture, more text than fits on the screen, and another picture. */
function session(t: TestContext, { pictures = true, Tui = TuiAltScreen as typeof TuiAltScreen | typeof TuiMainScreen,
  changed = {} as Record<string, unknown> } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  let output = "";
  const terminal = {
    columns: 80, rows: 24, kittyProtocolActive: false, start() {}, stop() {}, async drainInput() {},
    write(data: string) { output += data; },
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {},
    setTitle() {}, setProgress() {},
  };
  const tui = new Tui(terminal as unknown as Terminal);
  const picture = (imageId: number) => new Image(PNG, "image/png", { fallbackColor: (text) => text },
    { maxWidthCells: 10, maxHeightCells: 3, imageId }, { widthPx: 90, heightPx: 54 });
  const last = picture(LAST);
  if (pictures) tui.addChild(picture(FIRST));
  tui.addChild(new Text(Array.from({ length: 60 }, (_, line) => `line ${line}`).join("\n")));
  if (pictures) tui.addChild(last);
  tui.start();

  // Pi gives extensions a stand-in for its renderer too.
  const seen = new Proxy(tui, {
    get: (target, name) => {
      const value = name in changed ? changed[name as string] : Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const handlers = new Map<string, Function>();
  resendPictures({ on: (name: string, handler: Function) => handlers.set(name, handler) } as never);
  const emit = (name: string, mode = "tui") => handlers.get(name)?.({}, { mode, ui: {
    setWidget: (_key: string, factory?: (current: unknown) => unknown) => { factory?.(seen); },
  } });
  t.after(() => { emit("session_shutdown"); tui.stop(); });

  const pass = async (ms: number) => {
    for (let passed = 0; passed < ms; passed += 10) {
      clock += 10;
      t.mock.timers.tick(10);
      await new Promise((resolve) => process.nextTick(resolve));
    }
  };
  return {
    tui, terminal, emit, pass,
    focus: (gained = true) => { process.stdin.emit("data", Buffer.from(gained ? "\x1b[I" : "\x1b[O")); },
    /** A new size, which `compact-activity` answers by encoding the pictures again for their new cells. */
    resize: (columns: number) => {
      terminal.columns = columns;
      process.stdout.emit("resize");
      last.invalidate();
      Object.assign(last, { options: { maxWidthCells: columns / 8, maxHeightCells: 3, imageId: LAST } });
      tui.requestRender();
    },
    /** The pictures sent since the last call, and everything that was written. */
    sent: () => {
      const found = {
        pictures: [...output.matchAll(/\x1b_Ga=T[^;]*?\bi=(\d+)/g)].map(([, id]) => Number(id)),
        output,
      };
      output = "";
      return found;
    },
  };
}

/** A session Pi has drawn at the end, after both pictures were on screen once. */
async function scrolledThrough(t: TestContext) {
  const pi = session(t);
  const tui = pi.tui as TuiAltScreen;
  await pi.pass(200);
  tui.scrollBy(-1000);
  await pi.pass(200);
  tui.scrollBy(1000);
  await pi.pass(200);
  assert.deepEqual(pi.sent().pictures, [LAST, FIRST], "Pi sends each picture once");
  pi.emit("session_start");
  return { ...pi, tui };
}

test("coming back sends the pictures on screen again, and the others when they scroll into view", async (t) => {
  const pi = await scrolledThrough(t);
  pi.focus();
  await pi.pass(140);
  assert.equal(pi.sent().output, "", "not before Horde has asked for the repaint");
  await pi.pass(1000);
  assert.deepEqual(pi.sent().pictures, [LAST]);
  pi.tui.scrollBy(-1000);
  await pi.pass(200);
  assert.deepEqual(pi.sent().pictures, [FIRST]);
  pi.tui.scrollBy(1000);
  await pi.pass(200);
  assert.deepEqual(pi.sent().pictures, [], "once is enough until the next return");
  pi.focus();
  await pi.pass(200);
  assert.deepEqual(pi.sent().pictures, [LAST]);
});

test("pictures that are all off screen send nothing", async (t) => {
  const pi = await scrolledThrough(t);
  pi.tui.scrollBy(-20);
  await pi.pass(200);
  pi.sent();
  pi.focus();
  await pi.pass(1000);
  assert.equal(pi.sent().output, "");
  pi.tui.scrollBy(1000);
  await pi.pass(200);
  assert.deepEqual(pi.sent().pictures, [LAST], "until they scroll into view");
});

test("without pictures nothing is written", async (t) => {
  const pi = session(t, { pictures: false });
  pi.emit("session_start");
  await pi.pass(200);
  pi.sent();
  pi.focus();
  await pi.pass(1000);
  assert.equal(pi.sent().output, "");
});

test("a tab left again at once sends nothing", async (t) => {
  const pi = await scrolledThrough(t);
  pi.focus();
  await pi.pass(50);
  pi.focus(false);
  await pi.pass(1000);
  assert.equal(pi.sent().output, "");
});

test("a picture that a new size already sent isn't sent twice", async (t) => {
  const pi = await scrolledThrough(t);
  for (const [columns, roundTrip] of [[64, 0], [72, 600]] as const) {
    pi.focus(false);
    pi.resize(columns);
    await pi.pass(roundTrip);
    pi.focus();
    await pi.pass(1000);
    assert.deepEqual(pi.sent().pictures, [LAST], `focus ${roundTrip} ms after the size`);
  }
});

test("a new size before leaving the tab doesn't count as sent for the return", async (t) => {
  const pi = await scrolledThrough(t);
  pi.resize(64);
  await pi.pass(100);
  pi.focus(false);
  assert.deepEqual(pi.sent().pictures, [LAST]);
  pi.focus();
  await pi.pass(1000);
  assert.deepEqual(pi.sent().pictures, [LAST]);
});

test("a Pi that keeps its pictures another way is left alone, and so is regular mode", async (t) => {
  for (const [name, value] of [["uploadedKittyImages", undefined], ["uploadedKittyImages", {}], ["getScreenLines", undefined]] as const) {
    await t.test(`${name} is ${typeof value}`, async (t) => {
      const pi = session(t, { changed: { [name]: value } });
      await pi.pass(200);
      pi.emit("session_start");
      pi.sent();
      pi.focus();
      await pi.pass(1000);
      assert.equal(pi.sent().output, "");
    });
  }
  await t.test("regular mode", async (t) => {
    const pi = session(t, { Tui: TuiMainScreen });
    pi.emit("session_start");
    await pi.pass(200);
    pi.sent();
    pi.focus();
    await pi.pass(1000);
    assert.equal(pi.sent().output, "");
  });
});

test("nothing is left behind by a reload, and nothing runs outside herdr-core or the TUI", async (t) => {
  const listeners = () => [process.stdin.listenerCount("data"), process.stdout.listenerCount("resize")];
  const before = listeners();
  const pi = await scrolledThrough(t);
  pi.emit("session_start");
  pi.focus();
  pi.emit("session_shutdown");
  assert.deepEqual(listeners(), before);
  await pi.pass(1000);
  assert.equal(pi.sent().output, "");
  for (const mode of ["rpc", "json", "print"]) pi.emit("session_start", mode);
  assert.deepEqual(listeners(), before);
  delete process.env.HC_TERMINAL_ID;
  t.after(() => { process.env.HC_TERMINAL_ID = "test"; });
  resendPictures({ on: () => assert.fail("no handler is needed") } as never);
});
