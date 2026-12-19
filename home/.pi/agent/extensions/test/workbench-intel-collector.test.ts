import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import workbenchIntelCollector, {
  type Config,
  type Exec,
  TOOL_NAMES,
  TOOLS,
  configFromEnv,
  runTool,
} from "../workbench-intel/collector.ts";

// Synthetic layout: a Workbench worktree whose changes/ is writable, a run dir,
// meeting recordings, a local clone, and a file outside every root.
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wi-collector-")));
process.on("exit", () => fs.rmSync(base, { recursive: true, force: true }));
const workbench = path.join(base, "workbench");
const changes = path.join(workbench, "changes");
const runDir = path.join(base, "run");
const meetings = path.join(base, "meetings");
const clone = path.join(base, "repo");
const secret = path.join(base, "secret.txt");
for (const dir of [changes, runDir, meetings, clone]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(workbench, "people.md"), "# People\nAlex\n");
fs.writeFileSync(path.join(changes, "efforts.md"), "---\nCovers-Through: 2026-12-18T17:00:00Z\n---\n");
fs.writeFileSync(path.join(runDir, "dossier.md"), Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join("\n"));
fs.writeFileSync(secret, "token\n");
fs.symlinkSync(secret, path.join(workbench, "link-out.txt"));
fs.symlinkSync(base, path.join(changes, "escape"));

const env = {
  WORKBENCH_INTEL_READ_ROOTS: `${workbench}:${runDir}:${meetings}`,
  WORKBENCH_INTEL_WRITE_ROOTS: changes,
  WORKBENCH_INTEL_GIT_REPOS: `repo=${clone}`,
  WORKBENCH_INTEL_SLACK_READER: "/skills/slack/scripts/read-conversation",
  WORKBENCH_INTEL_GITHUB_REPO: "owner/default",
};

type Call = { command: string; args: string[]; cwd?: string };
function harness(result = { code: 0, stdout: "ok", stderr: "" }): { config: Config; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd });
    return result;
  };
  return { config: configFromEnv(env, workbench, exec), calls };
}

async function rejects(name: string, params: unknown, pattern: RegExp, config = harness().config): Promise<void> {
  await assert.rejects(runTool(name, params, config), pattern, `${name} ${JSON.stringify(params)}`);
}

test("declares exactly the collector tools and no shell or built-in file tools", () => {
  assert.deepEqual(TOOLS.map((t) => t.name), [...TOOL_NAMES]);
  for (const name of ["bash", "read", "write", "edit", "grep", "find", "ls", "codemode"]) {
    assert.ok(!(TOOL_NAMES as readonly string[]).includes(name), name);
  }
});

test("read_file reads under the read roots, in pages", async () => {
  const { config } = harness();
  assert.match(await runTool("read_file", { path: "people.md" }, config), /^1\t# People\n2\tAlex/);
  const page = await runTool("read_file", { path: path.join(runDir, "dossier.md"), offset: 2001, limit: 5 }, config);
  assert.match(page, /^2001\tline 2001\n/);
  assert.match(page, /continue with offset 2006/);
});

test("read_file refuses files outside the roots, including through symlinks", async () => {
  await rejects("read_file", { path: secret }, /outside the readable directories/);
  await rejects("read_file", { path: "link-out.txt" }, /outside the readable directories/);
  await rejects("read_file", { path: "changes/escape/secret.txt" }, /outside the readable directories/);
  await rejects("read_file", { path: "../secret.txt" }, /outside the readable directories/);
  await rejects("read_file", { path: path.join(os.homedir(), ".ssh/id_ed25519") }, /outside the readable directories/);
});

test("write_file and edit_file write only inside the write roots", async () => {
  const { config } = harness();
  await runTool("write_file", { path: "changes/2026-12-18-1300.md", content: "# Report\n" }, config);
  assert.equal(fs.readFileSync(path.join(changes, "2026-12-18-1300.md"), "utf8"), "# Report\n");
  await runTool("edit_file", { path: "changes/efforts.md", old_text: "17:00:00Z", new_text: "18:00:00Z" }, config);
  assert.match(fs.readFileSync(path.join(changes, "efforts.md"), "utf8"), /18:00:00Z/);

  await rejects("write_file", { path: "people.md", content: "x" }, /outside the writable directories/);
  await rejects("write_file", { path: "changes/../people.md", content: "x" }, /outside the writable directories/);
  await rejects("write_file", { path: "changes/escape/secret.txt", content: "x" }, /outside the writable directories/);
  await rejects("write_file", { path: changes, content: "x" }, /outside the writable directories/);
  await rejects("write_file", { path: path.join(runDir, "x"), content: "x" }, /outside the writable directories/);
  await rejects("edit_file", { path: "people.md", old_text: "Alex", new_text: "x" }, /outside the writable directories/);
  await rejects("edit_file", { path: "changes/efforts.md", old_text: "-", new_text: "x" }, /must match exactly once/);
  assert.equal(fs.readFileSync(secret, "utf8"), "token\n");
  assert.equal(fs.readFileSync(path.join(workbench, "people.md"), "utf8"), "# People\nAlex\n");
});

test("service reads use a fixed argv with values after the options", async () => {
  const cases: [string, unknown, Call][] = [
    ["github_pr", { number: 12 }, { command: "gh", args: ["pr", "view", "12", "--repo", "owner/default", "--json",
      "number,title,body,author,state,isDraft,createdAt,mergedAt,closedAt,url,baseRefName,headRefName,labels,files,comments"] }],
    ["github_pr", { number: 3, repo: "owner/other", diff: true }, { command: "gh", args: ["pr", "diff", "3", "--repo", "owner/other"] }],
    ["github_search_prs", { query: "repo:o/r widget is:merged" }, { command: "gh", args: ["search", "prs", "--limit", "30", "--json",
      "number,title,repository,state,url,createdAt,closedAt,author", "--", "repo:o/r widget is:merged"] }],
    ["git_log", { range: "origin/main~5..origin/main", paths: ["docs/adr"] }, { command: "git", cwd: clone, args: ["--no-pager", "-c",
      "color.ui=never", "log", "--no-decorate", "--date=short", "--format=%h %ad %an %s", "-n", "50", "--end-of-options",
      "origin/main~5..origin/main", "--", "docs/adr"] }],
    ["git_show", { rev: "abc1234", stat: true }, { command: "git", cwd: clone, args: ["--no-pager", "-c", "color.ui=never", "show",
      "--no-ext-diff", "--no-textconv", "--stat", "--end-of-options", "abc1234", "--"] }],
    ["git_file", { rev: "origin/main", path: "docs/adr/0001.md" }, { command: "git", cwd: clone, args: ["--no-pager", "-c",
      "color.ui=never", "show", "--no-textconv", "--end-of-options", "origin/main:docs/adr/0001.md"] }],
    ["launchdarkly_flag", { project: "proj", flag: "new-page" }, { command: "ldcli", args: ["flags", "get", "--project", "proj",
      "--flag", "new-page", "--env", "production", "--output", "json"] }],
    ["slack_conversation", { channel: "C0123ABCD", thread_ts: "1766000000.123456" }, { command:
      "/skills/slack/scripts/read-conversation", args: ["C0123ABCD", "1766000000.123456"] }],
    ["slack_search", { query: "in:#general widget", limit: 500 }, { command: "slackcli", args: ["search", "messages", "--json", "--limit", "100",
      "--fields", "ts,user,username,text,channel.name,channel.id,permalink", "--", "in:#general widget"] }],
    ["jira_issue", { key: "ABC-123" }, { command: "acli", args: ["jira", "workitem", "view", "ABC-123", "--json"] }],
  ];
  for (const [name, params, expected] of cases) {
    const { config, calls } = harness();
    assert.equal(await runTool(name, params, config), "ok");
    assert.deepEqual(calls, [{ cwd: undefined, ...expected }], name);
  }
});

test("file searches run rg on a read root with the pattern as a value", async () => {
  const { config, calls } = harness({ code: 1, stdout: "", stderr: "" });
  assert.equal(await runTool("search_files", { pattern: "--pre=sh", path: meetings, ignore_case: true }, config), "(no matches)");
  assert.deepEqual(calls[0], { command: "rg", cwd: meetings, args: ["--no-config", "--line-number", "--with-filename", "--max-columns",
    "400", "--max-count", "20", "--ignore-case", "--regexp", "--pre=sh", "--", meetings] });
  await runTool("list_files", { path: "changes", glob: "*.md" }, config);
  assert.deepEqual(calls[1], { command: "rg", cwd: changes, args: ["--no-config", "--files", "--glob", "*.md", "--", changes] });
  await rejects("search_files", { pattern: "x", path: base }, /outside the readable directories/);
  await rejects("list_files", { path: "/" }, /outside the readable directories/);
});

test("values that could become options, hosts or commands are refused", async () => {
  for (const [name, params] of [
    ["github_pr", { number: "12 --web" }],
    ["github_pr", { number: -1 }],
    ["github_pr", { number: 1, repo: "evil.example.com/owner/repo" }],
    ["github_pr", { number: 1, repo: "--hostname=evil" }],
    ["github_search_prs", { query: "--web" }],
    ["git_log", { range: "--output=/tmp/x" }],
    ["git_log", { range: "HEAD", paths: ["../outside"] }],
    ["git_show", { rev: "-p" }],
    ["git_show", { rev: "HEAD;rm" }],
    ["git_file", { rev: "HEAD", path: "--help" }],
    ["git_log", { range: "HEAD", repo: "/tmp/planted" }],
    ["launchdarkly_flag", { project: "--base-uri", flag: "x" }],
    ["launchdarkly_flag", { project: "p", flag: "f", env: "a b" }],
    ["slack_conversation", { channel: "--token=x" }],
    ["slack_conversation", { channel: "C0123ABCD", thread_ts: "1; x" }],
    ["slack_search", { query: "-h" }],
    ["jira_issue", { key: "ABC-1 --web" }],
  ] as [string, unknown][]) {
    const { config, calls } = harness();
    await assert.rejects(runTool(name, params, config), /invalid|unknown repo/, `${name} ${JSON.stringify(params)}`);
    assert.equal(calls.length, 0, name);
  }
});

test("a failed read reports the program's error and long output is capped", async () => {
  await rejects("github_pr", { number: 1 }, /gh exited 1: HTTP 404/, harness({ code: 1, stdout: "", stderr: "HTTP 404" }).config);
  const big = await runTool("jira_issue", { key: "ABC-1" }, harness({ code: 0, stdout: "x".repeat(70_000), stderr: "" }).config);
  assert.match(big, /\[truncated at 60000 characters of 70000; narrow the request\]$/);
  const none = configFromEnv({ ...env, WORKBENCH_INTEL_SLACK_READER: "" }, workbench, harness().config.exec);
  await rejects("slack_conversation", { channel: "C0123ABCD" }, /isn't configured/, none);
  const noRepo = configFromEnv({ ...env, WORKBENCH_INTEL_GITHUB_REPO: "" }, workbench, harness().config.exec);
  await rejects("github_pr", { number: 1 }, /no default repository/, noRepo);
});

test("the extension registers its tools, records that it loaded and refuses every other tool", async () => {
  const registered: string[] = [];
  let handler: ((event: { toolName: string }) => Promise<unknown>) | undefined;
  const saved = { ...process.env };
  Object.assign(process.env, env, { WORKBENCH_INTEL_RUN_DIR: runDir });
  try {
    workbenchIntelCollector({
      registerTool: (tool: { name: string }) => registered.push(tool.name),
      on: (_event: string, fn: typeof handler) => (handler = fn),
    } as never);
  } finally {
    process.env = saved;
  }
  assert.deepEqual(registered, [...TOOL_NAMES]);
  const marker = JSON.parse(fs.readFileSync(path.join(runDir, "tools-loaded.json"), "utf8"));
  assert.deepEqual(marker.write_roots, [changes]);
  assert.equal(await handler!({ toolName: "read_file" }), undefined);
  for (const name of ["bash", "write", "AskClaude", "watch_pr"]) {
    assert.deepEqual(await handler!({ toolName: name }), {
      block: true,
      reason: `Blocked for an unattended Workbench collector: the \`${name}\` tool is not available.`,
    });
  }
});

test("WORKBENCH_INTEL_TOOLS registers and allows only the collector's subset", async () => {
  const registered: string[] = [];
  let handler: ((event: { toolName: string }) => Promise<unknown>) | undefined;
  const subsetRun = path.join(base, "subset-run");
  const saved = { ...process.env };
  Object.assign(process.env, env, { WORKBENCH_INTEL_RUN_DIR: subsetRun, WORKBENCH_INTEL_TOOLS: "read_file, write_file" });
  try {
    workbenchIntelCollector({
      registerTool: (tool: { name: string }) => registered.push(tool.name),
      on: (_event: string, fn: typeof handler) => (handler = fn),
    } as never);
  } finally {
    process.env = saved;
  }
  assert.deepEqual(registered, ["read_file", "write_file"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(subsetRun, "tools-loaded.json"), "utf8")).tools, ["read_file", "write_file"]);
  assert.equal(await handler!({ toolName: "write_file" }), undefined);
  for (const name of ["github_pr", "slack_search", "jira_issue", "bash"]) {
    assert.equal((await handler!({ toolName: name }) as { block: boolean }).block, true, name);
  }
});

test("an unknown WORKBENCH_INTEL_TOOLS name fails before the extension records that it loaded", () => {
  const unknownRun = path.join(base, "unknown-run");
  const saved = { ...process.env };
  Object.assign(process.env, env, { WORKBENCH_INTEL_RUN_DIR: unknownRun, WORKBENCH_INTEL_TOOLS: "read_file,bash" });
  try {
    assert.throws(() => workbenchIntelCollector({ registerTool: () => {}, on: () => {} } as never), /unknown tools: bash/);
  } finally {
    process.env = saved;
  }
  assert.equal(fs.existsSync(path.join(unknownRun, "tools-loaded.json")), false);
});
