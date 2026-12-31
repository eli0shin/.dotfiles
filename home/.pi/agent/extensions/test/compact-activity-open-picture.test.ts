import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { ToolExecutionComponent, getPackageDir, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Image, Text, getCapabilities, getCellDimensions, setCapabilities, setCellDimensions, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { installActivityView } from "../compact-activity/index.ts";
import { LABEL, PictureFiles, onPictureClick } from "../compact-activity/open-picture.ts";

const photon = createRequire(join(getPackageDir(), "package.json"))("@silvia-odwyer/photon-node");
const capabilities = getCapabilities();
const cells = getCellDimensions();
initTheme("dark");
before(() => {
  setCapabilities({ ...capabilities, images: "kitty" });
  setCellDimensions({ widthPx: 10, heightPx: 20 });
});
after(() => { setCapabilities(capabilities); setCellDimensions(cells); });

const WIDTH = 42;

function png(color: [number, number, number], width: number, height: number): string {
  const pixels = new Uint8Array(width * height * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) pixels.set([...color, 255], offset);
  const raw = new photon.PhotonImage(pixels, width, height);
  try { return Buffer.from(raw.get_bytes()).toString("base64"); } finally { raw.free(); }
}

function tool(...data: string[]): ToolExecutionComponent {
  const source = new ToolExecutionComponent("read", "call", { path: "chart.png" }, { imageWidthCells: 12 }, {
    renderCall: () => new Text("read chart.png", 0, 0), renderResult: () => new Text("", 0, 0),
  }, { requestRender() {} } as TUI, "/tmp");
  source.updateResult({ content: data.map((data) => ({ type: "image", mimeType: "image/png", data })), isError: false });
  return source;
}

/** Four square pictures of 12 by 6 cells: three fit in a row. The first two are one tool's. */
function transcript(t: TestContext) {
  const data = ([[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0]] as [number, number, number][])
    .map((color) => png(color, 400, 400));
  const chat = new Container();
  chat.addChild(tool(data[0], data[1]));
  chat.addChild(tool(data[2]));
  chat.addChild(tool(data[3]));
  const { view } = installActivityView(chat, () => {}, (text) => text, () => false);
  const clicked: number[] = [];
  t.after(onPictureClick((image) => { clicked.push(view.pictures().indexOf(image)); }));
  const mouse = (x: number, y: number, more: Partial<TuiMouseEvent> = {}) => {
    const height = chat.render(WIDTH).length;
    return chat.handleMouse({ type: "click", button: "left", x, y, screenX: x, screenY: y, width: WIDTH, height,
      clickCount: 1, ...more } as TuiMouseEvent);
  };
  /** The picture a click on each cell opens, a line to a string. Lines with text open and close groups instead. */
  const map = () => chat.render(WIDTH).flatMap((line, y) => line.trim() && !line.includes("\x1b_G") ? []
    : [Array.from({ length: WIDTH }, (_, x) => {
      clicked.length = 0;
      mouse(x, y);
      return clicked.length ? String(clicked[0]) : ".";
    }).join("")]);
  return { chat, view, clicked, mouse, map, data };
}

const row = (...pictures: number[]) =>
  pictures.map((picture) => String(picture).repeat(12)).join("..").padEnd(WIDTH, ".");

test("each picture in a collapsed row opens on its own cells, and nothing around them does", (t) => {
  const { map } = transcript(t);
  const pictures = map().filter((line) => /\d/.test(line));
  assert.deepEqual(pictures, [...Array(6).fill(row(0, 1, 2)), ...Array(6).fill(row(3))]);
});

test("each picture in an open group and in the full transcript opens", (t) => {
  const { view, map } = transcript(t);
  const pictures = () => map().filter((line) => /\d/.test(line));
  const all = [0, 1, 2, 3].flatMap((picture) => Array(6).fill(row(picture)));
  view.toggleLatestGroup();
  assert.deepEqual(pictures(), all);
  for (const image of view.pictures() as (Image & Component)[]) image.handleMouse = () => undefined;
  view.enabled = false;
  assert.deepEqual(pictures(), all, "with the handlers a reload left");
});

test("only a left click opens a picture, and only where something opens it", (t) => {
  const { chat, clicked, mouse } = transcript(t);
  const y = chat.render(WIDTH).findIndex((line) => line.includes("\x1b_G"));
  for (const other of [{ type: "press" }, { type: "release" }, { button: "right" }] as Partial<TuiMouseEvent>[]) mouse(3, y, other);
  assert.deepEqual(clicked, []);
  assert.equal(mouse(3, y)?.handled, true);
  assert.deepEqual(clicked, [0]);
  onPictureClick(() => {})();
  assert.equal(mouse(3, y), undefined, "outside herdr-core a click does what it did");
});

function files(t: TestContext) {
  const labels: { terminal: string; nonce: string; list: string }[] = [];
  const pictures = new PictureFiles("t7", async (terminal, label) => {
    const [name, value] = label.split(/=(.*)/s);
    assert.equal(name, LABEL);
    const [nonce, list] = value.split(/ (.*)/s);
    labels.push({ terminal, nonce, list });
  });
  t.after(() => pictures.remove());
  const listed = () => JSON.parse(readFileSync(labels.at(-1)!.list, "utf8")) as { pictures: string[]; at: number };
  return { pictures, labels, listed };
}

const image = (data: string) => new Image(data, "image/png", { fallbackColor: (text) => text });

test("a click names every picture of the transcript, with the session's own bytes", async (t) => {
  const { pictures, labels, listed } = files(t);
  const data = [png([1, 2, 3], 900, 700), png([4, 5, 6], 30, 20), png([7, 8, 9], 50, 60)];
  const all = data.map(image);
  await pictures.open(all[1], all);
  assert.equal(labels[0].terminal, "t7");
  assert.equal(listed().at, 1);
  assert.deepEqual(listed().pictures.map((path) => readFileSync(path).toString("base64")), data);

  const written = listed().pictures.map((path) => statSync(path).mtimeMs);
  const more = [...all, image(png([10, 11, 12], 8, 8))];
  await pictures.open(more[3], more);
  assert.equal(listed().at, 3);
  assert.deepEqual(listed().pictures.slice(0, 3).map((path) => statSync(path).mtimeMs), written, "each is written once");
  assert.notEqual(labels[0].nonce, labels[1].nonce, "the same picture can be opened again");
});

test("only he can read the files, and they go when the session ends", async (t) => {
  const { pictures, labels, listed } = files(t);
  const one = image(png([1, 2, 3], 9, 7));
  await pictures.open(one, [one]);
  const folder = dirname(labels[0].list);
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  for (const path of [labels[0].list, ...listed().pictures]) assert.equal(statSync(path).mode & 0o777, 0o600);
  pictures.remove();
  assert.equal(existsSync(folder), false);
});

test("files the system cleared are written again", async (t) => {
  const { pictures, labels, listed } = files(t);
  const one = image(png([1, 2, 3], 9, 7));
  await pictures.open(one, [one]);
  rmSync(dirname(labels[0].list), { recursive: true });
  await pictures.open(one, [one]);
  assert.ok(existsSync(listed().pictures[0]));
});

test("a picture that isn't in the transcript opens alone, and a failed label says so", async (t) => {
  const { pictures, listed } = files(t);
  const [one, other] = [image(png([1, 2, 3], 9, 7)), image(png([4, 5, 6], 9, 7))];
  await pictures.open(one, [other]);
  assert.equal(listed().pictures.length, 1);
  assert.equal(listed().at, 0);
  const unlabelled = new PictureFiles("t7", () => Promise.reject(new Error("no core")));
  t.after(() => unlabelled.remove());
  await assert.rejects(unlabelled.open(one, [one]), /no core/);
});
