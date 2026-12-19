// Tools for unattended Workbench collectors (`workbench-intel`).
//
// Not auto-discovered: a collector loads it with `pi -e` and declares only these
// tools with `--tools`, so the model has no shell and no built-in file tools.
// Each tool is a bounded, data-only operation: file reads under fixed read
// roots, file writes under fixed write roots, and read requests made with a
// fixed argv (no shell) to gh, git, ldcli, slackcli, acli and the Slack skill's
// reader script. The model supplies only validated values, never flags or
// commands. Without this extension the model has no tools at all.
//
// Configuration (set by the collector, never by the model):
//   WORKBENCH_INTEL_READ_ROOTS    colon-separated directories read_file, list_files and search_files may read
//   WORKBENCH_INTEL_WRITE_ROOTS   colon-separated directories write_file and edit_file may write
//   WORKBENCH_INTEL_GIT_REPOS     colon-separated name=path local clones for git_log, git_show and git_file
//   WORKBENCH_INTEL_SLACK_READER  the Slack skill's read-conversation script
//   WORKBENCH_INTEL_GITHUB_REPO   owner/name github_pr reads when no repo is given
//   WORKBENCH_INTEL_RUN_DIR       where the extension records that it loaded
//   WORKBENCH_INTEL_TOOLS         comma-separated subset of the tools to register; all of them when unset

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";

export const TOOL_NAMES = [
  "read_file",
  "list_files",
  "search_files",
  "write_file",
  "edit_file",
  "github_pr",
  "github_search_prs",
  "git_log",
  "git_show",
  "git_file",
  "launchdarkly_flag",
  "slack_conversation",
  "slack_search",
  "jira_issue",
] as const;

const OUTPUT_LIMIT = 60_000;
const READ_LINES = 2_000;
const EXEC_TIMEOUT_MS = 90_000;

export type ExecResult = { code: number; stdout: string; stderr: string };
export type Exec = (command: string, args: string[], options: { cwd?: string }) => Promise<ExecResult>;

export class ToolError extends Error {}

// argv only, never a shell.
const defaultExec: Exec = (command, args, options) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { cwd: options.cwd, timeout: EXEC_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, env: process.env },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr || (error && code === -1 ? error.message : "")) });
      },
    );
  });

async function output(config: Config, command: string, args: string[], cwd?: string, empty?: number): Promise<string> {
  const result = await config.exec(command, args, { cwd });
  if (result.code === 0) return cap(result.stdout);
  if (empty !== undefined && result.code === empty) return "(no matches)";
  throw new ToolError(`${path.basename(command)} exited ${result.code}: ${result.stderr.trim().slice(0, 2000) || "no error output"}`);
}

// --- paths ------------------------------------------------------------------

function realish(target: string): string {
  // Resolve symlinks on the longest existing prefix, so a link can't lead outside a root.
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

function roots(value: string | undefined): string[] {
  return [...new Set((value ?? "").split(":").filter(Boolean).map(realish))];
}

function within(target: string, list: string[]): boolean {
  return list.some((root) => target === root || target.startsWith(root + path.sep));
}

export type Config = {
  cwd: string;
  readRoots: string[];
  writeRoots: string[];
  gitRepos: Map<string, string>;
  slackReader?: string;
  githubRepo?: string;
  exec: Exec;
};

export function configFromEnv(env: NodeJS.ProcessEnv, cwd: string, exec: Exec = defaultExec): Config {
  const writeRoots = roots(env.WORKBENCH_INTEL_WRITE_ROOTS);
  const gitRepos = new Map<string, string>();
  for (const entry of (env.WORKBENCH_INTEL_GIT_REPOS ?? "").split(":").filter(Boolean)) {
    const [name, repo] = entry.split("=");
    if (name && repo) gitRepos.set(name, realish(repo));
  }
  return {
    cwd,
    readRoots: [...new Set([...roots(env.WORKBENCH_INTEL_READ_ROOTS), ...writeRoots])],
    writeRoots,
    gitRepos,
    slackReader: env.WORKBENCH_INTEL_SLACK_READER || undefined,
    githubRepo: env.WORKBENCH_INTEL_GITHUB_REPO || undefined,
    exec,
  };
}

function readable(config: Config, input: string): string {
  const target = realish(path.resolve(config.cwd, input));
  if (!within(target, config.readRoots)) {
    throw new ToolError(`${input} is outside the readable directories (${config.readRoots.join(", ")})`);
  }
  return target;
}

function writable(config: Config, input: string): string {
  const target = realish(path.resolve(config.cwd, input));
  if (!config.writeRoots.some((root) => target.startsWith(root + path.sep))) {
    throw new ToolError(`${input} is outside the writable directories (${config.writeRoots.join(", ")})`);
  }
  return target;
}

// --- values -----------------------------------------------------------------

function check(value: string, pattern: RegExp, what: string): string {
  if (!pattern.test(value)) throw new ToolError(`invalid ${what}: ${JSON.stringify(value)}`);
  return value;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REV = /^[A-Za-z0-9][A-Za-z0-9._/^~@{}-]*(\.\.\.?[A-Za-z0-9][A-Za-z0-9._/^~@{}-]*)?$/;
const REPO_PATH = /^(?!-)(?!.*(^|\/)\.\.(\/|$))[^\0\n]+$/;
const LD_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SLACK_CHANNEL = /^[CDG][A-Z0-9]{6,}$/;
const SLACK_TS = /^\d{9,11}\.\d{6}$/;
const JIRA_KEY = /^[A-Z][A-Z0-9_]+-\d+$/;
const QUERY = /^(?!-)[^\0\n]{1,400}$/;

function limit(value: number | undefined, fallback: number, max: number): string {
  const n = value === undefined ? fallback : Math.floor(value);
  if (!Number.isFinite(n) || n < 1) throw new ToolError("limit must be a positive number");
  return String(Math.min(n, max));
}

function cap(text: string): string {
  if (text.length <= OUTPUT_LIMIT) return text || "(no output)";
  return `${text.slice(0, OUTPUT_LIMIT)}\n\n[truncated at ${OUTPUT_LIMIT} characters of ${text.length}; narrow the request]`;
}

function gitRepo(config: Config, name: string | undefined): string {
  const key = name ?? [...config.gitRepos.keys()][0];
  const repo = key ? config.gitRepos.get(key) : undefined;
  if (!repo) throw new ToolError(`unknown repo ${JSON.stringify(name)}; known: ${[...config.gitRepos.keys()].join(", ") || "none"}`);
  return repo;
}

const GIT = ["--no-pager", "-c", "color.ui=never"];

// --- tools ------------------------------------------------------------------

type Tool = {
  name: (typeof TOOL_NAMES)[number];
  description: string;
  parameters: TSchema;
  run: (params: any, config: Config) => Promise<string>;
};

const repoParam = Type.Optional(Type.String({ description: "Local clone name; defaults to the first configured clone" }));

export const TOOLS: Tool[] = [
  {
    name: "read_file",
    description: "Read a text file under the readable directories this collector names. Returns numbered lines; use offset for long files.",
    parameters: Type.Object({
      path: Type.String({ description: "Absolute, or relative to the Workbench" }),
      offset: Type.Optional(Type.Number({ description: "First line, 1-based" })),
      limit: Type.Optional(Type.Number({ description: `Lines to read, at most ${READ_LINES}` })),
    }),
    async run(params, config) {
      const target = readable(config, params.path);
      if (!fs.statSync(target).isFile()) throw new ToolError(`${params.path} is not a file`);
      const lines = fs.readFileSync(target, "utf8").split("\n");
      const start = Math.max(1, Math.floor(params.offset ?? 1));
      const count = Math.min(READ_LINES, Math.max(1, Math.floor(params.limit ?? READ_LINES)));
      const slice = lines.slice(start - 1, start - 1 + count).map((line, i) => `${start + i}\t${line}`);
      const more = start - 1 + count < lines.length ? `\n[${lines.length} lines; continue with offset ${start + count}]` : "";
      return cap(slice.join("\n") + more);
    },
  },
  {
    name: "list_files",
    description: "List files under a readable directory, optionally filtered by a glob such as '*.md' or '2026-12-*/meeting.md'.",
    parameters: Type.Object({
      path: Type.String(),
      glob: Type.Optional(Type.String()),
    }),
    async run(params, config) {
      const dir = readable(config, params.path);
      const args = ["--no-config", "--files"];
      if (params.glob) args.push("--glob", check(params.glob, QUERY, "glob"));
      args.push("--", dir);
      return output(config, "rg", args, dir, 1);
    },
  },
  {
    name: "search_files",
    description: "Search file contents under a readable directory with a regular expression (ripgrep syntax). Use it for meeting transcripts and summaries, Workbench notes and changes/.",
    parameters: Type.Object({
      pattern: Type.String(),
      path: Type.String(),
      glob: Type.Optional(Type.String()),
      ignore_case: Type.Optional(Type.Boolean()),
      max_per_file: Type.Optional(Type.Number({ description: "Matches per file, default 20" })),
    }),
    async run(params, config) {
      const dir = readable(config, params.path);
      const args = ["--no-config", "--line-number", "--with-filename", "--max-columns", "400", "--max-count", limit(params.max_per_file, 20, 200)];
      if (params.ignore_case) args.push("--ignore-case");
      if (params.glob) args.push("--glob", check(params.glob, QUERY, "glob"));
      args.push("--regexp", check(params.pattern, /^[^\0]{1,400}$/, "pattern"), "--", dir);
      return output(config, "rg", args, dir, 1); // rg exits 1 when nothing matches
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a file under the writable directories this collector names.",
    parameters: Type.Object({ path: Type.String(), content: Type.String() }),
    async run(params, config) {
      const target = writable(config, params.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, params.content);
      return `Wrote ${params.content.length} characters to ${target}`;
    },
  },
  {
    name: "edit_file",
    description: "Replace one exact, unique piece of text in a file under the writable directories.",
    parameters: Type.Object({ path: Type.String(), old_text: Type.String(), new_text: Type.String() }),
    async run(params, config) {
      const target = writable(config, params.path);
      const text = fs.readFileSync(target, "utf8");
      const count = params.old_text === "" ? 0 : text.split(params.old_text).length - 1;
      if (count !== 1) throw new ToolError(`old_text must match exactly once in ${params.path}; it matched ${count} times`);
      fs.writeFileSync(target, text.replace(params.old_text, () => params.new_text));
      return `Edited ${target}`;
    },
  },
  {
    name: "github_pr",
    description: "Read one GitHub pull request: title, body, author, state, dates, labels, files and comments; with diff: true, its diff instead.",
    parameters: Type.Object({
      number: Type.Number(),
      repo: Type.Optional(Type.String({ description: "owner/name; defaults to the collector's repository" })),
      diff: Type.Optional(Type.Boolean()),
    }),
    async run(params, config) {
      const fallback = config.githubRepo;
      if (!params.repo && !fallback) throw new ToolError("give repo as owner/name; this collector has no default repository");
      const repo = check(params.repo ?? fallback, REPO, "repo");
      const number = check(String(params.number), /^[1-9]\d{0,7}$/, "PR number");
      const args = params.diff
        ? ["pr", "diff", number, "--repo", repo]
        : ["pr", "view", number, "--repo", repo, "--json",
           "number,title,body,author,state,isDraft,createdAt,mergedAt,closedAt,url,baseRefName,headRefName,labels,files,comments"];
      return output(config, "gh", args);
    },
  },
  {
    name: "github_search_prs",
    description: "Search GitHub pull requests with GitHub search syntax, such as 'repo:owner/name widget is:merged'.",
    parameters: Type.Object({ query: Type.String(), limit: Type.Optional(Type.Number({ description: "Default 30" })) }),
    async run(params, config) {
      const args = ["search", "prs", "--limit", limit(params.limit, 30, 100), "--json",
        "number,title,repository,state,url,createdAt,closedAt,author", "--", check(params.query, QUERY, "query")];
      return output(config, "gh", args);
    },
  },
  {
    name: "git_log",
    description: "List commits in a local clone: one line each with hash, date, author and subject. range is a revision or range such as 'origin/main~50..origin/main'.",
    parameters: Type.Object({
      range: Type.String(),
      paths: Type.Optional(Type.Array(Type.String())),
      limit: Type.Optional(Type.Number({ description: "Default 50" })),
      repo: repoParam,
    }),
    async run(params, config) {
      const repo = gitRepo(config, params.repo);
      const paths = (params.paths ?? []).map((p: string) => check(p, REPO_PATH, "path"));
      const args = [...GIT, "log", "--no-decorate", "--date=short", "--format=%h %ad %an %s", "-n", limit(params.limit, 50, 500),
        "--end-of-options", check(params.range, REV, "range"), "--", ...paths];
      return output(config, "git", args, repo);
    },
  },
  {
    name: "git_show",
    description: "Show a commit in a local clone: its message and diff, or with stat: true only the files it changed. Limit the diff with paths.",
    parameters: Type.Object({
      rev: Type.String(),
      paths: Type.Optional(Type.Array(Type.String())),
      stat: Type.Optional(Type.Boolean()),
      repo: repoParam,
    }),
    async run(params, config) {
      const repo = gitRepo(config, params.repo);
      const paths = (params.paths ?? []).map((p: string) => check(p, REPO_PATH, "path"));
      const args = [...GIT, "show", "--no-ext-diff", "--no-textconv", params.stat ? "--stat" : "--patch",
        "--end-of-options", check(params.rev, REV, "rev"), "--", ...paths];
      return output(config, "git", args, repo);
    },
  },
  {
    name: "git_file",
    description: "Read a file as committed at a revision of a local clone, such as an ADR or design doc at origin/main.",
    parameters: Type.Object({ rev: Type.String(), path: Type.String(), repo: repoParam }),
    async run(params, config) {
      const repo = gitRepo(config, params.repo);
      const spec = `${check(params.rev, REV, "rev")}:${check(params.path, REPO_PATH, "path")}`;
      return output(config, "git", [...GIT, "show", "--no-textconv", "--end-of-options", spec], repo);
    },
  },
  {
    name: "launchdarkly_flag",
    description: "Read one LaunchDarkly flag's configuration in an environment (production by default).",
    parameters: Type.Object({ project: Type.String(), flag: Type.String(), env: Type.Optional(Type.String()) }),
    async run(params, config) {
      const args = ["flags", "get", "--project", check(params.project, LD_KEY, "project"), "--flag", check(params.flag, LD_KEY, "flag"),
        "--env", check(params.env ?? "production", LD_KEY, "env"), "--output", "json"];
      return output(config, "ldcli", args);
    },
  },
  {
    name: "slack_conversation",
    description: "Read a Slack channel or DM by ID (C…, D…, G…), or one thread in it with thread_ts.",
    parameters: Type.Object({ channel: Type.String(), thread_ts: Type.Optional(Type.String()) }),
    async run(params, config) {
      if (!config.slackReader) throw new ToolError("Slack reading isn't configured for this collector");
      const args = [check(params.channel, SLACK_CHANNEL, "channel")];
      if (params.thread_ts) args.push(check(params.thread_ts, SLACK_TS, "thread_ts"));
      return output(config, config.slackReader, args);
    },
  },
  {
    name: "slack_search",
    description: "Search Slack messages with Slack search operators, such as 'in:#general widget after:2026-01-01'.",
    parameters: Type.Object({ query: Type.String(), limit: Type.Optional(Type.Number({ description: "Default 20" })) }),
    async run(params, config) {
      const args = ["search", "messages", "--json", "--limit", limit(params.limit, 20, 100),
        "--fields", "ts,user,username,text,channel.name,channel.id,permalink", "--", check(params.query, QUERY, "query")];
      return output(config, "slackcli", args);
    },
  },
  {
    name: "jira_issue",
    description: "Read one Jira work item by key, such as ABC-123.",
    parameters: Type.Object({ key: Type.String() }),
    async run(params, config) {
      return output(config, "acli", ["jira", "workitem", "view", check(params.key, JIRA_KEY, "key"), "--json"]);
    },
  },
];

export async function runTool(name: string, params: unknown, config: Config): Promise<string> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new ToolError(`unknown tool ${name}`);
  return tool.run(params, config);
}

// The collector's own subset, so a source that needs only files never has the others registered.
export function selectedTools(value: string | undefined): Tool[] {
  const names = (value ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  if (names.length === 0) return TOOLS;
  const unknown = names.filter((name) => !(TOOL_NAMES as readonly string[]).includes(name));
  if (unknown.length) throw new Error(`WORKBENCH_INTEL_TOOLS names unknown tools: ${unknown.join(", ")}`);
  return TOOLS.filter((tool) => names.includes(tool.name));
}

export default function workbenchIntelCollector(pi: ExtensionAPI): void {
  // An unknown name throws before the marker is written, so the collector discards the run.
  const tools = selectedTools(process.env.WORKBENCH_INTEL_TOOLS);
  const runDir = process.env.WORKBENCH_INTEL_RUN_DIR;
  if (runDir) {
    fs.mkdirSync(runDir, { recursive: true });
    const config = configFromEnv(process.env, process.cwd());
    fs.writeFileSync(
      path.join(runDir, "tools-loaded.json"),
      JSON.stringify({
        pid: process.pid,
        tools: tools.map((tool) => tool.name),
        read_roots: config.readRoots,
        write_roots: config.writeRoots,
      }) + "\n",
    );
  }

  for (const tool of tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      async execute(_id, params, _signal, _onUpdate, ctx) {
        try {
          const text = await tool.run(params, configFromEnv(process.env, ctx.cwd));
          return { content: [{ type: "text", text }], details: undefined };
        } catch (error) {
          if (error instanceof ToolError) throw error;
          throw new ToolError(error instanceof Error ? error.message : String(error));
        }
      },
    });
  }

  // Any other tool (a provider's own, one Pi enables by default) is refused.
  const allowed = new Set<string>(tools.map((tool) => tool.name));
  pi.on("tool_call", async (event) => {
    if (allowed.has(event.toolName)) return undefined;
    return { block: true, reason: `Blocked for an unattended Workbench collector: the \`${event.toolName}\` tool is not available.` };
  });
}
