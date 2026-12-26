import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import statusBar, { barLines, type Bar } from "../status-bar.ts";

const plain = { fg: (_color: string, text: string) => text };
const colored = { fg: (color: string, text: string) => `<${color}>${text}</>` };
const opus = { id: "claude-opus-5-6", reasoning: true, contextWindow: 1_000_000 } as NonNullable<Bar["model"]>;

function bar(statuses: Record<string, string> = {}, overrides: Partial<Bar> = {}): Bar {
  return {
    title: "Horde orchestration and workers",
    statuses: new Map(Object.entries(statuses)),
    context: () => ({ tokens: 240_000, contextWindow: 1_000_000, percent: 24 }),
    model: opus,
    thinkingLevel: "high",
    ...overrides,
  };
}

const reviewing = { "pr-watch": "hordex#8, hordex#9", "code-review": "reviewing", "slack-watch": "Slack watch: 1" };

test("under 32 rows only the watched PRs show, however wide the terminal is", () => {
  for (const [width, rows] of [[49, 21], [66, 12], [84, 29], [200, 31]] as const) {
    assert.deepEqual(barLines(bar(reviewing), width, rows, plain), ["hordex#8, hordex#9"]);
  }
});

test("under 32 rows there is no bar without a watched PR, and context usage is not worked out", () => {
  const context = () => assert.fail("a short bar does not need context usage");
  const statuses = { "code-review": "reviewing", "pr-watch-state": "PR watch: paused" };
  assert.deepEqual(barLines(bar(statuses, { context }), 84, 31, plain), []);
});

test("from 32 rows the bar is title and PRs over context and model, however narrow the terminal is", () => {
  assert.deepEqual(barLines(bar({ "pr-watch": "hordex#11" }), 49, 32, plain), [
    "Horde orchestration and workers         hordex#11",
    "24.0%/1.0M                 claude-opus-5-6 • high",
  ]);
});

test("other statuses sit left of the PRs", () => {
  const [first] = barLines(bar(reviewing), 84, 50, plain);
  assert.equal(first, "Horde orchestration and workers" + " ".repeat(10) + "reviewing Slack watch: 1 hordex#8, hordex#9");
  assert.equal(first.length, 84);
});

test("without a PR the title stands alone, and an unnamed idle session has only the second line", () => {
  assert.equal(barLines(bar(), 84, 50, plain)[0].trimEnd(), "Horde orchestration and workers");
  assert.equal(barLines(bar({}, { title: undefined }), 84, 50, plain).length, 1);
});

test("on a narrow terminal other statuses and then the title shorten before the PRs do", () => {
  const limited = { "pr-watch": "hordex#11", "usage-limit": "Usage limited · resumes 12/26/2026, 3:00:00 AM" };
  const [first] = barLines(bar(limited), 49, 40, plain);
  assert.equal(visibleWidth(first), 49);
  const text = first.replace(/\x1b\[[0-9;]*m/g, "");
  assert.match(text, /^Horde orchestra… {2}Usage limited · res\S*… hordex#11$/);
});

test("no line is wider than the terminal", () => {
  const many = { ...reviewing, "pr-watch": Array.from({ length: 12 }, (_, n) => `hordex#${n}`).join(", ") };
  for (let width = 1; width <= 120; width += 1) {
    for (const rows of [20, 40]) {
      for (const line of barLines(bar(many), width, rows, plain)) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
    }
  }
});

test("context usage takes Pi's warning colors and is unknown right after compaction", () => {
  const second = (percent: number | null) =>
    barLines(bar({}, { context: () => ({ tokens: null, contextWindow: 200_000, percent }) }), 84, 50, colored)[1];
  assert.match(second(24), /^<dim>24\.0%\/200k/);
  assert.match(second(71), /^<warning>71\.0%/);
  assert.match(second(91), /^<error>91\.0%/);
  assert.match(second(null), /^<dim>\?\/200k/);
});

test("the footer follows the terminal's height on each draw and reuses context usage until the session moves", async () => {
  let start: ((event: unknown, ctx: unknown) => Promise<void>) | undefined;
  statusBar({
    on: (_event: string, handler: typeof start) => { start = handler; },
    getThinkingLevel: () => "high",
  } as never);
  let factory: ((...args: unknown[]) => { render(width: number): string[] }) | undefined;
  let leaf = "a";
  let reads = 0;
  const ctx = {
    mode: "tui",
    model: opus,
    sessionManager: { getSessionName: () => "Horde work", getLeafId: () => leaf },
    getContextUsage: () => { reads += 1; return { tokens: 1, contextWindow: 1_000_000, percent: reads }; },
    ui: { setFooter: (next: typeof factory) => { factory = next; } },
  };
  await start?.({}, { ...ctx, mode: "print" });
  assert.equal(factory, undefined);
  await start?.({}, ctx);

  const terminal = { rows: 40 };
  const footer = factory!({ terminal }, plain, { getExtensionStatuses: () => new Map([["pr-watch", "#295"]]) });
  assert.equal(footer.render(80).length, 2);
  terminal.rows = 31;
  assert.deepEqual(footer.render(80), ["#295"]);
  terminal.rows = 32;
  assert.match(footer.render(80)[1], /^1\.0%/);
  leaf = "b";
  assert.match(footer.render(80)[1], /^2\.0%/);
});
