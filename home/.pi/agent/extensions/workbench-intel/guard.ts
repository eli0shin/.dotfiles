// Capability guard for unattended Workbench collectors (`workbench-intel`).
//
// Not auto-discovered: collectors load it explicitly with `pi -e`, alongside
// `--no-extensions --no-mcp --no-skills --tools read,bash,edit,write`. A
// collector's model reads untrusted text (PR bodies, Slack, meetings), so the
// guard decides what it can do, not the prompt:
//
// - bash runs only allowlisted programs, each limited to its read forms
//   (git history, gh/slackcli/ldcli/acli read subcommands, text tools), plus
//   trusted collector scripts. No interpreters, no network clients, no
//   dynamic program names, no shell reading a script it was handed.
// - Files are written only under the collector's write roots and temp.
// - Tools other than read, bash, edit and write are refused.
//
// Trusted scripts (WORKBENCH_INTEL_TRUSTED_COMMANDS) run unexamined: they are
// committed skill code, and the guard checks only their output paths.
//
// WORKBENCH_INTEL_WRITE_ROOTS: colon-separated directories the collector may write.
// WORKBENCH_INTEL_TRUSTED_COMMANDS: colon-separated script directories it may run.
// WORKBENCH_INTEL_RUN_DIR: where the guard records that it loaded.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripHeredocs } from "../hc-wait-guard.ts";
import { parseSegments, type Token } from "../permission-gate.ts";

const TOOLS = new Set(["read", "bash", "edit", "write"]);

// Programs that only read, or write only the operands checked below.
const PROGRAMS = new Set([
  "cat", "head", "tail", "ls", "wc", "sort", "uniq", "cut", "tr", "rg", "grep", "egrep", "fgrep", "fd", "find",
  "jq", "sed", "diff", "comm", "date", "echo", "printf", "pwd", "basename", "dirname", "realpath", "readlink",
  "stat", "file", "test", "[", "[[", "true", "false", ":", "read", "cd", "mkdir", "touch", "cp", "mv", "rm",
  "tee", "mktemp", "column", "nl", "paste", "fold", "rev", "seq", "sleep", "which", "type", "shasum",
  "git", "gh", "ldcli", "slackcli", "acli",
]);
const PREFIX_WORDS = new Set(["if", "elif", "while", "until", "then", "else", "do", "!", "{", "time", "nohup", "builtin", "exec"]);
const CLOSERS = new Set(["done", "fi", "esac", "}", "]]"]);
const HEADERS = new Set(["for", "case", "select"]); // the rest of the segment is data
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const SAFE_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"]);
const SAFE_UPPER_NAMES = new Set(["TZ", "LANG", "LC_ALL", "LC_CTYPE", "NO_COLOR", "COLUMNS", "TERM"]);

const GIT_READ = new Set([
  "log", "show", "diff", "status", "fetch", "rev-parse", "blame", "ls-files", "ls-tree", "grep", "cat-file",
  "merge-base", "describe", "for-each-ref", "shortlog", "rev-list", "name-rev", "range-diff",
]);
const GIT_FLAG_OPTIONS = new Set(["--no-pager", "-P", "--literal-pathspecs", "--no-optional-locks", "--bare"]);

const GH_READ: Record<string, Set<string> | "any"> = {
  pr: new Set(["view", "list", "diff", "checks", "status"]),
  issue: new Set(["view", "list", "status"]),
  run: new Set(["view", "list"]),
  release: new Set(["view", "list"]),
  repo: new Set(["view", "list"]),
  workflow: new Set(["view", "list"]),
  search: "any",
  auth: new Set(["status"]),
  api: "any",
};

// Read subcommand paths of CLIs whose other subcommands write or start agents.
const CLI_READS: Record<string, string[][]> = {
  slackcli: [
    ["conversations", "read"], ["conversations", "list"], ["conversations", "get"], ["conversations", "unread"],
    ["conversations", "members", "list"], ["search", "messages"], ["search", "channels"], ["search", "people"],
    ["users", "info"], ["users", "list"], ["usergroups", "list"], ["usergroups", "read"],
    ["canvas", "read"], ["canvas", "list"], ["canvas", "comments"], ["canvas", "sections"],
    ["files", "info"], ["files", "read"], ["files", "transcript"], ["auth", "whoami"], ["team", "info"],
  ],
  ldcli: [
    ["flags", "get"], ["flags", "list"], ["audit-log", "list"], ["audit-log", "get"], ["environments", "get"],
    ["environments", "list"], ["projects", "get"], ["projects", "list"], ["segments", "get"], ["segments", "list"],
  ],
  acli: [
    ["jira", "workitem", "view"], ["jira", "workitem", "search"], ["jira", "project", "view"],
    ["jira", "project", "list"], ["confluence", "page", "view"], ["confluence", "space", "view"],
    ["confluence", "space", "list"],
  ],
};
// Flags that point a CLI at another server or credential, or open a browser.
const CLI_BLOCKED_FLAGS: Record<string, RegExp> = {
  gh: /^(--hostname|--web|-w)(=|$)|^--show-token$|^-t$/,
  ldcli: /^--(base-uri|access-token)(=|$)/,
  slackcli: /^--(token|base-url|api-url)(=|$)/,
  acli: /^--(site|token)(=|$)/,
};

function realish(target: string): string {
  // Resolve symlinks on the longest existing prefix so /tmp and /private/tmp agree.
  let current = path.resolve(target);
  const rest: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    rest.unshift(path.basename(current));
    current = parent;
  }
  try {
    current = fs.realpathSync(current);
  } catch {
    // keep the lexical path
  }
  return path.join(current, ...rest);
}

function envList(value: string | undefined): string[] {
  return [...new Set((value ?? "").split(":").filter(Boolean).map(realish))];
}

export function writeRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const temp = [os.tmpdir(), "/tmp", env.TMPDIR ?? ""].filter(Boolean).join(":");
  return envList(`${env.WORKBENCH_INTEL_WRITE_ROOTS ?? ""}:${temp}`);
}

function within(target: string, roots: string[]): boolean {
  const resolved = realish(target);
  return roots.some((root) => resolved === root || resolved.startsWith(root + path.sep));
}

export function isWritable(target: string, cwd: string, roots: string[]): boolean {
  return SAFE_TARGETS.has(target) || within(path.resolve(cwd, target), roots);
}

type Context = {
  cwd: string | undefined;
  roots: string[];
  trusted: string[];
  env: NodeJS.ProcessEnv;
  depth: number;
};

// A token's literal value, or undefined when the shell would expand it.
function literal(token: Token, env: NodeJS.ProcessEnv): string | undefined {
  let value = token.value;
  if (value.includes("<dynamic-substitution>")) return undefined;
  if (!token.singleQuoted && /[$`]/.test(value)) {
    let unknown = false;
    value = value.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_m, name: string) => {
      if (name !== "HOME" && name !== "TMPDIR") unknown = true;
      return env[name] ?? "";
    });
    if (unknown || /[$`]/.test(value)) return undefined;
  }
  if (!token.quoted && (value === "~" || value.startsWith("~/"))) value = os.homedir() + value.slice(1);
  if (!token.quoted && /[*?[]/.test(value)) return undefined; // a glob names files only the shell knows
  return value;
}

function safeAssignment(word: string): boolean {
  const name = word.slice(0, word.indexOf("="));
  if (SAFE_UPPER_NAMES.has(name) || name.startsWith("LC_")) return true;
  return /^[a-z_][a-z0-9_]*$/.test(name) && !name.includes("proxy");
}

function pathViolation(token: Token, ctx: Context, what: string): string | undefined {
  if (/^&?\d+$/.test(token.value)) return undefined; // 2>&1
  const value = literal(token, ctx.env);
  if (value === undefined) return `${what} \`${token.value}\` isn't a literal path; name a file under a write root`;
  if (SAFE_TARGETS.has(value)) return undefined;
  if (!path.isAbsolute(value) && ctx.cwd === undefined) return `${what} \`${value}\` is relative to an unknown directory`;
  if (isWritable(value, ctx.cwd ?? "/", ctx.roots)) return undefined;
  return `${what} \`${value}\` is outside this collector's write roots (${ctx.roots.join(", ")})`;
}

function operands(tokens: Token[]): Token[] {
  return tokens.slice(1).filter((token) => !token.value.startsWith("-") || token.value === "-");
}

function optionValues(words: string[], names: string[]): string[] {
  const values: string[] = [];
  words.forEach((word, i) => {
    for (const name of names) {
      if (word === name) values.push(words[i + 1] ?? "");
      else if (name.startsWith("--") && word.startsWith(name + "=")) values.push(word.slice(name.length + 1));
      else if (!name.startsWith("--") && word.startsWith(name) && word.length > name.length) values.push(word.slice(name.length));
    }
  });
  return values;
}

function optionTokens(tokens: Token[], names: string[]): Token[] {
  const found: Token[] = [];
  tokens.forEach((token, i) => {
    for (const name of names) {
      if (token.value === name && tokens[i + 1]) found.push(tokens[i + 1]);
      else if (name.startsWith("--") && token.value.startsWith(name + "="))
        found.push({ ...token, value: token.value.slice(name.length + 1) });
    }
  });
  return found;
}

function gitViolation(tokens: Token[], ctx: Context): string | undefined {
  const words = tokens.map((t) => t.value);
  let dir = ctx.cwd;
  let index = 1;
  while (index < words.length && words[index].startsWith("-")) {
    const word = words[index];
    if (word === "-C") {
      const value = tokens[index + 1] ? literal(tokens[index + 1], ctx.env) : undefined;
      dir = value === undefined ? undefined : path.resolve(dir ?? "/", value);
      index += 2;
    } else if (GIT_FLAG_OPTIONS.has(word)) {
      index += 1;
    } else {
      return `\`git ${word}\` changes how git runs; collectors use plain git with -C`;
    }
  }
  if (dir === undefined) return "git in an unknown directory; use `git -C <literal path>`";
  // A repository in a writable directory could carry config that runs commands.
  if (within(dir, ctx.roots)) return `git in \`${dir}\`, a directory this collector can write`;
  const sub = words[index];
  if (!sub) return undefined;
  if (!GIT_READ.has(sub)) {
    return `\`git ${sub}\` changes a repository; collectors read history with git log/show/diff and fetch only. The runner commits the collector's own files.`;
  }
  const rest = words.slice(index + 1);
  if (rest.some((w) => /^(--output|-O|--open-files-in-pager|--upload-pack|--exec)(=|$)/.test(w))) {
    return `\`git ${sub}\` with an option that writes a file or runs a program`;
  }
  if (sub === "fetch") {
    const remote = rest.find((w) => !w.startsWith("-"));
    if (remote !== undefined && !/^[A-Za-z][\w.-]*$/.test(remote)) return "`git fetch` from anything but a named remote";
  }
  return undefined;
}

function ghViolation(tokens: Token[], ctx: Context): string | undefined {
  const words = tokens.map((t) => t.value);
  if (ctx.cwd === undefined || within(ctx.cwd, ctx.roots)) return "gh in a directory this collector can write (gh runs git there)";
  const [group, action] = words.slice(1).filter((w) => !w.startsWith("-"));
  const allowed = group ? GH_READ[group] : undefined;
  if (allowed === undefined || (allowed !== "any" && !(action && allowed.has(action)))) {
    return `\`gh ${[group, action].filter(Boolean).join(" ")}\` is not a read; collectors use gh pr view/list/diff, gh search, gh run view and GET gh api`;
  }
  if (group === "api") {
    if (optionValues(words, ["-X", "--method"]).some((m) => m.toUpperCase() !== "GET")) return "`gh api` with a write method";
    if (optionValues(words, ["-H", "--header"]).some((h) => /method/i.test(h))) return "`gh api` overriding its method";
    if (optionValues(words, ["--input"]).length > 0) return "`gh api --input` sends a body";
    if (optionValues(words, ["-F", "--field"]).some((f) => f.slice(f.indexOf("=") + 1).startsWith("@"))) {
      return "`gh api -F key=@file` sends a value the guard can't read";
    }
    const fields = optionValues(words, ["-f", "-F", "--field", "--raw-field"]);
    const explicitGet = optionValues(words, ["-X", "--method"]).length > 0;
    const graphql = words.includes("graphql");
    if (fields.length > 0 && !explicitGet && !(graphql && !fields.some((f) => /\bmutation\b/i.test(f)))) {
      return "`gh api` with request fields sends a write; add `-X GET` for query parameters";
    }
  }
  return undefined;
}

function cliViolation(name: string, words: string[]): string | undefined {
  const positional = words.slice(1).filter((w) => !w.startsWith("-"));
  const reads = CLI_READS[name];
  if (reads.some((prefix) => prefix.every((part, i) => positional[i] === part))) return undefined;
  return `\`${name} ${positional.slice(0, 3).join(" ")}\` is not one of its read commands (${reads.map((r) => r.join(" ")).join(", ")})`;
}

function sedViolation(tokens: Token[], ctx: Context): string | undefined {
  const words = tokens.map((t) => t.value);
  if (words.some((w) => /^(-f|--file)(=|$)/.test(w) || /^-[^-]*f/.test(w))) return "`sed -f` runs a script file";
  const explicit = optionTokens(tokens, ["-e", "--expression"]);
  // BSD sed: `-i ''` or `-i .bak` takes a backup suffix.
  const suffix = tokens.find((t, i) => i > 0 && tokens[i - 1].value === "-i" && (t.value === "" || t.value.startsWith(".")));
  const ops = operands(tokens).filter((t) => !explicit.includes(t) && t !== suffix);
  const scripts = explicit.length > 0 ? explicit : ops.slice(0, 1);
  for (const script of scripts.map((t) => t.value)) {
    if (/(^|[;{}\n])\s*([0-9$]+|\/(?:\\.|[^/])*\/)?(\s*,\s*([0-9$]+|\/(?:\\.|[^/])*\/))?\s*!?\s*[eWw](\s|$|;)/.test(script) ||
        /(^|[;{}\n\s])s(.)(?:\\.|(?!\2).)*\2(?:\\.|(?!\2).)*\2[gpIiMm0-9]*[ew]/.test(script)) {
      return "a sed script that writes files or runs commands (`w`, `e`)";
    }
  }
  if (words.some((w) => /^-[^-]*i/.test(w) || w.startsWith("--in-place"))) {
    for (const target of explicit.length > 0 ? ops : ops.slice(1)) {
      const violation = pathViolation(target, ctx, "`sed -i` target");
      if (violation) return violation;
    }
  }
  return undefined;
}

function nestedArgv(argv: Token[], ctx: Context): string | undefined {
  // An argv run by another program (find -exec): check it as a command of its own.
  return commandViolation(argv, ctx);
}

function programViolation(name: string, tokens: Token[], ctx: Context): string | undefined {
  const words = tokens.map((t) => t.value);
  switch (name) {
    case "git":
      return gitViolation(tokens, ctx);
    case "gh":
      return ghViolation(tokens, ctx);
    case "slackcli":
    case "ldcli":
    case "acli":
      return cliViolation(name, words);
    case "rg":
      if (words.some((w) => /^--(pre|hostname-bin)(=|$)/.test(w))) return "`rg --pre`/`--hostname-bin` runs a program";
      return undefined;
    case "fd":
      if (words.some((w) => /^(-x|-X|--exec|--exec-batch)(=|$)/.test(w))) return "`fd --exec` runs programs on names it finds";
      return undefined;
    case "find": {
      if (words.some((w) => /^-(delete|fprint0?|fprintf|fls)$/.test(w))) return "`find` writing or deleting files";
      for (let i = 0; i < tokens.length; i += 1) {
        if (!["-exec", "-execdir", "-ok", "-okdir"].includes(words[i])) continue;
        const end = words.findIndex((w, j) => j > i && (w === ";" || w === "+" || w === "\\;"));
        const violation = nestedArgv(tokens.slice(i + 1, end < 0 ? undefined : end), ctx);
        if (violation) return violation;
      }
      return undefined;
    }
    case "sed":
      return sedViolation(tokens, ctx);
    case "printf":
      return words.includes("-v") ? "`printf -v` assigns a variable" : undefined;
    case "read":
      return operands(tokens).every((t) => safeAssignment(`${t.value}=`)) ? undefined : "`read` into an environment variable";
    case "sort":
      for (const target of optionTokens(tokens, ["-o", "--output"])) {
        const violation = pathViolation(target, ctx, "`sort -o` target");
        if (violation) return violation;
      }
      return undefined;
    case "uniq": {
      const output = operands(tokens)[1];
      return output ? pathViolation(output, ctx, "`uniq` output") : undefined;
    }
    case "cp":
      if (words.some((w) => /^(-t|--target-directory)(=|$)/.test(w))) return "`cp -t`; name the destination last";
      return pathViolation(operands(tokens).at(-1) ?? tokens[0], ctx, "`cp` destination");
    case "mkdir":
    case "touch":
    case "rm":
    case "mv":
    case "tee":
      for (const target of operands(tokens)) {
        const violation = pathViolation(target, ctx, `\`${name}\` target`);
        if (violation) return violation;
      }
      return undefined;
    case "mktemp":
      for (const target of [...operands(tokens).filter((t) => t.value.includes("/")), ...optionTokens(tokens, ["-p", "--tmpdir"])]) {
        const violation = pathViolation(target, ctx, "`mktemp` location");
        if (violation) return violation;
      }
      return undefined;
    case "cd": {
      const target = tokens[1];
      const value = target ? literal(target, ctx.env) : os.homedir();
      ctx.cwd = value === undefined || value === "-" ? undefined : path.resolve(ctx.cwd ?? "/", value);
      return undefined;
    }
    default:
      return undefined;
  }
}

function trustedScript(program: string, ctx: Context): string | undefined {
  if (!path.isAbsolute(program) && ctx.cwd === undefined) return undefined;
  const resolved = realish(path.resolve(ctx.cwd ?? "/", program));
  if (within(resolved, ctx.roots) || !fs.existsSync(resolved)) return undefined;
  return within(resolved, ctx.trusted) ? resolved : undefined;
}

function trustedScriptViolation(tokens: Token[], ctx: Context): string | undefined {
  for (const target of optionTokens(tokens, ["--out", "--output", "-o"])) {
    const violation = pathViolation(target, ctx, "output");
    if (violation) return violation;
  }
  return undefined;
}

function commandViolation(input: Token[], ctx: Context): string | undefined {
  let tokens = input;
  // Strip prefixes: keywords, safe assignments, env, timeout, command.
  for (;;) {
    const word = tokens[0]?.value;
    if (word === undefined) return undefined;
    if (tokens[0].quoted || tokens[0].escaped) break;
    if (PREFIX_WORDS.has(word)) {
      tokens = tokens.slice(1);
    } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      if (!safeAssignment(word)) return `setting \`${word.split("=")[0]}\` changes how programs run`;
      tokens = tokens.slice(1);
    } else if (word === "env") {
      let i = 1;
      while (i < tokens.length && (tokens[i].value.startsWith("-") || tokens[i].value.includes("="))) {
        const value = tokens[i].value;
        if (/^-(S|P|C)|^--(split-string|chdir)/.test(value)) return `\`env ${value}\``;
        if (value.includes("=") && !safeAssignment(value)) return `setting \`${value.split("=")[0]}\` changes how programs run`;
        i += value === "-u" ? 2 : 1;
      }
      tokens = tokens.slice(i);
    } else if (word === "timeout") {
      let i = 1;
      while (tokens[i]?.value.startsWith("-")) i += ["-s", "-k", "--signal", "--kill-after"].includes(tokens[i].value) ? 2 : 1;
      tokens = tokens.slice(i + 1);
    } else if (word === "command") {
      if (["-v", "-V"].includes(tokens[1]?.value ?? "")) return undefined;
      tokens = tokens.slice(1);
    } else {
      break;
    }
  }
  const first = tokens[0];
  if (!first) return undefined;
  const program = literal(first, ctx.env);
  if (program === undefined) return `\`${first.value}\` isn't a literal program name`;
  if (CLOSERS.has(program) || HEADERS.has(program)) return undefined;

  if (program.includes("/")) {
    if (trustedScript(program, ctx)) return trustedScriptViolation(tokens, ctx);
    return `\`${program}\` is not a trusted collector script (${ctx.trusted.join(", ") || "none"})`;
  }
  if (SHELLS.has(program)) {
    const flag = tokens.findIndex((t, i) => i > 0 && /^-[^-]*c/.test(t.value));
    if (flag >= 0) {
      const payload = tokens[flag + 1];
      const script = payload ? literal(payload, ctx.env) : undefined;
      if (script === undefined) return `\`${program} -c\` with a payload that isn't literal`;
      return bashViolationIn(script, { ...ctx, depth: ctx.depth + 1 });
    }
    const script = tokens.slice(1).find((t) => !t.value.startsWith("-"));
    const scriptPath = script ? literal(script, ctx.env) : undefined;
    if (scriptPath && trustedScript(scriptPath, ctx)) return trustedScriptViolation(tokens.slice(1), ctx);
    return `\`${program}\` runs only \`-c '<command>'\` or a trusted collector script`;
  }
  if (!PROGRAMS.has(program)) {
    return `\`${program}\` is not available to background collectors; they read with git, gh, slackcli, ldcli, acli, rg, fd, jq and text tools`;
  }
  const blocked = CLI_BLOCKED_FLAGS[program];
  if (blocked && tokens.some((t) => blocked.test(t.value))) return `\`${program}\` pointed at another server, credential or browser`;
  return programViolation(program, tokens, ctx);
}

const REDIRECTS = new Set([">", ">>", "<"]);

function bashViolationIn(command: string, ctx: Context): string | undefined {
  if (ctx.depth > 6) return "command nests shells too deeply to check";
  // parseSegments reads `&>` as a background `&` and `<>` as an input `<`; check
  // `&>file`, `&>>file` and the read-write `<>file` as the write redirects they are.
  // Only this checked copy changes, so quoted text loses nothing.
  const segments = parseSegments(stripHeredocs(command).replace(/&>(>?)/g, " >$1").replace(/<>/g, " >"));
  if (!segments) return "command could not be parsed";

  // Join redirect targets back to their command: `cmd > out arg` is one command.
  type Command = { tokens: Token[]; depth: number };
  const commands: Command[] = [];
  const cwdByDepth = new Map<number, string | undefined>([[0, ctx.cwd]]);
  let previous: (typeof segments)[number] | undefined;
  let current: Command | undefined;

  for (const segment of segments) {
    let tokens = segment.tokens;
    const separator = previous?.separatorAfter;
    const sameDepth = previous !== undefined && previous.subshellDepth === segment.subshellDepth;
    const target = tokens[0];
    const isRedirect =
      sameDepth && current && target &&
      (REDIRECTS.has(separator ?? "") || (separator === "&" && SAFE_TARGETS.has(target.value)));
    if (isRedirect && current) {
      if (separator === ">" || separator === ">>" || separator === "&") {
        const cwd = cwdByDepth.get(segment.subshellDepth);
        const violation = pathViolation(target, { ...ctx, cwd }, "redirect");
        if (violation) return violation;
      }
      current.tokens.push(...tokens.slice(1));
    } else {
      current = { tokens: [...tokens], depth: segment.subshellDepth };
      commands.push(current);
    }
    // `cmd 2>file` leaves the fd number on the command.
    if (REDIRECTS.has(segment.separatorAfter ?? "") && current.tokens.at(-1) && /^\d+$/.test(current.tokens.at(-1)!.value)) {
      current.tokens.pop();
    }
    previous = segment;
    tokens = [];
  }

  for (const command of commands) {
    if (!cwdByDepth.has(command.depth)) cwdByDepth.set(command.depth, cwdByDepth.get(command.depth - 1) ?? ctx.cwd);
    const local: Context = { ...ctx, cwd: cwdByDepth.get(command.depth) };
    const violation = commandViolation(command.tokens, local);
    if (violation) return violation;
    cwdByDepth.set(command.depth, local.cwd);
  }
  return undefined;
}

export function bashViolation(
  command: string,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return bashViolationIn(command, {
    cwd,
    roots: writeRoots(env),
    trusted: envList(env.WORKBENCH_INTEL_TRUSTED_COMMANDS),
    env,
    depth: 0,
  });
}

export function toolViolation(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!TOOLS.has(toolName)) return `the \`${toolName}\` tool is not available to background collectors`;
  if (toolName === "bash") return bashViolation(String(input.command ?? ""), cwd, env);
  if (toolName === "write" || toolName === "edit") {
    const roots = writeRoots(env);
    const target = String(input.path ?? "");
    if (!isWritable(target, cwd, roots)) return `\`${target}\` is outside this collector's write roots (${roots.join(", ")})`;
  }
  return undefined;
}

export default function workbenchIntelGuard(pi: ExtensionAPI): void {
  // The collector refuses a run whose Pi never loaded this guard.
  const runDir = process.env.WORKBENCH_INTEL_RUN_DIR;
  if (runDir) {
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, "guard-loaded.json"),
      JSON.stringify({ pid: process.pid, write_roots: writeRoots(), trusted: envList(process.env.WORKBENCH_INTEL_TRUSTED_COMMANDS) }) + "\n",
    );
  }
  pi.on("tool_call", async (event, ctx) => {
    const violation = toolViolation(event.toolName, event.input as Record<string, unknown>, ctx.cwd);
    if (!violation) return undefined;
    return {
      block: true,
      reason: `Blocked for an unattended Workbench collector: ${violation}. Collect evidence and write only this collector's files.`,
    };
  });
}
