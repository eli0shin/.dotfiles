import assert from "node:assert/strict";
import test from "node:test";
import * as tui from "@earendil-works/pi-tui";
import { installLogicalLineCopy, stripCopyMarkers } from "../logical-line-copy.ts";

const { Box, Markdown, Text } = tui;
// Pi declares the selection methods private; the extension replaces one of them.
const altScreen = tui.TuiAltScreen.prototype as any;

const bold = (text: string) => `\x1b[1m${text}\x1b[22m`;
const identity = (text: string) => text;
const theme = {
  heading: bold, link: identity, linkUrl: identity, code: identity, codeBlock: identity, codeBlockBorder: identity,
  quote: identity, quoteBorder: identity, hr: identity, listBullet: identity, bold, italic: identity,
  strikethrough: identity, underline: identity,
};

const prose = "The quick brown fox jumps over the lazy dog while the **cat** watches from a sunny windowsill nearby.";
const command = "pnpm --filter @scope/package run test -- --reporter=verbose --grep 'copies wrapped lines'";
const url = "https://example.com/" + "a".repeat(70) + "/end";
const markdown = [
  "# Heading that is long enough to wrap around the narrow test viewport",
  "",
  prose,
  "",
  `- first item ${prose}`,
  "  - nested item with enough words to wrap onto another row",
  "",
  `> quoted ${prose}`,
  "",
  "```sh",
  command,
  "  indented();",
  "```",
  "",
  url,
  "",
  "| a | b |",
  "| - | - |",
  "| one | two |",
].join("\n");

const width = 40;

function renderAll() {
  const md = new Markdown(markdown, 1, 0, theme);
  const text = new Text(`\n${command}\n${"x".repeat(90)}`, 1, 0);
  const box = new Box(1, 1);
  box.addChild(new Text(prose, 0, 0));
  return { md: md.render(width), text: text.render(width), box: box.render(width) };
}

function copy(lines: readonly string[], start = { row: 0, col: 0 }, end?: { row: number; col: number }): string | undefined {
  const scrollView = {};
  const selection = {
    start: { ...start, scrollView },
    end: { ...(end ?? { row: lines.length - 1, col: width - 1 }), scrollView },
  };
  const fake = {
    getSelectionBounds: () => selection,
    getSelectionColumns: altScreen.getSelectionColumns,
    previousScreen: [],
    currentLayout: { root: { children: [{ scrollView, scrollContentLines: lines, children: [] }] } },
  };
  return altScreen.getActiveSelectionText.call(fake);
}

const native = renderAll();
const restore = installLogicalLineCopy(tui);
test.after(restore);

test("rendering looks the same once the copy markers are stripped", () => {
  const patched = renderAll();
  for (const key of ["md", "text", "box"] as const) {
    assert.deepEqual(patched[key].map(stripCopyMarkers), native[key], key);
    assert.ok(patched[key].some((line) => line !== stripCopyMarkers(line)), `${key} carries markers`);
  }
});

test("copying rendered Markdown yields logical lines without padding", () => {
  const copied = copy(renderAll().md)!;
  const lines = copied.split("\n");
  assert.equal(lines[0], "Heading that is long enough to wrap around the narrow test viewport");
  assert.ok(lines.includes(prose.replace(/\*\*/g, "")), copied);
  assert.ok(lines.includes(`- first item ${prose.replace(/\*\*/g, "")}`), copied);
  assert.ok(lines.includes("    - nested item with enough words to wrap onto another row"), copied);
  assert.ok(lines.includes(`│ quoted ${prose.replace(/\*\*/g, "")}`), copied);
  assert.ok(lines.includes(command), "wrapped code joins with its original spacing and without the block indent");
  assert.ok(lines.includes("  indented();"), "code keeps its own indentation");
  assert.ok(lines.includes(url), "a word broken mid-word joins without a space");
  assert.ok(lines.includes("│ one │ two │"), "table rows stay rows");
  assert.ok(lines.every((line) => !line.startsWith(" ") || /^ {2,4}[-i]/.test(line)), "left padding is dropped");
});

test("copying wrapped Text and Box rows", () => {
  const rendered = renderAll();
  assert.equal(copy(rendered.text), `\n${command}\n${"x".repeat(90)}`);
  assert.equal(copy(rendered.box), `\n${prose}\n`);
});

test("a selection starting mid-row keeps only the selected part and still joins the next row", () => {
  const lines = new Text(prose, 1, 0).render(width);
  assert.equal(copy(lines, { row: 0, col: 5 }), prose.slice(4));
});

test("a code line starting with a word too long for one row copies without the block indent", () => {
  const lines = new Markdown(`\`\`\`\n${url} tail\n    ${url}\n\`\`\``, 1, 0, theme).render(width);
  assert.equal(copy(lines), `\`\`\`\n${url} tail\n    ${url}\n\`\`\``);
});

test("unmarked rows still copy one row per line", () => {
  assert.equal(copy(["  plain one", "  plain two"]), "  plain one\n  plain two");
});

test("terminal output never carries the markers", () => {
  const lines = renderAll().md.slice();
  const output: string[] = Object.getPrototypeOf(altScreen).applyLineResets.call({}, lines);
  assert.ok(output.every((line) => !line.includes("\x1b_pi:")));
});
