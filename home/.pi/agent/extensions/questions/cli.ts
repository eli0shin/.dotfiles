// pi-questions: the ask_user questions of the orchestrators and ordinary
// sessions on this machine, for Horde's questions popup, which runs it through
// herdr-core's machine.exec. A question's store is its orchestration ID, or
// session-<sessionId> for one an ordinary session asked; list gives it as
// `orchestration`, and get, answer and history take it.
//   pi-questions list                 open questions, oldest first
//   pi-questions get <store> <id>     one question in any state
//   pi-questions answer <store> <id>  answers it with stdin
//   pi-questions history [<store>]    every question in any state, with its
//                                     answer and delivery, oldest first
// Run by ~/.local/bin/pi-questions with Node, which strips the types.
import {
  answerIds,
  coordinationRoot,
  currentQuestion,
  isQuestionId,
  orchestrationDirectory,
  readQuestion,
  readQuestionHistory,
  readQuestions,
  storeDirectories,
  writeAnswer,
  type Question,
} from "./store.ts";

const USAGE = `usage: pi-questions list
       pi-questions get <store> <id>
       pi-questions answer <store> <id>   (the answer on stdin)
       pi-questions history [<store>]
`;

// An expected failure: its message alone goes to stderr, with exit code.
class Failure extends Error {
  code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

function idNumber(id: string): number {
  return Number(id.slice(1));
}

async function list(root: string): Promise<unknown[]> {
  const open: Array<{ orchestration: string; id: string; question: string; context: string; asked_ms: number }> = [];
  for (const { store: orchestration, directory } of await storeDirectories(root)) {
    // Another orchestration's unreadable store must not hide the rest.
    const [questions, answered] = await Promise.all([
      readQuestions(directory).catch(() => []),
      answerIds(directory).then((ids) => new Set(ids)).catch(() => new Set<string>()),
    ]);
    for (const question of questions) {
      if (question.state !== "open" || answered.has(question.id)) continue;
      const { id, question: line, context, asked_ms } = question;
      open.push({ orchestration, id, question: line, context, asked_ms });
    }
  }
  return open.sort((a, b) =>
    a.asked_ms - b.asked_ms ||
    (a.orchestration < b.orchestration ? -1 : a.orchestration > b.orchestration ? 1 : 0) ||
    idNumber(a.id) - idNumber(b.id));
}

async function question(root: string, orchestration: string, id: string): Promise<Question> {
  const directory = orchestrationDirectory(root, orchestration);
  const found = isQuestionId(id) ? await readQuestion(directory, id) : undefined;
  if (!found) throw new Failure(`${id} is not a question in orchestration ${orchestration}`);
  return currentQuestion(found, (await answerIds(directory)).includes(id));
}

async function answer(root: string, orchestration: string, id: string, text: string, now: number): Promise<void> {
  if (!text.trim()) throw new Failure("the answer on stdin is empty");
  const asked = await question(root, orchestration, id).catch((error: unknown) => {
    throw error instanceof Failure ? new Failure(`${id} is not an open question`) : error;
  });
  if (asked.state === "answered") throw new Failure(`${id} was already answered`);
  if (asked.state === "withdrawn") throw new Failure(`${id} was withdrawn: ${asked.reason ?? "no reason given"}`);
  const written = await writeAnswer(orchestrationDirectory(root, orchestration), { id, answer: text, answered_ms: now });
  if (written === "exists") throw new Failure(`${id} was already answered`);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function run(args: string[]): Promise<string> {
  const root = coordinationRoot();
  const [command, orchestration, id, ...extra] = args;
  if (command === "-h" || command === "--help" || command === "help") return USAGE;
  if (command === "list" && args.length === 1) return `${JSON.stringify(await list(root))}\n`;
  if (command === "history" && (args.length === 1 || (args.length === 2 && orchestration))) {
    return `${JSON.stringify(await readQuestionHistory(root, orchestration))}\n`;
  }
  if ((command === "get" || command === "answer") && orchestration && id && extra.length === 0) {
    if (command === "get") return `${JSON.stringify(await question(root, orchestration, id))}\n`;
    await answer(root, orchestration, id, await readStdin(), Date.now());
    return "";
  }
  throw new Failure(USAGE.trimEnd(), 2);
}

try {
  process.stdout.write(await run(process.argv.slice(2)));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error instanceof Failure ? error.code : 1;
}
