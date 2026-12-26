import assert from "node:assert/strict";
import test from "node:test";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { Container, Spacer } from "@earendil-works/pi-tui";
import noBlankLineAbovePrompt from "../no-blank-line-above-prompt.ts";

const pi = InteractiveMode.prototype as any;

/** Pi's own widget code over a bare layout, with the extension's session events. */
function session(layout: (above: Container) => Container[] = (above) => [new Container(), above, new Container()]) {
  const above = new Container();
  const children = layout(above);
  const mode = {
    widgetContainerAbove: above,
    widgetContainerBelow: new Container(),
    extensionWidgetsAbove: new Map(),
    extensionWidgetsBelow: new Map(),
    ui: { children, requestRender() {} },
    renderWidgets: pi.renderWidgets,
    renderWidgetContainer: pi.renderWidgetContainer,
  };
  mode.renderWidgets();
  const setWidget = (key: string, content: unknown) => pi.setExtensionWidget.call(mode, key, content);
  const handlers = new Map<string, Function>();
  noBlankLineAbovePrompt({ on: (name: string, handler: Function) => handlers.set(name, handler) } as never);
  const emit = (name: string, uiMode = "tui") => handlers.get(name)!({}, { mode: uiMode, ui: { setWidget } });
  return { above, setWidget, emit, rows: () => above.render(40).map((row) => row.trim()) };
}

test("nothing sits above the prompt box, and a widget line has no blank line above it", async () => {
  const { rows, setWidget, emit } = session();
  assert.deepEqual(rows(), [""], "Pi's own layout starts with a blank line");
  await emit("session_start");
  assert.deepEqual(rows(), []);
  setWidget("questions", ["2 questions waiting on you"]);
  assert.deepEqual(rows(), ["2 questions waiting on you"]);
  setWidget("questions", undefined);
  assert.deepEqual(rows(), []);
});

test("a widget already showing when the session starts loses the blank line above it", async () => {
  const { rows, setWidget, emit } = session();
  setWidget("questions", ["2 questions waiting on you"]);
  await emit("session_start");
  assert.deepEqual(rows(), ["2 questions waiting on you"]);
});

test("a blank line between widgets stays", async () => {
  const { rows, setWidget, emit } = session();
  await emit("session_start");
  setWidget("first", ["one"]);
  setWidget("gap", () => new Spacer(1));
  setWidget("last", ["three"]);
  assert.deepEqual(rows(), ["one", "", "three"]);
});

test("shutdown gives Pi its blank line back, and a reload removes it again", async () => {
  const { above, rows, emit } = session();
  for (let reload = 0; reload < 3; reload++) {
    await emit("session_start");
    assert.deepEqual(rows(), []);
    await emit("session_shutdown");
    assert.deepEqual(rows(), [""]);
  }
  assert.equal(above.addChild, Container.prototype.addChild);
});

test("in a layout it doesn't recognise the blank line stays and widgets keep working", async () => {
  const nested = session((above) => {
    const dock = new Container();
    dock.addChild(above);
    return [new Container(), dock];
  });
  await nested.emit("session_start");
  assert.deepEqual(nested.rows(), [""]);
  nested.setWidget("questions", ["2 questions waiting on you"]);
  assert.deepEqual(nested.rows(), ["", "2 questions waiting on you"]);
  await nested.emit("session_shutdown");
  assert.deepEqual(nested.rows(), ["", "2 questions waiting on you"]);
});

test("outside the TUI nothing is touched", async () => {
  const { above, rows, emit } = session();
  for (const mode of ["rpc", "json", "print"]) await emit("session_start", mode);
  assert.deepEqual(rows(), [""]);
  assert.equal(above.addChild, Container.prototype.addChild);
});
