import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseSegments } from "./permission-gate.ts";

// Waiting inside the bash tool holds the agent until the command ends: no
// messages, no worker reports, no other work. In a herdr-core terminal, hc
// types a background terminal's exit into the agent as its next input, so the
// agent starts the work, ends its turn, and is woken by the event. Block every
// foreground wait, `hc wait` included, and say how.

const MIN_SLEEP_SECONDS = 10;
const LEADING_WORDS = new Set(["do", "then", "else", "elif", "{", "!", "time", "nohup", "command", "exec"]);
const LOOP_WORDS = new Set(["until", "while", "for"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const UNIT_SECONDS: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };
const OPENERS = new Set(["while", "until", "for", "if", "case", "{"]);
const CLOSERS = new Set(["done", "fi", "esac", "}"]);

const HC_RUN_VALUE_FLAGS = new Set(["--name", "--cwd", "--on", "--label", "--parent", "--timeout"]);

export type BlockingWait = {
  kind: "sleep" | "poll-loop" | "gh-watch" | "hc-wait" | "hc-foreground" | "hc-no-notify" | "hc-pr-watch";
  // The command also inspects GitHub CI, which PR Watch already reports.
  ci: boolean;
};

function sleepSeconds(args: string[]): number | undefined {
  let total = 0;
  for (const arg of args) {
    const match = /^(\d+(?:\.\d+)?|\.\d+)([smhd]?)$/.exec(arg);
    if (!match) return undefined;
    total += Number(match[1]) * UNIT_SECONDS[match[2]];
  }
  return args.length ? total : undefined;
}

const RUNS_SHELL = /(?:^|[|&;(]|\bdo|\bthen)\s*(?:\S*\/)?(?:sh|bash|zsh|dash)(?=\s|$)/;

// Heredoc bodies are text written somewhere, not commands that run, unless
// the line that opens them runs a shell (`bash <<EOF`, `cat <<EOF | sh`).
export function stripHeredocs(command: string): string {
  const kept: string[] = [];
  const pending: { word: string; tabs: boolean; runs: boolean }[] = [];
  let terminator: (typeof pending)[number] | undefined;
  for (const line of command.split("\n")) {
    if (terminator) {
      if ((terminator.tabs ? line.replace(/^\t+/, "") : line) === terminator.word) terminator = pending.shift();
      else if (terminator.runs) kept.push(line);
      continue;
    }
    kept.push(line);
    const runs = RUNS_SHELL.test(line);
    for (const match of line.matchAll(/(?<!<)<<(-?)\s*(['"]?)([A-Za-z_][\w-]*)\2/g)) {
      pending.push({ word: match[3], tabs: match[1] === "-", runs });
    }
    terminator = pending.shift();
  }
  return kept.join("\n");
}

// Drops every list element ended by a background `&`, including groups,
// loops, and redirected commands (`sleep 30 >/dev/null 2>&1 &`). Pi's bash
// tool returns once the shell exits, so background jobs never hold it.
function stripBackgroundJobs(command: string): string {
  let out = "";
  let word = "";
  let quote: string | undefined;
  let keywords = 0;
  // One list per open `(`: where its current element starts in `out`, and
  // the loop/if depth it opened at (a `&` inside a loop body stays put).
  const lists = [{ start: 0, keywords: 0 }];
  const list = () => lists[lists.length - 1];

  const endWord = (): void => {
    if (OPENERS.has(word)) keywords += 1;
    if (CLOSERS.has(word)) keywords = Math.max(0, keywords - 1);
    word = "";
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    const next = command[index + 1];
    const prev = command[index - 1];

    if (quote) {
      out += char;
      if (char === quote) quote = undefined;
      else if (char === "\\" && quote === '"' && next !== undefined) {
        out += next;
        index += 1;
      }
      continue;
    }
    if (char === "\\") {
      out += char + (next ?? "");
      word += "\\";
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      out += char;
      word += char;
      continue;
    }
    if (!/[\s();|&<>]/.test(char)) {
      word += char;
      out += char;
      continue;
    }

    endWord();
    const listLevel = keywords === list().keywords;

    if (char === "(") {
      out += char;
      lists.push({ start: out.length, keywords });
      continue;
    }
    if (char === ")") {
      if (lists.length > 1) lists.pop();
      out += char;
      continue;
    }
    if (listLevel && char === "&" && next !== "&" && next !== ">" && ![">", "<", "&", "|"].includes(prev ?? "")) {
      out = out.slice(0, list().start);
      continue;
    }
    const operator =
      char === ";" || char === "\n"
        ? char
        : (char === "&" || char === "|") && next === char
          ? char + next
          : undefined;
    if (listLevel && operator) {
      out += operator;
      list().start = out.length;
      index += operator.length - 1;
      continue;
    }
    out += char;
  }
  return out;
}

function commandWords(words: string[]): string[] {
  let start = 0;
  while (start < words.length) {
    if (LEADING_WORDS.has(words[start])) {
      start += 1;
    } else if (words[start] === "timeout") {
      start += 1;
      while (words[start]?.startsWith("-")) start += 1;
      start += 1;
    } else {
      break;
    }
  }
  return words.slice(start);
}

function isGhWatch(words: string[]): boolean {
  if (words[0] !== "gh") return false;
  if (words[1] === "run" && words[2] === "watch") return true;
  return words[1] === "pr" && words[2] === "checks" && words.includes("--watch");
}

function isPrChecksWatch(words: string[]): boolean {
  return words[0] === "gh" && words[1] === "pr" && words[2] === "checks" && words.includes("--watch");
}

// `hc run` options and the program it starts. A single argument is a shell
// command line; several are the program's argv.
function parseHcRun(words: string[]): { options: Set<string>; program: string[] } {
  const options = new Set<string>();
  let index = 2;
  while (index < words.length && words[index].startsWith("-")) {
    const flag = words[index].split("=")[0];
    index += 1;
    if (flag === "--") break;
    options.add(flag);
    if (HC_RUN_VALUE_FLAGS.has(flag) && !words[index - 1].includes("=")) index += 1;
  }
  return { options, program: words.slice(index) };
}

// The program as argv: `gh pr checks --watch`, behind `timeout` or `sh -c`.
function argvWatchesPrChecks(argv: string[], depth: number): boolean {
  const words = commandWords(argv);
  if (isPrChecksWatch(words)) return true;
  if (depth > 4 || !SHELLS.has(words[0]?.split("/").at(-1) ?? "")) return false;
  const flag = words.findIndex((word, index) => index > 0 && /^-[^-]*c/.test(word));
  const payload = flag >= 0 ? words[flag + 1] : undefined;
  return payload !== undefined && lineWatchesPrChecks(payload, depth + 1);
}

function lineWatchesPrChecks(line: string, depth: number): boolean {
  const segments = parseSegments(line) ?? [];
  return segments.some((segment) => argvWatchesPrChecks(segment.tokens.map((token) => token.value), depth));
}

function startsPrChecksWatch(program: string[]): boolean {
  return program.length === 1 ? lineWatchesPrChecks(program[0], 0) : argvWatchesPrChecks(program, 0);
}

function hcWait(words: string[]): BlockingWait["kind"] | undefined {
  if (words[0]?.split("/").at(-1) !== "hc") return undefined;
  if (words[1] === "wait") return "hc-wait";
  if (words[1] === "send" && words.includes("--wait")) return "hc-wait";
  if (words[1] !== "run") return undefined;
  const { options, program } = parseHcRun(words);
  if (startsPrChecksWatch(program)) return "hc-pr-watch";
  if (options.has("--no-notify")) return "hc-no-notify";
  if (!options.has("--bg")) return "hc-foreground";
  return undefined;
}

function isCiCheck(words: string[]): boolean {
  if (words[0] !== "gh") return false;
  if (words[1] === "run" || (words[1] === "pr" && words[2] === "checks")) return true;
  return words[1] === "api" && words.some((word) => /\/actions\/|\/check-runs|\/statuses/.test(word));
}

export function findBlockingWait(command: string, depth = 0): BlockingWait | undefined {
  if (depth > 4) return undefined;
  const segments = parseSegments(stripBackgroundJobs(stripHeredocs(command)));
  if (!segments) return undefined;

  let loopDepth = 0;
  let kind: BlockingWait["kind"] | undefined;
  let ci = false;

  for (const segment of segments) {
    const words = commandWords(segment.tokens.map((token) => token.value));
    const name = words[0]?.split("/").at(-1);
    if (!name) continue;

    if (LOOP_WORDS.has(name)) loopDepth += 1;
    if (name === "done") loopDepth = Math.max(0, loopDepth - 1);
    ci ||= isCiCheck(words);

    if (isGhWatch(words)) kind = "gh-watch";
    kind ??= hcWait(words);

    if (name === "sleep") {
      if (loopDepth > 0) {
        kind ??= "poll-loop";
      } else {
        const seconds = sleepSeconds(words.slice(1));
        if (seconds !== undefined && seconds >= MIN_SLEEP_SECONDS) kind ??= "sleep";
      }
    }

    if (SHELLS.has(name)) {
      const flag = words.findIndex((word, index) => index > 0 && /^-[^-]*c/.test(word));
      const payload = flag >= 0 ? words[flag + 1] : undefined;
      const nested = payload === undefined ? undefined : findBlockingWait(payload, depth + 1);
      if (nested) {
        kind ??= nested.kind;
        ci ||= nested.ci;
      }
    }
  }

  return kind ? { kind, ci } : undefined;
}

const HEADLINES: Record<BlockingWait["kind"], string> = {
  sleep: `Blocked: sleeping ${MIN_SLEEP_SECONDS}s or longer holds your bash tool.`,
  "poll-loop": "Blocked: a sleep loop holds your bash tool until the condition is met.",
  "gh-watch": "Blocked: a `gh … watch` command holds your bash tool until CI finishes.",
  "hc-wait":
    "Blocked: `hc wait` and `hc send --wait` hold your bash tool. Whatever you would wait for already arrives as your next input: a child's exit, an agent's report, a message.",
  "hc-foreground": "Blocked: `hc run` without `--bg` holds your bash tool until the program ends.",
  "hc-no-notify":
    "Blocked: `--no-notify` drops the exit event that would wake you, leaving you to wait for it. Leave it off.",
  "hc-pr-watch": "Blocked: PR Watch already reports this PR's checks. Don't watch them with hc.",
};

export function blockReason(wait: BlockingWait, terminalId: string): string {
  const lines = [
    HEADLINES[wait.kind],
    `Never wait in the foreground. You are in herdr-core terminal ${terminalId}: start the work, then end your turn, and the event wakes you.`,
    "- Slow command: `hc run --bg --name <name> <command>`, then keep working or end your turn: its exit arrives as your next input with its last lines.",
    "- Watching for a condition: `hc run --bg --name <name> 'until <check>; do sleep 10; done'`, then end your turn.",
    "- Helper agents: their reports arrive as your next input. End your turn.",
  ];
  if (wait.ci || wait.kind === "gh-watch" || wait.kind === "hc-pr-watch") {
    lines.push(
      "- CI: PR Watch already reports watched PRs' checks, so end your turn instead of watching the PR. For one specific workflow run or rerun: `hc run --bg --name ci -- gh run watch <id> --exit-status`, then end your turn.",
    );
  }
  lines.push("Load the hc skill or run `hc --skill` for more.");
  return lines.join("\n");
}

export default function hcWaitGuard(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "bash") return undefined;
    const terminalId = process.env.HC_TERMINAL_ID;
    if (!terminalId) return undefined;

    const wait = findBlockingWait(event.input.command as string);
    return wait ? { block: true, reason: blockReason(wait, terminalId) } : undefined;
  });
}
