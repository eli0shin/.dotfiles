import assert from "node:assert/strict";
import test, { after } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { askQuestion, orchestrationDirectory, writeQuestion } from "../questions/store.ts";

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

test("anything else prints the usage and exits 2", () => {
  const root = tempRoot();
  const usage = "usage: pi-questions list\n       pi-questions get <orchestration> <id>\n       pi-questions answer <orchestration> <id>   (the answer on stdin)\n";
  for (const args of [[], ["ls"], ["list", "extra"], ["get", "orch-1"], ["answer", "orch-1", "q1", "extra"]]) {
    assert.deepEqual(run(root, args), { status: 2, stdout: "", stderr: usage }, args.join(" "));
  }
  assert.deepEqual(run(root, ["--help"]), { status: 0, stdout: usage, stderr: "" });
});
