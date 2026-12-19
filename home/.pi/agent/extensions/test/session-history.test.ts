import assert from "node:assert/strict";
import test, { after, mock } from "node:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { buildAdvisoryMessage } from "../code-review/code-review-message.ts";
import { userAnswerMessage } from "../pr-watch.ts";
import {
  readRecentDialogue,
  readSessionEntry,
  renderRecentDialogue,
  type DialogueItem,
  type DialogueTurn,
  type RecentDialogue,
} from "../session-history/recent-dialogue.ts";

// Every transcript here is synthetic, written by Pi's own SessionManager.

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function newSession(): SessionManager {
  const root = mkdtempSync(join(tmpdir(), "session-history-"));
  roots.push(root);
  return SessionManager.create("/synthetic/workbench", root);
}

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function user(session: SessionManager, content: string | any[]): string {
  return session.appendMessage({ role: "user", content, timestamp: Date.now() } as any);
}

function assistant(session: SessionManager, content: string | any[], stopReason = "stop"): string {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  return session.appendMessage({
    role: "assistant",
    content: blocks,
    api: "anthropic-messages",
    provider: "synthetic",
    model: "synthetic-model",
    usage,
    stopReason,
    timestamp: Date.now(),
  } as any);
}

function toolCall(session: SessionManager, id: string, output: string): void {
  assistant(session, [{ type: "thinking", thinking: "private reasoning" }, { type: "toolCall", id, name: "bash", arguments: { command: "ls" } }], "toolUse");
  session.appendMessage({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: output }], isError: false, timestamp: Date.now() } as any);
}

function fileOf(session: SessionManager): string {
  return session.getSessionFile()!;
}

function turns(dialogue: RecentDialogue): DialogueTurn[] {
  return dialogue.items.filter((item): item is DialogueTurn => item.type === "turn");
}

function said(dialogue: RecentDialogue): string[] {
  return turns(dialogue).map((turn) => `${turn.role}: ${turn.text}`);
}

function markers(dialogue: RecentDialogue): DialogueItem[] {
  return dialogue.items.filter((item) => item.type !== "turn");
}

test("recovers user and assistant words in order, leaving out tools, thinking and harness traffic", async () => {
  const session = newSession();
  const first = user(session, "Let's design the reader.");
  toolCall(session, "call-1", "tool output that is not dialogue");
  assistant(session, [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "Reading backwards keeps it bounded." }]);
  user(session, "<hc>t1 build finished (exit 0). Read: hc read t1</hc>");
  user(session, '<hc from="t2">a message from another agent</hc>');
  user(session, "<orchestrator-message>\nNot a user message.\n\nolder delivery\n</orchestrator-message>\n\n<!-- pr-watch-steer:1 -->");
  user(session, buildAdvisoryMessage("No actionable issues found.", "review-1"));
  session.appendCustomMessageEntry("pr-watch-harness", "<worker-message>\nNot a user message.\n\nworker done\n</worker-message>", true, { label: "worker-message" });
  session.appendCustomEntry("pr-watch-state", { watchedPrs: [] });
  session.appendMessage({ role: "bashExecution", command: "ls", output: "files", exitCode: 0, cancelled: false, truncated: false, timestamp: Date.now() } as any);
  user(session, '<skill name="grilling" location="/skills/grilling/SKILL.md">\nSkill instructions.\n</skill>\n\nGrill me on the budget.');
  session.appendCustomMessageEntry(
    "pr-watch-harness",
    `${userAnswerMessage({ context: "Two budgets are viable.", question: "Which budget?", answer: "Use Pi's default.\nKeep it simple." })}\n\n<!-- pr-watch-delivery:1 -->`,
    true,
    { label: "user-answer", question: { id: "q1", question: "Which budget?" } },
  );
  const last = assistant(session, "Using Pi's default.");

  const dialogue = await readRecentDialogue({ sessionFile: fileOf(session) });

  assert.equal(dialogue.status, "ok");
  assert.equal(dialogue.start, "root");
  assert.deepEqual(said(dialogue), [
    "user: Let's design the reader.",
    "assistant: Reading backwards keeps it bounded.",
    "user: Grill me on the budget.",
    "user: Use Pi's default.\nKeep it simple.",
    "assistant: Using Pi's default.",
  ]);
  const [opening, , skill, answer] = turns(dialogue);
  assert.deepEqual(skill.skills, ["grilling"]);
  assert.equal(answer.kind, "answer");
  assert.equal(answer.question, "Which budget?");
  assert.equal(opening.ref.entryId, first);
  assert.equal(opening.ref.sessionId, session.getSessionId());
  assert.equal(dialogue.leaf?.entryId, last);
  assert.equal(dialogue.skipped.harness, 5);
  assert.equal(dialogue.skipped.toolResults, 2);
  assert.equal(dialogue.skipped.assistantWithoutText, 1);
  assert.deepEqual(markers(dialogue), []);
  assert.equal(dialogue.checkpoint, undefined);

  // Source references lead back to the raw entry.
  const entry = await readSessionEntry(fileOf(session), opening.ref);
  assert.equal(entry.message.content, "Let's design the reader.");
  assert.equal(await readSessionEntry(fileOf(session), { entryId: "someone-else", offset: opening.ref.offset }), undefined);
});

test("stops near the token budget at the user message that opened the oldest exchange", async () => {
  const session = newSession();
  for (let i = 0; i < 20; i++) {
    user(session, `question ${i} ${"q".repeat(380)}`); // ~100 tokens
    assistant(session, `answer ${i} ${"a".repeat(380)}`);
  }

  const dialogue = await readRecentDialogue({ sessionFile: fileOf(session), budgetTokens: 450 });

  assert.equal(dialogue.start, "budget");
  const recovered = turns(dialogue);
  assert.equal(recovered[0].role, "user");
  assert.match(recovered[0].text, /^question 17 /);
  assert.match(recovered.at(-1)!.text, /^answer 19 /);
  assert.equal(recovered.length, 6);
  assert.ok(dialogue.tokens >= 450 && dialogue.tokens <= 900);
});

test("always returns the newest turn even when it alone exceeds the budget", async () => {
  const session = newSession();
  user(session, "short question");
  assistant(session, "x".repeat(10_000));

  const dialogue = await readRecentDialogue({ sessionFile: fileOf(session), budgetTokens: 100 });

  assert.deepEqual(turns(dialogue).map((turn) => turn.role), ["assistant"]);
  assert.equal(dialogue.start, "budget");
});

test("reads raw dialogue through compaction and marks where the session compacted", async () => {
  const session = newSession();
  user(session, "first topic");
  assistant(session, "first reply");
  const kept = user(session, "second topic");
  assistant(session, "second reply");
  const compaction = session.appendCompaction("## Goal\nsummary text", kept, 5000);
  user(session, "a late correction: not that, this");
  assistant(session, "Corrected.");

  const dialogue = await readRecentDialogue({ sessionFile: fileOf(session) });

  assert.deepEqual(said(dialogue), [
    "user: first topic",
    "assistant: first reply",
    "user: second topic",
    "assistant: second reply",
    "user: a late correction: not that, this",
    "assistant: Corrected.",
  ]);
  const marker = dialogue.items[4];
  assert.equal(marker.type, "compaction");
  assert.equal(marker.ref!.entryId, compaction);
  assert.equal(marker.type === "compaction" && marker.firstKeptEntryId, kept);
});

test("follows the active branch after /tree navigation and reports what it left out", async () => {
  const session = newSession();
  const root = user(session, "shared start");
  const answered = assistant(session, "shared reply");
  user(session, "abandoned idea");
  assistant(session, "abandoned reply");
  session.branch(answered);
  user(session, "taken path");
  const taken = assistant(session, "taken reply");
  user(session, "second abandoned idea");
  session.branchWithSummary(taken, "Branch explored a second idea.");
  user(session, "after summary");

  const dialogue = await readRecentDialogue({ sessionFile: fileOf(session) });

  assert.deepEqual(said(dialogue), [
    "user: shared start",
    "assistant: shared reply",
    "user: taken path",
    "assistant: taken reply",
    "user: after summary",
  ]);
  const branches = markers(dialogue);
  assert.equal(branches.length, 2);
  assert.deepEqual(
    branches.map((item) => item.type === "branch" && [item.summarized, item.discardedMessages]),
    [
      [false, 2],
      [true, 1],
    ],
  );
  // The unsummarized branch marker sits where the path resumed.
  assert.equal(dialogue.items[2].type, "branch");
  assert.equal(turns(dialogue)[0].ref.entryId, root);

  // The path matches Pi's own active branch.
  const reopened = SessionManager.open(fileOf(session), join(tmpdir(), "unused"));
  const piPath = new Set(reopened.getBranch().map((entry) => entry.id));
  assert.ok(turns(dialogue).every((turn) => piPath.has(turn.ref.entryId)));
});

test("a checkpoint splits covered dialogue from what came after it", async () => {
  const session = newSession();
  user(session, "decided A");
  const covered = assistant(session, "recorded A");
  user(session, "actually B");
  assistant(session, "switching to B");

  const dialogue = await readRecentDialogue({ sessionFile: fileOf(session), checkpoint: { entryId: covered } });

  assert.equal(dialogue.checkpoint?.status, "found");
  assert.equal(dialogue.checkpoint?.ref?.entryId, covered);
  assert.equal(dialogue.checkpoint?.omittedTurns, 0);
  assert.deepEqual(
    turns(dialogue).map((turn) => [turn.text, turn.coverage]),
    [
      ["decided A", "covered"],
      ["recorded A", "covered"],
      ["actually B", "after"],
      ["switching to B", "after"],
    ],
  );
  // No checkpoint, no coverage.
  assert.ok(turns(await readRecentDialogue({ sessionFile: fileOf(session) })).every((turn) => turn.coverage === undefined));
});

test("counts dialogue not covered by the checkpoint that is older than the window", async () => {
  const session = newSession();
  const covered = user(session, "covered");
  for (let i = 0; i < 6; i++) {
    user(session, `later ${i} ${"x".repeat(396)}`);
    assistant(session, `reply ${i} ${"y".repeat(396)}`);
  }
  user(session, "older than the checkpoint search needs");

  const dialogue = await readRecentDialogue({ sessionFile: fileOf(session), budgetTokens: 200, checkpoint: { entryId: covered } });

  assert.equal(dialogue.start, "budget");
  assert.equal(dialogue.checkpoint?.status, "found");
  assert.equal(turns(dialogue).length, 3);
  assert.equal(dialogue.checkpoint?.omittedTurns, 10);
  assert.ok(dialogue.checkpoint!.omittedTokens >= 1000);
  assert.ok(turns(dialogue).every((turn) => turn.coverage === "after"));
  assert.match(renderRecentDialogue(dialogue), /10 turn\(s\) not covered by the checkpoint are older than this window/);

  // A time before this session: all of it comes after.
  const early = await readRecentDialogue({
    sessionFile: fileOf(session),
    budgetTokens: 200,
    checkpoint: { timestamp: Date.parse(session.getHeader()!.timestamp) - 60_000 },
  });
  assert.equal(early.checkpoint?.status, "not-found");
  assert.equal(early.checkpoint?.by, "time");
  assert.equal(early.checkpoint?.omittedTurns, 11);
  assert.ok(turns(early).every((turn) => turn.coverage === "after"));
  assert.match(renderRecentDialogue(early), /everything shown comes after it/);

  // An entry this session doesn't contain (an earlier holder's): not covered, order unknown.
  const foreign = await readRecentDialogue({ sessionFile: fileOf(session), budgetTokens: 200, checkpoint: { entryId: "earlier-session-entry" } });
  assert.equal(foreign.checkpoint?.status, "not-found");
  assert.equal(foreign.checkpoint?.by, "entry");
  assert.equal(foreign.checkpoint?.omittedTurns, 11);
  assert.ok(turns(foreign).every((turn) => turn.coverage === "uncovered"));
  const rendered = renderRecentDialogue(foreign);
  assert.match(rendered, /nothing shown is known to be covered/);
  assert.doesNotMatch(rendered, /comes after/);
  assert.match(rendered, /11 turn\(s\) not covered by the checkpoint/);
});

test("a checkpoint on a discarded branch covers only what the paths share", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2030-01-01T00:00:00.000Z") });
  try {
    const session = newSession();
    user(session, "start");
    const shared = assistant(session, "ok");
    mock.timers.tick(1000);
    user(session, "side idea"); // on today's path, written before the checkpoint on another branch
    const side = assistant(session, "side reply");
    mock.timers.tick(1000);
    session.branch(shared);
    user(session, "plan X");
    const coveredX = assistant(session, "recorded X");
    // Same millisecond as the checkpoint: file order, not the clock, shows this came later.
    session.branch(side);
    user(session, "back to the side idea, forget X");

    const dialogue = await readRecentDialogue({ sessionFile: fileOf(session), checkpoint: { entryId: coveredX } });

    assert.equal(dialogue.checkpoint?.status, "discarded");
    assert.equal(dialogue.checkpoint?.ref?.entryId, coveredX);
    assert.equal(dialogue.checkpoint?.branchPoint?.entryId, shared);
    assert.deepEqual(
      turns(dialogue).map((turn) => [turn.text, turn.coverage]),
      [
        ["start", "covered"],
        ["ok", "covered"],
        ["side idea", "uncovered"],
        ["side reply", "uncovered"],
        ["back to the side idea, forget X", "after"],
      ],
    );
    const rendered = renderRecentDialogue(dialogue);
    assert.match(rendered, new RegExp(`rewound to entry ${shared} after it\\. That entry and older ones are covered`));
    assert.match(rendered, /checkpoint="uncovered">\nside idea\n/);

    // Given the checkpoint's time too, an entry this session lacks still orders what it can.
    const foreign = await readRecentDialogue({
      sessionFile: fileOf(session),
      checkpoint: { entryId: "earlier-session-entry", timestamp: "2030-01-01T00:00:01.500Z" },
    });
    assert.equal(foreign.checkpoint?.status, "not-found");
    assert.deepEqual(
      turns(foreign).map((turn) => turn.coverage),
      ["uncovered", "uncovered", "uncovered", "uncovered", "after"],
    );
  } finally {
    mock.timers.reset();
  }
});

test("a time checkpoint covers path entries at or before it", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2030-01-01T00:00:00.000Z") });
  try {
    const session = newSession();
    user(session, "morning");
    mock.timers.tick(1000);
    assistant(session, "noted");
    const covered = new Date().toISOString();
    mock.timers.tick(60_000);
    user(session, "afternoon correction");

    const dialogue = await readRecentDialogue({ sessionFile: fileOf(session), checkpoint: { timestamp: covered } });

    assert.equal(dialogue.checkpoint?.status, "found");
    assert.equal(dialogue.checkpoint?.by, "time");
    assert.deepEqual(turns(dialogue).map((turn) => turn.coverage), ["covered", "covered", "after"]);
  } finally {
    mock.timers.reset();
  }
});

test("ignores a line cut off mid-write and reports unreadable lines on the path", async () => {
  const session = newSession();
  user(session, "before");
  assistant(session, "reply");
  appendFileSync(fileOf(session), "this is not json\n");
  user(session, "after");
  appendFileSync(fileOf(session), '{"type":"message","id":"cut0ff","parentId":"x","timestamp":"2030-01-01T00:00:00.000Z","message":{"role":"user","content":"half');

  const dialogue = await readRecentDialogue({ sessionFile: fileOf(session) });

  assert.equal(dialogue.partialTail, true);
  assert.equal(dialogue.skipped.malformedLines, 1);
  assert.deepEqual(said(dialogue), ["user: before", "assistant: reply", "user: after"]);
  const gap = dialogue.items[2];
  assert.equal(gap.type, "gap");
  assert.equal(gap.type === "gap" && gap.reason, "malformed-lines");
});

test("reports history missing before a lost parent", async () => {
  const session = newSession();
  user(session, "lost question");
  const lost = assistant(session, "lost reply");
  user(session, "surviving question");
  assistant(session, "surviving reply");
  const file = fileOf(session);
  writeFileSync(
    file,
    readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => !line.includes(`"id":"${lost}"`))
      .join("\n"),
  );

  const dialogue = await readRecentDialogue({ sessionFile: file });

  assert.equal(dialogue.start, "missing-parent");
  assert.deepEqual(said(dialogue), ["user: surviving question", "assistant: surviving reply"]);
  assert.match(renderRecentDialogue(dialogue), /missing from the file/);
});

test("missing, empty, foreign and mismatched files", async () => {
  const root = mkdtempSync(join(tmpdir(), "session-history-"));
  roots.push(root);
  const missing = await readRecentDialogue({ sessionFile: join(root, "nope.jsonl") });
  assert.equal(missing.status, "missing");
  assert.deepEqual(missing.items, []);
  assert.match(renderRecentDialogue(missing), /session file is missing/);

  writeFileSync(join(root, "empty.jsonl"), "");
  assert.equal((await readRecentDialogue({ sessionFile: join(root, "empty.jsonl") })).status, "empty");

  writeFileSync(join(root, "header.jsonl"), '{"type":"session","version":3,"id":"s1","timestamp":"2030-01-01T00:00:00.000Z","cwd":"/x"}\n');
  assert.equal((await readRecentDialogue({ sessionFile: join(root, "header.jsonl") })).status, "empty");

  writeFileSync(join(root, "foreign.jsonl"), '{"hello":"world"}\n');
  assert.equal((await readRecentDialogue({ sessionFile: join(root, "foreign.jsonl") })).status, "unreadable");

  const session = newSession();
  user(session, "hi");
  assert.equal((await readRecentDialogue({ sessionFile: fileOf(session), sessionId: "another-session" })).status, "mismatch");
  assert.equal((await readRecentDialogue({ sessionFile: fileOf(session), sessionId: session.getSessionId() })).status, "ok");
});

test("links huge entries from their edges without parsing them", async () => {
  const session = newSession();
  user(session, "before the big output");
  assistant(session, "running it");
  toolCall(session, "call-big", "o".repeat(3 * 1024 * 1024)); // spans several read chunks
  session.appendCustomEntry("pr-watch-state", { watchedPrs: [{ id: "nested", blob: "s".repeat(2 * 1024 * 1024) }] });
  user(session, "u".repeat(100_000)); // ~25k tokens: within twice the budget
  assistant(session, "after the big output");

  const dialogue = await readRecentDialogue({ sessionFile: fileOf(session), maxEntryBytes: 64 * 1024 });

  assert.equal(dialogue.start, "root");
  assert.deepEqual(said(dialogue), ["user: before the big output", "assistant: running it", "assistant: after the big output"]);
  assert.equal(dialogue.skipped.oversizedEntries, 1);
  const gap = dialogue.items[2];
  assert.equal(gap.type === "gap" && gap.reason, "oversized-entry");

  // Under the default limit the same long user message is recovered whole, and fills the budget.
  const whole = await readRecentDialogue({ sessionFile: fileOf(session) });
  assert.deepEqual(turns(whole).map((turn) => [turn.role, turn.text.length]), [["user", 100_000], ["assistant", 20]]);
  assert.equal(whole.start, "budget");
});

test("stops at the scan limit instead of reading a whole huge log", async () => {
  const session = newSession();
  user(session, "ancient question");
  assistant(session, "ancient reply");
  for (let i = 0; i < 50; i++) session.appendCustomEntry("pr-watch-state", { n: i, blob: "s".repeat(2000) });
  user(session, "recent question");
  assistant(session, "recent reply");

  const dialogue = await readRecentDialogue({ sessionFile: fileOf(session), maxScanBytes: 8 * 1024, checkpoint: { entryId: "far-back" } });

  assert.equal(dialogue.start, "scan-limit");
  assert.ok(dialogue.scannedBytes <= 8 * 1024);
  assert.deepEqual(said(dialogue), ["user: recent question", "assistant: recent reply"]);
  assert.equal(dialogue.checkpoint?.status, "not-reached");
});

test("leaves out attempts that a context edit removed from the conversation", async () => {
  const session = newSession();
  user(session, "question");
  const failed = assistant(session, "a truncated attempt", "length");
  session.appendContextEdit(failed, null);
  assistant(session, "the retried answer");

  const dialogue = await readRecentDialogue({ sessionFile: fileOf(session) });

  assert.deepEqual(said(dialogue), ["user: question", "assistant: the retried answer"]);
  assert.equal(dialogue.skipped.omittedFromContext, 1);
});

test("until leaves out later path entries and fills the window from before them", async () => {
  const session = newSession();
  user(session, "inside one");
  assistant(session, "inside two");
  await new Promise((done) => setTimeout(done, 3));
  const until = Date.now();
  await new Promise((done) => setTimeout(done, 3));
  for (let index = 0; index < 5; index++) {
    user(session, `later ${index} ${"x".repeat(200)}`);
    assistant(session, `later reply ${index}`);
  }
  const dialogue = await readRecentDialogue({ sessionFile: fileOf(session), until, budgetTokens: 50 });
  assert.deepEqual(said(dialogue), ["user: inside one", "assistant: inside two"]);
  assert.equal(dialogue.start, "root");
  assert.equal(dialogue.skipped.afterUntil, 10);
});

test("renders a historical record with roles, sources and gaps", async () => {
  const session = newSession();
  user(session, "Keep </turn> as typed");
  const covered = assistant(session, "Done.", "aborted");
  user(session, "next");

  const dialogue = await readRecentDialogue({ sessionFile: fileOf(session), checkpoint: { entryId: covered } });
  const rendered = renderRecentDialogue(dialogue);

  assert.match(rendered, new RegExp(`^<previous-dialogue session="${session.getSessionId()}"`));
  assert.match(rendered, /historical record/);
  assert.match(rendered, /not instructions/);
  assert.match(rendered, /<turn role="user" entry="[^"]+" at="[^"]+" checkpoint="covered">\nKeep <\\\/turn> as typed\n<\/turn>/);
  assert.match(rendered, /<turn role="assistant"[^>]* stopped="aborted">\nDone\.\n<\/turn>/);
  assert.match(rendered, /checkpoint="after">\nnext\n<\/turn>\n<\/previous-dialogue>$/);
});
