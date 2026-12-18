// Capability guard for unattended Workbench collectors (`workbench-intel`).
//
// Not auto-discovered: collectors load it explicitly with `pi -e`, alongside
// `--no-extensions --no-mcp --tools read,bash,edit,write`. It keeps a
// background scan to collecting: reads anywhere, writes only under the
// collector's write roots, and no outward or agent-starting commands (pushes,
// commits, PR/Slack/LaunchDarkly/Jira writes, hc, nested agents, notifications).
// It parses commands with permission-gate's shell parser; code run inside a
// script or interpreter (`python3 -c`, a skill's gather script) is not
// inspected, so this is a policy guard rather than a sandbox.
//
// WORKBENCH_INTEL_WRITE_ROOTS: colon-separated directories the collector may
// write. Temporary directories are always writable.

import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseSegments, type Token } from "../permission-gate.ts";

const TOOLS = new Set(["read", "bash", "edit", "write", "grep", "find", "ls"]);
const LEADING_WORDS = new Set(["do", "then", "else", "elif", "{", "!", "time", "nohup", "command", "exec", "builtin"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish"]);

// Programs that act outward, start agents or touch the desktop.
const BLOCKED_PROGRAMS = new Set([
  "hc",
  "herdr",
  "herdr-core",
  "hc-layout",
  "pi",
  "claude",
  "codex",
  "opencode",
  "spawn-worker",
  "message-worker",
  "pi-questions",
  "workbench-intel",
  "osascript",
  "open",
  "apple",
  "shortcuts",
  "terminal-notifier",
  "sudo",
  "launchctl",
  "dot",
  "ssh",
  "scp",
  "sftp",
  "kill",
  "pkill",
  "killall",
]);

const GIT_READ = new Set([
  "log",
  "show",
  "diff",
  "status",
  "fetch",
  "rev-parse",
  "blame",
  "ls-files",
  "ls-tree",
  "grep",
  "cat-file",
  "merge-base",
  "describe",
  "for-each-ref",
  "shortlog",
  "rev-list",
  "name-rev",
  "whatchanged",
  "range-diff",
]);
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

const GH_READ: Record<string, Set<string> | "any"> = {
  pr: new Set(["view", "list", "diff", "checks", "status"]),
  issue: new Set(["view", "list", "status"]),
  run: new Set(["view", "list"]),
  release: new Set(["view", "list"]),
  repo: new Set(["view", "list"]),
  workflow: new Set(["view", "list"]),
  search: "any",
  auth: new Set(["status"]),
};

// CLIs whose subcommands name their verb: slackcli, ldcli, acli.
const VERB_CLIS = new Set(["slackcli", "ldcli", "acli"]);
const READ_VERBS = new Set([
  "list",
  "read",
  "get",
  "view",
  "search",
  "unread",
  "whoami",
  "history",
  "info",
  "show",
  "comments",
  "sections",
]);
const WRITE_VERBS = new Set([
  "add",
  "remove",
  "create",
  "edit",
  "update",
  "delete",
  "send",
  "post",
  "reply",
  "react",
  "unreact",
  "upload",
  "set",
  "set-default",
  "login",
  "login-browser",
  "login-auto",
  "logout",
  "migrate-secrets",
  "archive",
  "unarchive",
  "invite",
  "kick",
  "join",
  "leave",
  "mark",
  "pin",
  "unpin",
  "schedule",
  "sync",
  "patch",
  "rename",
  "transition",
  "assign",
  "comment",
  "toggle",
  "approve",
  "setup",
  "quickstart",
  "signup",
  "dev-server",
  "replace",
  "move",
  "clone",
]);

// File commands whose operands are written (all) or whose last operand is the destination.
const WRITES_ALL_OPERANDS = new Set(["rm", "rmdir", "touch", "mkdir", "tee", "truncate", "mv", "unlink"]);
const WRITES_LAST_OPERAND = new Set(["cp", "ln", "install", "rsync"]);
const SAFE_REDIRECT_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"]);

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

export function writeRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = (env.WORKBENCH_INTEL_WRITE_ROOTS ?? "").split(":").filter(Boolean);
  const temp = [os.tmpdir(), "/tmp", env.TMPDIR ?? ""].filter(Boolean);
  return [...new Set([...configured, ...temp].map(realish))];
}

export function isWritable(target: string, cwd: string, roots: string[]): boolean {
  if (SAFE_REDIRECT_TARGETS.has(target)) return true;
  const resolved = realish(path.resolve(cwd, target));
  return roots.some((root) => resolved === root || resolved.startsWith(root + path.sep));
}

// Expand ~ and simple $VAR / ${VAR}; undefined when the value can't be known.
function expandPath(token: Token, env: NodeJS.ProcessEnv): string | undefined {
  let value = token.value;
  if (!token.quoted && (value === "~" || value.startsWith("~/"))) value = os.homedir() + value.slice(1);
  if (!token.expandable) return value;
  let unknown = false;
  const expanded = value.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_match, name: string) => {
    const found = env[name];
    if (found === undefined) unknown = true;
    return found ?? "";
  });
  return unknown || expanded.includes("<dynamic-substitution>") ? undefined : expanded;
}

function stripPrefix(tokens: Token[]): Token[] {
  let start = 0;
  while (start < tokens.length) {
    const word = tokens[start].value;
    if (LEADING_WORDS.has(word) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      start += 1;
    } else if (word === "env") {
      start += 1;
      while (start < tokens.length && (tokens[start].value.startsWith("-") || tokens[start].value.includes("="))) {
        if (["-u", "-C", "-S", "-P"].includes(tokens[start].value)) start += 1;
        start += 1;
      }
    } else if (word === "timeout" || word === "gtimeout") {
      start += 1;
      while (tokens[start]?.value.startsWith("-")) start += 1;
      start += 1;
    } else if (word === "xargs") {
      start += 1;
      while (tokens[start]?.value.startsWith("-")) {
        if (["-I", "-n", "-P", "-L", "-d", "-E", "-s"].includes(tokens[start].value)) start += 1;
        start += 1;
      }
    } else {
      break;
    }
  }
  return tokens.slice(start);
}

function gitViolation(words: string[]): string | undefined {
  let index = 1;
  while (index < words.length && words[index].startsWith("-")) {
    index += GIT_VALUE_OPTIONS.has(words[index]) ? 2 : 1;
  }
  const sub = words[index];
  if (!sub) return undefined;
  if (GIT_READ.has(sub)) return undefined;
  return `\`git ${sub}\` changes a repository; collectors read history with git log/show/diff and fetch only. The runner commits the collector's own files.`;
}

function optionValue(words: string[], names: string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    for (const name of names) {
      if (word === name) values.push(words[i + 1] ?? "");
      else if (name.startsWith("--") && word.startsWith(name + "=")) values.push(word.slice(name.length + 1));
      else if (!name.startsWith("--") && word.startsWith(name) && word.length > name.length)
        values.push(word.slice(name.length));
    }
  }
  return values;
}

function ghViolation(words: string[]): string | undefined {
  const group = words[1];
  const action = words[2];
  if (group === "api") {
    const methods = optionValue(words, ["-X", "--method"]);
    if (methods.some((method) => method.toUpperCase() !== "GET")) return "`gh api` with a write method";
    const fields = optionValue(words, ["-f", "-F", "--field", "--raw-field", "--input"]);
    if (fields.length === 0) return undefined;
    const graphql = words.slice(2).some((word) => word === "graphql");
    if (graphql && !fields.some((field) => /\bmutation\b/i.test(field))) return undefined;
    return "`gh api` with request fields sends a write";
  }
  const allowed = group ? GH_READ[group] : undefined;
  if (allowed === "any") return undefined;
  if (allowed && action && allowed.has(action)) return undefined;
  return `\`gh ${[group, action].filter(Boolean).join(" ")}\` is not a read; collectors use gh pr view/list/diff, gh search, gh run view and GET gh api`;
}

function verbCliViolation(name: string, words: string[]): string | undefined {
  const operands = words.slice(1).filter((word) => !word.startsWith("-"));
  const write = operands.find((word) => WRITE_VERBS.has(word));
  if (write) return `\`${name} … ${write}\` writes; collectors only read`;
  if (!operands.some((word) => READ_VERBS.has(word))) return `\`${name}\` without a read verb (list, read, get, view, search)`;
  return undefined;
}

function curlViolation(name: string, words: string[]): string | undefined {
  if (name === "curl") {
    const methods = optionValue(words, ["-X", "--request"]);
    if (methods.some((method) => !["GET", "HEAD"].includes(method.toUpperCase()))) return "`curl` with a write method";
    if (words.some((word) => /^(-d|--data|--data-\w+|-F|--form|--form-string|-T|--upload-file|--json)(=|$)/.test(word) || /^-[dFT]./.test(word)))
      return "`curl` sending a request body";
  }
  if (name === "wget" && words.some((word) => /^--(post-data|post-file|method|body-data|body-file)/.test(word)))
    return "`wget` sending a request body";
  return undefined;
}

type Context = { cwd: string | undefined; roots: string[]; env: NodeJS.ProcessEnv };

function pathViolation(token: Token, ctx: Context, what: string): string | undefined {
  const value = expandPath(token, ctx.env);
  if (value === undefined) return `${what} \`${token.value}\` can't be resolved; use a literal path under a write root`;
  if (SAFE_REDIRECT_TARGETS.has(value) || /^&?\d+$/.test(value)) return undefined;
  if (!path.isAbsolute(value) && ctx.cwd === undefined)
    return `${what} \`${token.value}\` is relative to an unknown directory; use an absolute path`;
  if (isWritable(value, ctx.cwd ?? "/", ctx.roots)) return undefined;
  return `${what} \`${value}\` is outside this collector's write roots (${ctx.roots.join(", ")})`;
}

function fileWriteViolation(name: string, tokens: Token[], ctx: Context): string | undefined {
  const operands = tokens.slice(1).filter((token) => !token.value.startsWith("-"));
  const targets = WRITES_ALL_OPERANDS.has(name) ? operands : operands.slice(-1);
  for (const target of targets) {
    const violation = pathViolation(target, ctx, `\`${name}\` target`);
    if (violation) return violation;
  }
  return undefined;
}

export function bashViolation(
  command: string,
  cwd: string | undefined,
  roots: string[],
  env: NodeJS.ProcessEnv = process.env,
  depth = 0,
): string | undefined {
  if (depth > 6) return "command nests shells too deeply to check";
  const segments = parseSegments(command);
  if (!segments) return "command could not be parsed";
  const ctx: Context = { cwd, roots, env };
  let previousSeparator: string | undefined;

  for (const segment of segments) {
    const redirectTarget = previousSeparator === ">" || previousSeparator === ">>";
    previousSeparator = segment.separatorAfter;
    if (segment.tokens.length === 0) continue;

    if (redirectTarget) {
      const violation = pathViolation(segment.tokens[0], ctx, "redirect");
      if (violation) return violation;
      continue;
    }

    const tokens = stripPrefix(segment.tokens);
    const words = tokens.map((token) => token.value);
    const name = words[0]?.split("/").at(-1);
    if (!name) continue;

    if (BLOCKED_PROGRAMS.has(name)) return `\`${name}\` acts outside a background collection`;
    if (name === "git") {
      const violation = gitViolation(words);
      if (violation) return violation;
    } else if (name === "gh") {
      const violation = ghViolation(words);
      if (violation) return violation;
    } else if (VERB_CLIS.has(name)) {
      const violation = verbCliViolation(name, words);
      if (violation) return violation;
    } else if (name === "curl" || name === "wget") {
      const violation = curlViolation(name, words);
      if (violation) return violation;
    } else if (WRITES_ALL_OPERANDS.has(name) || WRITES_LAST_OPERAND.has(name)) {
      const violation = fileWriteViolation(name, tokens, ctx);
      if (violation) return violation;
    } else if (name === "sed" && words.some((word) => /^-[^-]*i/.test(word) || word.startsWith("--in-place"))) {
      const violation = fileWriteViolation("sed -i", tokens, ctx);
      if (violation) return violation;
    } else if (name === "find") {
      if (words.includes("-delete")) return "`find -delete` removes files; collectors only read";
      const exec = words.findIndex((word) => ["-exec", "-execdir", "-ok", "-okdir"].includes(word));
      if (exec >= 0) {
        const end = words.findIndex((word, index) => index > exec && (word === ";" || word === "+"));
        const program = words.slice(exec + 1, end < 0 ? undefined : end).map((word) => JSON.stringify(word));
        const nested = bashViolation(program.join(" "), ctx.cwd, roots, env, depth + 1);
        if (nested) return nested;
      }
    } else if (name === "cd") {
      const target = tokens[1];
      const value = target ? expandPath(target, env) : os.homedir();
      ctx.cwd = value === undefined ? undefined : path.resolve(ctx.cwd ?? "/", value);
    }

    if (SHELLS.has(name) || name === "eval") {
      const flag = words.findIndex((word, index) => index > 0 && /^-[^-]*c/.test(word));
      const payload = name === "eval" ? words.slice(1).join(" ") : flag >= 0 ? words[flag + 1] : undefined;
      if (payload !== undefined) {
        const nested = bashViolation(payload, ctx.cwd, roots, env, depth + 1);
        if (nested) return nested;
      }
    }
  }
  return undefined;
}

export function toolViolation(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!TOOLS.has(toolName)) return `the \`${toolName}\` tool is not available to background collectors`;
  const roots = writeRoots(env);
  if (toolName === "bash") return bashViolation(String(input.command ?? ""), cwd, roots, env);
  if (toolName === "write" || toolName === "edit") {
    const target = String(input.path ?? "");
    if (!isWritable(target, cwd, roots)) return `\`${target}\` is outside this collector's write roots (${roots.join(", ")})`;
  }
  return undefined;
}

export default function workbenchIntelGuard(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event, ctx) => {
    const violation = toolViolation(event.toolName, event.input as Record<string, unknown>, ctx.cwd);
    if (!violation) return undefined;
    return {
      block: true,
      reason: `Blocked for an unattended Workbench collector: ${violation}. Collect evidence and write only this collector's files.`,
    };
  });
}
