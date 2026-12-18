// A store of ask_user questions, in a directory under the coordination root
// (`<root>/<store>/`). An orchestrator's questions go in its orchestration's
// directory (the store is the orchestration ID); an ordinary session's go in
// its own, `session-<sessionId>` (see sessionStore):
//   questions/<id>.json            { id, context, question, asked_ms, state, reason?, withdrawn_ms? }
//   questions/answers/<id>.json    { id, answer, answered_ms }
//   questions/delivered/<id>.json  { id, delivered_ms }
// The asking session's Pi writes questions; whoever answers (Horde, through
// pi-questions) writes an answer file atomically. Ids are q1, q2, … per store.
// Nothing is deleted: a question changes state and keeps what it gathered,
// and its answer file stays once delivered. The session that asked records
// the delivery in delivered/, so the answers still pending are the answer
// files without a delivery, found from the two directory listings alone.
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export type QuestionState = "open" | "answered" | "withdrawn";

export type Question = {
  id: string;
  context: string;
  question: string;
  asked_ms: number;
  state: QuestionState;
  // Why and when the session withdrew it. Both stay when an answer that
  // raced the withdrawal makes it answered.
  reason?: string;
  withdrawn_ms?: number;
};

export type Answer = {
  id: string;
  answer: string;
  answered_ms: number;
};

// The asking session's record that an answer's <user-answer> delivery
// reached its transcript on disk.
export type Delivery = {
  id: string;
  delivered_ms: number;
};

// A question in any state with everything kept about it, for history. A
// question with an answer file reads answered before its session picks the
// answer up. `answer` and `answered_ms` are missing when no answer was
// retained, as for one answered before answer files were kept; `delivered_ms`
// is missing until the session acknowledges delivery.
export type QuestionRecord = Question & {
  store: string;
  answer?: string;
  answered_ms?: number;
  delivered_ms?: number;
};

export const MAX_CONTEXT_LENGTH = 16_000;
export const MAX_QUESTION_LENGTH = 300;
export const MAX_REASON_LENGTH = 300;

const ID = /^q[1-9]\d*$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isQuestionId(value: string): boolean {
  return ID.test(value);
}

function idNumber(id: string): number {
  return Number(id.slice(1));
}

export function isQuestion(value: unknown): value is Question {
  return (
    isObject(value) && typeof value.id === "string" && ID.test(value.id) &&
    typeof value.context === "string" && typeof value.question === "string" &&
    Number.isSafeInteger(value.asked_ms) &&
    (value.state === "open" || value.state === "answered" || value.state === "withdrawn") &&
    (value.reason === undefined || typeof value.reason === "string") &&
    (value.withdrawn_ms === undefined || Number.isSafeInteger(value.withdrawn_ms))
  );
}

export function isAnswer(value: unknown): value is Answer {
  return (
    isObject(value) && typeof value.id === "string" && ID.test(value.id) &&
    typeof value.answer === "string" && Boolean(value.answer.trim()) &&
    Number.isSafeInteger(value.answered_ms)
  );
}

function isDelivery(value: unknown): value is Delivery {
  return (
    isObject(value) && typeof value.id === "string" && ID.test(value.id) &&
    Number.isSafeInteger(value.delivered_ms)
  );
}

// The coordination root PR Watch keeps every orchestration's directory under.
export function coordinationRoot(): string {
  return (
    process.env.PI_PR_WATCH_STATE_DIR ??
    join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "pi", "pr-watch", "orchestrations")
  );
}

// The directory of a store: an orchestration ID or a sessionStore name.
export function orchestrationDirectory(root: string, orchestrationId: string): string {
  return join(root, encodeURIComponent(orchestrationId));
}

// The store an ordinary (non-orchestration) session's questions live in.
export function sessionStore(sessionId: string): string {
  return `session-${sessionId}`;
}

export function questionsDirectory(orchestrationDirectory: string): string {
  return join(orchestrationDirectory, "questions");
}

export function answersDirectory(orchestrationDirectory: string): string {
  return join(questionsDirectory(orchestrationDirectory), "answers");
}

export function deliveredDirectory(orchestrationDirectory: string): string {
  return join(questionsDirectory(orchestrationDirectory), "delivered");
}

function questionPath(orchestrationDirectory: string, id: string): string {
  return join(questionsDirectory(orchestrationDirectory), `${id}.json`);
}

export function answerPath(orchestrationDirectory: string, id: string): string {
  return join(answersDirectory(orchestrationDirectory), `${id}.json`);
}

function deliveredPath(orchestrationDirectory: string, id: string): string {
  return join(deliveredDirectory(orchestrationDirectory), `${id}.json`);
}

function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

// Records a new open question under the next free id, after both the store's
// highest id and after (a session's highest id in its other store). Creating
// the file with link() fails on an existing id, so concurrent askers never
// share one.
export async function askQuestion(
  orchestrationDirectory: string,
  { context, question }: { context: string; question: string },
  now = Date.now(),
  after = 0,
): Promise<Question> {
  const directory = questionsDirectory(orchestrationDirectory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let next = Math.max(after, await highestQuestionNumber(orchestrationDirectory)) + 1;
  for (;;) {
    const asked: Question = { id: `q${next}`, context, question, asked_ms: now, state: "open" };
    const temporary = join(directory, `.${asked.id}.${process.pid}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, serialize(asked), { mode: 0o600 });
      await link(temporary, questionPath(orchestrationDirectory, asked.id));
      return asked;
    } catch (error) {
      if (!isObject(error) || error.code !== "EEXIST") throw error;
      next += 1;
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

// Replaces a question's file atomically, such as to change its state.
export async function writeQuestion(orchestrationDirectory: string, question: Question): Promise<void> {
  const path = questionPath(orchestrationDirectory, question.id);
  const temporary = join(questionsDirectory(orchestrationDirectory), `.${question.id}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, serialize(question), { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

// The question with id, or undefined when none was asked.
export async function readQuestion(orchestrationDirectory: string, id: string): Promise<Question | undefined> {
  if (!ID.test(id)) return undefined;
  let text: string;
  try {
    text = await readFile(questionPath(orchestrationDirectory, id), "utf8");
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (!isQuestion(value) || value.id !== id) throw new Error(`${id} does not match the question schema`);
  return value;
}

// Every readable question, oldest first. An unreadable file is left out.
export async function readQuestions(orchestrationDirectory: string): Promise<Question[]> {
  const questions: Question[] = [];
  for (const id of await questionIds(questionsDirectory(orchestrationDirectory))) {
    const question = await readQuestion(orchestrationDirectory, id).catch(() => undefined);
    if (question) questions.push(question);
  }
  return questions;
}

export async function readAnswer(orchestrationDirectory: string, id: string): Promise<Answer> {
  const value: unknown = JSON.parse(await readFile(answerPath(orchestrationDirectory, id), "utf8"));
  if (!isAnswer(value) || value.id !== id) throw new Error("answer identity or schema does not match");
  return value;
}

// Writes a question's answer file atomically. Creating it with link() fails
// on an existing file, so a question takes one answer: "exists" when it has
// one already.
export async function writeAnswer(orchestrationDirectory: string, answer: Answer): Promise<"written" | "exists"> {
  const directory = answersDirectory(orchestrationDirectory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${answer.id}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, serialize(answer), { mode: 0o600 });
    await link(temporary, answerPath(orchestrationDirectory, answer.id));
    return "written";
  } catch (error) {
    if (isObject(error) && error.code === "EEXIST") return "exists";
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

// The number of the store's highest question id, such as 4 for q4; 0 when it has none.
export async function highestQuestionNumber(orchestrationDirectory: string): Promise<number> {
  return Math.max(0, ...(await questionIds(questionsDirectory(orchestrationDirectory))).map(idNumber));
}

// Ids of the store's answer files, delivered or not, in question order.
export async function answerIds(orchestrationDirectory: string): Promise<string[]> {
  return questionIds(answersDirectory(orchestrationDirectory));
}

// Ids of the answer files whose delivery the session has not acknowledged,
// in question order. Reads only the two directory listings.
export async function pendingAnswerIds(orchestrationDirectory: string): Promise<string[]> {
  const [answered, delivered] = await Promise.all([
    answerIds(orchestrationDirectory),
    questionIds(deliveredDirectory(orchestrationDirectory)),
  ]);
  const done = new Set(delivered);
  return answered.filter((id) => !done.has(id));
}

// Records that an answer's delivery reached the session's transcript, once:
// a later acknowledgment keeps the first time. The answer file stays.
// "missing" when the store has no answer file for id, as for one an older
// session removed after delivery; nothing is recorded then.
export async function acknowledgeAnswer(
  orchestrationDirectory: string,
  id: string,
  now = Date.now(),
): Promise<"acknowledged" | "missing"> {
  const path = deliveredPath(orchestrationDirectory, id);
  if (await exists(path)) return "acknowledged";
  if (!(await exists(answerPath(orchestrationDirectory, id)))) return "missing";
  const directory = deliveredDirectory(orchestrationDirectory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${id}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, serialize({ id, delivered_ms: now } satisfies Delivery), { mode: 0o600 });
    await link(temporary, path);
  } catch (error) {
    if (!isObject(error) || error.code !== "EEXIST") throw error;
  } finally {
    await rm(temporary, { force: true });
  }
  return "acknowledged";
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

// A question as it stands now, for the questions popup: one with an answer
// file counts as answered before its session marks it so, and only a
// withdrawn question carries its withdrawal.
export function currentQuestion(question: Question, hasAnswer: boolean): Question {
  const state = hasAnswer ? "answered" : question.state;
  if (state === "withdrawn") return question;
  const { reason: _reason, withdrawn_ms: _withdrawnMs, ...asked } = question;
  return { ...asked, state };
}

// Every readable question in the stores under root, or in one store, in any
// state with all that was kept about it, oldest first. Read-only. An
// unreadable store, question, answer or delivery leaves out only itself.
export async function readQuestionHistory(root: string, store?: string): Promise<QuestionRecord[]> {
  const stores = store === undefined
    ? await storeDirectories(root)
    : [{ store, directory: orchestrationDirectory(root, store) }];
  const records: QuestionRecord[] = [];
  for (const { store: name, directory } of stores) {
    const [questions, answered, delivered] = await Promise.all([
      readQuestions(directory).catch(() => []),
      answerIds(directory).then((ids) => new Set(ids)).catch(() => new Set<string>()),
      questionIds(deliveredDirectory(directory)).then((ids) => new Set(ids)).catch(() => new Set<string>()),
    ]);
    for (const question of questions) {
      const record: QuestionRecord = { store: name, ...question };
      if (answered.has(question.id)) {
        record.state = "answered";
        const answer = await readAnswer(directory, question.id).catch(() => undefined);
        if (answer) Object.assign(record, { answer: answer.answer, answered_ms: answer.answered_ms });
      }
      if (delivered.has(question.id)) {
        const delivery = await readDelivery(directory, question.id).catch(() => undefined);
        if (delivery) record.delivered_ms = delivery.delivered_ms;
      }
      records.push(record);
    }
  }
  return records.sort((a, b) =>
    a.asked_ms - b.asked_ms ||
    (a.store < b.store ? -1 : a.store > b.store ? 1 : 0) ||
    idNumber(a.id) - idNumber(b.id));
}

// The stores under root with their directories; a directory name that
// doesn't decode is not a store.
export async function storeDirectories(root: string): Promise<Array<{ store: string; directory: string }>> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return [];
    throw error;
  }
  const stores: Array<{ store: string; directory: string }> = [];
  for (const name of names) {
    try {
      stores.push({ store: decodeURIComponent(name), directory: join(root, name) });
    } catch {
      // Not a store.
    }
  }
  return stores;
}

async function readDelivery(orchestrationDirectory: string, id: string): Promise<Delivery> {
  const value: unknown = JSON.parse(await readFile(deliveredPath(orchestrationDirectory, id), "utf8"));
  if (!isDelivery(value) || value.id !== id) throw new Error("delivery identity or schema does not match");
  return value;
}

async function questionIds(directory: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith(".json") && ID.test(name.slice(0, -".json".length)))
    .map((name) => name.slice(0, -".json".length))
    .sort((a, b) => idNumber(a) - idNumber(b));
}
