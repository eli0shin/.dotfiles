import assert from "node:assert/strict";
import test, { after } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  acknowledgeAnswer,
  askQuestion,
  orchestrationDirectory,
  pendingAnswerIds,
  readQuestionHistory,
  writeAnswer,
  writeQuestion,
} from "../questions/store.ts";

// pi-questions as installed in ~/.local/bin, which Horde runs with machine.exec.
const piQuestions = resolve(import.meta.dirname, "../../../../.local/bin/pi-questions");

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pi-questions-"));
  roots.push(root);
  return root;
}

function run(root: string, args: string[], input?: string) {
  const result = spawnSync(piQuestions, args, {
    input,
    encoding: "utf8",
    env: { ...process.env, PI_PR_WATCH_STATE_DIR: root },
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

async function ask(root: string, orchestration: string, question: string, askedMs: number) {
  return askQuestion(orchestrationDirectory(root, orchestration), { context: `## Context for\n${question}`, question }, askedMs);
}

test("list gives every open question on the machine, oldest first, with its orchestration and context", async () => {
  assert.deepEqual(run(join(tempRoot(), "missing"), ["list"]), { status: 0, stdout: "[]\n", stderr: "" });

  const root = tempRoot();
  assert.deepEqual(run(root, ["list"]), { status: 0, stdout: "[]\n", stderr: "" });
  await ask(root, "orch/a b", "Ship it?", 30);
  await ask(root, "orch-2", "Retire the endpoint?", 10);
  const answered = await ask(root, "orch-2", "Answered?", 5);
  await writeQuestion(orchestrationDirectory(root, "orch-2"), { ...answered, state: "answered" });
  const withdrawn = await ask(root, "orch/a b", "Withdrawn?", 6);
  await writeQuestion(orchestrationDirectory(root, "orch/a b"), { ...withdrawn, state: "withdrawn", reason: "Settled." });
  // Answered through pi-questions, not yet picked up by the orchestrator's Pi.
  await ask(root, "orch-2", "Pending?", 7);
  assert.equal(run(root, ["answer", "orch-2", "q3"], "Yes").status, 0);
  // An unreadable question or orchestration hides nothing else.
  await writeFile(join(orchestrationDirectory(root, "orch-2"), "questions", "q9.json"), "{");
  await mkdir(join(root, "%E0%A4%A"), { recursive: true });

  const listed = run(root, ["list"]);
  assert.deepEqual([listed.status, listed.stderr], [0, ""]);
  assert.deepEqual(JSON.parse(listed.stdout), [
    { orchestration: "orch-2", id: "q1", question: "Retire the endpoint?", context: "## Context for\nRetire the endpoint?", asked_ms: 10 },
    { orchestration: "orch/a b", id: "q1", question: "Ship it?", context: "## Context for\nShip it?", asked_ms: 30 },
  ]);
});

test("get gives a question in any state, with its reason when withdrawn", async () => {
  const root = tempRoot();
  const directory = orchestrationDirectory(root, "orch-1");
  const open = await ask(root, "orch-1", "Ship it?", 10);
  const withdrawn = await ask(root, "orch-1", "Retire it?", 11);
  await writeQuestion(directory, { ...withdrawn, state: "withdrawn", reason: "The worker settled it." });

  const got = run(root, ["get", "orch-1", "q1"]);
  assert.deepEqual([got.status, got.stderr], [0, ""]);
  assert.deepEqual(JSON.parse(got.stdout), open);
  assert.deepEqual(JSON.parse(run(root, ["get", "orch-1", "q2"]).stdout), {
    ...withdrawn, state: "withdrawn", reason: "The worker settled it.",
  });
  // Once answered it reads answered, before the orchestrator's Pi marks it so.
  assert.equal(run(root, ["answer", "orch-1", "q1"], "Yes").status, 0);
  assert.deepEqual(JSON.parse(run(root, ["get", "orch-1", "q1"]).stdout), { ...open, state: "answered" });

  for (const [orchestration, id] of [["orch-1", "q3"], ["orch-9", "q1"], ["orch-1", "../q1"]]) {
    assert.deepEqual(run(root, ["get", orchestration!, id!]), {
      status: 1, stdout: "", stderr: `${id} is not a question in orchestration ${orchestration}\n`,
    });
  }
});

test("answer writes the answer file from stdin, only for an open question", async () => {
  const root = tempRoot();
  const directory = orchestrationDirectory(root, "orch-1");
  await ask(root, "orch-1", "Ship it?", 10);
  const before = Date.now();
  assert.deepEqual(run(root, ["answer", "orch-1", "q1"], "Yes, behind a flag.\n\nRemove it next sprint.\n"), { status: 0, stdout: "", stderr: "" });
  const written = JSON.parse(await readFile(join(directory, "questions", "answers", "q1.json"), "utf8"));
  assert.deepEqual({ ...written, answered_ms: 0 }, { id: "q1", answer: "Yes, behind a flag.\n\nRemove it next sprint.\n", answered_ms: 0 });
  assert.ok(written.answered_ms >= before && written.answered_ms <= Date.now());
  // Written atomically: no temporary file stays behind.
  assert.deepEqual(await readdir(join(directory, "questions", "answers")), ["q1.json"]);

  assert.deepEqual(run(root, ["answer", "orch-1", "q1"], "No."), { status: 1, stdout: "", stderr: "q1 was already answered\n" });
  assert.equal(JSON.parse(await readFile(join(directory, "questions", "answers", "q1.json"), "utf8")).answer, written.answer);

  const answered = await ask(root, "orch-1", "Answered?", 11);
  await writeQuestion(directory, { ...answered, state: "answered" });
  assert.deepEqual(run(root, ["answer", "orch-1", "q2"], "No."), { status: 1, stdout: "", stderr: "q2 was already answered\n" });
  const withdrawn = await ask(root, "orch-1", "Withdrawn?", 12);
  await writeQuestion(directory, { ...withdrawn, state: "withdrawn", reason: "The worker settled it." });
  assert.deepEqual(run(root, ["answer", "orch-1", "q3"], "No."), {
    status: 1, stdout: "", stderr: "q3 was withdrawn: The worker settled it.\n",
  });
  assert.deepEqual(run(root, ["answer", "orch-1", "q7"], "No."), { status: 1, stdout: "", stderr: "q7 is not an open question\n" });
  assert.deepEqual(run(root, ["answer", "orch-9", "q1"], "No."), { status: 1, stdout: "", stderr: "q1 is not an open question\n" });

  await ask(root, "orch-1", "Empty?", 13);
  for (const input of [undefined, "", " \n\t"]) {
    assert.deepEqual(run(root, ["answer", "orch-1", "q4"], input), { status: 1, stdout: "", stderr: "the answer on stdin is empty\n" });
  }
  assert.deepEqual(await readdir(join(directory, "questions", "answers")), ["q1.json"]);
});

test("of answers sent at once, exactly one is written", async () => {
  const root = tempRoot();
  await ask(root, "orch-1", "Ship it?", 10);
  const send = (answer: string) => new Promise<number | null>((done) => {
    const child = spawn(piQuestions, ["answer", "orch-1", "q1"], { env: { ...process.env, PI_PR_WATCH_STATE_DIR: root } });
    child.stdin.end(answer);
    child.on("close", done);
  });
  const statuses = await Promise.all(["one", "two", "three", "four"].map(send));
  assert.deepEqual(statuses.sort(), [0, 1, 1, 1]);
  assert.deepEqual(await readdir(join(orchestrationDirectory(root, "orch-1"), "questions", "answers")), ["q1.json"]);
});

test("get gives an answered question without the withdrawal its answer raced", async () => {
  const root = tempRoot();
  const directory = orchestrationDirectory(root, "orch-1");
  const asked = await ask(root, "orch-1", "Ship it?", 10);
  await writeQuestion(directory, { ...asked, state: "withdrawn", reason: "Settled.", withdrawn_ms: 20 });
  assert.deepEqual(JSON.parse(run(root, ["get", "orch-1", "q1"]).stdout), {
    ...asked, state: "withdrawn", reason: "Settled.", withdrawn_ms: 20,
  });
  // The answer raced the withdrawal; the session keeps both on the question.
  await writeAnswer(directory, { id: "q1", answer: "Yes.", answered_ms: 15 });
  assert.deepEqual(JSON.parse(run(root, ["get", "orch-1", "q1"]).stdout), { ...asked, state: "answered" });
  await writeQuestion(directory, { ...asked, state: "answered", reason: "Settled.", withdrawn_ms: 20 });
  assert.deepEqual(JSON.parse(run(root, ["get", "orch-1", "q1"]).stdout), { ...asked, state: "answered" });
});

test("history gives every question in any state with its answer, withdrawal and delivery, for all stores or one", async () => {
  const root = tempRoot();
  assert.deepEqual(run(join(root, "missing"), ["history"]), { status: 0, stdout: "[]\n", stderr: "" });
  assert.deepEqual(run(root, ["history", "orch-9"]), { status: 0, stdout: "[]\n", stderr: "" });

  const solo = orchestrationDirectory(root, "session-s1");
  const orch = orchestrationDirectory(root, "orch/a b");
  const open = await ask(root, "orch/a b", "Ship it?", 30);
  const withdrawn = await ask(root, "orch/a b", "Withdrawn?", 6);
  await writeQuestion(orch, { ...withdrawn, state: "withdrawn", reason: "Settled.", withdrawn_ms: 8 });
  // Answered through pi-questions, not yet received by the asking session.
  const pending = await ask(root, "session-s1", "Pending?", 7);
  assert.equal(run(root, ["answer", "session-s1", "q1"], "Later.\n").status, 0);
  const pendingAnswer = JSON.parse(await readFile(join(solo, "questions", "answers", "q1.json"), "utf8"));
  // Received, marked answered and delivered: the answer file stays.
  const delivered = await ask(root, "session-s1", "Delivered?", 5);
  await writeAnswer(solo, { id: "q2", answer: "Done.", answered_ms: 9 });
  await writeQuestion(solo, { ...delivered, state: "answered" });
  assert.equal(await acknowledgeAnswer(solo, "q2", 11), "acknowledged");
  // An answer that raced a withdrawal keeps the withdrawal on record.
  const raced = await ask(root, "session-s1", "Raced?", 4);
  await writeQuestion(solo, { ...raced, state: "withdrawn", reason: "Found it.", withdrawn_ms: 12 });
  await writeAnswer(solo, { id: "q3", answer: "Use the left one.", answered_ms: 13 });
  // Answered before answer files were kept: no answer to show, none made up.
  const legacy = await ask(root, "session-s1", "Legacy?", 3);
  await writeQuestion(solo, { ...legacy, state: "answered" });
  // Unreadable files hide nothing else.
  await writeFile(join(solo, "questions", "q9.json"), "{");
  await mkdir(join(root, "%E0%A4%A"), { recursive: true });

  const history = run(root, ["history"]);
  assert.deepEqual([history.status, history.stderr], [0, ""]);
  const all = [
    { store: "session-s1", ...legacy, state: "answered" },
    { store: "session-s1", ...raced, state: "answered", reason: "Found it.", withdrawn_ms: 12, answer: "Use the left one.", answered_ms: 13 },
    { store: "session-s1", ...delivered, state: "answered", answer: "Done.", answered_ms: 9, delivered_ms: 11 },
    { store: "orch/a b", ...withdrawn, state: "withdrawn", reason: "Settled.", withdrawn_ms: 8 },
    { store: "session-s1", ...pending, state: "answered", answer: "Later.\n", answered_ms: pendingAnswer.answered_ms },
    { store: "orch/a b", ...open },
  ];
  assert.deepEqual(JSON.parse(history.stdout), all);
  assert.deepEqual(await readQuestionHistory(root), all);
  assert.deepEqual(JSON.parse(run(root, ["history", "orch/a b"]).stdout), all.filter((record) => record.store === "orch/a b"));
  assert.deepEqual(await readQuestionHistory(root, "session-s1"), all.filter((record) => record.store === "session-s1"));

  // Reading history changes nothing: what the sessions still have to deliver
  // stays pending, and list still shows only the open question.
  assert.deepEqual(await pendingAnswerIds(solo), ["q1", "q3"]);
  assert.deepEqual(JSON.parse(run(root, ["list"]).stdout).map((question: { id: string }) => question.id), ["q1"]);
  assert.equal((await readdir(join(solo, "questions", "delivered"))).join(), "q2.json");
});

test("a delivered answer stays and is acknowledged once; its question still takes no other answer", async () => {
  const root = tempRoot();
  const directory = orchestrationDirectory(root, "orch-1");
  await ask(root, "orch-1", "Ship it?", 10);
  assert.equal(run(root, ["answer", "orch-1", "q1"], "Yes.").status, 0);
  assert.deepEqual(await pendingAnswerIds(directory), ["q1"]);
  assert.equal(await acknowledgeAnswer(directory, "q1", 20), "acknowledged");
  assert.equal(await acknowledgeAnswer(directory, "q1", 30), "acknowledged");
  assert.deepEqual(await pendingAnswerIds(directory), []);
  assert.deepEqual(JSON.parse(await readFile(join(directory, "questions", "delivered", "q1.json"), "utf8")), { id: "q1", delivered_ms: 20 });
  // No temporary file stays behind.
  assert.deepEqual(await readdir(join(directory, "questions", "delivered")), ["q1.json"]);
  assert.deepEqual(run(root, ["answer", "orch-1", "q1"], "No."), { status: 1, stdout: "", stderr: "q1 was already answered\n" });
  assert.equal(JSON.parse(await readFile(join(directory, "questions", "answers", "q1.json"), "utf8")).answer, "Yes.");
  // A delivery an older session left no answer file for records nothing.
  assert.equal(await acknowledgeAnswer(directory, "q2", 40), "missing");
  assert.deepEqual(await readdir(join(directory, "questions", "delivered")), ["q1.json"]);
});

test("anything else prints the usage and exits 2", () => {
  const root = tempRoot();
  const usage = "usage: pi-questions list\n       pi-questions get <store> <id>\n       pi-questions answer <store> <id>   (the answer on stdin)\n       pi-questions history [<store>]\n";
  for (const args of [[], ["ls"], ["list", "extra"], ["get", "orch-1"], ["answer", "orch-1", "q1", "extra"], ["history", ""], ["history", "orch-1", "q1"]]) {
    assert.deepEqual(run(root, args), { status: 2, stdout: "", stderr: usage }, args.join(" "));
  }
  assert.deepEqual(run(root, ["--help"]), { status: 0, stdout: usage, stderr: "" });
});
