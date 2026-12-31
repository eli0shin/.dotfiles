import assert from "node:assert/strict";
import test, { after } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { CustomMessageComponent, initTheme, SessionManager, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Container, Text, TuiAltScreen, stripTerminalSequences, visibleWidth, type Terminal, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { installActivityView } from "../compact-activity/index.ts";
import { CONTINUATION_TYPE, STATE_TYPE, planQuotaWait } from "../usage-limit-resume/state.ts";
import { chiefRole, coordinationRole, onRoleChange, prWatchHolds, setChiefRole, setErrandOwner } from "../chief-of-staff/registry.ts";
import { chiefOfStaffRole as chiefOfStaff } from "../chief-of-staff/index.ts";
import { CHIEF_OF_STAFF_ADDRESS } from "../chief-of-staff/role.ts";

import prWatch, {
  claimRoleFile,
  commandDirectory,
  commandSegments,
  commandTargets,
  isGitPushSegment,
  prIdentityKey,
  prStatusIdentity,
  pullRequestUrlFromText,
  pullRequestUrlsFromText,
  questionsLine,
  sessionStatePath,
  shouldTrackActivity,
  TERMINAL_LABEL,
  terminalLabelValue,
  userAnswerMessage,
} from "../pr-watch.ts";
import { markEnding } from "../restart/record.ts";

// git's fsmonitor daemon outlives the repo it watches, so the test repos must not start one.
const gitConfigIndex = Number(process.env.GIT_CONFIG_COUNT ?? 0);
process.env[`GIT_CONFIG_KEY_${gitConfigIndex}`] = "core.fsmonitor";
process.env[`GIT_CONFIG_VALUE_${gitConfigIndex}`] = "false";
process.env.GIT_CONFIG_COUNT = String(gitConfigIndex + 1);

// Every temporary directory lives under one root that is removed when the file's tests finish.
const tempRoot = mkdtempSync(join(tmpdir(), "pr-watch-tests-"));
after(() => rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5 }));
const tempDir = (prefix: string) => mkdtempSync(join(tempRoot, prefix));

const humanActivity = { id: 1, user: { login: "reviewer", type: "User" } };
const botActivity = { id: 2, user: { login: "review-bot[bot]", type: "Bot" } };
const codexActivity = { id: 3, user: { login: "chatgpt-codex-connector[bot]", type: "Bot" } };
const pr104Url = "https://github.com/eli0shin/repos/pull/104";
const pr105Url = "https://github.com/eli0shin/repos/pull/105";

type PrFixture = {
  number: number;
  url: string;
  branch: string;
  headSha: string;
  state: string;
  authorLogin: string;
  headRepo: string;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  mergeCommitSha?: string;
  mergedAt?: string;
  // The branch it merges into; main when unset.
  base?: string;
};

// The next harness session to start already holds the orchestrator role in
// its saved state, as the orchestrate tool leaves a session.
let nextOrchestration: string | undefined;
function startsAsOrchestrator(orchestrationId: string): void {
  nextOrchestration = orchestrationId;
}

function createHarness(options: {
  stateRoot?: string;
  sessionId?: string;
  sessionManager?: SessionManager;
  // By default a saved orchestration belongs to the harness's session, as if
  // it ran orchestrate. False models a session that never created it.
  ownsSavedOrchestrations?: boolean;
} = {}) {
  const stateRoot = options.stateRoot ?? tempDir("pr-watch-test-");
  const sessionFile = join(stateRoot, `${options.sessionId ?? "worker-session"}.jsonl`);
  // Most tests model an existing persisted conversation. Durability tests
  // supply a real SessionManager, including Pi's deferred initial writes.
  if (!options.sessionManager) writeFileSync(sessionFile, "fixture conversation\n");
  const handlers = new Map<string, (event: any, ctx: any) => Promise<void>>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
  const messageRenderers = new Map<string, MessageRenderer>();
  const tools = new Map<string, {
    parameters: { required?: string[]; properties: Record<string, unknown> };
    description: string;
    execute: (id: string, params: Record<string, string | undefined>, signal: undefined, onUpdate: undefined, ctx: any) => Promise<any>;
  }>();
  let activeTools = ["bash", "read"];
  const execCalls: Array<{ command: string; args: string[]; cwd?: string }> = [];
  // Branches checked out in other directories, such as worktrees a command cds into.
  const directoryBranches = new Map<string, string>();
  let execGate: {
    matches: (command: string, args: string[]) => boolean;
    started: () => void;
    released: Promise<void>;
    result: { code: number; stdout: string; stderr: string };
  } | undefined;
  const sentMessages: string[] = [];
  const sentMessageOptions: unknown[] = [];
  const sentMessageDetails: unknown[] = [];
  const sentMessageKinds: Array<{ customType: string; display: boolean }> = [];
  let autoDeliverMessages = true;
  const queuedMessages: Array<{ customType: string; content: string; display: boolean }> = [];
  // States saved to a session Pi does not persist, which stay in its transcript.
  const appendedStates: any[] = [];
  const notifications: string[] = [];
  // What PR Watch shows in the status bar now: the PR numbers, and everything else it has to say.
  const status = new Map<string, string | undefined>();
  // The questions widget as the editor shows it, at 100 columns; undefined when none.
  let questionsWidget: ((tui: unknown, theme: unknown) => { render(width: number): readonly string[] }) | undefined;
  let widgetCalls = 0;
  const issueComments = new Map<number, unknown[]>();
  const reviews = new Map<number, unknown[]>();
  const reviewComments = new Map<number, unknown[]>();
  const checks = new Map<number, unknown[]>();
  const runs: unknown[] = [];
  const unavailablePrs = new Set<number>();
  const prs = new Map<number, PrFixture>([
    [
      104,
      {
        number: 104,
        url: pr104Url,
        branch: "remove-collapse-command",
        headSha: "abc104",
        state: "OPEN",
        authorLogin: "eli0shin",
        headRepo: "eli0shin/repos",
        mergeable: "MERGEABLE",
      },
    ],
    [
      105,
      {
        number: 105,
        url: pr105Url,
        branch: "second-feature",
        headSha: "abc105",
        state: "OPEN",
        authorLogin: "eli0shin",
        headRepo: "eli0shin/repos",
        mergeable: "MERGEABLE",
      },
    ],
  ]);
  let intervalCallback: (() => unknown) | undefined;
  let intervalMs: number | undefined;
  let inboxCallback: (() => unknown) | undefined;
  let idle = true;
  let branchEntries: unknown[] = [];
  let currentBranch = "local-feature";
  let localSha = "tip-sha";
  let remoteBranchSha = "tip-sha";
  let repoAvailable = true;
  let selfLoginAvailable = true;
  let activitiesAvailable = true;
  let shaAvailable = true;
  let branchTipAvailable = true;
  let runsAvailable = true;
  let gitDirectory: string | undefined;
  // Pi invalidates a reloaded extension's runtime: every pi and ctx call throws.
  let stale = false;
  let seededOrchestration: string | undefined;
  const assertActive = () => {
    if (stale) throw new Error("This extension ctx is stale after session replacement or reload.");
  };

  function prNumberFromArgs(args: string[]): number | undefined {
    for (const arg of args) {
      const match = arg.match(/(?:pull\/)?(\d+)$/);
      if (match) return Number(match[1]);
    }
    return undefined;
  }

  process.env.PI_PR_WATCH_STATE_DIR = stateRoot;
  prWatch({
    on(eventName: string, handler: (event: any, ctx: any) => Promise<void>): void {
      handlers.set(eventName, handler);
    },
    registerCommand(name: string, command: { handler: (args: string, ctx: any) => Promise<void> }): void {
      commands.set(name, command);
    },
    registerTool(tool: any): void {
      tools.set(tool.name, tool);
      // Pi activates direct tools on registration.
      activeTools.push(tool.name);
    },
    getActiveTools(): string[] {
      return [...activeTools];
    },
    setActiveTools(names: string[]): void {
      activeTools = [...names];
    },
    registerMessageRenderer(customType: string, renderer: MessageRenderer): void {
      messageRenderers.set(customType, renderer);
    },
    appendEntry(_customType: string, data: unknown): void {
      assertActive();
      appendedStates.push(structuredClone(data));
      options.sessionManager?.appendCustomEntry(_customType, structuredClone(data));
    },
    sendMessage(message: { customType: string; content: string; display: boolean; details?: unknown }, deliveryOptions?: unknown): void {
      assertActive();
      sentMessages.push(message.content);
      sentMessageOptions.push(deliveryOptions);
      sentMessageDetails.push(message.details);
      sentMessageKinds.push({ customType: message.customType, display: message.display });
      if (!autoDeliverMessages) {
        queuedMessages.push(message);
        return;
      }
      options.sessionManager?.appendCustomMessageEntry(message.customType, message.content, message.display);
      branchEntries.push({
        type: "custom_message",
        customType: message.customType,
        content: message.content,
        display: message.display,
      });
      void handlers.get("turn_start")?.({}, ctx);
    },
    async exec(command: string, args: string[], execOptions?: { cwd?: string }) {
      assertActive();
      execCalls.push({ command, args, ...(execOptions?.cwd && { cwd: execOptions.cwd }) });
      if (execGate?.matches(command, args)) {
        const gate = execGate;
        execGate = undefined;
        gate.started();
        await gate.released;
        return gate.result;
      }
      if (command === "git" && gitDirectory) {
        const result = spawnSync(command, args, { cwd: gitDirectory, encoding: "utf8" });
        return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      }
      if (command === "gh" && args[0] === "repo") {
        return repoAvailable
          ? {
              code: 0,
              stdout: JSON.stringify({ nameWithOwner: "eli0shin/repos", defaultBranchRef: { name: "main" } }),
              stderr: "",
            }
          : { code: 1, stdout: "", stderr: "temporary failure" };
      }
      if (command === "gh" && args[0] === "pr" && args[1] === "view") {
        const branch = execOptions?.cwd ? directoryBranches.get(execOptions.cwd) : args[2];
        const number = prNumberFromArgs(args) ?? [...prs.values()].find((pr) => pr.branch === branch)?.number ?? -1;
        const pr = prs.get(number);
        if (!pr || unavailablePrs.has(number)) {
          return { code: 1, stdout: "", stderr: "no pull request found" };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            number: pr.number,
            url: pr.url,
            headRefName: pr.branch,
            headRefOid: pr.headSha,
            baseRefName: pr.base ?? "main",
            state: pr.state,
            author: { login: pr.authorLogin },
            headRepository: { nameWithOwner: pr.headRepo },
            mergeable: pr.mergeable,
            mergeCommit: pr.mergeCommitSha ? { oid: pr.mergeCommitSha } : null,
            mergedAt: pr.mergedAt ?? null,
          }),
          stderr: "",
        };
      }
      if (command === "gh" && args[0] === "pr" && args[1] === "checks") {
        return { code: 0, stdout: JSON.stringify(checks.get(prNumberFromArgs(args) ?? -1) ?? []), stderr: "" };
      }
      if (command === "gh" && args[0] === "api" && args[1] === "user") {
        return selfLoginAvailable
          ? { code: 0, stdout: JSON.stringify({ login: "eli0shin" }), stderr: "" }
          : { code: 1, stdout: "", stderr: "temporary failure" };
      }
      if (command === "gh" && args[0] === "api" && args[1]?.startsWith("repos/eli0shin/repos/commits/")) {
        return shaAvailable && branchTipAvailable
          ? { code: 0, stdout: JSON.stringify({ sha: remoteBranchSha }), stderr: "" }
          : { code: 1, stdout: "", stderr: "temporary failure" };
      }
      if (command === "gh" && args[0] === "api") {
        // A rate-limited `gh api` still prints GitHub's JSON error object.
        if (!activitiesAvailable) {
          return {
            code: 1,
            stdout: 'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"API rate limit exceeded"}',
            stderr: "gh: API rate limit exceeded (HTTP 403)",
          };
        }
        const endpoint = args[1] ?? "";
        const number = Number(endpoint.match(/\/(\d+)\//)?.[1]);
        const payload = endpoint.includes("/issues/")
          ? issueComments.get(number) ?? []
          : endpoint.includes("/reviews")
            ? reviews.get(number) ?? []
            : reviewComments.get(number) ?? [];
        const body = JSON.stringify(payload);
        const etag = `W/"${createHash("sha256").update(body).digest("hex")}"`;
        if (args.includes(`If-None-Match: ${etag}`)) {
          return { code: 1, stdout: `HTTP/2.0 304 Not Modified\r\nEtag: ${etag}\r\n\r\n`, stderr: "gh: HTTP 304" };
        }
        return { code: 0, stdout: `HTTP/2.0 200 OK\r\nEtag: ${etag}\r\n\r\n${body}`, stderr: "" };
      }
      if (command === "git" && args[0] === "branch" && args[1] === "--show-current") {
        return shaAvailable
          ? { code: 0, stdout: `${currentBranch}\n`, stderr: "" }
          : { code: 1, stdout: "", stderr: "temporary failure" };
      }
      if (command === "git" && args[0] === "rev-parse") {
        if (args.includes("--git-common-dir")) return { code: 0, stdout: "/work/repos/.git\n", stderr: "" };
        return shaAvailable
          ? { code: 0, stdout: `${localSha}\n`, stderr: "" }
          : { code: 1, stdout: "", stderr: "temporary failure" };
      }
      if (command === "gh" && args[0] === "run") {
        return runsAvailable
          ? { code: 0, stdout: JSON.stringify(runs), stderr: "" }
          : { code: 1, stdout: "", stderr: "temporary failure" };
      }
      if (command === "ghp") return fakeGhp(args, execOptions?.cwd);
      return { code: 1, stdout: "", stderr: "unsupported command" };
    },
  } as any);

  // ghp reads served from the same fixtures as the gh fakes above.
  function fakeGhp(args: string[], cwd?: string) {
    const valueFlags = new Set(["--max-age", "--consumer", "--dir", "--wait", "--host"]);
    const positional: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
      if (valueFlags.has(args[index] ?? "")) index += 1;
      else positional.push(args[index] ?? "");
    }
    const dir = args.includes("--dir") ? args[args.indexOf("--dir") + 1] : undefined;
    const ok = (value: unknown) => ({ value, fetchedAt: Date.now(), stale: false, error: null });
    const fail = (error: string) => ({ value: null, fetchedAt: null, stale: true, error });
    const print = (body: unknown) => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });
    const activity = (item: any) => {
      const author = item.author ?? item.user;
      const login = author?.login ?? "";
      return {
        id: String(item.id),
        author: author ? { login, type: author.type ?? "User", isBot: author.type === "Bot" || login.endsWith("[bot]") } : null,
      };
    };
    const [group, subcommand] = positional;
    if (group === "repo") {
      return print(repoAvailable
        ? ok({ nameWithOwner: positional[1] ?? "eli0shin/repos", url: "https://github.com/eli0shin/repos", defaultBranch: "main" })
        : fail("temporary failure"));
    }
    if (group === "whoami") return print(selfLoginAvailable ? ok({ login: "eli0shin" }) : fail("temporary failure"));
    if (group === "branch-tip") {
      return print([shaAvailable && branchTipAvailable ? ok({ branch: positional[2], sha: remoteBranchSha }) : fail("temporary failure")]);
    }
    if (group === "runs") return print([runsAvailable ? ok(runs) : fail("temporary failure")]);
    if (group === "pr" && subcommand === "find") {
      const branch = positional[3] ?? (dir ? directoryBranches.get(dir) : cwd ? directoryBranches.get(cwd) : undefined);
      const pr = [...prs.values()].find((candidate) => candidate.branch === branch && !unavailablePrs.has(candidate.number));
      const found = pr && {
        number: pr.number, url: pr.url, state: pr.state, headRefName: pr.branch, headRepository: { nameWithOwner: pr.headRepo },
      };
      return print([ok({ pullRequest: found ?? null, candidates: found ? [found] : [] })]);
    }
    if (group === "pr" && subcommand === "status") {
      return print(positional.slice(2).map((url) => {
        const number = prNumberFromArgs([url]) ?? -1;
        const pr = prs.get(number);
        if (!pr || unavailablePrs.has(number)) return fail("not found: pull request");
        // GitHub rate-limited the refresh; ghp serves no current value.
        if (!activitiesAvailable) return fail("GitHub graphql requests paused until later: rate limit exhausted");
        return ok({
          url: pr.url,
          number: pr.number,
          state: pr.state,
          headRefName: pr.branch,
          headRefOid: pr.headSha,
          headRepository: { nameWithOwner: pr.headRepo },
          author: { login: pr.authorLogin, type: "User", isBot: false },
          mergeable: pr.mergeable,
          mergeCommit: pr.mergeCommitSha ? { oid: pr.mergeCommitSha } : null,
          mergedAt: pr.mergedAt ?? null,
          checks: checks.get(number) ?? [],
          issueComments: (issueComments.get(number) ?? []).map(activity),
          reviews: (reviews.get(number) ?? []).map(activity),
          reviewComments: (reviewComments.get(number) ?? []).map(activity),
        });
      }));
    }
    return { code: 2, stdout: "", stderr: "unsupported ghp command" };
  }

  const ctx = {
    ui: {
      theme: { fg: (color: string, text: string) => color === "warning" ? `<yellow>${text}` : text },
      notify(message: string): void {
        assertActive();
        notifications.push(message);
      },
      setStatus(key: string, text: string | undefined): void {
        assertActive();
        status.set(key, text);
      },
      setWidget(key: string, content: typeof questionsWidget): void {
        assertActive();
        assert.equal(key, "pr-watch-questions");
        widgetCalls += 1;
        questionsWidget = content;
      },
    },
    cwd: "/work/repos",
    isIdle: () => idle,
    sessionManager: {
      getBranch: () => {
        const entries = options.sessionManager?.getBranch() ?? branchEntries;
        return seededOrchestration ? [orchestratorStateEntry(seededOrchestration), ...entries] : entries;
      },
      getSessionId: () => options.sessionManager?.getSessionId() ?? options.sessionId ?? "worker-session",
      getSessionFile: () => options.sessionManager ? options.sessionManager.getSessionFile() : sessionFile,
    },
  };

  async function withFakeTimer<T>(action: () => Promise<T> | T): Promise<T> {
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    globalThis.setInterval = ((callback: () => unknown, ms?: number) => {
      if (ms === 5_000) inboxCallback = callback;
      else {
        intervalCallback = callback;
        intervalMs = ms;
      }
      return { fake: true };
    }) as any;
    globalThis.clearInterval = (() => {}) as any;
    try {
      return await action();
    } finally {
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }
  }

  async function activate(number: number, subcommand = "create"): Promise<void> {
    const url = prs.get(number)?.url;
    assert.ok(url);
    await withFakeTimer(() =>
      handlers.get("tool_result")?.(
        {
          toolName: "bash",
          input: { command: `cd /tmp/repos-${number} && gh pr ${subcommand}` },
          content: [{ type: "text", text: `${url}\n` }],
        },
        ctx,
      ),
    );
  }

  async function recordGhOutput(output: string): Promise<void> {
    await handlers.get("tool_result")?.(
      {
        toolName: "bash",
        input: { command: "gh api /user" },
        content: [{ type: "text", text: output }],
      },
      ctx,
    );
  }

  async function push(): Promise<void> {
    await withFakeTimer(() =>
      handlers.get("tool_result")?.(
        {
          toolName: "bash",
          input: { command: "git push" },
          content: [{ type: "text", text: `${currentBranch} -> ${currentBranch}` }],
        },
        ctx,
      ),
    );
  }

  async function merge(): Promise<void> {
    await withFakeTimer(() =>
      handlers.get("tool_result")?.(
        {
          toolName: "bash",
          input: { command: "gh pr merge --squash --delete-branch" },
          content: [{ type: "text", text: "Merged pull request\n" }],
        },
        ctx,
      ),
    );
  }

  async function rerun(): Promise<void> {
    await withFakeTimer(() =>
      handlers.get("tool_result")?.(
        {
          toolName: "bash",
          input: { command: "gh run rerun --failed" },
          content: [{ type: "text", text: "Requested rerun\n" }],
        },
        ctx,
      ),
    );
  }

  async function runPoll(): Promise<void> {
    assert.ok(intervalCallback, "polling interval was not registered");
    await withFakeTimer(() => intervalCallback?.());
  }

  async function runInboxPoll(): Promise<void> {
    assert.ok(inboxCallback, "inbox interval was not registered");
    await withFakeTimer(() => inboxCallback?.());
  }

  function workerInbox(orchestrationId: string, workerSessionId: string): string {
    return join(stateRoot, encodeURIComponent(orchestrationId), "inbox", encodeURIComponent(workerSessionId));
  }

  async function writeWorkerSnapshot(
    orchestrationId: string,
    workerSessionId: string,
    numbers: number[],
    settlement?: {
      branch: string;
      assistantEntryId: string;
      response: string;
      hadWatchedPr: boolean;
    },
    replies?: Array<{ assistantEntryId: string; response: string; hadWatchedPr?: boolean }>,
  ): Promise<string> {
    const directory = join(stateRoot, encodeURIComponent(orchestrationId));
    await mkdir(directory, { recursive: true });
    const watchedPrs = numbers.map((number) => {
      const pr = prs.get(number);
      assert.ok(pr);
      const repo = new URL(pr.url).pathname.split("/").filter(Boolean).slice(0, 2).join("/");
      return { repo, number: pr.number, url: pr.url };
    });
    const path = join(directory, `${encodeURIComponent(workerSessionId)}.json`);
    await writeFile(
      path,
      JSON.stringify(
        {
          version: 2,
          orchestrationId,
          workerSessionId,
          revision: Date.now(),
          branch: settlement?.branch ?? `branch-${workerSessionId}`,
          gitCommonDir: "/work/repos/.git",
          watchedPrs,
          ...(replies && { replies: replies.map((reply) => ({ hadWatchedPr: true, ...reply })) }),
          ...(settlement
            ? {
                latestSettlement: {
                  assistantEntryId: settlement.assistantEntryId,
                  response: settlement.response,
                  hadWatchedPr: settlement.hadWatchedPr,
                },
              }
            : {}),
        },
      ),
    );
    return path;
  }

  async function startSession(reason = "startup", previousSessionFile?: string): Promise<void> {
    if (nextOrchestration) {
      seededOrchestration = nextOrchestration;
      nextOrchestration = undefined;
    }
    const statePath = sessionStatePath(stateRoot, ctx.sessionManager.getSessionId());
    const saved = existsSync(statePath)
      ? JSON.parse(readFileSync(statePath, "utf8"))
      : ([...ctx.sessionManager.getBranch()].reverse()
        .find((entry: any) => entry.type === "custom" && entry.customType === "pr-watch-state") as any)?.data;
    const orchestrationId = saved?.orchestrationSessionId;
    if (orchestrationId && options.ownsSavedOrchestrations !== false) {
      const holders = join(stateRoot, encodeURIComponent(orchestrationId), "holders");
      await mkdir(holders, { recursive: true });
      const owner = { version: 1, orchestrationId, sessionId: ctx.sessionManager.getSessionId(), createdAt: 1 };
      await writeFile(join(holders, "owner.json"), JSON.stringify(owner), { flag: "wx" }).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    await withFakeTimer(() => handlers.get("session_start")?.({ reason, ...(previousSessionFile && { previousSessionFile }) }, ctx));
  }

  async function startAgent(): Promise<void> {
    idle = false;
    await handlers.get("agent_start")?.({}, ctx);
  }

  async function settleAgent(): Promise<void> {
    await handlers.get("agent_settled")?.({}, ctx);
  }

  async function shutdown(): Promise<void> {
    await handlers.get("session_shutdown")?.({}, ctx);
  }

  return {
    withFakeTimer,
    intervalMs: () => intervalMs,
    handlers,
    commands,
    messageRenderers,
    stateRoot,
    tools,
    activeTools: () => [...activeTools],
    async runCommand(name: string, args = ""): Promise<void> {
      const command = commands.get(name);
      assert.ok(command, `/${name} must be registered`);
      await withFakeTimer(() => command.handler(args, ctx));
    },
    async callTool(name: "watch_pr" | "unwatch_pr" | "orchestrate" | "stop_orchestrating" | "yield_turn" | "ask_orchestrator", value?: string, context?: string) {
      const tool = tools.get(name);
      assert.ok(tool, `${name} must be registered`);
      const params = name === "ask_orchestrator" ? { request: value, context } : value === undefined ? {} : { pr: value };
      return withFakeTimer(() => tool.execute("manual-watch", params, undefined, undefined, ctx));
    },
    async askUser(question: string, context = `Context for: ${question}`) {
      const tool = tools.get("ask_user");
      assert.ok(tool, "ask_user must be registered");
      return withFakeTimer(() => tool.execute("ask", { context, question }, undefined, undefined, ctx));
    },
    async withdrawQuestion(id: string, reason = "Events settled it.") {
      const tool = tools.get("withdraw_question");
      assert.ok(tool, "withdraw_question must be registered");
      return withFakeTimer(() => tool.execute("withdraw", { id, reason }, undefined, undefined, ctx));
    },
    // The line above the editor, plain, or undefined when it is hidden.
    questionsLine(width = 100): string | undefined {
      return questionsWidget?.(undefined, { fg: (_color: string, text: string) => text }).render(width).join("\n");
    },
    widgetCalls: () => widgetCalls,
    setMessageDelivery(value: boolean) {
      autoDeliverMessages = value;
    },
    async deliverQueuedMessages() {
      for (const message of queuedMessages.splice(0)) {
        branchEntries.push({ type: "custom_message", ...message });
      }
      await handlers.get("turn_start")?.({}, ctx);
    },
    execCalls,
    // What the fake ghp prints for args, for a paused call's payload.
    ghpOutput(args: string[]): unknown {
      return JSON.parse(fakeGhp(args).stdout);
    },
    pauseExec(matches: (command: string, args: string[]) => boolean, payload: unknown) {
      let started!: () => void;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { started = resolve; });
      const released = new Promise<void>((resolve) => { release = resolve; });
      execGate = { matches, started, released, result: { code: 0, stdout: JSON.stringify(payload), stderr: "" } };
      return { started: pending, release };
    },
    sentMessages,
    sentMessageOptions,
    sentMessageDetails,
    sentMessageKinds,
    // The persisted session's state file, or the states appended to a session
    // Pi does not persist.
    get savedStates(): any[] {
      const path = sessionStatePath(stateRoot, ctx.sessionManager.getSessionId());
      return existsSync(path) ? [JSON.parse(readFileSync(path, "utf8"))] : appendedStates;
    },
    notifications,
    get prStatus() { return status.get("pr-watch"); },
    get otherStatus() { return status.get("pr-watch-state"); },
    issueComments,
    reviews,
    reviewComments,
    checks,
    runs,
    prs,
    unavailablePrs,
    ctx,
    activate,
    recordGhOutput,
    push,
    merge,
    rerun,
    runPoll,
    runInboxPoll,
    workerInbox,
    startSession,
    startAgent,
    settleAgent,
    shutdown,
    writeWorkerSnapshot,
    async readWorkerSnapshot(orchestrationId: string, workerSessionId: string): Promise<any> {
      const path = join(stateRoot, encodeURIComponent(orchestrationId), `${encodeURIComponent(workerSessionId)}.json`);
      return JSON.parse(await readFile(path, "utf8"));
    },
    async corruptWorkerSnapshot(orchestrationId: string, workerSessionId: string): Promise<void> {
      const path = join(stateRoot, encodeURIComponent(orchestrationId), `${encodeURIComponent(workerSessionId)}.json`);
      await writeFile(path, "{corrupt");
    },
    setIdle(value: boolean) {
      idle = value;
    },
    // The state a resume of this persisted session restores.
    setSavedState(data: unknown) {
      const path = sessionStatePath(stateRoot, ctx.sessionManager.getSessionId());
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(data));
    },
    setBranchEntries(entries: unknown[]) {
      branchEntries = entries;
    },
    setCurrentSha(sha: string) {
      remoteBranchSha = sha;
    },
    setCurrentBranch(branch: string) {
      currentBranch = branch;
    },
    invalidate() {
      stale = true;
    },
    setDirectoryBranch(directory: string, branch: string) {
      directoryBranches.set(directory, branch);
    },
    setLocalSha(sha: string) {
      localSha = sha;
    },
    setGitDirectory(directory: string) {
      gitDirectory = directory;
    },
    setCurrentTargetAvailable(value: boolean) {
      repoAvailable = value;
      shaAvailable = value;
    },
    setSelfLoginAvailable(value: boolean) {
      selfLoginAvailable = value;
    },
    setActivitiesAvailable(value: boolean) {
      activitiesAvailable = value;
    },
    setBranchTipAvailable(value: boolean) {
      branchTipAvailable = value;
    },
    setRunsAvailable(value: boolean) {
      runsAvailable = value;
    },
  };
}

function orchestratorStateEntry(orchestrationId: string) {
  return {
    type: "custom",
    customType: "pr-watch-state",
    data: {
      version: 4, mode: "active", watchedPrs: [], pendingPrUpdates: [], pendingWorkerSettlements: [],
      recentGhOutputs: [], orchestrationSessionId: orchestrationId,
    },
  };
}

function terminalCheck(name: string) {
  return {
    name,
    state: "SUCCESS",
    bucket: "pass",
    workflow: "CI",
    link: `https://github.com/eli0shin/repos/actions/runs/${name}`,
    completedAt: "2026-07-13T22:00:00Z",
  };
}

function failingCheck(name: string) {
  return {
    ...terminalCheck(name),
    state: "FAILURE",
    bucket: "fail",
  };
}

test("PR Watch messages collapse without a background and expand without changing the payload", () => {
  initTheme("dark");
  const harness = createHarness();
  const renderer = harness.messageRenderers.get("pr-watch-harness");
  assert.ok(renderer, "register for the existing message type, including saved notifications");
  const payload = "<pr-watch-harness-notification>\nChecks failed for PR #104.\n</pr-watch-harness-notification>";
  const contents: Parameters<MessageRenderer>[0]["content"][] = [
    payload,
    [{ type: "text", text: payload }],
  ];
  for (const content of contents) {
    const message = { role: "custom" as const, customType: "pr-watch-harness", content, display: true, timestamp: 0 };
    const original = structuredClone(message);
    const component: CustomMessageComponent = new CustomMessageComponent(message, renderer);
    const plain = (): string[] => component.render(80).map(stripTerminalSequences).map((line) => line.trimEnd());
    const assertNoBackground = () => {
      assert.doesNotMatch(component.render(80).join("\n"), /\x1b\[(?:48[;:]|4[0-7]m|10[0-7]m)/);
    };

    assert.deepEqual(plain(), ["", " ▸ pr-watch-notification"]);
    assertNoBackground();
    component.setExpanded(true);
    assert.match(plain().join("\n"), /▾ pr-watch-notification/);
    assert.match(plain().join("\n"), /Checks failed for PR #104\./);
    assert.match(plain().join("\n"), /<pr-watch-harness-notification>/);
    assertNoBackground();
    assert.ok(component.render(12).every((line) => visibleWidth(line) <= 12));

    component.setExpanded(false);
    component.invalidate();
    assert.deepEqual(plain(), ["", " ▸ pr-watch-notification"]);
    component.setOutputPad(3);
    assert.deepEqual(plain(), ["", "   ▸ pr-watch-notification"]);
    assert.deepEqual(message, original, "only display changes; the transcript/model payload stays intact");
  }
});

test("coordination messages render with their sender's label; unlabeled notifications keep the PR Watch label", () => {
  initTheme("dark");
  const renderer = createHarness().messageRenderers.get("pr-watch-harness")!;
  for (const [details, label] of [
    [{ label: "orchestrator-message" }, "orchestrator-message"],
    [{ label: "worker-message" }, "worker-message"],
    [{ label: "pr-watch-notification" }, "pr-watch-notification"],
    [undefined, "pr-watch-notification"],
    [{ label: "unknown" }, "pr-watch-notification"],
  ] as const) {
    const component = new CustomMessageComponent({ role: "custom", customType: "pr-watch-harness",
      content: "Message body", display: true, details, timestamp: 0 }, renderer);
    assert.deepEqual(component.render(80).map(stripTerminalSequences).map((line) => line.trimEnd()), ["", ` \u25b8 ${label}`]);
  }
});

test("Compact Tools toggles labeled coordination messages by clicking their title", () => {
  initTheme("dark");
  const renderer = createHarness().messageRenderers.get("pr-watch-harness")!;
  const notice = new CustomMessageComponent({ role: "custom", customType: "pr-watch-harness",
    content: "Message from the orchestrator.", display: true, details: { label: "orchestrator-message" }, timestamp: 0 },
    renderer);
  const chat = new Container();
  chat.children = [new Text("Earlier transcript", 0, 0), notice];
  const { view } = installActivityView(chat, () => {}, (text) => text, () => false);
  assert.match(chat.render(80).map(stripTerminalSequences).join("\n"), /\+ 1 message/);
  assert.doesNotMatch(chat.render(80).map(stripTerminalSequences).join("\n"), /orchestrator-message/);
  view.toggleLatestGroup(); // the message sits in an activity group
  const output = chat.render(80).map(stripTerminalSequences);
  const y = output.findIndex((line) => line.includes("orchestrator-message"));
  const event = { type: "click", button: "left", x: 5, y, screenX: 5, screenY: y,
    width: 80, height: output.length } as TuiMouseEvent;
  assert.equal(chat.handleMouse(event)?.handled, true);
  assert.match(chat.render(80).map(stripTerminalSequences).join("\n"), /\u25be orchestrator-message[\s\S]*Message from the orchestrator\./);
});

test("Compact Tools toggles PR Watch notifications by clicking their title in either state", () => {
  initTheme("dark");
  const renderer = createHarness().messageRenderers.get("pr-watch-harness")!;
  for (const initiallyExpanded of [false, true]) {
    const notice = new CustomMessageComponent({ role: "custom", customType: "pr-watch-harness",
      content: "Checks failed for PR #104.", display: true, timestamp: 0 }, renderer);
    notice.setExpanded(initiallyExpanded);
    const chat = new Container();
    chat.children = [new Text("Earlier transcript", 0, 0), notice];
    let redraws = 0;
    const { view } = installActivityView(chat, () => { redraws++; }, (text) => text, () => false);
    view.toggleLatestGroup(); // open the activity group the notification sits in
    redraws = 0;
    const render = () => chat.render(80).map(stripTerminalSequences);
    const clickTitle = () => {
      const output = render();
      const y = output.findIndex((line) => line.includes("pr-watch-notification"));
      const event = { type: "click", button: "left", x: 5, y, screenX: 5, screenY: y,
        width: 80, height: output.length } as TuiMouseEvent;
      assert.equal(chat.handleMouse(event)?.handled, true, "the PR notification title must handle the click");
    };
    clickTitle();
    assert.equal(render().join("\n").includes("Checks failed"), !initiallyExpanded);
    clickTitle();
    assert.equal(render().join("\n").includes("Checks failed"), initiallyExpanded);
    assert.equal(redraws, 2);
  }
});

test("expanded PR notifications have a text-only bottom collapse control", () => {
  initTheme("dark");
  const renderer = createHarness().messageRenderers.get("pr-watch-harness")!;
  const message = { role: "custom" as const, customType: "pr-watch-harness",
    content: "Checks failed for PR #104.", display: true, timestamp: 0 };
  const original = structuredClone(message);
  const first = new CustomMessageComponent(message, renderer);
  const second = new CustomMessageComponent(message, renderer);
  second.setExpanded(true);
  const chat = new Container();
  chat.children = [first, second];
  let redraws = 0;
  const { view } = installActivityView(chat, () => { redraws++; }, (text) => text, () => false);
  const render = (width = 80) => chat.render(width).map(stripTerminalSequences).map((line) => line.trimEnd());
  const click = (x: number, y: number, width = 80, button = "left", clickCount = 1) => chat.handleMouse({
    type: "click", button, x, y, screenX: x, screenY: y, width, height: render(width).length, clickCount,
  } as TuiMouseEvent);
  // Both notifications share one activity group: its summary, then each notification in place.
  const groupHeader = 2;
  assert.equal(click(2, 1)?.handled, true, "the group summary opens the group");
  redraws = 0;
  assert.equal(click(2, groupHeader + 1)?.handled, true, "the first notification's title");
  let output = render();
  // Each open notification has its own footer, followed by the group's.
  assert.equal(output.filter((line) => line === " − collapse").length, 3);
  const footer = output.indexOf(" − collapse");
  for (const x of [0, " − collapse".length, 79]) {
    assert.notEqual(click(x, footer)?.handled, true);
    assert.deepEqual(render(), output, "blank space must not collapse the notification");
  }
  assert.notEqual(click(2, footer, 80, "right")?.handled, true);
  assert.equal(click(2, footer, 80, "left", 2)?.handled, true, "the second click of a double-click can collapse");
  output = render();
  assert.equal(output.filter((line) => line === " − collapse").length, 2);
  assert.match(first.render(80).map(stripTerminalSequences).join("\n"), /▸ pr-watch-notification/);
  assert.match(second.render(80).map(stripTerminalSequences).join("\n"), /Checks failed/);
  assert.equal(redraws, 2);

  first.setExpanded(true);
  for (const width of [6, 12, 80]) {
    output = render(width);
    const y = groupHeader + first.render(width).length;
    const label = output[y];
    assert.match(label, /^ − /);
    assert.ok(visibleWidth(label) <= width);
    assert.notEqual(click(visibleWidth(label), y, width)?.handled, true);
    assert.equal(click(2, y, width)?.handled, true, "footer hit area follows resizing");
    first.setExpanded(true);
  }
  first.setOutputPad(3);
  output = render();
  assert.equal(click(2, output.indexOf(" − collapse"))?.handled, true, "footer follows payload height changes");
  assert.deepEqual(message, original, "collapse controls never change the payload");
  view.enabled = false;
  assert.doesNotMatch(render().join("\n"), /− collapse/, "full mode retains native rendering");
});

test("fullscreen PR notifications open and close with consecutive clicks at the same screen position", () => {
  initTheme("dark");
  const renderer = createHarness().messageRenderers.get("pr-watch-harness")!;
  const notice = new CustomMessageComponent({ role: "custom", customType: "pr-watch-harness",
    content: Array.from({ length: 20 }, (_, i) => `PR detail ${i}`).join("\n\n"), display: true, timestamp: 0 }, renderer);
  let input!: (data: string) => void;
  const terminal: Terminal = {
    columns: 80, rows: 12, kittyProtocolActive: false,
    start(onInput) { input = onInput; }, stop() {}, async drainInput() {},
    write() {}, moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {},
    clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  const tui = new TuiAltScreen(terminal);
  const chat = new Container();
  chat.children = [new Text(Array.from({ length: 20 }, () => "Earlier transcript").join("\n"), 0, 0), notice];
  const { view } = installActivityView(chat, () => tui.requestRender(), (text) => text, () => false);
  view.toggleLatestGroup(); // open the activity group the notification sits in
  tui.addChild(chat);
  tui.start();
  try {
    tui.renderNow();
    const screen = () => tui.getScreenLines().map(stripTerminalSequences);
    const y = screen().findIndex((line) => line.includes("▸ pr-watch-notification")) + 1;
    assert.ok(y > 0);
    const click = () => {
      input(`\x1b[<0;3;${y}M`);
      input(`\x1b[<0;3;${y}m`);
      tui.renderNow();
    };
    click();
    assert.match(screen()[y - 1], /− collapse/, "the collapse control replaces the title beneath the stationary pointer");
    click();
    assert.match(screen()[y - 1], /▸ pr-watch-notification/);
    assert.doesNotMatch(screen().join("\n"), /PR detail/);
    assert.equal(screen().filter((line) => line.includes("− collapse")).length, 1, "only the group's footer remains");
  } finally {
    tui.stop();
  }
});

test("PR notification title hit areas follow wrapping and padding, excluding whitespace and details", () => {
  initTheme("dark");
  const renderer = createHarness().messageRenderers.get("pr-watch-harness")!;
  const notice = new CustomMessageComponent({ role: "custom", customType: "pr-watch-harness",
    content: "Checks failed for PR #104.", display: true, timestamp: 0 }, renderer);
  const chat = new Container();
  chat.addChild(notice);
  const { view } = installActivityView(chat, () => {}, (text) => text, () => false);
  view.toggleLatestGroup(); // open the activity group the notification sits in
  for (const pad of [1, 3]) {
    notice.setOutputPad(pad);
    for (const width of [1, 2, 3, 12, 80]) {
      // The activity group truncates its rows to the terminal; at width <= pad no title is visible.
      if (width <= pad) continue;
      const render = () => chat.render(width).map(stripTerminalSequences);
      const click = (x: number, y: number, button = "left") => chat.handleMouse({
        type: "click", button, x, y, screenX: x, screenY: y, width, height: render().length,
      } as TuiMouseEvent);
      const collapsed = render();
      // Group spacer and summary, then the notification's spacer and title; the group footer is last.
      const payload = collapsed.length - 1;
      for (const [y, line] of collapsed.entries()) {
        if (y < 3 || y >= payload || !line.trim()) continue;
        const start = line.length - line.trimStart().length;
        const end = line.trimEnd().length;
        assert.notEqual(click(start, y, "right")?.handled, true);
        if (start > 0) assert.notEqual(click(start - 1, y)?.handled, true);
        if (end < width) assert.notEqual(click(end, y)?.handled, true);
        assert.deepEqual(render(), collapsed, "padding and right clicks must not toggle");
        assert.equal(click(start, y)?.handled, true, `wrapped title at width ${width}, row ${y}`);
        const expanded = render();
        assert.ok(expanded.length > collapsed.length);
        assert.notEqual(click(0, 0)?.handled, true, "the spacer is not a toggle");
        assert.notEqual(click(0, 2)?.handled, true, "the notification's spacer is not a toggle");
        assert.notEqual(click(start, payload)?.handled, true, "the payload is not a toggle");
        assert.deepEqual(render(), expanded);
        assert.equal(click(start, y)?.handled, true);
        assert.deepEqual(render(), collapsed);
      }
    }
  }
});

test("mouse-opened PR notifications keep their state across newer groups and keyboard resets", () => {
  initTheme("dark");
  const renderer = createHarness().messageRenderers.get("pr-watch-harness")!;
  const makeNotice = () => new CustomMessageComponent({ role: "custom", customType: "pr-watch-harness",
    content: "Checks failed for PR #104.", display: true, timestamp: 0 }, renderer);
  const chat = new Container();
  chat.addChild(makeNotice());
  const { view } = installActivityView(chat, () => {}, (text) => text, () => false);
  const render = () => chat.render(80).map(stripTerminalSequences).join("\n");
  const click = (y: number) => {
    const height = chat.render(80).length;
    assert.equal(chat.handleMouse({ type: "click", button: "left", x: 5, y,
      screenX: 5, screenY: y, width: 80, height } as TuiMouseEvent)?.handled, true);
  };
  const title = 3; // group spacer and summary, then the notification's spacer
  view.toggleLatestGroup();
  assert.doesNotMatch(render(), /Checks failed/, "the shortcut opens the group, not the notification");
  click(title);
  assert.match(render(), /Checks failed/);
  chat.addChild(new Text("Later prose", 0, 0));
  chat.addChild(makeNotice());
  assert.doesNotMatch(render(), /Checks failed/, "a newer group closes the shortcut-opened group");
  click(1);
  assert.equal(render().match(/Checks failed/g)?.length, 1, "reopening the group keeps the notification open");
  view.resetExpansion(false);
  assert.doesNotMatch(render(), /Checks failed/);
  view.resetExpansion(true);
  assert.equal(render().match(/Checks failed/g)?.length, 2);
  click(title); // A locally collapsed notification stays collapsed during redraws.
  assert.equal(render().match(/Checks failed/g)?.length, 1);
});

test("tracks human feedback of every activity kind", () => {
  assert.equal(shouldTrackActivity("issue-comment", humanActivity), true);
  assert.equal(shouldTrackActivity("review", humanActivity), true);
  assert.equal(shouldTrackActivity("review-comment", humanActivity), true);
});

test("ignores general PR comments from bots", () => {
  assert.equal(shouldTrackActivity("issue-comment", botActivity), false);
  assert.equal(
    shouldTrackActivity("issue-comment", { id: 3, author: { login: "automation", is_bot: true } }),
    false,
  );
  assert.equal(shouldTrackActivity("issue-comment", { id: 4, user: { login: "automation[bot]" } }), false);
});

test("tracks reviews and inline review comments from bots", () => {
  assert.equal(shouldTrackActivity("review", botActivity), true);
  assert.equal(shouldTrackActivity("review-comment", botActivity), true);
});

test("ignores reviews and inline review comments from configured authors in every mode", () => {
  assert.equal(shouldTrackActivity("review", codexActivity), false);
  assert.equal(shouldTrackActivity("review-comment", codexActivity), false);
  assert.equal(shouldTrackActivity("review", botActivity), true);
});

test("ignores activities without an id", () => {
  assert.equal(shouldTrackActivity("issue-comment", { user: { login: "reviewer" } }), false);
  assert.equal(shouldTrackActivity("review", { user: { login: "review-bot[bot]" } }), false);
  assert.equal(shouldTrackActivity("review-comment", {}), false);
});

test("uses the last PR URL in command output", () => {
  assert.equal(pullRequestUrlFromText(`${pr104Url}\n${pr105Url}\n`), pr105Url);
});

test("PR identity includes the repository", () => {
  assert.notEqual(
    prIdentityKey({ repo: "owner/one", number: 42 }),
    prIdentityKey({ repo: "owner/two", number: 42 }),
  );
});

test("status identity omits the current repository and all organization prefixes", () => {
  assert.equal(prStatusIdentity({ repo: "owner/current", number: 42 }, "OWNER/CURRENT"), "#42");
  assert.equal(prStatusIdentity({ repo: "owner/other", number: 42 }, "owner/current"), "other#42");
  assert.equal(prStatusIdentity({ repo: "another/other", number: 42 }, undefined), "other#42");
});

test("system prompt section delegates CI monitoring to the harness", async () => {
  const harness = createHarness();
  const runSections = async () => {
    const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
    assert.equal(await harness.handlers.get("before_agent_start")?.(event, harness.ctx), undefined);
    return event.systemPromptOptions.sections;
  };

  const section = (await runSections()).pr_watch ?? "";
  assert.match(section, /PR Watch monitors CI and PR feedback/);
  assert.match(section, /Return control after these operations/);
  assert.match(section, /harness notifications, not user messages/);

  await harness.commands.get("pr-watch")?.handler("off", harness.ctx);
  assert.deepEqual(await runSections(), {});
});

test("status line prefixes only PRs from other repositories", async () => {
  const harness = createHarness();
  await harness.startSession();
  await harness.push();
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");

  await harness.activate(104);
  assert.equal(harness.prStatus, "#104");

  harness.prs.get(105)!.url = "https://github.com/another/repository/pull/105";
  await harness.activate(105);

  assert.equal(harness.prStatus, "#104, repository#105");
  await harness.shutdown();
});

test("the terminal label carries the role, orchestration, ticket, PRs, and paused watch", () => {
  const base = { version: 4, mode: "active", watchedPrs: [], pendingPrUpdates: [], pendingWorkerSettlements: [], recentGhOutputs: [] };
  const watched = (repo: string, number: number) => ({ pr: { repo, number, url: `https://github.com/${repo}/pull/${number}`, branch: "b", headSha: "s" }, seenActivityIds: [] });
  const label = (state: object, repo?: string) => terminalLabelValue({ ...base, ...state } as any, repo);
  assert.equal(label({}), "");
  assert.equal(label({ watchedPrs: [watched("eli0shin/repos", 104), watched("another/tool", 7)] }, "eli0shin/repos"), '{"prs":["#104","tool#7"],"refs":["eli0shin/repos#104","another/tool#7"]}');
  assert.equal(label({ mode: "paused", watchedPrs: [watched("eli0shin/repos", 104)] }, "eli0shin/repos"), '{"prs":["#104"],"refs":["eli0shin/repos#104"],"paused":true}');
  assert.equal(label({ mode: "off", watchedPrs: [watched("eli0shin/repos", 104)] }), "");
  assert.equal(label({ watchedSha: { repo: "eli0shin/repos", sha: "abcdef123", runsKey: "", mergedPr: { number: 9, url: "" } } }), '{"sha":"merge of #9"}');
  assert.equal(label({ watchedSha: { repo: "eli0shin/repos", sha: "abcdef123", runsKey: "" } }), '{"sha":"SHA abcdef1"}');
  assert.equal(label({ watchedPrs: [watched("eli0shin/repos", 104)], watchedSha: { repo: "eli0shin/repos", sha: "abcdef123", runsKey: "" } }, "eli0shin/repos"), '{"prs":["#104"],"refs":["eli0shin/repos#104"]}');
  assert.equal(label({ workerOrchestrationSessionId: "o1", mode: "off" }), '{"role":"worker","orchestration":"o1"}');
  const snapshot = (branch: string) => ({ version: 2, orchestrationId: "o1", workerSessionId: branch, revision: 1, branch, watchedPrs: [] });
  assert.equal(
    label({ orchestrationSessionId: "o1", workerSnapshots: { a: snapshot("fcc-212-schema"), b: snapshot("FCC-212-api"), c: snapshot("cleanup") } }),
    '{"role":"orchestrator","orchestration":"o1","ticket":"FCC-212"}',
  );
  assert.equal(
    label({ orchestrationSessionId: "o1", workerSnapshots: { a: snapshot("344-fcc-2741-investigate-slow-ci"), b: snapshot("fcc-2741") } }),
    '{"role":"orchestrator","orchestration":"o1","ticket":"FCC-2741"}',
  );
  for (const branch of ["120-which-key-opens-after-250-ms-and-closes-after-5-s", "projectx-12-too-long", "fix-after-250-ms", "12-34-56"]) {
    assert.equal(label({ orchestrationSessionId: "o1", workerSnapshots: { a: snapshot(branch) } }), '{"role":"orchestrator","orchestration":"o1"}', branch);
  }
  assert.equal(
    label({ orchestrationSessionId: "o1", workerSnapshots: { a: snapshot("fcc-1-a"), b: snapshot("fcc-2-b") } }),
    '{"role":"orchestrator","orchestration":"o1"}',
  );
  // An orchestrator lists its open questions with their stores, without their
  // context, including one it asked before it orchestrated.
  const open = [
    { id: "q1", question: "Ship it?", asked_ms: 1, context: "Long context", state: "open", store: "session-s1" },
    { id: "q3", question: "Retire it?", asked_ms: 3, context: "More", state: "open", store: "o1" },
  ];
  assert.equal(
    terminalLabelValue({ ...base, orchestrationSessionId: "o1", workerSnapshots: { a: snapshot("fcc-1-a") } } as any, undefined, open as any),
    '{"role":"orchestrator","orchestration":"o1","ticket":"FCC-1","questions":[{"id":"q1","question":"Ship it?","asked_ms":1,"store":"session-s1"},{"id":"q3","question":"Retire it?","asked_ms":3,"store":"o1"}]}',
  );
  assert.equal(terminalLabelValue({ ...base, orchestrationSessionId: "o1" } as any, undefined, []), '{"role":"orchestrator","orchestration":"o1"}');
  assert.equal(terminalLabelValue({ ...base, workerOrchestrationSessionId: "o1" } as any, undefined, open as any), '{"role":"worker","orchestration":"o1"}');
  // An ordinary session lists its questions without a role, whether or not it watches anything.
  const own = [open[0]];
  assert.equal(terminalLabelValue(base as any, undefined, own as any), '{"questions":[{"id":"q1","question":"Ship it?","asked_ms":1,"store":"session-s1"}]}');
  assert.equal(terminalLabelValue({ ...base, mode: "off" } as any, undefined, own as any), '{"questions":[{"id":"q1","question":"Ship it?","asked_ms":1,"store":"session-s1"}]}');
  assert.equal(
    terminalLabelValue({ ...base, watchedPrs: [watched("eli0shin/repos", 104)] } as any, "eli0shin/repos", own as any),
    '{"questions":[{"id":"q1","question":"Ship it?","asked_ms":1,"store":"session-s1"}],"prs":["#104"],"refs":["eli0shin/repos#104"]}',
  );
  assert.equal(terminalLabelValue(base as any, undefined, []), "");
});

// Puts a fake hc first on PATH in terminal t7 and records each call to it.
// The fake hc reports each call and exits only once the test has recorded it.
// PR Watch starts the next label write after the previous hc exits, so calls arrive in order.
async function withFakeHc(action: (lines: (count: number) => Promise<string[]>) => Promise<void>): Promise<void> {
  const root = tempDir("pr-watch-hc-");
  const socket = join(root, "hc.sock");
  writeFileSync(join(root, "hc"), `#!/usr/bin/env node
const connection = require("node:net").connect(${JSON.stringify(socket)}, () => connection.write(process.argv.slice(2).join(" ") + "\\n"));
connection.on("data", () => connection.end());
`, { mode: 0o755 });
  const calls: string[] = [];
  const waiters: Array<{ count: number; resolve: (calls: string[]) => void }> = [];
  const server = createServer((connection) => {
    let text = "";
    connection.on("data", (chunk) => {
      text += chunk;
      if (!text.endsWith("\n")) return;
      calls.push(text.slice(0, -1));
      connection.write("ok");
      for (const waiter of waiters.filter((w) => calls.length >= w.count)) waiter.resolve([...calls]);
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  const lines = (count: number) => calls.length >= count
    ? Promise.resolve([...calls])
    : new Promise<string[]>((resolve) => waiters.push({ count, resolve }));
  const saved = { PATH: process.env.PATH, HC_TERMINAL_ID: process.env.HC_TERMINAL_ID };
  process.env.PATH = `${root}:${process.env.PATH}`;
  process.env.HC_TERMINAL_ID = "t7";
  try {
    await action(lines);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("an interactive Pi in a herdr-core terminal labels it whenever the label changes", { timeout: 10_000 }, async () => {
  await withFakeHc(async (lines) => {
    const headless = createHarness();
    await headless.startSession();
    await headless.activate(104);
    await headless.shutdown();

    const harness = createHarness();
    (harness.ctx as any).mode = "tui";
    await harness.startSession();
    await harness.activate(104);
    await harness.activate(105);
    assert.deepEqual(await lines(3), [
      // Clears whatever an earlier Pi in this terminal left.
      `label t7 ${TERMINAL_LABEL}=`,
      `label t7 ${TERMINAL_LABEL}={"prs":["#104"],"refs":["eli0shin/repos#104"]}`,
      `label t7 ${TERMINAL_LABEL}={"prs":["#104","#105"],"refs":["eli0shin/repos#104","eli0shin/repos#105"]}`,
    ]);
    await harness.shutdown();
  });
});

// pi-questions as installed in ~/.local/bin, which Horde runs to answer.
const piQuestions = resolve(import.meta.dirname, "../../../../.local/bin/pi-questions");

test("an orchestrator's label lists its open questions as they are asked, answered with pi-questions, and withdrawn", { timeout: 20_000 }, async () => {
  await withFakeHc(async (lines) => {
    const stateRoot = tempDir("questions-label-");
    const original = process.env.PI_ORCHESTRATION_SESSION_ID;
    const startOrchestrator = async () => {
      startsAsOrchestrator("session-123");
      const harness = createHarness({ stateRoot, sessionId: "parent-session" });
      (harness.ctx as any).mode = "tui";
      await harness.startSession();
      return harness;
    };
    const label = (questions?: string[]) => `label t7 ${TERMINAL_LABEL}=${JSON.stringify({
      role: "orchestrator", orchestration: "session-123",
      ...(questions && { questions: questions.map((id) => ({ id, question: asked.get(id)!.question, asked_ms: asked.get(id)!.asked_ms, store: "session-123" })) }),
    })}`;
    const asked = new Map<string, any>();
    try {
      const parent = await startOrchestrator();
      await parent.askUser("Ship the fix behind a flag?");
      asked.set("q1", await readStoredQuestion(parent, "q1"));
      await parent.askUser("Retire the old endpoint?");
      asked.set("q2", await readStoredQuestion(parent, "q2"));
      const answered = spawnSync(piQuestions, ["answer", "session-123", "q1"], { input: "Yes, behind a flag.\n", encoding: "utf8" });
      assert.deepEqual([answered.status, answered.stderr], [0, ""]);
      await parent.runInboxPoll();
      assert.match(parent.sentMessages[0]!, /Answer:\nYes, behind a flag\.\n<\/user-answer>/);
      await parent.withdrawQuestion("q2");
      await parent.askUser("Merge the worker PR?");
      asked.set("q3", await readStoredQuestion(parent, "q3"));
      assert.deepEqual(await lines(6), [
        label(),
        label(["q1"]),
        label(["q1", "q2"]),
        label(["q2"]),
        label(),
        label(["q3"]),
      ]);
      await parent.shutdown();

      // A reload labels the terminal with its open questions from the first write.
      const restarted = await startOrchestrator();
      await restarted.runInboxPoll();
      assert.deepEqual((await lines(7)).slice(6), [label(["q3"])]);
      await restarted.shutdown();
    } finally {
      if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
      else process.env.PI_ORCHESTRATION_SESSION_ID = original;
    }
  });
});

test("associated workers publish ordinary PR watch membership regardless of local mode", async () => {
  const harness = createHarness();
  const original = process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
  process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = "session-123";

  try {
    await harness.startSession();
    await harness.push();
    assert.equal(process.env.PI_PARENT_ORCHESTRATION_SESSION_ID, undefined);
    assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
    assert.deepEqual(
      (await harness.readWorkerSnapshot("session-123", "worker-session")).watchedPrs,
      [],
    );

    await harness.activate(104);
    await harness.commands.get("pr-watch")?.handler("off", harness.ctx);

    assert.deepEqual(
      (await harness.readWorkerSnapshot("session-123", "worker-session")).watchedPrs,
      [{ repo: "eli0shin/repos", number: 104, url: pr104Url }],
    );
    assert.equal(harness.savedStates.at(-1)?.workerOrchestrationSessionId, "session-123");
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    else process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = original;
  }
});

test("ordinary sessions do not publish worker snapshots", async () => {
  const harness = createHarness();
  delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
  await harness.startSession();
  await harness.push();
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
  await harness.activate(104);

  await assert.rejects(harness.readWorkerSnapshot("session-123", "worker-session"));
  await harness.shutdown();
});

test("associated workers publish their branch and terminal response when they settle without a PR", async () => {
  const harness = createHarness();
  const original = process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
  process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = "session-123";
  harness.setCurrentBranch("009-worker-recovery");
  harness.setBranchEntries([
    {
      type: "message",
      id: "assistant-final",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private" },
          { type: "text", text: "I cannot start because a required credential is missing." },
        ],
        stopReason: "stop",
      },
    },
  ]);

  try {
    await harness.startSession();
    await harness.settleAgent();

    assert.deepEqual(await harness.readWorkerSnapshot("session-123", "worker-session"), {
      version: 2,
      orchestrationId: "session-123",
      workerSessionId: "worker-session",
      revision: (await harness.readWorkerSnapshot("session-123", "worker-session")).revision,
      branch: "009-worker-recovery",
      gitCommonDir: "/work/repos/.git",
      watchedPrs: [],
      latestSettlement: {
        assistantEntryId: "assistant-final",
        response: "I cannot start because a required credential is missing.",
        hadWatchedPr: false,
      },
    });
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    else process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = original;
  }
});

test("associated workers publish terminal errors and record watched PR suppression", async () => {
  const harness = createHarness();
  const original = process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
  process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = "session-123";
  harness.setCurrentBranch("009-worker-recovery");

  try {
    await harness.startSession();
    await harness.activate(104);
    harness.setBranchEntries([
      {
        type: "message",
        id: "assistant-error",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "provider unavailable",
        },
      },
    ]);
    await harness.settleAgent();

    assert.deepEqual((await harness.readWorkerSnapshot("session-123", "worker-session")).latestSettlement, {
      assistantEntryId: "assistant-error",
      response: "provider unavailable",
      hadWatchedPr: true,
    });
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    else process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = original;
  }
});

test("associated workers use an aborted response error as their last message", async () => {
  const harness = createHarness();
  const original = process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
  process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = "session-123";
  harness.setCurrentBranch("009-worker-recovery");
  harness.setBranchEntries([
    {
      type: "message",
      id: "assistant-aborted",
      message: {
        role: "assistant",
        content: [],
        stopReason: "aborted",
        errorMessage: "Operation aborted",
      },
    },
  ]);

  try {
    await harness.startSession();
    await harness.settleAgent();
    assert.equal(
      (await harness.readWorkerSnapshot("session-123", "worker-session")).latestSettlement.response,
      "Operation aborted",
    );
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    else process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = original;
  }
});

for (const stopReason of ["toolUse", "length", "deferred", "pending"] as const) {
  test(`associated workers publish a ${stopReason} settlement without response text`, async () => {
    const harness = createHarness();
    const original = process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = "session-123";
    harness.setCurrentBranch("009-worker-recovery");
    harness.setBranchEntries([
      {
        type: "message",
        id: `assistant-${stopReason}`,
        message: {
          role: "assistant",
          content:
            stopReason === "toolUse"
              ? [{ type: "toolCall", id: "call-1", name: "structured_output", arguments: {} }]
              : [],
          stopReason,
        },
      },
    ]);

    try {
      await harness.startSession();
      await harness.settleAgent();
      assert.deepEqual(
        (await harness.readWorkerSnapshot("session-123", "worker-session")).latestSettlement,
        {
          assistantEntryId: `assistant-${stopReason}`,
          response: `Assistant stopped with reason: ${stopReason}.`,
          hadWatchedPr: false,
        },
      );
    } finally {
      await harness.shutdown();
      if (original === undefined) delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
      else process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = original;
    }
  });
}

test("associated workers publish every settlement, even while a background code review is active", async () => {
  const harness = createHarness();
  const original = process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
  process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = "session-123";
  harness.setCurrentBranch("009-worker-recovery");
  const waiting = {
    type: "message",
    id: "assistant-waiting",
    message: { role: "assistant", content: [{ type: "text", text: "Waiting for the review." }], stopReason: "stop" },
  };
  const review = { runId: "run-1", reviewSessionId: "review-1", startedAt: 1 };

  try {
    harness.setBranchEntries([
      { type: "custom", id: "state-1", customType: "code-review-state", data: { active: [review] } },
      waiting,
    ]);
    await harness.startSession();
    await harness.settleAgent();
    assert.deepEqual(
      (await harness.readWorkerSnapshot("session-123", "worker-session")).latestSettlement,
      { assistantEntryId: "assistant-waiting", response: "Waiting for the review.", hadWatchedPr: false },
    );

    // The run the review result started settles too.
    harness.setBranchEntries([
      { type: "custom", id: "state-1", customType: "code-review-state", data: { active: [review] } },
      waiting,
      { type: "custom", id: "state-2", customType: "code-review-state", data: { active: [] } },
      {
        type: "message",
        id: "assistant-done",
        message: { role: "assistant", content: [{ type: "text", text: "Review addressed." }], stopReason: "stop" },
      },
    ]);
    await harness.settleAgent();
    assert.deepEqual(
      (await harness.readWorkerSnapshot("session-123", "worker-session")).latestSettlement,
      { assistantEntryId: "assistant-done", response: "Review addressed.", hadWatchedPr: false },
    );
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    else process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = original;
  }
});

test("orchestration delivers each latest settlement once, with or without a PR", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");

  try {
    await harness.writeWorkerSnapshot("session-123", "worker-session", [], {
      branch: "009-worker-recovery",
      assistantEntryId: "assistant-one",
      response: "A required credential is missing.",
      hadWatchedPr: false,
    });
    await harness.startSession();

    assert.match(harness.sentMessages[0] ?? "", /^<worker-message>\nNot a user message\.[\s\S]*<\/worker-message>/);
    assert.match(
      harness.sentMessages[0] ?? "",
      /worker 009-worker-recovery stopped and responded with the following message:\n\nA required credential is missing\./,
    );
    assert.match(harness.sentMessages[0] ?? "", /<!-- pr-watch-delivery:/);
    assert.deepEqual(harness.sentMessageDetails[0], { label: "worker-message" });

    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 1);

    await harness.writeWorkerSnapshot("session-123", "worker-session", [], {
      branch: "009-worker-recovery",
      assistantEntryId: "assistant-two",
      response: "The second attempt also stopped.",
      hadWatchedPr: false,
    });
    await harness.runPoll();
    assert.match(harness.sentMessages[1] ?? "", /The second attempt also stopped\./);

    await harness.writeWorkerSnapshot("session-123", "worker-session", [104], {
      branch: "009-worker-recovery",
      assistantEntryId: "assistant-three",
      response: "The pull request is open.",
      hadWatchedPr: true,
    });
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 3);
    assert.match(harness.sentMessages[2] ?? "", /worker 009-worker-recovery stopped and responded with the following message:\n\nThe pull request is open\./);

    // A reply to the orchestrator and a later settlement in the same snapshot
    // both arrive.
    await harness.writeWorkerSnapshot("session-123", "worker-session", [104], {
      branch: "009-worker-recovery",
      assistantEntryId: "assistant-five",
      response: "Fixed the failing check.",
      hadWatchedPr: true,
    }, [
      { assistantEntryId: "assistant-four", response: "Decision for you: keep the empty-ID refusal?" },
      { assistantEntryId: "assistant-six", response: "Decision for you: rename the column?" },
    ]);
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 4);
    assert.match(harness.sentMessages[3] ?? "", /rename the column\?/);
    assert.match(
      harness.sentMessages[3] ?? "",
      /worker 009-worker-recovery replied to your message:\nRepository: \/work\/repos\/\.git\n\nDecision for you: keep the empty-ID refusal\?/,
    );
    assert.match(harness.sentMessages[3] ?? "", /worker 009-worker-recovery stopped and responded with the following message:\n\nFixed the failing check\./);
    assert.deepEqual(harness.sentMessageDetails[3], { label: "worker-message" });
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 4);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("a worker with a PR publishes its reply to an orchestrator message apart from later settlements", async () => {
  await withWorker(async (harness) => {
    await harness.activate(104);
    // Pi persists a delivered message only after the run's first turn_start.
    harness.setMessageDelivery(false);
    const queued = runMessageWorker(["ticket-one", "Address review 77 on the retry loop."]);
    assert.equal(queued.status, 0, queued.stderr);
    await harness.runInboxPoll();
    assert.equal(harness.sentMessages.length, 1);
    const delivered = { type: "custom_message", customType: "pr-watch-harness", content: harness.sentMessages[0], display: true };
    const assistant = (id: string, text: string) =>
      ({ type: "message", id, message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });

    harness.setBranchEntries([delivered, assistant("assistant-reply", "Fixed the loop. Decision for you: drop the retry cap?")]);
    await harness.settleAgent();
    const reply = { assistantEntryId: "assistant-reply", response: "Fixed the loop. Decision for you: drop the retry cap?", hadWatchedPr: true };
    let snapshot = await harness.readWorkerSnapshot("session-123", "worker-session");
    assert.deepEqual(snapshot.replies, [reply]);

    // A later run, such as a CI repair, answers no orchestrator message.
    harness.setBranchEntries([delivered, assistant("assistant-ci", "Fixed the failing check.")]);
    await harness.settleAgent();
    snapshot = await harness.readWorkerSnapshot("session-123", "worker-session");
    assert.equal(snapshot.latestSettlement.assistantEntryId, "assistant-ci");
    assert.deepEqual(snapshot.replies, [reply]);

    // A second reply joins the first rather than replacing it.
    const followUp = runMessageWorker(["ticket-one", "Keep the cap at three."]);
    assert.equal(followUp.status, 0, followUp.stderr);
    await harness.runInboxPoll();
    const second = { type: "custom_message", customType: "pr-watch-harness", content: harness.sentMessages.at(-1), display: true };
    harness.setBranchEntries([delivered, second, assistant("assistant-second", "Kept it at three.")]);
    await harness.settleAgent();
    snapshot = await harness.readWorkerSnapshot("session-123", "worker-session");
    assert.deepEqual(snapshot.replies, [reply, { assistantEntryId: "assistant-second", response: "Kept it at three.", hadWatchedPr: true }]);
  });
});

test("orchestration delivers every reply from a worker without a PR once", async () => {
  await withOrchestrator(async (parent) => {
    const second = { assistantEntryId: "assistant-two", response: "Second answer.", hadWatchedPr: false };
    await parent.writeWorkerSnapshot("session-123", "worker-session", [], { branch: "009-worker-recovery", ...second }, [
      { assistantEntryId: "assistant-one", response: "First answer.", hadWatchedPr: false },
      second,
    ]);
    await parent.runPoll();
    assert.equal(parent.sentMessages.length, 1);
    assert.match(parent.sentMessages[0] ?? "", /replied to your message:[\s\S]*First answer\.[\s\S]*replied to your message:[\s\S]*Second answer\./);
    assert.doesNotMatch(parent.sentMessages[0] ?? "", /stopped and responded/);
    await parent.runPoll();
    assert.equal(parent.sentMessages.length, 1);
  });
});

test("a busy orchestrator keeps a queued reply after newer replies push it out of the snapshot", async () => {
  await withOrchestrator(async (parent) => {
    await parent.startAgent();
    const reply = (n: number) => ({ assistantEntryId: `assistant-${n}`, response: `Answer ${n}.` });
    await parent.writeWorkerSnapshot("session-123", "worker-session", [104], undefined, [reply(1)]);
    await parent.runPoll();
    await parent.writeWorkerSnapshot("session-123", "worker-session", [104], undefined, [2, 3, 4, 5, 6].map(reply));
    await parent.runPoll();
    assert.equal(parent.sentMessages.length, 0);

    parent.setIdle(true);
    await parent.settleAgent();
    assert.equal(parent.sentMessages.length, 1);
    for (const n of [1, 2, 3, 4, 5, 6]) assert.match(parent.sentMessages[0] ?? "", new RegExp(`Answer ${n}\\.`));
  });
});

test("resolved worker settlements stay deduplicated after orchestration resume", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  await harness.writeWorkerSnapshot("session-123", "worker-session", [], {
    branch: "009-worker-recovery",
    assistantEntryId: "assistant-one",
    response: "A required credential is missing.",
    hadWatchedPr: false,
  });
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 4,
        mode: "active",
        watchedPrs: [],
        pendingPrUpdates: [],
        pendingWorkerSettlements: [],
        recentGhOutputs: [],
        orchestrationSessionId: "session-123",
        resolvedWorkerSettlementIds: ["worker-session:assistant-one"],
      },
    },
  ]);

  try {
    await harness.startSession("resume");
    assert.deepEqual(harness.sentMessages, []);
    await harness.runPoll();
    assert.deepEqual(harness.sentMessages, []);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("worker fallback waits in the existing delivery loop while the orchestrator is busy", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  harness.setIdle(false);

  try {
    await harness.writeWorkerSnapshot("session-123", "worker-session", [], {
      branch: "009-worker-recovery",
      assistantEntryId: "assistant-one",
      response: "A required credential is missing.",
      hadWatchedPr: false,
    });
    await harness.startSession();
    assert.deepEqual(harness.sentMessages, []);

    harness.setIdle(true);
    await harness.settleAgent();
    assert.equal(harness.sentMessages.length, 1);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

async function withWorker(
  action: (harness: ReturnType<typeof createHarness>) => Promise<void>,
  options: Parameters<typeof createHarness>[0] = {},
): Promise<void> {
  const harness = createHarness(options);
  const original = process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
  process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = "session-123";
  harness.setCurrentBranch("ticket-one");
  try {
    await harness.startSession();
    await action(harness);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    else process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = original;
  }
}

async function withOrchestrator(
  action: (harness: ReturnType<typeof createHarness>) => Promise<void>,
  options: Parameters<typeof createHarness>[0] = {},
): Promise<void> {
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  const harness = createHarness({ ...options, sessionId: "parent-session" });
  try {
    await harness.startSession();
    await action(harness);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
}

test("a quota-paused worker is not reported stopped and its parent hears when it resumes", async () => {
  await withWorker(async (worker) => {
    const model = { provider: "claude-bridge", id: "claude-test" };
    const resetAt = Date.now() + 3_600_000;
    const wait = planQuotaWait("limited", { window: "five_hour", resetAt }, undefined, Date.now(), 0)!;
    Object.assign(worker.ctx, { model });
    const failure = { type: "message", id: "limited", message: {
      role: "assistant", provider: model.provider, model: model.id, stopReason: "error", errorMessage: "Usage limited",
      content: [], diagnostics: [{ type: "claude_bridge_subscription_limit", details: { window: "five_hour", resetAt } }],
    } };
    worker.setBranchEntries([failure, { type: "custom", customType: STATE_TYPE, data: wait }]);
    await worker.settleAgent();
    const paused = await worker.readWorkerSnapshot("session-123", "worker-session");
    assert.deepEqual(paused.quotaWait, { failureId: wait.failureId, dueAt: wait.dueAt });
    assert.equal(paused.latestSettlement, undefined);

    await withOrchestrator(async (parent) => {
      assert.equal(parent.sentMessages.length, 1);
      assert.match(parent.sentMessages[0]!, /Worker ticket-one is paused.*scheduled to resume.*Do not restart it/);
      assert.doesNotMatch(parent.sentMessages[0]!, /stopped and responded/);
      await parent.runPoll();
      assert.equal(parent.sentMessages.length, 1);

      worker.setBranchEntries([failure, { type: "custom", customType: STATE_TYPE, data: null },
        { type: "custom_message", customType: CONTINUATION_TYPE, id: "continued", content: "Continue.", details: wait }]);
      await worker.startAgent();
      await worker.runPoll();
      await parent.runPoll();
      assert.match(parent.sentMessages[1]!, /Worker ticket-one automatically resumed/);
      assert.doesNotMatch(parent.sentMessages[1]!, /stopped and responded/);
      await parent.runPoll();
      assert.equal(parent.sentMessages.length, 2);
    }, { stateRoot: worker.stateRoot });
  });
});

test("a worker cut off in the run after its quota pause is not reported stopped by the limit", async () => {
  await withWorker(async (worker) => {
    const model = { provider: "claude-bridge", id: "claude-test" };
    const resetAt = Date.now() + 3_600_000;
    const wait = planQuotaWait("limited", { window: "five_hour", resetAt }, undefined, Date.now(), 0)!;
    Object.assign(worker.ctx, { model });
    const failure = { type: "message", id: "limited", message: {
      role: "assistant", provider: model.provider, model: model.id, stopReason: "error", errorMessage: "Usage limited",
      content: [], diagnostics: [{ type: "claude_bridge_subscription_limit", details: { window: "five_hour", resetAt } }],
    } };
    worker.setBranchEntries([failure, { type: "custom", customType: STATE_TYPE, data: wait }]);
    await worker.settleAgent();
    // Something other than the scheduled resume starts it again, and Pi dies during that run.
    const branch = [failure, { type: "custom", customType: STATE_TYPE, data: null },
      { type: "message", id: "typed", message: { role: "user", content: "Go on." } }];
    worker.setBranchEntries(branch);
    await worker.startAgent();
    await worker.shutdown();

    const reopened = createHarness({ stateRoot: worker.stateRoot });
    reopened.setCurrentBranch("ticket-one");
    reopened.setBranchEntries(branch);
    try {
      await reopened.startSession();
      assert.equal((await reopened.readWorkerSnapshot("session-123", "worker-session")).latestSettlement, undefined);
    } finally {
      await reopened.shutdown();
    }
  });
});

for (const restart of [true, false]) {
  test(`${restart ? "a restart" : "quitting"} during a quota pause ${restart ? "leaves the worker paused" : "is reported as a stop"} to its orchestrator`, async () => {
    const terminal = process.env.HC_TERMINAL_ID;
    // Only a session in a herdr-core terminal continues by itself.
    process.env.HC_TERMINAL_ID = "pr-watch-test";
    try {
      const worker = createHarness({ sessionId: `paused-${restart}` });
      process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = "session-123";
      worker.setCurrentBranch("ticket-one");
      await worker.startSession();
      const model = { provider: "claude-bridge", id: "claude-test" };
      const resetAt = Date.now() + 3_600_000;
      const wait = planQuotaWait("limited", { window: "five_hour", resetAt }, undefined, Date.now(), 0)!;
      Object.assign(worker.ctx, { model });
      worker.setBranchEntries([{ type: "message", id: "limited", message: {
        role: "assistant", provider: model.provider, model: model.id, stopReason: "error", errorMessage: "Usage limited",
        content: [], diagnostics: [{ type: "claude_bridge_subscription_limit", details: { window: "five_hour", resetAt } }],
      } }, { type: "custom", customType: STATE_TYPE, data: wait }]);
      await worker.settleAgent();
      if (restart) markEnding(worker.ctx.sessionManager as any);
      await worker.shutdown();
      const snapshot = await worker.readWorkerSnapshot("session-123", `paused-${restart}`);
      assert.deepEqual(snapshot.quotaWait, restart ? { failureId: wait.failureId, dueAt: wait.dueAt } : undefined);
      assert.equal(snapshot.latestSettlement?.response, restart ? undefined : "Usage limited");
      if (!restart) return;

      // Reopened too late to resume: usage-limit-resume drops the wait, and that is a stop.
      const reopened = createHarness({ stateRoot: worker.stateRoot, sessionId: "paused-true" });
      reopened.setCurrentBranch("ticket-one");
      Object.assign(reopened.ctx, { model });
      reopened.setBranchEntries(worker.ctx.sessionManager.getBranch());
      try {
        await reopened.startSession();
        reopened.setBranchEntries([...worker.ctx.sessionManager.getBranch(), { type: "custom", customType: STATE_TYPE, data: null }]);
        await reopened.runPoll();
        const dropped = await reopened.readWorkerSnapshot("session-123", "paused-true");
        assert.equal(dropped.quotaWait, undefined);
        assert.equal(dropped.latestSettlement?.response, "Usage limited");
      } finally {
        await reopened.shutdown();
      }
    } finally {
      delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
      if (terminal === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = terminal;
    }
  });
}

test("an orchestrator message wakes a worker before its quota reset", async () => {
  await withWorker(async (worker) => {
    const model = { provider: "claude-bridge", id: "claude-test" };
    const resetAt = Date.now() + 3_600_000;
    const wait = planQuotaWait("limited", { window: "five_hour", resetAt }, undefined, Date.now(), 0)!;
    Object.assign(worker.ctx, { model });
    worker.setBranchEntries([
      { type: "message", id: "limited", message: {
        role: "assistant", provider: model.provider, model: model.id, stopReason: "error",
        diagnostics: [{ type: "claude_bridge_subscription_limit", details: { window: "five_hour", resetAt } }],
      } },
      { type: "custom", customType: STATE_TYPE, data: wait },
    ]);
    const inbox = worker.workerInbox("session-123", "worker-session");
    await mkdir(inbox, { recursive: true });
    await writeFile(join(inbox, "pending.json"), JSON.stringify({ version: 1, id: "pending", text: "Continue." }));

    await worker.runInboxPoll();

    assert.equal(worker.sentMessages.length, 1);
    assert.match(worker.sentMessages[0]!, /Message from the orchestrator:\n\nContinue\./);
    assert.deepEqual(worker.sentMessageOptions[0], { triggerTurn: true });
  });
});

function parentInbox(harness: ReturnType<typeof createHarness>): string {
  return join(harness.stateRoot, "session-123", "orchestrator-inbox");
}

test("ask_orchestrator replaces the generic messaging tool and rejects ordinary sessions and orchestrators", async () => {
  const ordinary = createHarness();
  assert.equal(ordinary.tools.has("message_orchestrator"), false);
  const parameters = ordinary.tools.get("ask_orchestrator")!.parameters;
  assert.deepEqual(parameters.required, ["request"]);
  assert.deepEqual(Object.keys(parameters.properties), ["request", "context"]);
  await assert.rejects(ordinary.callTool("ask_orchestrator", "Question"), /requires a worker session/);
  await withOrchestrator(async (parent) => {
    await assert.rejects(parent.callTool("ask_orchestrator", "Question"), /requires a worker session/);
  });
});

test("ask_orchestrator queues a private envelope using restored worker identity, not launch environment", async () => {
  await withWorker(async (worker) => {
    const saved = worker.savedStates.at(-1);
    await worker.shutdown();
    worker.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: saved }]);
    await worker.startSession("resume");
    assert.equal(process.env.PI_PARENT_ORCHESTRATION_SESSION_ID, undefined);
    await assert.rejects(worker.callTool("ask_orchestrator", "   "), /non-empty/);
    await assert.rejects(worker.callTool("ask_orchestrator", "   ", "Evidence alone is not a request"), /non-empty/);
    await assert.rejects(worker.callTool("ask_orchestrator", "x".repeat(16_001)), /at most 16000/);
    await assert.rejects(worker.callTool("ask_orchestrator", "x".repeat(8_000), "y".repeat(8_000)), /at most 16000/);
    const result = await worker.callTool("ask_orchestrator", "  Which contract should win?  ");
    const { messageId, orchestrationId } = result.details;
    assert.equal(orchestrationId, "session-123");
    const files = await readdir(parentInbox(worker));
    assert.deepEqual(files, [`${messageId}.json`]);
    const envelope = JSON.parse(await readFile(join(parentInbox(worker), files[0]!), "utf8"));
    assert.equal(envelope.text, "Which contract should win?");
    assert.deepEqual(envelope.worker, {
      orchestrationId: "session-123", sessionId: "worker-session", branch: "ticket-one",
      gitCommonDir: "/work/repos/.git", createdAt: envelope.worker.createdAt,
    });
    assert.ok(Number.isSafeInteger(envelope.worker.createdAt));
    assert.equal((await stat(join(parentInbox(worker), files[0]!))).mode & 0o777, 0o600);
    assert.equal((await stat(parentInbox(worker))).mode & 0o777, 0o700);
    assert.ok(worker.execCalls.every((call) => call.command !== "herdr" && call.command !== "tmux"));
    assert.match(result.content[0].text, /Queued request/);
  });
});

test("ask_orchestrator accepts a maximum-length request with blank optional context", async () => {
  await withWorker(async (worker) => {
    const request = "x".repeat(16_000);
    const sent = await worker.callTool("ask_orchestrator", request, "  \n  ");
    const envelope = JSON.parse(await readFile(join(parentInbox(worker), `${sent.details.messageId}.json`), "utf8"));
    assert.equal(envelope.text, request);
  });
});

for (const running of [false, true]) {
  test(`worker messages ${running ? "steer a running" : "wake an idle"} orchestrator with harness-supplied identity`, async () => {
    await withWorker(async (worker) => {
      await withOrchestrator(async (parent) => {
        if (running) await parent.startAgent();
        // Any attempt to modify the user's draft fails the test.
        Object.assign(parent.ctx.ui, { setEditorText() { assert.fail("must not modify the prompt editor"); } });
        const result = await worker.callTool("ask_orchestrator", "Help determine the next diagnostic step.", "  CI still fails after two fixes; local checks pass.  ");
        await parent.runInboxPoll();
        assert.equal(parent.sentMessages.length, 1);
        const notice = parent.sentMessages[0]!;
        assert.match(notice, /^<worker-message>\nNot a user message\.[\s\S]*<\/worker-message>/);
        assert.match(notice, /Message from worker repos@ticket-one:/);
        assert.match(notice, /Session: worker-session\nRepository: \/work\/repos\/\.git/);
        assert.ok(notice.includes(`Message ID: ${result.details.messageId}`));
        assert.match(notice, /Help determine the next diagnostic step\.\n\nContext:\nCI still fails after two fixes; local checks pass\./);
        assert.deepEqual(parent.sentMessageOptions[0], running ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: true });
        assert.deepEqual(parent.sentMessageDetails[0], { label: "worker-message" });
        assert.deepEqual(parent.savedStates.at(-1)?.pendingMessages, []);
        assert.deepEqual(await readdir(parentInbox(parent)), []);
        await parent.runInboxPoll();
        assert.equal(parent.sentMessages.length, 1);
      }, { stateRoot: worker.stateRoot });
    });
  });
}

test("stopping orchestration while the inbox is read drops the worker message", async () => {
  await withWorker(async (worker) => {
    await withOrchestrator(async (parent) => {
      await worker.callTool("ask_orchestrator", "Question sent as the orchestrator stops");
      const inbox = parent.runInboxPoll();
      // Real readdir cannot complete within microtask turns, so the stop lands
      // while the inbox read waits on it.
      for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
      await parent.callTool("stop_orchestrating");
      await inbox;
      assert.deepEqual(parent.sentMessages, []);
      assert.deepEqual(parent.savedStates.at(-1)?.pendingMessages, []);
    }, { stateRoot: worker.stateRoot });
  });
});

test("worker messages batch on startup even when the parent was offline", async () => {
  await withWorker(async (worker) => {
    await worker.callTool("ask_orchestrator", "First decision");
    await worker.callTool("ask_orchestrator", "Second decision");
    await withOrchestrator(async (parent) => {
      assert.equal(parent.sentMessages.length, 1);
      assert.match(parent.sentMessages[0]!, /## Update 1/);
      assert.match(parent.sentMessages[0]!, /## Update 2/);
      assert.match(parent.sentMessages[0]!, /First decision/);
      assert.match(parent.sentMessages[0]!, /Second decision/);
      assert.equal(parent.savedStates.at(-1)?.deliveredMessageIds.length, 2);
    }, { stateRoot: worker.stateRoot });
  });
});

test("a fresh persistent parent retains inbox files until transcript acknowledgment is on disk", async () => {
  await withWorker(async (worker) => {
    const sent = await worker.callTool("ask_orchestrator", "Do not lose this question on startup");
    const inboxFile = join(parentInbox(worker), `${sent.details.messageId}.json`);
    const sessions = join(worker.stateRoot, "sessions");
    const firstManager = SessionManager.create(worker.stateRoot, sessions);
    await withOrchestrator(async (parent) => {
      assert.equal(parent.sentMessages.length, 1);
      assert.deepEqual(parent.savedStates.at(-1)?.pendingMessages, []);
      // A custom message and acknowledged state still do not create a file.
      await assert.rejects(stat(firstManager.getSessionFile()!), { code: "ENOENT" });
      assert.ok((await stat(inboxFile)).isFile());
    }, { stateRoot: worker.stateRoot, sessionManager: firstManager });

    // Model a crash/restart: the first parent's entire session was in memory.
    // Its new session stands in for the orchestration's owner.
    await rm(join(worker.stateRoot, "session-123", "holders", "owner.json"));
    const secondManager = SessionManager.create(worker.stateRoot, sessions);
    await withOrchestrator(async (parent) => {
      assert.equal(parent.sentMessages.length, 1);
      assert.match(parent.sentMessages[0]!, /Do not lose this question/);
      assert.ok((await stat(inboxFile)).isFile());
      secondManager.appendMessage({ role: "user", content: "Continue", timestamp: Date.now() });
      await parent.runInboxPoll();
      await assert.rejects(stat(inboxFile), { code: "ENOENT" });
      const persisted = await readFile(secondManager.getSessionFile()!, "utf8");
      assert.ok(persisted.includes(sent.details.messageId));
      assert.equal(parent.sentMessages.length, 1);
    }, { stateRoot: worker.stateRoot, sessionManager: secondManager });
  });
});

test("batches larger than duplicate history are pruned without replaying old inbox files", async () => {
  await withWorker(async (worker) => {
    const first = await worker.callTool("ask_orchestrator", "Batch question");
    const directory = parentInbox(worker);
    const template = JSON.parse(await readFile(join(directory, `${first.details.messageId}.json`), "utf8"));
    for (let index = 0; index < 105; index += 1) {
      const id = `batch-${index}`;
      await writeFile(join(directory, `${id}.json`), JSON.stringify({ ...template, id }));
    }
    await withOrchestrator(async (parent) => {
      assert.equal(parent.sentMessages.length, 1);
      assert.deepEqual(await readdir(directory), []);
      assert.equal(parent.savedStates.at(-1)?.deliveredMessageIds.length, 100);
      await parent.runInboxPoll();
      assert.equal(parent.sentMessages.length, 1);
    }, { stateRoot: worker.stateRoot });
  });
});

test("batched worker messages retain each sender's session and branch", async () => {
  await withWorker(async (first) => {
    await first.callTool("ask_orchestrator", "First worker's question");
    await withWorker(async (second) => {
      second.setCurrentBranch("ticket-two");
      await second.callTool("ask_orchestrator", "Second worker's blocker");
    }, { stateRoot: first.stateRoot, sessionId: "worker-two" });
    await withOrchestrator(async (parent) => {
      assert.equal(parent.sentMessages.length, 1);
      assert.match(parent.sentMessages[0]!, /^<worker-message>\nNot a user message\.\n\nMultiple messages arrived\./);
      assert.deepEqual(parent.sentMessageDetails[0], { label: "worker-message" });
      assert.match(parent.sentMessages[0]!, /worker repos@ticket-one:\nSession: worker-session/);
      assert.match(parent.sentMessages[0]!, /worker repos@ticket-two:\nSession: worker-two/);
      assert.match(parent.sentMessages[0]!, /First worker's question/);
      assert.match(parent.sentMessages[0]!, /Second worker's blocker/);
    }, { stateRoot: first.stateRoot });
  });
});

test("worker messages wait during compaction and paused delivery", async () => {
  await withWorker(async (worker) => {
    await withOrchestrator(async (parent) => {
      parent.setIdle(false); // Busy without an active run: manual compaction.
      await worker.callTool("ask_orchestrator", "Need a decision");
      await parent.runInboxPoll();
      assert.deepEqual(parent.sentMessages, []);
      assert.equal(parent.savedStates.at(-1)?.pendingMessages.length, 1);
      await parent.commands.get("pr-watch")!.handler("pause", parent.ctx);
      await parent.startAgent();
      await parent.runInboxPoll();
      assert.deepEqual(parent.sentMessages, []);
      await parent.withFakeTimer(() => parent.commands.get("pr-watch")!.handler("resume", parent.ctx));
      assert.equal(parent.sentMessages.length, 1);
      assert.deepEqual(parent.sentMessageOptions[0], { triggerTurn: true, deliverAs: "steer" });
    }, { stateRoot: worker.stateRoot });
  });
});

test("unobserved worker steers remain durable, are not repeatedly queued, and replay after restart", async () => {
  await withWorker(async (worker) => {
    await withOrchestrator(async (parent) => {
      parent.setMessageDelivery(false);
      await parent.startAgent();
      const sent = await worker.callTool("ask_orchestrator", "Question before proceeding");
      await parent.runInboxPoll();
      assert.equal(parent.savedStates.at(-1)?.pendingMessages.length, 1);
      assert.equal(parent.savedStates.at(-1)?.pendingSteers.length, 1);
      assert.deepEqual(parent.savedStates.at(-1)?.deliveredMessageIds, []);
      await parent.runInboxPoll();
      assert.equal(parent.sentMessages.length, 1);
      const saved = parent.savedStates.at(-1);
      await parent.shutdown();
      parent.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: saved }]);
      parent.setIdle(true);
      parent.setMessageDelivery(true);
      await parent.startSession("resume");
      assert.equal(parent.sentMessages.length, 2);
      assert.ok(parent.sentMessages[1]!.includes(sent.details.messageId));
      assert.deepEqual(parent.savedStates.at(-1)?.pendingMessages, []);
      await parent.runInboxPoll();
      assert.equal(parent.sentMessages.length, 2);
    }, { stateRoot: worker.stateRoot });
  });
});

test("worker steers observed before a crash are acknowledged on resume without replay", async () => {
  await withWorker(async (worker) => {
    await withOrchestrator(async (parent) => {
      parent.setMessageDelivery(false);
      await parent.startAgent();
      await worker.callTool("ask_orchestrator", "Already reached the transcript");
      await parent.runInboxPoll();
      const saved = parent.savedStates.at(-1);
      await parent.shutdown();
      parent.setBranchEntries([
        { type: "custom", customType: "pr-watch-state", data: saved },
        { type: "custom_message", customType: "pr-watch-harness", content: parent.sentMessages[0] },
      ]);
      parent.setIdle(true);
      parent.setMessageDelivery(true);
      await parent.startSession("resume");
      await parent.runInboxPoll();
      assert.equal(parent.sentMessages.length, 1);
      assert.deepEqual(parent.savedStates.at(-1)?.pendingMessages, []);
      assert.equal(parent.savedStates.at(-1)?.deliveredMessageIds.length, 1);
    }, { stateRoot: worker.stateRoot });
  });
});

test("worker steers dropped by an abort replay and acknowledge only on transcript insertion", async () => {
  await withWorker(async (worker) => {
    await withOrchestrator(async (parent) => {
      parent.setMessageDelivery(false);
      await parent.startAgent();
      await worker.callTool("ask_orchestrator", "Blocked on an ambiguous requirement");
      await parent.runInboxPoll();
      parent.setIdle(true);
      await parent.settleAgent();
      assert.equal(parent.sentMessages.length, 2);
      assert.equal(parent.savedStates.at(-1)?.pendingMessages.length, 1);
      await parent.deliverQueuedMessages();
      assert.deepEqual(parent.savedStates.at(-1)?.pendingMessages, []);
      await parent.runInboxPoll();
      assert.equal(parent.sentMessages.length, 2);
    }, { stateRoot: worker.stateRoot });
  });
});

test("invalid and foreign worker messages are quarantined without blocking valid messages", async () => {
  await withWorker(async (worker) => {
    const sent = await worker.callTool("ask_orchestrator", "Valid question");
    const directory = parentInbox(worker);
    const valid = JSON.parse(await readFile(join(directory, `${sent.details.messageId}.json`), "utf8"));
    const invalid = [
      { ...valid, worker: undefined },
      { ...valid, worker: { ...valid.worker, orchestrationId: "other-parent" } },
      { ...valid, worker: { ...valid.worker, sessionId: "unknown-worker" } },
      { ...valid, worker: { ...valid.worker, gitCommonDir: "/other/repo/.git" } },
      { ...valid, worker: { ...valid.worker, createdAt: "yesterday" } },
      { ...valid, worker: { ...valid.worker, createdAt: Number.MAX_SAFE_INTEGER } },
    ];
    for (const [index, envelope] of invalid.entries()) {
      await writeFile(join(directory, `bad-${index}.json`), JSON.stringify({ ...envelope, id: `bad-${index}` }));
    }
    await withOrchestrator(async (parent) => {
      assert.equal(parent.sentMessages.length, 1);
      assert.match(parent.sentMessages[0]!, /Valid question/);
      assert.deepEqual((await readdir(directory)).sort(), invalid.map((_, index) => `bad-${index}.json.invalid`));
    }, { stateRoot: worker.stateRoot });
  });
});

test("version 4 pending orchestrator messages migrate without losing the pending delivery", async () => {
  await withWorker(async (worker) => {
    const saved = worker.savedStates.at(-1);
    const message = { id: "legacy-message", text: "Legacy correction" };
    const delivery = {
      id: "legacy-delivery", message: "Legacy correction\n<!-- pr-watch-delivery:legacy-delivery -->",
      pendingPrUpdates: [], pendingOrchestratorMessages: [message],
    };
    await worker.shutdown();
    worker.setSavedState({
      ...saved, pendingMessages: undefined, deliveredMessageIds: undefined,
      pendingOrchestratorMessages: [message], deliveredOrchestratorMessageIds: ["already-delivered"], pendingDelivery: delivery,
    });
    await worker.startSession("resume");
    assert.equal(worker.sentMessages.length, 1);
    assert.match(worker.sentMessages[0]!, /Legacy correction/);
    assert.deepEqual(worker.savedStates.at(-1)?.pendingMessages, []);
    assert.deepEqual(worker.savedStates.at(-1)?.deliveredMessageIds, ["already-delivered", "legacy-message"]);
    assert.equal(worker.savedStates.at(-1)?.pendingOrchestratorMessages, undefined);
  });
});

const messageWorker = join(import.meta.dirname, "../../../../.agents/skills/orchestrator/scripts/message-worker");

function runMessageWorker(args: string[], orchestrationId = "session-123") {
  return spawnSync(messageWorker, args, {
    encoding: "utf8",
    env: { ...process.env, PI_ORCHESTRATION_SESSION_ID: orchestrationId },
  });
}

test("associated workers receive failing CI but not passing CI", async () => {
  await withWorker(async (harness) => {
    await harness.activate(104);
    harness.checks.set(104, [terminalCheck("104")]);
    await harness.runPoll();
    assert.deepEqual(harness.sentMessages, []);

    harness.checks.set(104, [failingCheck("104")]);
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 1);
    assert.match(harness.sentMessages[0] ?? "", /CI finished for branch remove-collapse-command \(PR #104\)/);
  });
});

test("associated workers do not receive PR feedback", async () => {
  await withWorker(async (harness) => {
    await harness.activate(104);
    harness.reviews.set(104, [{ id: 77, user: { login: "reviewer", type: "User" } }]);
    harness.reviewComments.set(104, [{ id: 78, user: { login: "review-bot[bot]", type: "Bot" } }]);
    harness.issueComments.set(104, [{ id: 79, user: { login: "reviewer", type: "User" } }]);
    await harness.runPoll();
    assert.deepEqual(harness.sentMessages, []);
  });
});

test("associated workers still receive merge conflicts", async () => {
  await withWorker(async (harness) => {
    await harness.activate(104);
    harness.prs.get(104)!.mergeable = "CONFLICTING";
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 1);
    assert.match(harness.sentMessages[0] ?? "", /PR #104 now has merge conflicts/);
  });
});

test("message-worker steers a running worker once, without waiting for it to settle", async () => {
  await withWorker(async (harness) => {
    await harness.startAgent();
    const queued = runMessageWorker(["ticket-one", "Address review 77 on the retry loop."]);
    assert.equal(queued.status, 0, queued.stderr);
    assert.match(queued.stdout, /steers the worker's current turn/);

    await harness.runInboxPoll();
    assert.equal(harness.sentMessages.length, 1);
    assert.deepEqual(harness.sentMessageOptions[0], { triggerTurn: true, deliverAs: "steer" });
    assert.deepEqual(harness.sentMessageDetails[0], { label: "orchestrator-message" });
    assert.match(harness.sentMessages[0] ?? "", /^<orchestrator-message>\nNot a user message\.[\s\S]*<\/orchestrator-message>/);
    assert.match(
      harness.sentMessages[0] ?? "",
      /Message from the orchestrator:\n\nAddress review 77 on the retry loop\./,
    );
    assert.deepEqual(await readdir(harness.workerInbox("session-123", "worker-session")), []);
    assert.deepEqual(harness.savedStates.at(-1)?.pendingMessages, []);
    assert.equal(harness.savedStates.at(-1)?.deliveredMessageIds?.length, 1);

    harness.setIdle(true);
    await harness.settleAgent();
    await harness.runInboxPoll();
    assert.equal(harness.sentMessages.length, 1);
  });
});

test("a steered orchestrator message dropped by an abort is resent when the run settles", async () => {
  await withWorker(async (harness) => {
    harness.setMessageDelivery(false);
    await harness.startAgent();
    const queued = runMessageWorker(["ticket-one", "Revert the schema change."]);
    assert.equal(queued.status, 0, queued.stderr);
    await harness.runInboxPoll();
    assert.equal(harness.sentMessages.length, 1);

    // Esc clears Pi's steering queue before the message reaches the transcript.
    assert.equal(harness.savedStates.at(-1)?.pendingMessages.length, 1);
    harness.setMessageDelivery(true);
    harness.setIdle(true);
    await harness.settleAgent();
    assert.equal(harness.sentMessages.length, 2);
    assert.deepEqual(harness.sentMessageOptions[1], { triggerTurn: true });
    assert.match(harness.sentMessages[1] ?? "", /Message from the orchestrator:\n\nRevert the schema change\./);
    assert.deepEqual(harness.savedStates.at(-1)?.pendingMessages, []);

    await harness.settleAgent();
    assert.equal(harness.sentMessages.length, 2);
  });
});

test("message-worker starts a turn for an idle worker", async () => {
  await withWorker(async (harness) => {
    const queued = runMessageWorker(["ticket-one", "Update onto the landing branch."]);
    assert.equal(queued.status, 0, queued.stderr);

    await harness.runInboxPoll();
    assert.equal(harness.sentMessages.length, 1);
    assert.deepEqual(harness.sentMessageOptions[0], { triggerTurn: true });
    assert.deepEqual(harness.sentMessageDetails[0], { label: "orchestrator-message" });
    assert.match(harness.sentMessages[0] ?? "", /Message from the orchestrator:\n\nUpdate onto the landing branch\./);
    assert.deepEqual(harness.savedStates.at(-1)?.pendingMessages, []);
  });
});

test("orchestrator messages wait out a busy session with no run, then steer the next run", async () => {
  await withWorker(async (harness) => {
    // A manual compaction makes the session busy without an agent run.
    harness.setIdle(false);
    const queued = runMessageWorker(["ticket-one", "Stop editing the generated client."]);
    assert.equal(queued.status, 0, queued.stderr);
    await harness.runInboxPoll();
    assert.deepEqual(harness.sentMessages, []);
    assert.equal(harness.savedStates.at(-1)?.pendingMessages?.length, 1);

    await harness.startAgent();
    assert.equal(harness.sentMessages.length, 1);
    assert.deepEqual(harness.sentMessageOptions[0], { triggerTurn: true, deliverAs: "steer" });
    assert.deepEqual(harness.savedStates.at(-1)?.pendingMessages, []);
  });
});

test("a batch mixing PR updates and orchestrator messages keeps the PR Watch tag and label", async () => {
  await withWorker(async (harness) => {
    await harness.activate(104);
    harness.setIdle(false);
    harness.checks.set(104, [failingCheck("104")]);
    await harness.runPoll();
    assert.equal(runMessageWorker(["ticket-one", "Fix the failing check first."]).status, 0);
    await harness.runInboxPoll();
    assert.deepEqual(harness.sentMessages, []);

    harness.setIdle(true);
    await harness.settleAgent();
    assert.equal(harness.sentMessages.length, 1);
    assert.match(harness.sentMessages[0] ?? "", /^<pr-watch-harness-notification>\nNot a user message\.\n\nPR watch detected multiple updates\./);
    assert.match(harness.sentMessages[0] ?? "", /Message from the orchestrator:\n\nFix the failing check first\./);
    assert.deepEqual(harness.sentMessageDetails[0], { label: "pr-watch-notification" });
  });
});

test("paused PR Watch holds orchestrator messages for a running worker", async () => {
  await withWorker(async (harness) => {
    await harness.commands.get("pr-watch")?.handler("pause", harness.ctx);
    await harness.startAgent();
    const queued = runMessageWorker(["ticket-one", "Keep the public API unchanged."]);
    assert.equal(queued.status, 0, queued.stderr);
    await harness.runInboxPoll();
    assert.deepEqual(harness.sentMessages, []);
    assert.equal(harness.savedStates.at(-1)?.pendingMessages?.length, 1);
  });
});

test("orchestrator messages delivered before a restart are not delivered again", async () => {
  await withWorker(async (harness) => {
    const directory = harness.workerInbox("session-123", "worker-session");
    await mkdir(directory, { recursive: true });
    const message = { version: 1, id: "0001-a", text: "Update onto the landing branch." };
    await writeFile(join(directory, "0001-a.json"), JSON.stringify(message));
    await harness.runInboxPoll();
    assert.equal(harness.sentMessages.length, 1);

    // A file that was not removed must not produce a second delivery.
    await writeFile(join(directory, "0001-a.json"), JSON.stringify(message));
    harness.setBranchEntries([
      ...[{ type: "custom", customType: "pr-watch-state", data: harness.savedStates.at(-1) }],
    ]);
    await harness.startSession("resume");
    await harness.runInboxPoll();
    assert.equal(harness.sentMessages.length, 1);
    assert.deepEqual(await readdir(directory), []);
  });
});

test("invalid orchestrator messages are set aside and reported", async () => {
  await withWorker(async (harness) => {
    const directory = harness.workerInbox("session-123", "worker-session");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "bad.json"), "{corrupt");
    await harness.runInboxPoll();
    assert.deepEqual(harness.sentMessages, []);
    assert.deepEqual(await readdir(directory), ["bad.json.invalid"]);
    assert.match(harness.savedStates.at(-1)?.lastError ?? "", /Could not read orchestrator messages: bad\.json/);
  });
});

test("message-worker sends to the newest worker when a ticket was respawned", async () => {
  await withWorker(async (harness) => {
    const stale = await harness.writeWorkerSnapshot("session-123", "old-worker", [], {
      branch: "ticket-one",
      assistantEntryId: "assistant-old",
      response: "Stopped.",
      hadWatchedPr: false,
    });
    const snapshot = JSON.parse(await readFile(stale, "utf8"));
    await writeFile(stale, JSON.stringify({ ...snapshot, revision: 1 }));

    const queued = runMessageWorker(["ticket-one", "hello"]);
    assert.equal(queued.status, 0, queued.stderr);
    assert.equal((await readdir(harness.workerInbox("session-123", "worker-session"))).length, 1);
    await assert.rejects(readdir(harness.workerInbox("session-123", "old-worker")));
  });
});

test("message-worker requires a worker on the ticket branch and a message", async () => {
  await withWorker(async () => {
    const missing = runMessageWorker(["unknown-ticket", "hello"]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /no Pi worker found on branch unknown-ticket/);

    const empty = runMessageWorker(["ticket-one", "   "]);
    assert.notEqual(empty.status, 0);
    assert.match(empty.stderr, /non-empty message/);

    const noOrchestration = spawnSync(messageWorker, ["ticket-one", "hello"], {
      encoding: "utf8",
      env: { ...process.env, PI_ORCHESTRATION_SESSION_ID: "" },
    });
    assert.equal(noOrchestration.status, 2);
  });
});

function gitRepo(): { directory: string; commonDir: string } {
  const directory = tempDir("pr-watch-repo-");
  execFileSync("git", ["init", "-q", directory]);
  const commonDir = execFileSync("git", ["-C", directory, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
  }).trim();
  return { directory, commonDir };
}

test("workers publish their repo so message-worker can tell same-named branches apart", async () => {
  const harness = createHarness();
  const original = process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
  process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = "session-123";
  const ios = gitRepo();
  const android = gitRepo();
  harness.setGitDirectory(ios.directory);
  try {
    await harness.startSession();
    const published = await harness.readWorkerSnapshot("session-123", "worker-session");
    assert.equal(published.gitCommonDir, ios.commonDir);

    const androidSnapshot = await harness.writeWorkerSnapshot("session-123", "android-worker", []);
    const snapshot = JSON.parse(await readFile(androidSnapshot, "utf8"));
    await writeFile(androidSnapshot, JSON.stringify({ ...snapshot, branch: published.branch, gitCommonDir: android.commonDir }));

    const send = (args: string[], cwd: string) =>
      spawnSync(messageWorker, args, { encoding: "utf8", cwd, env: { ...process.env, PI_ORCHESTRATION_SESSION_ID: "session-123" } });

    const explicit = send(["--repo", android.directory, published.branch, "Android only."], tmpdir());
    assert.equal(explicit.status, 0, explicit.stderr);
    assert.equal((await readdir(harness.workerInbox("session-123", "android-worker"))).length, 1);

    const fromCwd = send([published.branch, "iOS only."], ios.directory);
    assert.equal(fromCwd.status, 0, fromCwd.stderr);
    assert.equal((await readdir(harness.workerInbox("session-123", "worker-session"))).length, 1);
    assert.equal((await readdir(harness.workerInbox("session-123", "android-worker"))).length, 1);

    const ambiguous = send([published.branch, "Who gets this?"], tmpdir());
    assert.notEqual(ambiguous.status, 0);
    assert.match(ambiguous.stderr, /in several repos .*pass --repo/);

    const missing = send(["--repo", tmpdir(), published.branch, "hello"], tmpdir());
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /--repo requires a Git checkout/);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    else process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = original;
  }
});

test("orchestrate promotes a running session, keeps its watched PRs, and survives resume", async () => {
  const harness = createHarness();
  const names = ["HOME", "PI_ORCHESTRATION_SESSION_ID", "PI_PARENT_ORCHESTRATION_SESSION_ID"];
  const saved = names.map((name) => process.env[name]);
  const home = tempDir("pr-watch-home-");
  const skillPath = join(home, ".agents/skills/orchestrator/SKILL.md");
  await mkdir(join(home, ".agents/skills/orchestrator"), { recursive: true });
  await writeFile(skillPath, "---\nname: orchestrator\n---\n# Orchestrator\n\nCoordinate workers.\n");
  process.env.HOME = home;
  delete process.env.PI_ORCHESTRATION_SESSION_ID;
  delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;

  try {
    await harness.startSession();
    await harness.activate(104);
    const result = await harness.callTool("orchestrate");
    const orchestrationId = harness.savedStates.at(-1)?.orchestrationSessionId;
    assert.match(orchestrationId ?? "", /^[0-9a-f-]{36}$/);
    assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, orchestrationId);
    assert.match(result.content[0].text, new RegExp(`now orchestration ${orchestrationId}`));
    assert.match(result.content[0].text, /# Orchestrator\n\nCoordinate workers\.$/);
    assert.doesNotMatch(result.content[0].text, /name: orchestrator/);

    // Membership reconciliation drops non-worker PRs unless explicitly watched.
    await harness.runPoll();
    assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map((watched: any) => watched.pr.number), [104]);

    await harness.callTool("orchestrate");
    assert.equal(harness.savedStates.at(-1)?.orchestrationSessionId, orchestrationId);

    harness.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: harness.savedStates.at(-1) }]);
    delete process.env.PI_ORCHESTRATION_SESSION_ID;
    await harness.startSession("resume");
    assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, orchestrationId);
  } finally {
    await harness.shutdown();
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
});

test("switching sessions after orchestrate does not enroll the next session", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  delete process.env.PI_ORCHESTRATION_SESSION_ID;

  try {
    await harness.startSession();
    await harness.activate(104);
    const ordinary = structuredClone(harness.savedStates.at(-1));
    assert.equal(ordinary.orchestrationSessionId, undefined);

    await harness.callTool("orchestrate");
    assert.ok(process.env.PI_ORCHESTRATION_SESSION_ID);
    await harness.shutdown();

    // Pi switches sessions by tearing down the runtime and loading the
    // extensions again.
    const next = createHarness();
    next.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: ordinary }]);
    await next.startSession("resume");
    const resumed = next.savedStates.at(-1);
    assert.equal(resumed.orchestrationSessionId, undefined);
    assert.deepEqual(resumed.watchedPrs.map((watched: any) => watched.pr.number), [104]);
    assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, undefined);
    await next.shutdown();
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("orchestrate refuses to promote a worker session", async () => {
  await withWorker(async (harness) => {
    await assert.rejects(harness.callTool("orchestrate"), /worker session cannot become an orchestrator/);
    assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, undefined);
  });
});

test("the Chief of Staff watches no PR or SHA and has no orchestrate or watch tools", async () => {
  const harness = createHarness({ sessionId: "chief-pr-watch" });
  setChiefRole("chief-pr-watch", "held");
  try {
    await harness.startSession();
    for (const name of ["orchestrate", "watch_pr", "unwatch_pr"]) assert.equal(harness.activeTools().includes(name), false, name);
    assert.equal(harness.activeTools().includes("ask_user"), true);
    await assert.rejects(harness.callTool("orchestrate"), /Chief of Staff does not orchestrate/);
    await assert.rejects(harness.callTool("watch_pr", "105"), /Chief of Staff watches no PRs/);
    await assert.rejects(harness.callTool("unwatch_pr", "105"), /Chief of Staff watches no PRs/);
    await harness.runCommand("pr-watch", "add 105");
    assert.match(harness.notifications.at(-1) ?? "", /Chief of Staff watches no PRs/);

    const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
    await harness.handlers.get("before_agent_start")?.(event, harness.ctx);
    assert.match(event.systemPromptOptions.sections.pr_watch ?? "", /watches no PR or commit for the Chief of Staff/);
    assert.doesNotMatch(event.systemPromptOptions.sections.pr_watch ?? "", /watch_pr|after supported PR commands/);

    await harness.push();
    await harness.activate(104);
    await harness.merge();
    harness.setCurrentBranch("main");
    await runBash(harness, "git push origin main", "old-sha..tip-sha  main -> main\n");
    await harness.rerun();
    await harness.runCommand("pr-watch", "on");
    await harness.runCommand("pr-watch", "reset");
    assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs ?? [], []);
    assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
    assert.equal(harness.execCalls.some(({ command, args }) => command === "ghp" && args[0] === "branch-tip"), false);
    assert.deepEqual(harness.sentMessages, []);
  } finally {
    setChiefRole("chief-pr-watch", undefined);
    await harness.shutdown();
  }
});

test("becoming the Chief of Staff drops every watch and buffered update, and leaving it restores ordinary watching", async () => {
  const harness = createHarness({ sessionId: "chief-promoted" });
  try {
    await harness.startSession();
    assert.equal(coordinationRole("chief-promoted"), undefined);
    await harness.push();
    assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
    await harness.activate(104);
    await harness.callTool("watch_pr", "105");
    assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map((watched: any) => watched.pr.number), [104, 105]);
    // Feedback that arrives while the agent runs waits for it to settle.
    await harness.startAgent();
    harness.issueComments.set(104, [{ id: 81, user: { login: "reviewer", type: "User" } }]);
    harness.issueComments.set(105, [{ id: 82, user: { login: "reviewer", type: "User" } }]);
    await harness.runPoll();
    assert.equal(harness.savedStates.at(-1)?.pendingPrUpdates.length, 2);

    setChiefRole("chief-promoted", "held");
    const chiefState = harness.savedStates.at(-1);
    assert.deepEqual(chiefState?.watchedPrs, []);
    assert.deepEqual(chiefState?.pendingPrUpdates, []);
    assert.equal(chiefState?.pendingDelivery, undefined);
    assert.equal(chiefState?.watchedSha, undefined);
    assert.deepEqual(chiefState?.prOverrides ?? {}, {});
    for (const name of ["orchestrate", "watch_pr", "unwatch_pr"]) assert.equal(harness.activeTools().includes(name), false, name);

    // Nothing buffered or newly posted reaches the Chief.
    harness.issueComments.set(105, [...harness.issueComments.get(105)!, { id: 83, user: { login: "reviewer", type: "User" } }]);
    await harness.settleAgent();
    await harness.runPoll();
    assert.deepEqual(harness.sentMessages, []);

    // A resumed Chief does not bring the watches back either.
    await harness.shutdown();
    await harness.startSession("resume");
    await harness.runPoll();
    assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs, []);
    assert.deepEqual(harness.sentMessages, []);

    setChiefRole("chief-promoted", undefined);
    for (const name of ["orchestrate", "watch_pr", "unwatch_pr"]) assert.equal(harness.activeTools().includes(name), true, name);
    await harness.push();
    assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
    await harness.callTool("watch_pr", "105");
    assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map((watched: any) => watched.pr.number), [105]);
  } finally {
    setChiefRole("chief-promoted", undefined);
    await harness.shutdown();
  }
});

// The Chief of Staff extension for the harness's session, in the same
// process, with its role record in an isolated directory and the harness's
// checkout as the Workbench.
function chiefExtension(harness: ReturnType<typeof createHarness>) {
  const handlers = new Map<string, (event: any, ctx: any) => unknown>();
  let tools: string[] = [];
  chiefOfStaff({
    on: (name: string, handler: (event: any, ctx: any) => unknown) => handlers.set(name, handler),
    registerTool: (tool: any) => tools.push(tool.name),
    getActiveTools: () => [...tools],
    setActiveTools: (names: string[]) => { tools = [...names]; },
  } as any);
  return {
    start: () => handlers.get("session_start")?.({ reason: "startup" }, harness.ctx),
    shutdown: () => handlers.get("session_shutdown")?.({ reason: "quit" }, harness.ctx),
  };
}

async function withChiefState<T>(action: (root: string) => Promise<T>): Promise<T> {
  const names = ["PI_CHIEF_OF_STAFF_STATE_DIR", "PI_CHIEF_OF_STAFF_WORKBENCH"];
  const saved = names.map((name) => process.env[name]);
  const root = tempDir("chief-state-");
  process.env.PI_CHIEF_OF_STAFF_STATE_DIR = root;
  process.env.PI_CHIEF_OF_STAFF_WORKBENCH = "/work/repos";
  try {
    return await action(root);
  } finally {
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
}

// Another Pi process running a copy of the session took the Chief role up.
async function anotherProcessTookTheRole(root: string, sessionId: string): Promise<void> {
  const tenure = { sessionId, sessionFile: `/sessions/${sessionId}.jsonl`, since: 1 };
  await writeFile(join(root, "owner.json"), JSON.stringify({ version: 1, address: CHIEF_OF_STAFF_ADDRESS, owner: tenure, predecessors: [] }));
  await writeFile(join(root, "holder.json"), JSON.stringify({ version: 1, pid: process.ppid, token: "other-process", sessionId, claimedAt: 1 }));
}

for (const action of ["orchestrate", "watch_pr", "push"] as const) {
  test(`a copy whose session another process made the Chief rereads the role before ${action}, before any periodic check`, async () => {
    await withChiefState(async (root) => {
      const sessionId = `chief-copy-${action}`;
      const harness = createHarness({ sessionId });
      const chief = chiefExtension(harness);
      const home = tempDir("pr-watch-home-");
      await mkdir(join(home, ".agents/skills/orchestrator"), { recursive: true });
      await writeFile(join(home, ".agents/skills/orchestrator/SKILL.md"), "# Orchestrator\n");
      const savedHome = process.env.HOME;
      process.env.HOME = home;
      try {
        await chief.start();
        await harness.startSession();
        await harness.callTool("watch_pr", "104");
        assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map((watched: any) => watched.pr.number), [104]);

        await anotherProcessTookTheRole(root, sessionId);
        if (action === "orchestrate") {
          await assert.rejects(harness.callTool("orchestrate"), /Chief of Staff does not orchestrate/);
          assert.equal(harness.savedStates.at(-1)?.orchestrationSessionId, undefined);
          assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, undefined);
        } else if (action === "watch_pr") {
          await assert.rejects(harness.callTool("watch_pr", "105"), /Chief of Staff watches no PRs/);
        } else {
          await harness.push();
        }
        assert.equal(chiefRole(sessionId), "standby");
        assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs, []);
        assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
        for (const name of ["orchestrate", "watch_pr", "unwatch_pr"]) assert.equal(harness.activeTools().includes(name), false, name);
      } finally {
        process.env.HOME = savedHome;
        delete process.env.PI_ORCHESTRATION_SESSION_ID;
        await harness.shutdown();
        await chief.shutdown();
      }
    });
  });
}

test("a session outside the Workbench keeps ordinary watching and orchestration, though the Chief record names it", async () => {
  await withChiefState(async (root) => {
    process.env.PI_CHIEF_OF_STAFF_WORKBENCH = tempDir("workbench-elsewhere-");
    const sessionId = "chief-unrelated-session";
    await anotherProcessTookTheRole(root, sessionId);
    const harness = createHarness({ sessionId });
    const chief = chiefExtension(harness);
    const home = tempDir("pr-watch-home-");
    await mkdir(join(home, ".agents/skills/orchestrator"), { recursive: true });
    await writeFile(join(home, ".agents/skills/orchestrator/SKILL.md"), "# Orchestrator\n");
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      await chief.start();
      await harness.startSession();
      assert.equal(chiefRole(sessionId), undefined);
      for (const name of ["orchestrate", "watch_pr", "unwatch_pr"]) assert.equal(harness.activeTools().includes(name), true, name);
      await harness.push();
      assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
      await harness.callTool("watch_pr", "104");
      assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map((watched: any) => watched.pr.number), [104]);
      await harness.callTool("orchestrate");
      assert.match(harness.savedStates.at(-1)?.orchestrationSessionId ?? "", /^[0-9a-f-]{36}$/);
      assert.equal(chiefRole(sessionId), undefined);
    } finally {
      process.env.HOME = savedHome;
      delete process.env.PI_ORCHESTRATION_SESSION_ID;
      await harness.shutdown();
      await chief.shutdown();
    }
  });
});

for (const order of ["Chief of Staff first", "PR Watch first"] as const) {
  test(`a saved orchestrator keeps its watches and opt-ins when the session is also the recorded Chief, ${order}`, async () => {
    await withChiefState(async (root) => {
      const sessionId = `chief-saved-orchestrator-${order.startsWith("Chief") ? "chief" : "pr-watch"}`;
      const stateRoot = tempDir("pr-watch-test-");
      const pr = { repo: "eli0shin/repos", number: 105, url: pr105Url, branch: "second-feature", headSha: "abc105", authorLogin: "eli0shin" };
      const saved = {
        version: 4, mode: "active", watchedPrs: [{ pr, seenActivityIds: [] }], pendingPrUpdates: [], pendingWorkerSettlements: [],
        recentGhOutputs: [], orchestrationSessionId: "orchestration-saved", prOverrides: { "eli0shin/repos#105": "watch" },
      };
      await mkdir(join(stateRoot, ".sessions"), { recursive: true });
      await writeFile(sessionStatePath(stateRoot, sessionId), JSON.stringify(saved));
      // A stale record, such as one a copy of the session wrote.
      const tenure = { sessionId, sessionFile: `/sessions/${sessionId}.jsonl`, since: 1 };
      await writeFile(join(root, "owner.json"), JSON.stringify({ version: 1, address: CHIEF_OF_STAFF_ADDRESS, owner: tenure, predecessors: [] }));

      const harness = createHarness({ sessionId, stateRoot });
      const chief = chiefExtension(harness);
      try {
        if (order === "Chief of Staff first") {
          await chief.start();
          await harness.startSession();
        } else {
          await harness.startSession();
          await chief.start();
        }
        const state = harness.savedStates.at(-1);
        assert.equal(state?.orchestrationSessionId, "orchestration-saved");
        assert.deepEqual(state?.prOverrides, { "eli0shin/repos#105": "watch" });
        assert.deepEqual(state?.watchedPrs.map((watched: any) => watched.pr.number), [105]);
        assert.equal(coordinationRole(sessionId), "orchestrator");
        assert.equal(harness.activeTools().includes("stop_orchestrating"), true);
        // The Chief role lets go: no prompt, and the holder file is gone.
        const deadline = Date.now() + 5_000;
        while (chiefRole(sessionId) !== undefined || existsSync(join(root, "holder.json"))) {
          assert.ok(Date.now() < deadline, "the Chief role was never let go");
          await new Promise((done) => setTimeout(done, 5));
        }
      } finally {
        await harness.shutdown();
        await chief.shutdown();
        delete process.env.PI_ORCHESTRATION_SESSION_ID;
      }
    });
  });
}

test("PR Watch publishes the orchestration role that keeps a session from becoming the Chief of Staff", async () => {
  const harness = createHarness({ sessionId: "chief-orchestration-role" });
  const home = tempDir("pr-watch-home-");
  await mkdir(join(home, ".agents/skills/orchestrator"), { recursive: true });
  await writeFile(join(home, ".agents/skills/orchestrator/SKILL.md"), "# Orchestrator\n");
  const savedHome = process.env.HOME;
  const savedId = process.env.PI_ORCHESTRATION_SESSION_ID;
  process.env.HOME = home;
  try {
    await harness.startSession();
    await harness.callTool("orchestrate");
    assert.equal(coordinationRole("chief-orchestration-role"), "orchestrator");
    // Ceasing to orchestrate clears the role while PR Watch still holds the session.
    const seen: Array<[boolean | undefined, string | undefined]> = [];
    const unsubscribe = onRoleChange((id) => {
      if (id === "chief-orchestration-role") seen.push([prWatchHolds(id), coordinationRole(id)]);
    });
    await harness.callTool("stop_orchestrating");
    assert.equal(coordinationRole("chief-orchestration-role"), undefined);
    assert.deepEqual(seen.at(-1), [true, undefined]);
    await harness.callTool("orchestrate");
    // Shutting down lets go of the session first, so its role is cleared with no hold left.
    seen.length = 0;
    await harness.shutdown();
    unsubscribe();
    assert.deepEqual(seen, [[undefined, "orchestrator"], [undefined, undefined]]);
  } finally {
    await harness.shutdown();
    process.env.HOME = savedHome;
    if (savedId === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = savedId;
  }
  assert.equal(coordinationRole("chief-orchestration-role"), undefined);
});

test("only the coordination tools that fit the session role are declared to the model", async () => {
  const roleTools = (harness: ReturnType<typeof createHarness>) =>
    harness.activeTools().filter((name) => ["orchestrate", "stop_orchestrating", "ask_orchestrator"].includes(name));
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  delete process.env.PI_ORCHESTRATION_SESSION_ID;
  const ordinary = createHarness();
  try {
    await ordinary.startSession();
    assert.deepEqual(roleTools(ordinary), ["orchestrate"]);
    // Other tools keep their place in the loadout.
    assert.deepEqual(ordinary.activeTools().slice(0, 2), ["bash", "read"]);
    assert.ok(ordinary.activeTools().includes("watch_pr"));

    await ordinary.callTool("orchestrate");
    assert.deepEqual(roleTools(ordinary), ["stop_orchestrating"]);
    await ordinary.callTool("stop_orchestrating");
    assert.deepEqual(roleTools(ordinary), ["orchestrate"]);
  } finally {
    await ordinary.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
  await withWorker(async (worker) => {
    assert.deepEqual(roleTools(worker), ["ask_orchestrator"]);
  });
  await withOrchestrator(async (parent) => {
    assert.deepEqual(roleTools(parent), ["stop_orchestrating"]);
    // Tree navigation restores an older loadout; the role decides again.
    parent.handlers.get("session_tree")?.({}, undefined);
    assert.deepEqual(roleTools(parent), ["stop_orchestrating"]);
  });
});

test("yield_turn ends an orchestrator turn with no follow-up response, and only orchestrators have it", async () => {
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  delete process.env.PI_ORCHESTRATION_SESSION_ID;
  const ordinary = createHarness();
  try {
    await ordinary.startSession();
    assert.equal(ordinary.activeTools().includes("yield_turn"), false);
    await assert.rejects(ordinary.callTool("yield_turn"), /not an orchestrator/);
  } finally {
    await ordinary.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
  await withWorker(async (worker) => {
    assert.equal(worker.activeTools().includes("yield_turn"), false);
  });
  await withOrchestrator(async (parent) => {
    assert.equal(parent.activeTools().includes("yield_turn"), true);
    // Pi skips the model call that would follow, so the turn ends without reply text.
    const result = await parent.callTool("yield_turn");
    assert.equal(result.terminate, true);
  });
});

test("yield_turn beside another tool is refused, since Pi would ask for a response anyway", async () => {
  await withOrchestrator(async (parent) => {
    const replyCalling = (...names: string[]) => parent.setBranchEntries([
      { type: "message", message: { role: "assistant", content: names.map((name) => ({ type: "toolCall", id: name, name, arguments: {} })) } },
      // The other tool's result and what it saved land before the yield runs.
      { type: "message", message: { role: "toolResult", toolName: names[0], content: [] } },
      { type: "custom", customType: "code-review-state", data: {} },
    ]);
    replyCalling("continue_code_review", "yield_turn");
    await assert.rejects(parent.callTool("yield_turn"), /The turn has not ended.*call yield_turn again, alone/);
    replyCalling("yield_turn", "bash");
    await assert.rejects(parent.callTool("yield_turn"), /The turn has not ended/);
    // Called from a script, it can't end the turn either.
    replyCalling("codemode");
    await assert.rejects(parent.callTool("yield_turn"), /The turn has not ended/);
    replyCalling("yield_turn");
    assert.equal((await parent.callTool("yield_turn")).terminate, true);
  });
});

test("the Chief of Staff's holder has yield_turn, and its standby copy does not", async () => {
  const harness = createHarness({ sessionId: "chief-yield" });
  setChiefRole("chief-yield", "held");
  try {
    await harness.startSession();
    assert.equal(harness.activeTools().includes("yield_turn"), true);
    assert.equal((await harness.callTool("yield_turn")).terminate, true);
    setChiefRole("chief-yield", "standby");
    assert.equal(harness.activeTools().includes("yield_turn"), false);
    await assert.rejects(harness.callTool("yield_turn"), /not an orchestrator, an errand or the Chief of Staff/);
  } finally {
    setChiefRole("chief-yield", undefined);
    await harness.shutdown();
  }
});

test("an errand's session has yield_turn while it owns the errand; an ordinary session does not", async () => {
  const errand = createHarness({ sessionId: "errand-yield" });
  const ordinary = createHarness({ sessionId: "ordinary-yield" });
  try {
    await errand.startSession();
    await ordinary.startSession();
    assert.equal(errand.activeTools().includes("yield_turn"), false);
    // The Chief's mail sets this while it holds the session's mail and the session owns an open errand.
    setErrandOwner("errand-yield", true);
    assert.equal(errand.activeTools().includes("yield_turn"), true);
    assert.equal(errand.activeTools().includes("orchestrate"), true, "otherwise an ordinary session's tools");
    assert.equal((await errand.callTool("yield_turn")).terminate, true);
    assert.equal(ordinary.activeTools().includes("yield_turn"), false);
    await assert.rejects(ordinary.callTool("yield_turn"), /not an orchestrator, an errand or the Chief of Staff/);
    // Resolved, the errand is gone and so is the tool.
    setErrandOwner("errand-yield", false);
    assert.equal(errand.activeTools().includes("yield_turn"), false);
    await assert.rejects(errand.callTool("yield_turn"), /not an orchestrator, an errand or the Chief of Staff/);
  } finally {
    setErrandOwner("errand-yield", false);
    await errand.shutdown();
    await ordinary.shutdown();
  }
});

test("stop_orchestrating returns the session to an ordinary role and keeps only PRs it opted into", async () => {
  const harness = createHarness();
  const names = ["HOME", "PI_ORCHESTRATION_SESSION_ID", "PI_PARENT_ORCHESTRATION_SESSION_ID"];
  const saved = names.map((name) => process.env[name]);
  const home = tempDir("pr-watch-home-");
  await mkdir(join(home, ".agents/skills/orchestrator"), { recursive: true });
  await writeFile(join(home, ".agents/skills/orchestrator/SKILL.md"), "# Orchestrator\n");
  process.env.HOME = home;
  delete process.env.PI_ORCHESTRATION_SESSION_ID;
  delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;

  try {
    await harness.startSession();
    await assert.rejects(harness.callTool("stop_orchestrating"), /not an orchestrator/);
    await harness.activate(104);
    await harness.callTool("orchestrate");
    const orchestrationId = harness.savedStates.at(-1)?.orchestrationSessionId;
    await harness.writeWorkerSnapshot(orchestrationId, "worker-one", [105]);
    await harness.runPoll();
    assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map((watched: any) => watched.pr.number), [104, 105]);

    const result = await harness.callTool("stop_orchestrating");
    assert.match(result.content[0].text, new RegExp(`no longer orchestrates ${orchestrationId}`));
    assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, undefined);
    const stopped = harness.savedStates.at(-1);
    assert.equal(stopped.orchestrationSessionId, undefined);
    assert.equal(stopped.workerSnapshots, undefined);
    assert.deepEqual(stopped.watchedPrs.map((watched: any) => watched.pr.number), [104]);

    // Worker snapshots no longer enroll PRs.
    await harness.runPoll();
    assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map((watched: any) => watched.pr.number), [104]);

    harness.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: harness.savedStates.at(-1) }]);
    await harness.startSession("resume");
    assert.equal(harness.savedStates.at(-1)?.orchestrationSessionId, undefined);
    assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, undefined);
  } finally {
    await harness.shutdown();
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
});

test("/orchestrate stop ends a saved orchestration and removes its export", async () => {
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("launch-id");
  const harness = createHarness();
  try {
    await harness.startSession();
    await harness.runCommand("orchestrate", "bogus");
    assert.match(harness.notifications.at(-1) ?? "", /Usage: \/orchestrate \[stop\]/);
    assert.equal(harness.savedStates.at(-1)?.orchestrationSessionId, "launch-id");

    await harness.runCommand("orchestrate", "stop");
    assert.match(harness.notifications.at(-1) ?? "", /no longer orchestrates launch-id/);
    assert.equal(harness.savedStates.at(-1)?.orchestrationSessionId, undefined);
    await harness.shutdown();
    assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, undefined);

    await harness.runCommand("orchestrate", "stop");
    assert.match(harness.notifications.at(-1) ?? "", /not an orchestrator/);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("watches the session branch SHA and a PR created from another worktree", async () => {
  const harness = createHarness();
  await harness.startSession();

  await harness.activate(104);
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
});

test("restores concurrent session-branch SHA and worktree PR watches on resume", async () => {
  const harness = createHarness();
  await harness.startSession();
  await harness.activate(104);
  const savedState = structuredClone(harness.savedStates.at(-1));
  harness.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: savedState }]);

  await harness.startSession("resume");
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
});

test("a persisted session keeps its watch state in its state file, not its transcript", async () => {
  const stateRoot = tempDir("pr-watch-state-file-");
  const manager = SessionManager.create(stateRoot, join(stateRoot, "sessions"));
  const harness = createHarness({ stateRoot, sessionManager: manager });
  await harness.startSession();
  await harness.activate(104);
  await harness.shutdown();

  const saved = JSON.parse(await readFile(sessionStatePath(stateRoot, manager.getSessionId()), "utf8"));
  assert.deepEqual(saved.watchedPrs.map(({ pr }: any) => pr.number), [104]);
  assert.equal(manager.getEntries().some((entry) => entry.type === "custom" && entry.customType === "pr-watch-state"), false);
});

test("a fork starts from its parent's saved watch state", async () => {
  const stateRoot = tempDir("pr-watch-fork-");
  const parent = createHarness({ stateRoot, sessionId: "parent-session" });
  await parent.startSession();
  await parent.activate(104);
  await parent.shutdown();
  const parentFile = join(stateRoot, "2026-12-18T00-00-00-000Z_parent-session.jsonl");
  writeFileSync(parentFile, `${JSON.stringify({ type: "session", version: 3, id: "parent-session", cwd: "/work/repos" })}\n`);

  const fork = createHarness({ stateRoot, sessionId: "fork-session" });
  await fork.startSession("fork", parentFile);
  await fork.shutdown();

  assert.deepEqual(fork.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
  assert.ok(existsSync(sessionStatePath(stateRoot, "fork-session")));
});

test("a persisted session saved before state files resumes from its transcript", async () => {
  const saved = createHarness();
  await saved.startSession();
  await saved.activate(104);
  const legacy = structuredClone(saved.savedStates.at(-1));
  await saved.shutdown();

  const harness = createHarness();
  harness.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: legacy }]);
  await harness.startSession("resume");
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
});

test("does not watch a SHA separately when its session branch has an open PR", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("remove-collapse-command");
  harness.setCurrentSha("abc104");
  await harness.startSession();

  await harness.activate(104);
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
});

test("a fork PR with the same branch name does not suppress the session repository SHA", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("remove-collapse-command");
  harness.setCurrentSha("session-repo-sha");
  harness.prs.get(104)!.headRepo = "another-owner/repos";
  await harness.startSession();

  await harness.activate(104);
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "session-repo-sha");
});

test("adds PRs created in multiple worktrees without replacing earlier watches", async () => {
  const harness = createHarness();

  await harness.activate(104);
  await harness.activate(105);
  await harness.activate(104);
  await harness.shutdown();

  assert.deepEqual(
    harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number),
    [104, 105],
  );
  assert.equal(
    harness.execCalls.some(
      ({ command, args }) => command === "ghp" && args[0] === "pr" && args[1] === "status" && args.includes(pr104Url),
    ),
    true,
  );
  assert.equal(
    harness.execCalls.some(
      ({ command, args }) => command === "ghp" && args[0] === "pr" && args[1] === "status" && args.includes(pr105Url),
    ),
    true,
  );
});

test("manual add accepts a PR number for the current repository", async () => {
  const harness = createHarness();
  await harness.startSession();

  await harness.commands.get("pr-watch")?.handler("add 104", harness.ctx);

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
  assert.equal(harness.prStatus, "#104");
  await harness.shutdown();
});

test("PR discovery and repeated gh pr activity stay silent", async () => {
  const harness = createHarness();

  await harness.activate(104);
  assert.deepEqual(harness.notifications, []);

  await harness.activate(104, "view");
  assert.deepEqual(harness.notifications, []);

  await harness.shutdown();
});

test("manual PR watch controls stay silent while status and warnings remain available", async () => {
  const harness = createHarness();
  try {
    await harness.startSession();
    for (const action of ["add 104", "pause", "resume", "off", "on", "remove 104", "reset"]) {
      await harness.withFakeTimer(() => harness.commands.get("pr-watch")!.handler(action, harness.ctx));
      assert.deepEqual(harness.notifications, [], `${action} should only update the status line`);
    }

    await harness.commands.get("pr-watch")!.handler("status", harness.ctx);
    assert.match(harness.notifications.pop() ?? "", /PR watch mode: active/);
    await harness.commands.get("pr-watch")!.handler("add", harness.ctx);
    assert.match(harness.notifications.pop() ?? "", /Usage: \/pr-watch add/);
    harness.prs.get(105)!.state = "CLOSED";
    await harness.commands.get("pr-watch")!.handler("add 105", harness.ctx);
    assert.match(harness.notifications.pop() ?? "", /not open/);
  } finally {
    await harness.shutdown();
  }
});

test("rediscovering a merge commit stays silent and updates the status line", async () => {
  const harness = createHarness();
  try {
    await harness.activate(104);
    harness.prs.get(104)!.state = "MERGED";
    harness.prs.get(104)!.mergeCommitSha = "merge-104-sha";
    await harness.activate(104, "view");
    assert.match(harness.otherStatus ?? "", /#104 merge merge-1/);
    assert.deepEqual(harness.notifications, []);
  } finally {
    await harness.shutdown();
  }
});

test("gh pr view adds an open PR to the watch list", async () => {
  const harness = createHarness();

  await harness.activate(105, "view");
  await harness.shutdown();

  assert.deepEqual(
    harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number),
    [105],
  );
});

test("does not add a PR that is not open or announce its exclusion", async () => {
  const harness = createHarness();
  harness.prs.get(105)!.state = "MERGED";

  await harness.activate(104);
  await harness.activate(105);
  await harness.shutdown();

  assert.deepEqual(harness.notifications, []);
  assert.deepEqual(
    harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number),
    [104],
  );
});

test("with no watched PRs, PR watch uses the current checkout branch tip", async () => {
  const harness = createHarness();
  harness.prs.get(104)!.url = "https://github.com/another-owner/another-repo/pull/104";
  harness.prs.get(104)!.state = "MERGED";

  await harness.activate(104, "view");
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs, []);
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.repo, "eli0shin/repos");
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
  assert.deepEqual(harness.notifications, []);
  assert.equal(
    harness.execCalls.some(
      ({ command, args }) =>
        command === "ghp" && args[0] === "branch-tip" && args.includes("eli0shin/repos") && args.includes("local-feature"),
    ),
    true,
  );
});

test("a merged PR switches to its merge commit and keeps a failed run lookup retryable", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("remove-collapse-command");
  harness.setCurrentSha("abc104");
  await harness.startSession();
  await harness.activate(104);
  harness.prs.get(104)!.state = "MERGED";
  harness.prs.get(104)!.mergeCommitSha = "merge-104-sha";
  harness.setRunsAvailable(false);

  await harness.runPoll();
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "merge-104-sha");
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.mergedPr?.number, 104);
  assert.equal(harness.prStatus, undefined);
  assert.equal(harness.otherStatus, "PR watch: #104 merge merge-1");

  harness.setRunsAvailable(true);
  harness.runs.push(completedRun(120, "Terraform"));
  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 1);
  assert.match(harness.sentMessages[0] ?? "", /CI finished for the merge commit of PR #104 \(SHA merge-1\)/);
  assert.match(harness.sentMessages[0] ?? "", /Find the cause of every failure and report it to the user/);
  assert.match(harness.sentMessages[0] ?? "", /A fix starts when the user asks for one/);
  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined, "a merge commit reports once");
});

test("a merged session-branch PR does not fall back to watching its branch tip", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("remove-collapse-command");
  harness.setCurrentSha("abc104");
  await harness.startSession();
  await harness.activate(104);
  await harness.activate(105);
  harness.prs.get(104)!.state = "MERGED";
  harness.prs.get(104)!.mergeCommitSha = "merge-104-sha";
  harness.runs.push(completedRun(119, "Terraform"));

  await harness.runPoll();
  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [105]);
  assert.equal(harness.sentMessages.length, 1);
  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);

  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
  assert.equal(harness.sentMessages.length, 1);
});

test("an open worktree PR does not block CI for a changed session branch SHA", async () => {
  const harness = createHarness();
  await harness.startSession();
  await harness.activate(104);
  await harness.activate(105);
  harness.prs.get(105)!.state = "MERGED";
  harness.setCurrentSha("merged-105-sha");
  harness.runs.push({
    databaseId: 121,
    attempt: 1,
    name: "Terraform",
    workflowName: "Terraform",
    status: "completed",
    conclusion: "success",
    url: "https://github.com/eli0shin/repos/actions/runs/121",
  });

  await harness.runPoll();
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "merged-105-sha");
  assert.match(harness.sentMessages[0] ?? "", /CI finished for SHA merged-/);
});

test("SHA watch follows the remote branch tip when local HEAD is stale", async () => {
  const harness = createHarness();
  harness.setLocalSha("stale-local-sha");
  await harness.startSession();
  await harness.push();
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");

  harness.setCurrentSha("remote-merge-sha");
  harness.runs.push({
    databaseId: 122,
    attempt: 1,
    name: "Terraform",
    workflowName: "Terraform",
    status: "completed",
    conclusion: "success",
    url: "https://github.com/eli0shin/repos/actions/runs/122",
  });

  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "remote-merge-sha");
  assert.match(harness.sentMessages[0] ?? "", /CI finished for SHA remote-/);
  assert.equal(
    harness.execCalls.some(
      ({ command, args }) => command === "ghp" && args[0] === "runs" && args.includes("remote-merge-sha"),
    ),
    true,
  );
});

test("session start alone does not start SHA watch", async () => {
  const harness = createHarness();
  await harness.startSession();
  await harness.shutdown();

  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
});

test("gh pr merge starts SHA watch for the current branch", async () => {
  const harness = createHarness();
  await harness.startSession();
  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);

  await harness.merge();
  await harness.shutdown();

  assert.equal(harness.savedStates.at(-1)?.watchedSha?.repo, "eli0shin/repos");
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
});

test("gh run rerun starts SHA watch when nothing is being watched", async () => {
  const harness = createHarness();
  await harness.startSession();
  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);

  await harness.rerun();
  await harness.shutdown();

  assert.equal(harness.savedStates.at(-1)?.watchedSha?.repo, "eli0shin/repos");
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
});

test("gh run rerun does not add a second watch when a PR is already watched", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("remove-collapse-command");
  harness.setCurrentSha("abc104");
  await harness.startSession();
  await harness.activate(104);
  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);

  await harness.rerun();
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
});

test("ordinary SHA watch resolves a stale saved SHA on session resume", async () => {
  const harness = createHarness();
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 4,
        mode: "active",
        watchedPrs: [],
        watchedSha: { repo: "eli0shin/repos", sha: "stale-sha", notifiedChecksKey: "stale-runs" },
        pendingPrUpdates: [],
        recentGhOutputs: [],
      },
    },
  ]);
  harness.setCurrentSha("remote-resume-sha");

  await harness.startSession("resume");
  await harness.shutdown();

  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "remote-resume-sha");
});

test("ordinary SHA watch reports a failed startup baseline", async () => {
  const harness = createHarness();
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 4,
        mode: "active",
        watchedPrs: [],
        watchedSha: { repo: "eli0shin/repos", sha: "tip-sha" },
        pendingPrUpdates: [],
        recentGhOutputs: [],
      },
    },
  ]);
  harness.setRunsAvailable(false);

  await harness.startSession("resume");
  await harness.shutdown();

  assert.match(harness.savedStates.at(-1)?.lastError ?? "", /Could not baseline workflow runs for SHA tip-sha/);
});

test("SHA watch reports a branch-tip lookup failure and retains its current SHA", async () => {
  const harness = createHarness();
  await harness.startSession();
  await harness.push();
  harness.setBranchTipAvailable(false);

  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
  assert.match(harness.savedStates.at(-1)?.lastError ?? "", /Could not resolve the GitHub tip of branch local-feature/);
});

function completedRun(databaseId: number, name = "CI") {
  return {
    databaseId,
    attempt: 1,
    name,
    workflowName: name,
    status: "completed",
    conclusion: "success",
    url: `https://github.com/eli0shin/repos/actions/runs/${databaseId}`,
  };
}

test("SHA watch does not notify again when completed runs disappear and return", async () => {
  const harness = createHarness();
  await harness.startSession();
  await harness.push();
  const ci = completedRun(123);
  const version = completedRun(124, "Version");
  harness.runs.push(ci, version);

  try {
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 1);
    assert.match(harness.sentMessages[0] ?? "", /CI finished for SHA tip-sha/);

    harness.runs.splice(0, 1);
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 1, "a missing run is not a new completion");

    harness.runs.unshift(ci);
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 1, "returning completed runs must stay deduplicated");

    harness.runs.splice(0);
    await harness.runPoll();
    harness.runs.push(version, ci);
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 1, "empty and reordered snapshots must not rearm CI");

    harness.runs.push(completedRun(125, "Deploy"));
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 2, "a newly completed workflow still notifies");
  } finally {
    await harness.shutdown();
  }
});

test("SHA watch keeps undelivered CI through partial and empty polls", async () => {
  const harness = createHarness();
  await harness.startSession();
  await harness.push();
  harness.setIdle(false);
  const ci = completedRun(123);
  const version = completedRun(124, "Version");
  harness.runs.push(ci, version);

  try {
    await harness.runPoll();
    const pending = structuredClone(harness.savedStates.at(-1)?.pendingShaUpdate);
    assert.ok(pending);

    harness.runs.splice(0, 1);
    await harness.runPoll();
    assert.deepEqual(harness.savedStates.at(-1)?.pendingShaUpdate, pending);
    harness.runs.splice(0);
    await harness.runPoll();
    assert.deepEqual(harness.savedStates.at(-1)?.pendingShaUpdate, pending);
    harness.setBranchEntries([
      { type: "custom", customType: "pr-watch-state", data: structuredClone(harness.savedStates.at(-1)) },
    ]);
    await harness.startSession("resume");
    assert.deepEqual(harness.savedStates.at(-1)?.pendingShaUpdate, pending);

    harness.runs.push(completedRun(125, "Deploy"));
    await harness.runPoll();
    harness.setIdle(true);
    await harness.settleAgent();
    assert.equal(harness.sentMessages.length, 1);
    assert.equal(harness.savedStates.at(-1)?.pendingShaUpdate, undefined);
    assert.equal(harness.savedStates.at(-1)?.watchedSha.notifiedRunKeys.length, 3);
    harness.runs.push(ci, version);
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 1);
  } finally {
    await harness.shutdown();
  }
});

for (const legacy of [false, true]) {
  test(`SHA watch retains ${legacy ? "legacy snapshot" : "per-run"} history across resume with missing runs`, async () => {
    const harness = createHarness();
    await harness.startSession();
    await harness.push();
    const ci = completedRun(123);
    const version = completedRun(124, "Version");
    harness.runs.push(ci, version);

    try {
      await harness.runPoll();
      const saved = structuredClone(harness.savedStates.at(-1));
      if (legacy) delete saved.watchedSha.notifiedRunKeys;
      harness.setSavedState(saved);
      harness.runs.splice(0, 1);
      await harness.startSession("resume");
      harness.runs.unshift(ci);
      await harness.runPoll();
      assert.equal(harness.sentMessages.length, 1);
      assert.equal(harness.savedStates.at(-1)?.watchedSha.notifiedRunKeys.length, 2);
    } finally {
      await harness.shutdown();
    }
  });
}

for (const legacy of [false, true]) {
  test(`SHA baseline does not consume ${legacy ? "legacy" : "current"} undelivered completions`, async () => {
    const harness = createHarness();
    await harness.startSession();
    await harness.push();
    await harness.commands.get("pr-watch")?.handler("pause", harness.ctx);
    const ci = completedRun(123);
    harness.runs.push(ci);
    const persistForResume = () => {
      const saved = structuredClone(harness.savedStates.at(-1));
      if (legacy) delete saved.watchedSha.notifiedRunKeys;
      harness.setSavedState(saved);
    };

    try {
      await harness.runPoll();
      persistForResume();
      await harness.startSession("resume");
      assert.ok(harness.savedStates.at(-1)?.pendingShaUpdate);
      ci.status = "in_progress";
      ci.conclusion = "";
      persistForResume();
      await harness.startSession("resume");
      assert.equal(harness.savedStates.at(-1)?.pendingShaUpdate, undefined);
      ci.status = "completed";
      ci.conclusion = "success";
      await harness.commands.get("pr-watch")?.handler("resume", harness.ctx);
      assert.equal(harness.sentMessages.length, 1, "baselining must not acknowledge buffered outcomes");
    } finally {
      await harness.shutdown();
    }
  });
}

test("reactivating the same SHA retains delivered run history", async () => {
  const harness = createHarness();
  await harness.startSession();
  await harness.push();
  const ci = completedRun(123);
  const version = completedRun(124, "Version");
  harness.runs.push(ci, version);

  try {
    await harness.runPoll();
    harness.runs.splice(0, 1);
    await harness.push();
    harness.runs.unshift(ci);
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 1);
  } finally {
    await harness.shutdown();
  }
});

test("SHA watch requeues an undelivered completion after an observed unfinished run", async () => {
  const harness = createHarness();
  await harness.startSession();
  await harness.push();
  harness.setIdle(false);
  const ci = completedRun(123);
  harness.runs.push(ci);

  try {
    await harness.runPoll();
    ci.status = "in_progress";
    ci.conclusion = "";
    await harness.runPoll();
    assert.equal(harness.savedStates.at(-1)?.pendingShaUpdate, undefined);
    ci.status = "completed";
    ci.conclusion = "success";
    await harness.runPoll();
    harness.setIdle(true);
    await harness.settleAgent();
    assert.equal(harness.sentMessages.length, 1, "canceled delivery must not consume its run outcomes");
  } finally {
    await harness.shutdown();
  }
});

test("SHA watch notifies when a rerun reaches the same conclusion", async () => {
  const harness = createHarness();
  await harness.startSession();
  await harness.push();

  const run = {
    databaseId: 123,
    attempt: 1,
    name: "Terraform",
    workflowName: "Terraform",
    status: "completed",
    conclusion: "failure",
    url: "https://github.com/eli0shin/repos/actions/runs/123",
    updatedAt: "2026-07-28T02:08:30Z",
  };
  harness.runs.push(run);
  await harness.runPoll();
  assert.equal(harness.sentMessages.length, 1);

  run.attempt = 2;
  run.status = "in_progress";
  run.conclusion = "";
  run.updatedAt = "2026-07-28T02:17:30Z";
  await harness.runPoll();
  assert.equal(harness.sentMessages.length, 1);

  run.status = "completed";
  run.conclusion = "failure";
  run.updatedAt = "2026-07-28T02:18:30Z";
  await harness.runPoll();
  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 2);
  assert.equal(
    harness.execCalls.some(
      ({ command, args }) =>
        command === "ghp" && args[0] === "runs",
    ),
    true,
  );
});

async function runBash(harness: ReturnType<typeof createHarness>, command: string, output = ""): Promise<void> {
  await harness.withFakeTimer(() =>
    harness.handlers.get("tool_result")?.(
      { toolName: "bash", input: { command }, content: [{ type: "text", text: output }] },
      harness.ctx,
    ),
  );
}

function mergePr(harness: ReturnType<typeof createHarness>, number: number, sha: string, mergedAt?: string): void {
  const pr = harness.prs.get(number)!;
  pr.state = "MERGED";
  pr.mergeCommitSha = sha;
  pr.mergedAt = mergedAt;
}

test("reads PR targets from command arguments and skips flag values", () => {
  assert.deepEqual(commandTargets("cd /repo && gh pr view 650 --json number,url | head -50", "pr", ["view"]), ["650"]);
  assert.deepEqual(commandTargets("gh pr edit --body-file /tmp/pr.md 746", "pr", ["edit"]), ["746"]);
  assert.deepEqual(commandTargets("gh pr view -R owner/repo 5", "pr", ["view"]), [
    "https://github.com/owner/repo/pull/5",
  ]);
  assert.deepEqual(commandTargets('gh pr edit --title "Fix #123 crash" --body "Closes #123; see 4" 45', "pr", ["edit"]), [
    "45",
  ]);
  assert.deepEqual(commandTargets("gh pr ready --body 'Bump retries to 3' && gh pr view 9", "pr", ["ready", "view"]), [
    "9",
  ]);
  assert.deepEqual(commandTargets("gh pr merge 820 --squash --match-head-commit abc 2>&1", "pr", ["merge"]), ["820"]);
  assert.deepEqual(commandTargets("gh stack link --base main auth-layer 42 --remote origin", "stack", ["link"]), [
    "auth-layer",
    "42",
  ]);
});

test("collects every PR URL in command output", () => {
  assert.deepEqual(pullRequestUrlsFromText(`${pr104Url}\n${pr105Url}\n${pr104Url}\n`), [pr104Url, pr105Url]);
});

test("gh pr create uses its output URL even when its title names another PR", async () => {
  const harness = createHarness();
  await harness.startSession();

  await runBash(harness, 'gh pr create --title "Follow up #105" --body "Stacked on 105"', `${pr104Url}\n`);
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
});

// The PR-opening command from a real session: an apostrophe in the heredoc
// body ("Marketing's") used to open a quote that hid the gh pr create.
const heredocPrCreate = [
  "cd /work/repos-player-card && cat > /tmp/prbody2.md <<'EOF'",
  "## Why?",
  "",
  "#1786 followed Marketing's request for the change \"for now only … on the catalog\".",
  "EOF",
  'gh pr create --title "FCC-2204: Show the new disclosure on the player card page too" --body-file /tmp/prbody2.md 2>&1 | tail -1',
].join("\n");

const ghSegments = (command: string) => commandSegments(command).filter((tokens) => tokens.includes("gh"));

test("heredoc bodies are not read as shell", () => {
  assert.deepEqual(ghSegments(heredocPrCreate), [
    ["gh", "pr", "create", "--title", "FCC-2204: Show the new disclosure on the player card page too", "--body-file", "/tmp/prbody2.md", "2>&1"],
  ]);
  // Unquoted and double-quoted delimiters, and <<- with indented bodies.
  assert.deepEqual(ghSegments("cat > b <<EOF\nthe Fan's offers\nEOF\ngh pr create -F b"), [["gh", "pr", "create", "-F", "b"]]);
  assert.deepEqual(ghSegments('cat > b << "END"\nit\'s\nEND\ngh pr create -F b'), [["gh", "pr", "create", "-F", "b"]]);
  assert.deepEqual(ghSegments("cat > b <<-EOF\n\tdon't\n\tEOF\ngh pr create -F b"), [["gh", "pr", "create", "-F", "b"]]);
  // A heredoc body that mentions commands runs none of them.
  assert.deepEqual(ghSegments("cat > notes.md <<'EOF'\nthen gh pr view 105\ngit push\nEOF"), []);
  assert.equal(commandSegments("cat > notes.md <<'EOF'\ngit push\nEOF").some(isGitPushSegment), false);
  // Two heredocs on one line are read in order.
  assert.deepEqual(ghSegments("cat <<A <<B\nit's\nA\nwe're\nB\ngh pr create"), [["gh", "pr", "create"]]);
  // An unterminated heredoc runs to the end of the command.
  assert.deepEqual(ghSegments("cat <<EOF\ngh pr create"), []);
});

test("shell syntax around a command does not hide it", () => {
  // Comments are prose too.
  assert.deepEqual(ghSegments("# don't forget the draft\ngh pr create --draft"), [["gh", "pr", "create", "--draft"]]);
  // Command substitutions, backticks, and subshells.
  assert.deepEqual(ghSegments('A=$(gh pr create --draft -F a.md 2>&1 | tail -1); echo $A'), [
    ["gh", "pr", "create", "--draft", "-F", "a.md", "2>&1"],
  ]);
  assert.deepEqual(ghSegments('echo "opened $(gh pr view --json url -q .url)"'), [["gh", "pr", "view", "--json", "url", "-q", ".url"]]);
  assert.deepEqual(ghSegments("echo `gh pr view 5`"), [["gh", "pr", "view", "5"]]);
  assert.deepEqual(ghSegments("(cd wt && gh pr create)"), [["gh", "pr", "create"]]);
  // Environment assignments before the command word.
  assert.deepEqual(ghSegments('GH_TOKEN=$(gh auth token --user me) gh pr create --repo o/r').filter((tokens) => tokens.includes("create")), [
    ["GH_TOKEN=$()", "gh", "pr", "create", "--repo", "o/r"],
  ]);
  assert.equal(commandSegments("GIT_SSH_COMMAND='ssh -i k' git push").some(isGitPushSegment), true);
  // Quoted text stays literal.
  assert.deepEqual(ghSegments("echo '$(gh pr create)'"), []);
  // A line continuation joins one command's arguments.
  assert.deepEqual(ghSegments("gh pr create \\\n  --title t"), [["gh", "pr", "create", "--title", "t"]]);
  // Arithmetic shifts are not heredocs, and redirections are not separators.
  assert.deepEqual(ghSegments("echo $((1 << 2))\ngh pr view 9 &>/dev/null"), [["gh", "pr", "view", "9", "&>/dev/null"]]);
  assert.deepEqual(commandTargets("gh pr view 2>&1 | head", "pr", ["view"]), []);
  // Arguments after a substitution stay with their command.
  assert.deepEqual(commandTargets('gh pr edit --body "$(cat b.md)" 123', "pr", ["edit"]), ["123"]);
  assert.deepEqual(ghSegments("x=$( (cd a) ; gh pr view 5 )"), [["gh", "pr", "view", "5"]]);
});

test("a command's directory follows its cd and git -C", () => {
  const cwd = "/work/repos";
  assert.equal(commandDirectory("cd /work/repos-wt && git push -u origin HEAD", cwd, isGitPushSegment), "/work/repos-wt");
  assert.equal(commandDirectory("cd ../repos-wt; git add -A; git push", cwd, isGitPushSegment), "/work/repos-wt");
  assert.equal(commandDirectory("git -C ../repos-wt push", cwd, isGitPushSegment), "/work/repos-wt");
  assert.equal(commandDirectory("git push", cwd, isGitPushSegment), cwd);
  assert.equal(commandDirectory("cd $WT && git push", cwd, isGitPushSegment), undefined);
  assert.equal(commandDirectory("git status", cwd, isGitPushSegment), undefined);
  // A cd inside a subshell or substitution ends with it.
  assert.equal(commandDirectory("(cd ../repos-wt && pnpm test); git push", cwd, isGitPushSegment), cwd);
  assert.equal(commandDirectory("HEAD_SHA=$(cd ../repos-wt && git rev-parse HEAD) && git push", cwd, isGitPushSegment), cwd);
  assert.equal(commandDirectory("(cd ../repos-wt && git push)", cwd, isGitPushSegment), "/work/repos-wt");
  assert.equal(commandDirectory("echo $(cd /a) $(git -C ../b status) && (git push)", cwd, isGitPushSegment), cwd);
  assert.equal(commandDirectory("cd /x && (cd /y) && (git push)", cwd, isGitPushSegment), "/x");
  // A cd whose target is computed is unknown.
  assert.equal(commandDirectory('cd "$(git rev-parse --show-toplevel)" && git push', cwd, isGitPushSegment), undefined);
});

test("gh pr create after a heredoc body with an apostrophe is watched", async () => {
  const harness = createHarness();
  await harness.startSession();

  await runBash(harness, heredocPrCreate, `${pr104Url}\n`);
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
  assert.ok(harness.savedStates.at(-1)?.ownedPrs.includes("eli0shin/repos#104"));
});

test("gh pr create after an environment assignment is watched", async () => {
  const harness = createHarness();
  await harness.startSession();

  await runBash(harness, 'GH_TOKEN=$(gh auth token --user eli0shin) gh pr create --repo eli0shin/repos --title "t" -F b.md', `${pr104Url}\n`);
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
});

test("gh pr create inside a command substitution is watched", async () => {
  const harness = createHarness();
  await harness.startSession();

  await runBash(harness, 'cd /work/repos-wt && A=$(gh pr create --draft --title "t" -F b.md 2>&1 | tail -1); echo $A', `${pr104Url}\n`);
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
});

test("a heredoc that only mentions a PR command watches nothing", async () => {
  const harness = createHarness();
  await harness.startSession();

  await runBash(harness, `cat > /tmp/notes.md <<'EOF'\nReview with gh pr view 105, it's ready\nEOF\ncat /tmp/notes.md`, `${pr105Url}\n`);
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs ?? [], []);
});

for (const command of ["cd /work/repos-wt && git push -u origin HEAD 2>&1 | tail -2", "git -C /work/repos-wt push -q"]) {
  test(`a push from another checkout watches that checkout's PR: ${command}`, async () => {
    const harness = createHarness();
    harness.setCurrentBranch("main");
    harness.setDirectoryBranch("/work/repos-wt", "second-feature");
    await harness.startSession();

    await runBash(harness, command, "");
    await harness.shutdown();

    assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [105]);
    assert.ok(
      harness.execCalls.some(
        ({ command: executable, args, cwd }) => executable === "ghp" && args[1] === "find" && cwd === "/work/repos-wt",
      ),
    );
  });
}

test("gh pr view without a target in another checkout watches that checkout's PR", async () => {
  const harness = createHarness();
  harness.setDirectoryBranch("/work/repos-wt", "second-feature");
  await harness.startSession();

  await runBash(harness, "cd /work/repos-wt && gh pr view --json state,mergeable", '{"state":"OPEN"}');
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [105]);
});

test("gh output after a heredoc is recorded", async () => {
  const harness = createHarness();
  await harness.startSession();

  await runBash(harness, "cat > /tmp/q.graphql <<'EOF'\nquery { viewer { login } }\nEOF\ngh api graphql -F query=@/tmp/q.graphql", "review-555");
  await harness.shutdown();

  assert.ok(harness.savedStates.at(-1)?.recentGhOutputs.includes("review-555"));
});

test("a merge commit looks up runs in the merged PR's repository", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  harness.prs.get(104)!.url = "https://github.com/another-owner/another-repo/pull/104";
  await harness.startSession();
  await harness.activate(104);
  mergePr(harness, 104, "merge-104-sha");

  try {
    await harness.runPoll();
  } finally {
    await harness.shutdown();
  }

  assert.equal(harness.savedStates.at(-1)?.watchedSha?.repo, "another-owner/another-repo");
  assert.equal(
    harness.execCalls.some(
      ({ command, args }) =>
        command === "ghp" && args[0] === "runs" && args.includes("merge-104-sha") && args.includes("another-owner/another-repo"),
    ),
    true,
  );
});

test("a timeout-wrapped cross-repo PR creation follows its merge through polling", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  const pr = harness.prs.get(104)!;
  pr.url = "https://github.com/another-owner/another-repo/pull/104";
  pr.headRepo = "another-owner/another-repo";
  await harness.startSession();

  try {
    await runBash(harness, "timeout 90 gh pr create -R another-owner/another-repo --title test --body test", pr.url);
    assert.deepEqual(harness.savedStates.at(-1)?.ownedPrs, ["another-owner/another-repo#104"]);
    mergePr(harness, 104, "merge-104-sha");
    harness.runs.push({ ...completedRun(104), event: "push" });
    await harness.runPoll();

    assert.match(harness.sentMessages[0] ?? "", /CI finished for the merge commit of PR #104/);
    assert.match(harness.sentMessages[0]!, /Repo: another-owner\/another-repo/);
  } finally {
    await harness.shutdown();
  }
});

for (const prefix of ["", "timeout 90 ", "timeout --signal TERM --kill-after 5s 90s "]) {
for (const authorLogin of ["eli0shin", "release-bot[bot]"]) {
  test(`a cross-repo merge followed by view follows CI (${prefix || "plain gh"}, ${authorLogin})`, async () => {
    const harness = createHarness();
    harness.setCurrentBranch("main");
    const pr = harness.prs.get(105)!;
    pr.url = "https://github.com/another-owner/another-repo/pull/105";
    pr.headRepo = "another-owner/another-repo";
    pr.authorLogin = authorLogin;
    await harness.startSession();

    try {
      await harness.activate(104);
      mergePr(harness, 104, "older-merge-sha", "2026-11-08T20:55:59Z");
      await harness.runPoll();
      // Matches the reported session: an older merge is still watched, and
      // the next merge uses -R and timeout from a different session checkout.
      if (authorLogin === "eli0shin") await harness.callTool("watch_pr", pr.url);
      mergePr(harness, 105, "cross-repo-merge-sha", "2026-11-08T21:16:51Z");
      await runBash(harness,
        `${prefix}gh pr merge 105 -R another-owner/another-repo --squash 2>&1 | tail -2; timeout 30 gh pr view 105 -R another-owner/another-repo --json state,mergeCommit`,
        "MERGED cross-repo-merge-sha\n");
      assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "cross-repo-merge-sha");
      assert.equal(harness.savedStates.at(-1)?.watchedSha?.repo, "another-owner/another-repo");
      harness.runs.push({ ...completedRun(105), event: "push" });
      await harness.runPoll();
      await harness.runPoll();

      assert.equal(harness.sentMessages.length, 1);
      assert.match(harness.sentMessages[0]!, /CI finished for the merge commit of PR #105/);
      assert.match(harness.sentMessages[0]!, /Repo: another-owner\/another-repo/);
      assert.match(harness.sentMessages[0]!, /SHA: cross-repo-merge-sha/);
      assert.ok(harness.execCalls.some(({ command, args }) =>
        command === "ghp" && args[0] === "runs" && args.includes("cross-repo-merge-sha") && args.includes("another-owner/another-repo")));
      assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined, "the merge reports once");
    } finally {
      await harness.shutdown();
    }
  });
}

}

test("a chained direct push to main watches the pushed SHA without following later commits", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  await harness.startSession();

  try {
    await runBash(
      harness,
      'git add terraform/envs/homelab/jellyfin_proxbox8.tf && git commit -m "Expand Jellyfin media\n volume by 500 GiB" && git push origin main',
      "old-sha..tip-sha  main -> main\n",
    );
    assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");

    harness.setCurrentSha("someone-elses-merge");
    harness.runs.push({ ...completedRun(129), event: "push" });
    await harness.runPoll();

    assert.equal(harness.sentMessages.length, 1);
    assert.match(harness.sentMessages[0] ?? "", /CI finished for SHA tip-sha/);
    assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
    await harness.runPoll();
    assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
    assert.equal(harness.sentMessages.length, 1);
  } finally {
    await harness.shutdown();
  }
});

test("ordinary sessions do not follow the default branch tip on startup or rerun", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  await harness.startSession();

  await harness.rerun();
  await harness.shutdown();

  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
  assert.equal(
    harness.execCalls.some(({ command, args }) => command === "ghp" && args[0] === "branch-tip" && args.includes("main")),
    false,
  );
});

test("a direct push pins the local source even when the remote default branch has moved", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("local-feature");
  harness.setLocalSha("pushed-sha");
  harness.setCurrentSha("someone-elses-merge");
  await harness.startSession();

  await runBash(harness, "git push origin HEAD:main", "old-sha..pushed-sha HEAD -> main\n");
  await harness.shutdown();

  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "pushed-sha");
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.branch, "main");
  assert.ok(harness.execCalls.some(({ command, args }) => command === "git" && args.includes("HEAD^{commit}")));
});

for (const porcelain of [false, true]) {
  test(`a ${porcelain ? "porcelain" : "normal"} push watches the actual commit after switching branches`, async () => {
    const root = tempDir("pr-watch-git-");
    const directory = join(root, "repo");
    const remote = join(root, "remote.git");
    await mkdir(directory);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "--bare", remote);
    git("init", "-b", "main");
    git("config", "user.name", "PR Watch Test");
    git("config", "user.email", "pr-watch@example.invalid");
    git("-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Initial commit");
    git("remote", "add", "origin", remote);
    git("push", "-u", "origin", "main");
    git("branch", "other");
    git("-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Pushed change");
    const pushedSha = git("rev-parse", "HEAD");
    const command = `git push ${porcelain ? "--porcelain " : ""}origin HEAD:main && git switch other`;
    const result = spawnSync("bash", ["-c", command], { cwd: directory, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.notEqual(git("rev-parse", "HEAD"), pushedSha);

    const harness = createHarness();
    harness.setGitDirectory(directory);
    await harness.startSession();
    try {
      await runBash(harness, command, `${result.stdout}\n${result.stderr}`);
      assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, pushedSha);
      assert.equal(harness.savedStates.at(-1)?.watchedSha?.pushed, true);
    } finally {
      await harness.shutdown();
    }
  });
}

test("a direct push reports already-complete CI and survives resume without following the remote tip", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  await harness.startSession();
  harness.runs.push({ ...completedRun(131), event: "push" });

  try {
    await harness.push();
    harness.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: harness.savedStates.at(-1) }]);
    harness.setCurrentSha("someone-elses-merge");
    await harness.startSession("resume");
    assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 1);
    assert.match(harness.sentMessages[0] ?? "", /CI finished for SHA tip-sha pushed to main/);
    assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
  } finally {
    await harness.shutdown();
  }
});

test("a later direct push replaces the previous fixed SHA", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  await harness.startSession();
  await harness.activate(104);
  mergePr(harness, 104, "merge-104-sha");
  await harness.runPoll();
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "merge-104-sha");

  await harness.push();
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
  harness.setLocalSha("next-push");
  await harness.push();
  await harness.shutdown();
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "next-push");
});

test("a direct push waits for chained runs and ignores unrelated workflow events", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  await harness.startSession();
  await harness.push();
  const deploy = { ...completedRun(132, "Deploy"), event: "push", updatedAt: new Date().toISOString() };
  harness.runs.push(
    deploy,
    { ...completedRun(133, "Nightly"), event: "schedule", status: "in_progress", conclusion: "" },
    { ...completedRun(134, "Manual"), event: "workflow_dispatch", status: "in_progress", conclusion: "" },
  );

  try {
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 0);
    deploy.updatedAt = new Date(Date.now() - 10 * 60_000).toISOString();
    harness.runs.push({ ...completedRun(135, "Verify"), event: "workflow_run", updatedAt: deploy.updatedAt });
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 1);
    assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
  } finally {
    await harness.shutdown();
  }
});

for (const command of ["git push --dry-run origin main", "git push -n origin main"]) {
  test(`${command} does not start a fixed SHA watch`, async () => {
    const harness = createHarness();
    harness.setCurrentBranch("main");
    await harness.startSession();
    await runBash(harness, command, "old-sha..tip-sha main -> main\n");
    await harness.shutdown();
    assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
  });
}

test("a worktree PR watched from the default branch checkout does not also watch the default branch", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  await harness.startSession();

  await harness.activate(104);
  harness.setCurrentSha("someone-elses-merge");
  harness.runs.push(completedRun(130));
  await harness.runPoll();
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
  assert.equal(harness.sentMessages.length, 0);
});

test("resume drops a saved default-branch SHA watch", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 4,
        mode: "active",
        watchedPrs: [],
        watchedSha: { repo: "eli0shin/repos", sha: "tip-sha" },
        pendingPrUpdates: [],
        recentGhOutputs: [],
      },
    },
  ]);

  await harness.startSession("resume");
  await harness.shutdown();

  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
});

test("gh pr view with a PR number watches that PR rather than the current branch", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  await harness.startSession();

  await runBash(harness, "cd ~/code/repos && gh pr view 105 --json title,body,files | head -50", '{"title":"x"}');
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [105]);
  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
});

test("gh stack submit enrolls every PR in its output", async () => {
  const harness = createHarness();
  await harness.startSession();

  await runBash(harness, "cd ~/code/repos-stack && gh stack submit --auto 2>&1", `Created ${pr104Url}\nCreated ${pr105Url}\n`);
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104, 105]);
});

test("gh stack link enrolls the PRs named by its arguments and skips a stack number", async () => {
  const harness = createHarness();
  await harness.startSession();

  await runBash(harness, "gh stack link 7 104 105", "Stack updated\n");
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104, 105]);
  assert.equal(harness.savedStates.at(-1)?.lastError, undefined);
});

for (const command of ["gh pr merge 104 --squash --delete-branch", "gh stack merge 104 --yes --squash"]) {
  test(`${command.split(" ").slice(0, 3).join(" ")} watches the merge commit of your PR`, async () => {
    const harness = createHarness();
    harness.setCurrentBranch("main");
    await harness.startSession();
    mergePr(harness, 104, "merge-104-sha");

    await runBash(harness, command, "Merged\n");
    await harness.shutdown();

    assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "merge-104-sha");
    assert.equal(harness.savedStates.at(-1)?.watchedSha?.mergedPr?.url, pr104Url);
  });
}

test("a merged PR you did not author does not watch its merge commit", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  harness.prs.get(104)!.authorLogin = "teammate";
  await harness.startSession();
  await harness.activate(104);
  mergePr(harness, 104, "merge-104-sha");

  await harness.runPoll();
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs, []);
  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
});

test("a merge commit waits for chained runs before reporting", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  await harness.startSession();
  await harness.activate(104);
  mergePr(harness, 104, "merge-104-sha");
  const deploy = { ...completedRun(140, "Deploy"), event: "push", updatedAt: new Date().toISOString() };
  harness.runs.push(deploy);

  try {
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 0, "a just-finished run may still start a workflow_run");

    deploy.updatedAt = new Date(Date.now() - 31_000).toISOString();
    harness.runs.push({ ...completedRun(141, "Post-deploy verify"), event: "workflow_run", updatedAt: deploy.updatedAt });
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 1);
    assert.match(harness.sentMessages[0] ?? "", /merge commit of PR #104/);
  } finally {
    await harness.shutdown();
  }
});

test("a merge commit ignores scheduled and manually dispatched runs", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  await harness.startSession();
  await harness.activate(104);
  mergePr(harness, 104, "merge-104-sha");
  harness.runs.push(
    { ...completedRun(150), event: "push" },
    { ...completedRun(151, "Reconcile previews"), event: "schedule", status: "in_progress", conclusion: "" },
    { ...completedRun(152, "Deploy production"), event: "workflow_dispatch", status: "in_progress", conclusion: "" },
  );

  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 1);
  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
});

test("a feature branch tip ignores scheduled runs", async () => {
  const harness = createHarness();
  await harness.startSession();
  await harness.push();
  harness.runs.push({ ...completedRun(160, "Nightly"), event: "schedule" });

  try {
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 0);

    harness.runs.push({ ...completedRun(161), event: "push" });
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 1);
    assert.match(harness.sentMessages[0] ?? "", /CI finished for SHA tip-sha on your branch local-feature\./);
  } finally {
    await harness.shutdown();
  }
});

test("standard PR watch notifies when failing CI finishes", async () => {
  const harness = createHarness();
  await harness.activate(104);
  harness.checks.set(104, [failingCheck("104")]);

  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 1);
  assert.match(harness.sentMessages[0] ?? "", /CI finished for branch remove-collapse-command \(PR #104\)/);
  assert.match(harness.sentMessages[0] ?? "", /Branch: remove-collapse-command/);
});

test("standard PR watch notifies when a previously mergeable PR develops conflicts", async () => {
  const harness = createHarness();
  await harness.activate(104);
  harness.prs.get(104)!.mergeable = "CONFLICTING";

  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 1);
  assert.match(harness.sentMessages[0] ?? "", /PR #104 now has merge conflicts that need to be resolved/);
  assert.match(harness.sentMessages[0] ?? "", /Use repos to resolve the conflicts/);
});

test("standard PR watch retains the last definitive status through an unknown mergeability poll", async () => {
  const harness = createHarness();
  await harness.activate(104);
  harness.prs.get(104)!.mergeable = "UNKNOWN";
  await harness.runPoll();
  harness.prs.get(104)!.mergeable = "CONFLICTING";

  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 1);
  assert.match(harness.sentMessages[0] ?? "", /PR #104 now has merge conflicts/);
});

test("standard PR watch notifies when initial unknown mergeability resolves to conflicting", async () => {
  const harness = createHarness();
  harness.prs.get(104)!.mergeable = "UNKNOWN";
  await harness.activate(104);
  harness.prs.get(104)!.mergeable = "CONFLICTING";

  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 1);
  assert.match(harness.sentMessages[0] ?? "", /PR #104 now has merge conflicts/);
});

test("standard PR watch notifies when conflicts exist before watching", async () => {
  const harness = createHarness();
  harness.prs.get(104)!.mergeable = "CONFLICTING";

  await harness.activate(104);
  await harness.settleAgent();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 1);
  assert.match(harness.sentMessages[0] ?? "", /PR #104 now has merge conflicts that need to be resolved/);
});

test("buffered conflict notification is discarded when the conflicts are resolved", async () => {
  const harness = createHarness();
  await harness.activate(104);
  await harness.commands.get("pr-watch")?.handler("pause", harness.ctx);
  harness.prs.get(104)!.mergeable = "CONFLICTING";
  await harness.runPoll();
  assert.equal(typeof harness.savedStates.at(-1)?.pendingPrUpdates[0]?.conflictsKey, "string");

  harness.prs.get(104)!.mergeable = "MERGEABLE";
  await harness.runPoll();
  await harness.commands.get("pr-watch")?.handler("resume", harness.ctx);
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 0);
  assert.deepEqual(harness.savedStates.at(-1)?.pendingPrUpdates, []);
});

test("restart discards a persisted conflict notification after conflicts are resolved", async () => {
  const harness = createHarness();
  const pr = harness.prs.get(104)!;
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 4,
        mode: "active",
        watchedPrs: [
          {
            pr: {
              repo: "eli0shin/repos",
              number: pr.number,
              url: pr.url,
              branch: pr.branch,
              headSha: pr.headSha,
              authorLogin: pr.authorLogin,
            },
            seenActivityIds: [],
            mergeable: "CONFLICTING",
          },
        ],
        pendingPrUpdates: [
          {
            pr: {
              repo: "eli0shin/repos",
              number: pr.number,
              url: pr.url,
              branch: pr.branch,
              headSha: pr.headSha,
              authorLogin: pr.authorLogin,
            },
            conflictsKey: "old-conflict",
            feedbackActivities: [],
          },
        ],
        recentGhOutputs: [],
      },
    },
  ]);

  await harness.startSession();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 0);
  assert.deepEqual(harness.savedStates.at(-1)?.pendingPrUpdates, []);
});

test("conflict notification does not tell a reviewer to modify another author's PR", async () => {
  const harness = createHarness();
  harness.prs.get(104)!.authorLogin = "another-author";
  await harness.activate(104);
  harness.prs.get(104)!.mergeable = "CONFLICTING";

  await harness.runPoll();
  await harness.shutdown();

  assert.match(harness.sentMessages[0] ?? "", /Do not edit files, commit, or push/);
  assert.doesNotMatch(harness.sentMessages[0] ?? "", /Use repos to resolve/);
});

async function lookUpPr(harness: ReturnType<typeof createHarness>, command: string): Promise<void> {
  await harness.withFakeTimer(() =>
    harness.handlers.get("tool_result")?.(
      { toolName: "bash", input: { command }, content: [{ type: "text", text: "{}\n" }] },
      harness.ctx,
    ),
  );
}

const ACTION_REQUEST = /Use repos|Please inspect|address it|take appropriate action|Do not edit files|reviewing/;

test("the user's own PR that this session only looked up gets status-only notices", async () => {
  const harness = createHarness();
  await lookUpPr(harness, "gh pr view 104 -R eli0shin/repos --json comments,reviews");
  harness.prs.get(104)!.mergeable = "CONFLICTING";
  harness.checks.set(104, [failingCheck("104")]);
  harness.reviews.set(104, [{ id: 77, user: { login: "reviewer", type: "User" } }]);

  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 1);
  const message = harness.sentMessages[0] ?? "";
  assert.match(message, /CI finished for branch remove-collapse-command \(PR #104\)\./);
  assert.match(message, /PR #104 now has merge conflicts\./);
  assert.match(message, /- review:77 by reviewer/);
  assert.doesNotMatch(message, ACTION_REQUEST);
});

test("a PR this session only looked up from another worktree is not owned", async () => {
  const harness = createHarness();
  await harness.activate(104, "view");
  harness.prs.get(104)!.mergeable = "CONFLICTING";

  await harness.runPoll();
  await harness.shutdown();

  assert.match(harness.sentMessages[0] ?? "", /PR #104 now has merge conflicts\./);
  assert.doesNotMatch(harness.sentMessages[0] ?? "", ACTION_REQUEST);
});

test("a PR on the session's branch is owned however the session discovered it", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("remove-collapse-command");
  await lookUpPr(harness, "gh pr view 104 --json comments");
  harness.setCurrentBranch("another-branch");
  harness.prs.get(104)!.mergeable = "CONFLICTING";

  await harness.runPoll();
  await harness.shutdown();

  assert.match(harness.sentMessages[0] ?? "", /Use repos to resolve the conflicts/);
});

test("ownership survives a session restart", async () => {
  const first = createHarness();
  await first.activate(104);
  const saved = first.savedStates.at(-1);
  assert.deepEqual(saved?.ownedPrs, ["eli0shin/repos#104"]);
  await first.shutdown();

  const harness = createHarness();
  harness.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: saved }]);
  await harness.startSession("resume");
  harness.prs.get(104)!.mergeable = "CONFLICTING";
  await harness.runPoll();
  await harness.shutdown();

  assert.match(harness.sentMessages[0] ?? "", /Use repos to resolve the conflicts/);
});

test("unwatching and rewatching a PR keeps this session's ownership", async () => {
  const harness = createHarness();
  await harness.activate(104);
  await harness.callTool("unwatch_pr", "104");
  await harness.callTool("watch_pr", "104");
  harness.prs.get(104)!.mergeable = "CONFLICTING";

  await harness.runPoll();
  await harness.shutdown();

  assert.match(harness.sentMessages[0] ?? "", /Use repos to resolve the conflicts/);
});

test("explicitly watching the user's own PR from another branch is not ownership", async () => {
  const harness = createHarness();
  await harness.callTool("watch_pr", "104");
  harness.checks.set(104, [failingCheck("104")]);

  await harness.runPoll();
  await harness.shutdown();

  assert.match(harness.sentMessages[0] ?? "", /CI finished for branch remove-collapse-command \(PR #104\)\./);
  assert.doesNotMatch(harness.sentMessages[0] ?? "", ACTION_REQUEST);
});

test("a merged PR this session does not own does not start a merge-commit watch", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  await lookUpPr(harness, "gh pr view 104 --json comments");
  harness.prs.get(104)!.state = "MERGED";
  harness.prs.get(104)!.mergeCommitSha = "merged104";

  await harness.runPoll();
  await harness.shutdown();

  assert.notEqual(harness.savedStates.at(-1)?.watchedSha?.sha, "merged104");
  assert.equal(harness.savedStates.at(-1)?.ownedPrs?.length ?? 0, 0);
});

test("merging a PR the session does not own follows its merge commit", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  harness.prs.get(104)!.state = "MERGED";
  harness.prs.get(104)!.mergeCommitSha = "merged104";

  await lookUpPr(harness, "gh pr merge 104 --squash");
  await harness.shutdown();

  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "merged104");
});

test("orchestration does not watch its landing branch tip", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);
  harness.runs.push({ ...completedRun(900), event: "push" });

  try {
    await harness.startSession();
    harness.setCurrentSha("landed-sha");
    harness.runs.push({ ...completedRun(901, "Nightly"), event: "schedule" });
    await harness.runPoll();

    assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
    assert.equal(harness.sentMessages.length, 0);
    assert.equal(
      harness.execCalls.some(({ command, args }) => command === "ghp" && args[0] === "branch-tip"),
      false,
    );
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

for (const snapshot of ["still lists", "already dropped"] as const) {
  test(`orchestration reports the merge commit of a merged worker PR once when the worker snapshot ${snapshot} it`, async () => {
    const harness = createHarness();
    harness.setCurrentBranch("main");
    const original = process.env.PI_ORCHESTRATION_SESSION_ID;
    startsAsOrchestrator("session-123");
    await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);

    try {
      await harness.startSession();
      mergePr(harness, 104, "merge-104-sha");
      // The worker's own poll can see the merge first and drop the PR.
      if (snapshot === "already dropped") await harness.writeWorkerSnapshot("session-123", "worker-one", []);
      harness.runs.push(
        { ...completedRun(910), event: "push" },
        { ...completedRun(911, "Nightly"), event: "schedule", status: "in_progress", conclusion: "" },
      );
      await harness.runPoll();

      assert.equal(harness.sentMessages.length, 1);
      assert.match(harness.sentMessages[0] ?? "", /CI finished for the merge commit of worker PR #104 \(SHA merge-1\)\./);
      assert.doesNotMatch(harness.sentMessages[0] ?? "", /confirm that your change deployed/);
      assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);

      // A snapshot that still lists the merged PR must not start a second watch.
      harness.runs.push({ ...completedRun(912, "Post-deploy verify"), event: "workflow_run" });
      await harness.runPoll();
      await harness.runPoll();
      assert.equal(harness.sentMessages.length, 1);
      assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
    } finally {
      await harness.shutdown();
      if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
      else process.env.PI_ORCHESTRATION_SESSION_ID = original;
    }
  });
}

test("orchestration merging a non-worker PR does not watch its merge commit", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);

  try {
    await harness.startSession();
    mergePr(harness, 105, "merge-105-sha");
    await harness.withFakeTimer(() =>
      harness.handlers.get("tool_result")?.(
        {
          toolName: "bash",
          input: { command: "gh pr merge 105 --squash" },
          content: [{ type: "text", text: "" }],
        },
        harness.ctx,
      ),
    );
    harness.runs.push({ ...completedRun(920), event: "push" });
    await harness.runPoll();

    assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
    assert.equal(harness.sentMessages.length, 0);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

for (const timing of ["before watching", "after watching"] as const) {
  test(`orchestration PR watch does not notify when a worker PR has conflicts ${timing}`, async () => {
    const harness = createHarness();
    const original = process.env.PI_ORCHESTRATION_SESSION_ID;
    startsAsOrchestrator("session-123");
    await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);
    if (timing === "before watching") harness.prs.get(104)!.mergeable = "CONFLICTING";

    try {
      await harness.startSession();
      if (timing === "after watching") {
        harness.prs.get(104)!.mergeable = "CONFLICTING";
        await harness.runPoll();
      }

      assert.equal(harness.sentMessages.length, 0);
    } finally {
      await harness.shutdown();
      if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
      else process.env.PI_ORCHESTRATION_SESSION_ID = original;
    }
  });
}

test("batches updates from multiple watched PRs into one agent message", async () => {
  const harness = createHarness();
  await harness.activate(104);
  await harness.activate(105);
  harness.checks.set(104, [terminalCheck("104")]);
  harness.checks.set(105, [terminalCheck("105")]);

  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 1);
  assert.match(harness.sentMessages[0] ?? "", /detected multiple updates/);
  assert.match(harness.sentMessages[0] ?? "", /branch remove-collapse-command \(PR #104\)/);
  assert.match(harness.sentMessages[0] ?? "", /branch second-feature \(PR #105\)/);
});

test("bot-authored reviews trigger feedback for the correct branch", async () => {
  const harness = createHarness();
  await harness.activate(104);
  harness.reviews.set(104, [{ id: 4689083037, user: { login: "review-bot[bot]", type: "Bot" } }]);

  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 1);
  assert.match(harness.sentMessages[0] ?? "", /New PR feedback was added for branch remove-collapse-command \(PR #104\)/);
  assert.match(harness.sentMessages[0] ?? "", /review:4689083037 by review-bot\[bot\]/);
});

test("author feedback asks for findings to be checked, not obeyed", async () => {
  const harness = createHarness();
  await harness.activate(104);
  harness.reviews.set(104, [{ id: 4689083037, user: { login: "review-bot[bot]", type: "Bot" } }]);

  await harness.runPoll();
  await harness.shutdown();

  assert.match(harness.sentMessages[0] ?? "", /Treat each item as a claim to check/);
  assert.match(harness.sentMessages[0] ?? "", /Never undo or weaken something the user asked for/);
  assert.doesNotMatch(harness.sentMessages[0] ?? "", /@ffs-sparky-bot re-review/);
});

test("Sparky's feedback names the bot login for a re-review", async () => {
  const harness = createHarness();
  await harness.activate(104);
  harness.reviews.set(104, [{ id: 4689083038, user: { login: "ffs-sparky-bot[bot]", type: "Bot" } }]);

  await harness.runPoll();
  await harness.shutdown();

  assert.match(harness.sentMessages[0] ?? "", /comment `@ffs-sparky-bot re-review` on the PR, never `@sparky`/);
});

test("pending author feedback remains deliverable after a later gh output contains its id", async () => {
  const harness = createHarness();
  await harness.activate(104);
  harness.setIdle(false);
  harness.reviews.set(104, [{ id: 77, user: { login: "eli0shin", type: "User" } }]);

  await harness.runPoll();
  await harness.recordGhOutput("review id: 77");
  await harness.runPoll();
  harness.setIdle(true);
  await harness.settleAgent();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 1);
  assert.match(harness.sentMessages[0] ?? "", /review:77 by eli0shin/);
});

test("reviewer pending self-feedback is discarded when the next activity refresh fails", async () => {
  const harness = createHarness();
  harness.prs.get(104)!.authorLogin = "another-author";
  harness.setSelfLoginAvailable(false);
  await harness.activate(104);
  harness.setIdle(false);
  harness.reviews.set(104, [{ id: 77, user: { login: "eli0shin", type: "User" } }]);
  await harness.runPoll();
  assert.equal(harness.savedStates.at(-1)?.pendingPrUpdates[0]?.feedbackActivities.length, 1);

  harness.setSelfLoginAvailable(true);
  harness.setActivitiesAvailable(false);
  await harness.runPoll();
  harness.setIdle(true);
  await harness.settleAgent();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 0);
  assert.deepEqual(harness.savedStates.at(-1)?.pendingPrUpdates, []);
});

test("reviewer notifications exclude the reviewer's own comments and reviews", async () => {
  const harness = createHarness();
  harness.prs.get(104)!.authorLogin = "another-author";
  await harness.activate(104);
  harness.issueComments.set(104, [
    { id: 11, user: { login: "eli0shin", type: "User" } },
    { id: 12, user: { login: "another-reviewer", type: "User" } },
  ]);
  harness.reviews.set(104, [
    { id: 21, user: { login: "eli0shin", type: "User" } },
    { id: 22, user: { login: "another-reviewer", type: "User" } },
  ]);
  harness.reviewComments.set(104, [
    { id: 31, user: { login: "eli0shin", type: "User" } },
    { id: 32, user: { login: "another-reviewer", type: "User" } },
  ]);

  await harness.runPoll();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 1);
  assert.match(harness.sentMessages[0] ?? "", /issue-comment:12 by another-reviewer/);
  assert.match(harness.sentMessages[0] ?? "", /review:22 by another-reviewer/);
  assert.match(harness.sentMessages[0] ?? "", /review-comment:32 by another-reviewer/);
  assert.doesNotMatch(harness.sentMessages[0] ?? "", /(?:issue-comment:11|review:21|review-comment:31)/);
});

test("manual removal restores the session branch SHA while other worktree PRs remain", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("remove-collapse-command");
  harness.setCurrentSha("abc104");
  await harness.startSession();
  await harness.activate(104);
  await harness.activate(105);
  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);

  await harness.commands.get("pr-watch")?.handler("remove 104", harness.ctx);
  await harness.shutdown();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [105]);
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "abc104");
});

test("manual remove stops watching only the selected PR", async () => {
  const harness = createHarness();
  await harness.activate(104);
  await harness.activate(105);

  await harness.commands.get("pr-watch")?.handler("remove 104", harness.ctx);
  await harness.shutdown();

  assert.deepEqual(
    harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number),
    [105],
  );
});

test("buffers busy updates internally and delivers one batch after the agent settles", async () => {
  const harness = createHarness();
  await harness.activate(104);
  harness.setIdle(false);
  harness.checks.set(104, [terminalCheck("104")]);

  await harness.runPoll();
  harness.reviews.set(104, [{ id: 4689083037, user: { login: "reviewer", type: "User" } }]);
  await harness.runPoll();

  assert.equal(harness.sentMessages.length, 0);
  assert.equal(harness.savedStates.at(-1)?.pendingPrUpdates[0]?.checksHeadSha, "abc104");
  assert.equal(harness.savedStates.at(-1)?.pendingPrUpdates[0]?.feedbackActivities.length, 1);
  assert.deepEqual(harness.notifications, []);
  assert.equal(harness.prStatus, "<yellow>#104");
  assert.equal(harness.otherStatus, undefined);

  harness.setIdle(true);
  await harness.settleAgent();
  assert.equal(harness.prStatus, "#104");

  assert.equal(harness.sentMessages.length, 1);
  assert.deepEqual(harness.sentMessageOptions[0], { triggerTurn: true });
  assert.deepEqual(harness.sentMessageDetails[0], { label: "pr-watch-notification" });
  assert.match(harness.sentMessages[0] ?? "", /^<pr-watch-harness-notification>/);
  assert.match(harness.sentMessages[0] ?? "", /Not a user message/);
  assert.match(harness.sentMessages[0] ?? "", /CI finished/);
  assert.match(harness.sentMessages[0] ?? "", /review:4689083037/);
  assert.equal(harness.savedStates.at(-1)?.pendingPrUpdates.length, 0);
});

test("pause keeps polling, shows pending status, and resume delivers only when needed", async () => {
  const harness = createHarness();
  await harness.activate(104);
  await harness.commands.get("pr-watch")?.handler("pause", harness.ctx);
  harness.checks.set(104, [terminalCheck("104")]);

  await harness.runPoll();

  assert.equal(harness.sentMessages.length, 0);
  assert.equal(harness.prStatus, "<yellow>#104");
  assert.equal(harness.otherStatus, "<yellow>PR watch: paused");

  await harness.commands.get("pr-watch")?.handler("resume", harness.ctx);
  assert.equal(harness.sentMessages.length, 1);
  assert.equal(harness.savedStates.at(-1)?.mode, "active");

  await harness.commands.get("pr-watch")?.handler("pause", harness.ctx);
  await harness.commands.get("pr-watch")?.handler("resume", harness.ctx);
  assert.equal(harness.sentMessages.length, 1, "resume without pending updates must not trigger the agent");
});

test("pause from off restarts polling and on also resumes delivery", async () => {
  const harness = createHarness();
  await harness.activate(104);
  await harness.commands.get("pr-watch")?.handler("off", harness.ctx);
  assert.equal(harness.savedStates.at(-1)?.mode, "off");
  assert.equal(harness.prStatus, undefined);
  assert.equal(harness.otherStatus, undefined);

  await harness.commands.get("pr-watch")?.handler("pause", harness.ctx);
  assert.equal(harness.savedStates.at(-1)?.mode, "paused");
  assert.match(harness.otherStatus ?? "", /paused/);

  harness.checks.set(104, [terminalCheck("104")]);
  await harness.runPoll();
  assert.equal(harness.sentMessages.length, 0);

  await harness.commands.get("pr-watch")?.handler("on", harness.ctx);
  assert.equal(harness.sentMessages.length, 1);
  assert.equal(harness.savedStates.at(-1)?.mode, "active");
  await harness.shutdown();
});

test("on reconciles retained updates before delivering after off", async () => {
  const harness = createHarness();
  await harness.activate(104);
  await harness.commands.get("pr-watch")?.handler("pause", harness.ctx);
  harness.checks.set(104, [terminalCheck("old")]);
  await harness.runPoll();
  await harness.commands.get("pr-watch")?.handler("off", harness.ctx);

  harness.prs.get(104)!.headSha = "new104";
  harness.checks.set(104, []);
  await harness.commands.get("pr-watch")?.handler("on", harness.ctx);

  assert.equal(harness.sentMessages.length, 0);
  assert.deepEqual(harness.savedStates.at(-1)?.pendingPrUpdates, []);
  await harness.shutdown();
});

test("version 3 state is not migrated", async () => {
  const harness = createHarness();
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 3,
        mode: "paused",
        watchedPrs: [{ pr: { number: 104 } }],
        pendingPrUpdates: [],
        recentGhOutputs: [],
      },
    },
  ]);

  await harness.startSession();

  assert.equal(harness.savedStates.at(-1)?.version, 4);
  assert.equal(harness.savedStates.at(-1)?.mode, "active");
  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs, []);
});

for (const discovery of ["direct command", "wrapped command", "startup", "poll", "unrelated PR"] as const) {
  test(`orchestrator on main discovers its worker PR via ${discovery}`, async () => {
    const original = { ...process.env };
    const stateRoot = tempDir("pr-watch-parent-worker-");
    delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    startsAsOrchestrator("session-123");
    const parent = createHarness({ stateRoot, sessionId: "parent-session" });
    parent.setCurrentBranch("main");
    let worker: ReturnType<typeof createHarness> | undefined;
    try {
      await parent.startSession();
      assert.equal(parent.savedStates.at(-1)?.watchedSha, undefined);
      delete process.env.PI_ORCHESTRATION_SESSION_ID;
      process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = "session-123";
      const activeWorker = createHarness({ stateRoot });
      worker = activeWorker;
      activeWorker.setCurrentBranch("remove-collapse-command");
      if (discovery !== "startup") activeWorker.unavailablePrs.add(104);
      await activeWorker.startSession();
      if (discovery === "unrelated PR") await activeWorker.activate(105, "view");
      activeWorker.unavailablePrs.delete(104);
      if (discovery === "direct command") await activeWorker.activate(104);
      if (discovery === "wrapped command" || discovery === "unrelated PR") {
        await activeWorker.withFakeTimer(async () => {
          await activeWorker.handlers.get("tool_result")?.({
            toolName: "bash",
            input: { command: "sh -c 'gh pr create --base main'" },
            content: [{ type: "text", text: pr104Url }],
          }, activeWorker.ctx);
          await activeWorker.settleAgent();
        });
      }
      if (discovery === "poll") await activeWorker.runPoll();
      const snapshot = await activeWorker.readWorkerSnapshot("session-123", "worker-session");
      const expectedPrs = discovery === "unrelated PR" ? [104, 105] : [104];
      assert.deepEqual(snapshot.watchedPrs.map((pr: any) => pr.number).sort(), expectedPrs);
      await parent.runPoll();
      assert.deepEqual(parent.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number).sort(), expectedPrs);
      parent.checks.set(104, [terminalCheck("104")]);
      await parent.runPoll();
      assert.match(parent.sentMessages.at(-1) ?? "", /CI finished for worker PR #104/);
    } finally {
      await parent.shutdown();
      await worker?.shutdown();
      for (const name of ["PI_ORCHESTRATION_SESSION_ID", "PI_PARENT_ORCHESTRATION_SESSION_ID", "PI_PR_WATCH_STATE_DIR"]) {
        if (original[name] === undefined) delete process.env[name];
        else process.env[name] = original[name];
      }
    }
  });
}

test("orchestrator viewing a non-worker PR does not enroll it or report its CI", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  harness.checks.set(105, [terminalCheck("105")]);
  await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);

  try {
    await harness.startSession();
    await harness.activate(105, "view");
    await harness.runPoll();

    assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
    assert.equal(harness.sentMessages.length, 0);
    assert.equal(harness.notifications.some((message) => /not a worker PR/.test(message)), false);

    await harness.commands.get("pr-watch")?.handler("add 105", harness.ctx);
    await harness.runPoll();
    assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104, 105]);
    assert.deepEqual(harness.notifications, []);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("orchestration startup unions worker snapshots across repositories", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  harness.prs.get(105)!.url = "https://github.com/another/repository/pull/105";
  await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);
  await harness.writeWorkerSnapshot("session-123", "worker-two", [105]);

  try {
    await harness.startSession();

    assert.deepEqual(
      harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => `${pr.repo}#${pr.number}`).sort(),
      ["another/repository#105", "eli0shin/repos#104"],
    );
    assert.equal(harness.sentMessages.length, 0);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("worker snapshot discovery stays silent while the orchestrator is busy", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");

  try {
    await harness.startSession();
    harness.setIdle(false);
    await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);
    await harness.runPoll();
    assert.equal(harness.sentMessages.length, 0);

    harness.setIdle(true);
    await harness.settleAgent();
    assert.equal(harness.sentMessages.length, 0);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("reset preserves orchestration mode and worker PR membership without a branch-tip watch", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);

  try {
    await harness.startSession();
    harness.setBranchTipAvailable(false);
    await harness.commands.get("pr-watch")?.handler("reset", harness.ctx);
    await harness.shutdown();

    const saved = harness.savedStates.at(-1);
    assert.equal(saved?.orchestrationSessionId, "session-123");
    assert.deepEqual(saved?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
    assert.equal(saved?.watchedSha, undefined);
    assert.equal(saved?.lastError, undefined);
  } finally {
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("worker snapshots cannot re-add an explicitly removed orchestration PR", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);

  try {
    await harness.startSession();
    await harness.commands.get("pr-watch")?.handler("remove 104", harness.ctx);
    await harness.runPoll();

    assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs, []);
    assert.equal(harness.savedStates.at(-1)?.prOverrides["eli0shin/repos#104"], "ignore");
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("orchestration discovery notifies when checks are already passing", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  harness.checks.set(104, [terminalCheck("104")]);
  await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);

  try {
    await harness.startSession();

    assert.equal(harness.sentMessages.length, 1);
    assert.match(harness.sentMessages[0] ?? "", /^<pr-watch-harness-notification>/);
    assert.match(harness.sentMessages[0] ?? "", /CI finished for worker PR #104\./);
  } finally {
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("orchestration sessions do not receive failed CI notifications", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);

  try {
    await harness.startSession();
    harness.checks.set(104, [failingCheck("104")]);
    await harness.runPoll();

    assert.equal(harness.sentMessages.length, 0);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("orchestration sessions receive a concise CI notification", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);

  try {
    await harness.startSession();
    harness.checks.set(104, [terminalCheck("104")]);
    await harness.runPoll();

    assert.equal(harness.sentMessages.length, 1);
    assert.match(harness.sentMessages[0] ?? "", /^<pr-watch-harness-notification>/);
    assert.match(
      harness.sentMessages[0] ?? "",
      /CI finished for worker PR #104\.\n\nhttps:\/\/github\.com\/eli0shin\/repos\/pull\/104/,
    );
    assert.doesNotMatch(
      harness.sentMessages[0] ?? "",
      /Branch:|SHA|session-123|Please|inspect|determine|diagnose|authored by you/,
    );
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("orchestration sessions receive a concise activity notification", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);

  try {
    await harness.startSession();
    harness.reviews.set(104, [
      { id: 77, user: { login: "reviewer", type: "User" } },
      { id: 78, user: { login: "chatgpt-codex-connector[bot]", type: "Bot" } },
    ]);
    await harness.runPoll();

    assert.equal(harness.sentMessages.length, 1);
    assert.match(harness.sentMessages[0] ?? "", /^<pr-watch-harness-notification>/);
    assert.match(
      harness.sentMessages[0] ?? "",
      /New activity on worker PR #104:\n- review:77 by reviewer\n\nhttps:\/\/github\.com\/eli0shin\/repos\/pull\/104/,
    );
    assert.doesNotMatch(harness.sentMessages[0] ?? "", /chatgpt-codex-connector|review:78/);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("a corrupt worker snapshot retains its cache while other workers reconcile", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("session-123");
  await harness.writeWorkerSnapshot("session-123", "worker-one", [104]);
  await harness.writeWorkerSnapshot("session-123", "worker-two", [105]);

  try {
    await harness.startSession();
    await harness.corruptWorkerSnapshot("session-123", "worker-one");
    await harness.writeWorkerSnapshot("session-123", "worker-two", []);
    await harness.runPoll();

    assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
    assert.match(harness.savedStates.at(-1)?.lastError ?? "", /worker-one/);
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("a saved orchestration wins over an inherited PI_ORCHESTRATION_SESSION_ID and replaces its export", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  process.env.PI_ORCHESTRATION_SESSION_ID = "environment-session";
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 4,
        mode: "active",
        orchestrationSessionId: "persisted-session",
        watchedPrs: [],
        watchedSha: { repo: "eli0shin/repos", sha: "stale-sha", notifiedChecksKey: "stale-runs" },
        pendingPrUpdates: [],
        pendingShaUpdate: { repo: "eli0shin/repos", sha: "stale-sha", runsKey: "stale-runs" },
        recentGhOutputs: [],
      },
    },
  ]);

  try {
    await harness.startSession();

    assert.equal(harness.savedStates.at(-1)?.orchestrationSessionId, "persisted-session");
    assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
    assert.equal(harness.savedStates.at(-1)?.pendingShaUpdate, undefined);
    assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, "persisted-session");
    assert.equal(
      execFileSync(process.execPath, ["-e", "process.stdout.write(process.env.PI_ORCHESTRATION_SESSION_ID ?? '')"], {
        encoding: "utf8",
      }),
      "persisted-session",
    );
  } finally {
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("transient refresh failure does not drop a persisted orchestration watch", async () => {
  const harness = createHarness();
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  delete process.env.PI_ORCHESTRATION_SESSION_ID;
  const pr = harness.prs.get(104)!;
  harness.unavailablePrs.add(104);
  await harness.writeWorkerSnapshot("persisted-session", "worker-one", [104]);
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 4,
        mode: "active",
        orchestrationSessionId: "persisted-session",
        watchedPrs: [
          {
            pr: {
              repo: "eli0shin/repos",
              number: pr.number,
              url: pr.url,
              branch: pr.branch,
              headSha: pr.headSha,
              authorLogin: pr.authorLogin,
            },
            seenActivityIds: [],
          },
        ],
        pendingPrUpdates: [],
        recentGhOutputs: [],
      },
    },
  ]);

  try {
    await harness.startSession();

    assert.deepEqual(
      harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number),
      [104],
    );
  } finally {
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

for (const reason of ["reload", "resume"]) {
  test(`orchestration enrollment stays sticky across ${reason}`, async () => {
    const harness = createHarness();
    const original = process.env.PI_ORCHESTRATION_SESSION_ID;
    delete process.env.PI_ORCHESTRATION_SESSION_ID;
    const pr = harness.prs.get(104)!;
    await harness.writeWorkerSnapshot("persisted-session", "worker-one", [104]);
    harness.setBranchEntries([
      {
        type: "custom",
        customType: "pr-watch-state",
        data: {
          version: 4,
          mode: "active",
          orchestrationSessionId: "persisted-session",
          watchedPrs: [
            {
              pr: {
                repo: "eli0shin/repos",
                number: pr.number,
                url: pr.url,
                branch: pr.branch,
                headSha: pr.headSha,
                authorLogin: pr.authorLogin,
              },
              seenActivityIds: [],
            },
          ],
          pendingPrUpdates: [],
          recentGhOutputs: [],
        },
      },
    ]);

    try {
      await harness.startSession(reason);

      assert.deepEqual(
        harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number),
        [104],
      );
      assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, "persisted-session");
    } finally {
      await harness.shutdown();
      if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
      else process.env.PI_ORCHESTRATION_SESSION_ID = original;
    }
  });
}

test("reviewer restart discards persisted self-authored feedback when activity refresh fails", async () => {
  const harness = createHarness();
  const pr = harness.prs.get(104)!;
  pr.authorLogin = "another-author";
  harness.setActivitiesAvailable(false);
  const pendingPrUpdate = {
    pr: {
      repo: "eli0shin/repos",
      number: pr.number,
      url: pr.url,
      branch: pr.branch,
      headSha: pr.headSha,
      authorLogin: pr.authorLogin,
    },
    feedbackActivities: [{ id: "review:77", authorLogin: "eli0shin" }],
  };
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 4,
        mode: "active",
        watchedPrs: [{ pr: pendingPrUpdate.pr, seenActivityIds: [] }],
        pendingPrUpdates: [pendingPrUpdate],
        pendingDelivery: {
          id: "persisted-self-feedback",
          message: "stale self-authored feedback",
          pendingPrUpdates: [pendingPrUpdate],
        },
        recentGhOutputs: [],
      },
    },
  ]);

  await harness.startSession();
  await harness.shutdown();

  assert.equal(harness.sentMessages.length, 0);
  assert.deepEqual(harness.savedStates.at(-1)?.pendingPrUpdates, []);
  assert.equal(harness.savedStates.at(-1)?.pendingDelivery, undefined);
});

test("version 4 paused pending state survives session restart", async () => {
  const harness = createHarness();
  const pr = harness.prs.get(104)!;
  harness.reviews.set(104, [{ id: 77, user: { login: "reviewer", type: "User" } }]);
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 4,
        mode: "paused",
        watchedPrs: [
          {
            pr: {
              repo: "eli0shin/repos",
              number: pr.number,
              url: pr.url,
              branch: pr.branch,
              headSha: pr.headSha,
              authorLogin: pr.authorLogin,
            },
            seenActivityIds: [],
          },
        ],
        pendingPrUpdates: [
          {
            pr: {
              repo: "eli0shin/repos",
              number: pr.number,
              url: pr.url,
              branch: pr.branch,
              headSha: pr.headSha,
              authorLogin: pr.authorLogin,
            },
            feedbackActivities: [{ id: "review:77", authorLogin: "reviewer" }],
          },
        ],
        recentGhOutputs: [],
      },
    },
  ]);

  await harness.startSession();

  assert.equal(harness.sentMessages.length, 0);
  assert.equal(harness.savedStates.at(-1)?.mode, "paused");
  assert.equal(harness.savedStates.at(-1)?.pendingPrUpdates.length, 1);
  assert.equal(harness.prStatus, "<yellow>#104");
  assert.equal(harness.otherStatus, "<yellow>PR watch: paused");
});

test("restart discards buffered CI for an obsolete head SHA", async () => {
  const harness = createHarness();
  const pr = harness.prs.get(104)!;
  harness.prs.get(104)!.headSha = "new104";
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 4,
        mode: "paused",
        watchedPrs: [
          {
            pr: {
              repo: "eli0shin/repos",
              number: pr.number,
              url: pr.url,
              branch: pr.branch,
              headSha: "old104",
              authorLogin: pr.authorLogin,
            },
            seenActivityIds: [],
          },
        ],
        pendingPrUpdates: [
          {
            pr: {
              repo: "eli0shin/repos",
              number: pr.number,
              url: pr.url,
              branch: pr.branch,
              headSha: "old104",
              authorLogin: pr.authorLogin,
            },
            checksHeadSha: "old104",
            checksKey: "old-key",
            feedbackActivities: [],
          },
        ],
        recentGhOutputs: [],
      },
    },
  ]);

  await harness.startSession();

  assert.deepEqual(harness.savedStates.at(-1)?.pendingPrUpdates, []);
  assert.equal(harness.prStatus, "#104");
  assert.match(harness.otherStatus ?? "", /paused$/);
});

test("restart discards buffered CI when the same head no longer has terminal checks", async () => {
  const harness = createHarness();
  const pr = harness.prs.get(104)!;
  harness.checks.set(104, []);
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 4,
        mode: "paused",
        watchedPrs: [
          {
            pr: {
              repo: "eli0shin/repos",
              number: pr.number,
              url: pr.url,
              branch: pr.branch,
              headSha: pr.headSha,
              authorLogin: pr.authorLogin,
            },
            seenActivityIds: [],
          },
        ],
        pendingPrUpdates: [
          {
            pr: {
              repo: "eli0shin/repos",
              number: pr.number,
              url: pr.url,
              branch: pr.branch,
              headSha: pr.headSha,
              authorLogin: pr.authorLogin,
            },
            checksHeadSha: pr.headSha,
            checksKey: "stale-terminal-key",
            feedbackActivities: [],
          },
        ],
        recentGhOutputs: [],
      },
    },
  ]);

  await harness.startSession();

  assert.deepEqual(harness.savedStates.at(-1)?.pendingPrUpdates, []);
});

test("restart labels an undelivered legacy notification as a harness event", async () => {
  const harness = createHarness();
  const id = "legacy-delivery-123";
  const message = `Legacy buffered PR update\n\n<!-- pr-watch-delivery:${id} -->`;
  const pr = harness.prs.get(104)!;
  const pending = {
    pr: {
      repo: "eli0shin/repos",
      number: pr.number,
      url: pr.url,
      branch: pr.branch,
      headSha: pr.headSha,
      authorLogin: pr.authorLogin,
    },
    feedbackActivities: [{ id: "review:77", authorLogin: "reviewer" }],
  };
  harness.reviews.set(104, [{ id: 77, user: { login: "reviewer", type: "User" } }]);
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 4,
        mode: "active",
        watchedPrs: [{ pr: pending.pr, seenActivityIds: [] }],
        pendingPrUpdates: [pending],
        pendingDelivery: { id, message, pendingPrUpdates: [pending] },
        recentGhOutputs: [],
      },
    },
  ]);

  await harness.startSession();

  assert.equal(harness.sentMessages.length, 1);
  assert.match(harness.sentMessages[0] ?? "", /^<pr-watch-harness-notification>/);
  assert.match(harness.sentMessages[0] ?? "", /Legacy buffered PR update/);
});

test("persisted delivery marker prevents duplicate delivery after restart", async () => {
  const harness = createHarness();
  const id = "delivery-123";
  const message = `Buffered PR update\n\n<!-- pr-watch-delivery:${id} -->`;
  const pending = {
    pr: {
      repo: "eli0shin/repos",
      number: 104,
      url: pr104Url,
      branch: "remove-collapse-command",
      headSha: "abc104",
      authorLogin: "eli0shin",
    },
    feedbackActivities: [{ id: "review:77", authorLogin: "reviewer" }],
  };
  harness.setBranchEntries([
    {
      type: "custom",
      customType: "pr-watch-state",
      data: {
        version: 4,
        mode: "active",
        watchedPrs: [],
        pendingPrUpdates: [pending],
        pendingDelivery: { id, message, pendingPrUpdates: [pending] },
        recentGhOutputs: [],
      },
    },
    { type: "message", message: { role: "user", content: [{ type: "text", text: message }] } },
  ]);

  await harness.startSession();

  assert.equal(harness.sentMessages.length, 0);
  assert.deepEqual(harness.savedStates.at(-1)?.pendingPrUpdates, []);
  assert.equal(harness.savedStates.at(-1)?.pendingDelivery, undefined);
});

for (const role of ["regular", "worker", "orchestrator"] as const) {
  test(`explicit PR tools override automatic membership and survive reload for ${role}`, async () => {
    const original = { ...process.env };
    delete process.env.PI_ORCHESTRATION_SESSION_ID;
    delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    if (role === "orchestrator") startsAsOrchestrator("manual-tools");
    if (role === "worker") process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = "manual-tools";
    const harness = createHarness();
    harness.setCurrentBranch("remove-collapse-command");
    try {
      if (role === "orchestrator") await harness.writeWorkerSnapshot("manual-tools", "worker-one", [104]);
      await harness.startSession();
      await harness.callTool("unwatch_pr", "104");
      await harness.activate(104, "view");
      await harness.push();
      await harness.runPoll();
      await harness.settleAgent();
      assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs, []);

      harness.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: harness.savedStates.at(-1) }]);
      await harness.startSession("reload");
      await harness.activate(104);
      await harness.runPoll();
      assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs, []);
      if (role === "worker") {
        assert.deepEqual((await harness.readWorkerSnapshot("manual-tools", "worker-session")).watchedPrs, []);
      }

      // Orchestrators must retain this non-worker PR even with no snapshot owner.
      const result = await harness.callTool("watch_pr", pr105Url);
      assert.match(result.content[0].text, /Watching PR/);
      await harness.runPoll();
      harness.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: harness.savedStates.at(-1) }]);
      await harness.startSession("reload");
      await harness.runPoll();
      assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [105]);
      assert.equal(harness.savedStates.at(-1)?.prOverrides["eli0shin/repos#104"], "ignore");
      assert.equal(harness.savedStates.at(-1)?.prOverrides["eli0shin/repos#105"], "watch");
      if (role === "worker") {
        assert.deepEqual((await harness.readWorkerSnapshot("manual-tools", "worker-session")).watchedPrs.map((pr: any) => pr.number), [105]);
      }

      await harness.callTool("watch_pr", "#104");
      await harness.runPoll();
      assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number).sort(), [104, 105]);
    } finally {
      await harness.shutdown();
      for (const name of ["PI_ORCHESTRATION_SESSION_ID", "PI_PARENT_ORCHESTRATION_SESSION_ID", "PI_PR_WATCH_STATE_DIR"]) {
        if (original[name] === undefined) delete process.env[name];
        else process.env[name] = original[name];
      }
    }
  });
}

test("explicit opt-out works before enrollment, clears pending PR updates, and reset clears overrides", async () => {
  const harness = createHarness();
  await harness.callTool("unwatch_pr", "104");
  await harness.activate(104);
  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs, []);
  await harness.callTool("watch_pr", "104");
  harness.setIdle(false);
  harness.checks.set(104, [terminalCheck("104")]);
  await harness.runPoll();
  assert.equal(harness.savedStates.at(-1)?.pendingPrUpdates.length, 1);
  await harness.callTool("unwatch_pr", "104");
  harness.setIdle(true);
  await harness.settleAgent();
  assert.deepEqual(harness.savedStates.at(-1)?.pendingPrUpdates, []);
  assert.equal(harness.sentMessages.length, 0);
  await harness.commands.get("pr-watch")?.handler("reset", harness.ctx);
  assert.equal(harness.savedStates.at(-1)?.prOverrides, undefined);
  await harness.activate(104);
  assert.equal(harness.savedStates.at(-1)?.watchedPrs.length, 1);
  await harness.shutdown();
});

test("explicit opt-out uses repository identity, not the first matching PR number", async () => {
  const harness = createHarness();
  await harness.activate(104);
  harness.prs.get(104)!.url = "https://github.com/other/repo/pull/104";
  await harness.activate(104);
  assert.equal(harness.savedStates.at(-1)?.watchedPrs.length, 2);
  await harness.callTool("unwatch_pr", "104");
  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.repo), ["other/repo"]);
  harness.setCurrentTargetAvailable(false);
  await harness.callTool("unwatch_pr", "https://github.com/OTHER/REPO/pull/104/");
  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs, []);
  assert.equal(harness.savedStates.at(-1)?.prOverrides["other/repo#104"], "ignore");
  await harness.shutdown();
});

test("watch tool resumes off and paused modes, while invalid or closed targets fail", async () => {
  const harness = createHarness();
  await harness.commands.get("pr-watch")?.handler("off", harness.ctx);
  for (const name of ["watch_pr", "unwatch_pr"] as const) {
    for (const target of ["", "garbage104", "0", "-1", "https://github.com/owner/repo/issues/104"]) {
      await assert.rejects(harness.callTool(name, target), /Expected a PR number/);
    }
  }
  harness.prs.get(104)!.state = "CLOSED";
  await assert.rejects(harness.callTool("watch_pr", "104"), /not open/);
  assert.equal(harness.savedStates.at(-1)?.mode, "off");
  assert.equal(harness.savedStates.at(-1)?.prOverrides, undefined);
  harness.unavailablePrs.add(105);
  await assert.rejects(harness.callTool("watch_pr", "105"), /Could not resolve PR/);
  assert.equal(harness.savedStates.at(-1)?.mode, "off");
  harness.prs.get(104)!.state = "OPEN";
  await harness.callTool("watch_pr", "104");
  assert.equal(harness.savedStates.at(-1)?.mode, "active");
  await harness.commands.get("pr-watch")?.handler("pause", harness.ctx);
  await harness.callTool("watch_pr", "104");
  assert.equal(harness.savedStates.at(-1)?.mode, "active");
  await harness.shutdown();
});

test("explicit opt-out cancels a PR's merge-commit watch without restarting it on merge commands", async () => {
  const harness = createHarness();
  harness.setCurrentBranch("main");
  await harness.activate(104);
  harness.prs.get(104)!.state = "MERGED";
  harness.prs.get(104)!.mergeCommitSha = "merged104";
  await harness.runPoll();
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "merged104");
  await harness.callTool("unwatch_pr", "104");
  await harness.withFakeTimer(() => harness.handlers.get("tool_result")?.({
    toolName: "bash", input: { command: "gh pr merge 104" }, content: [],
  }, harness.ctx));
  assert.equal(harness.savedStates.at(-1)?.watchedSha, undefined);
  await harness.shutdown();
});

test("opt-out during snapshot enrollment cannot recreate buffered CI", { timeout: 5_000 }, async () => {
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("enrollment-race");
  const harness = createHarness();
  let gate: ReturnType<typeof harness.pauseExec> | undefined;
  try {
    await harness.startSession();
    harness.setIdle(false);
    await harness.writeWorkerSnapshot("enrollment-race", "worker-one", [104]);
    harness.checks.set(104, [terminalCheck("104")]);
    gate = harness.pauseExec(
      (command, args) => command === "ghp" && args[0] === "pr" && args[1] === "status" && args.includes(pr104Url),
      harness.ghpOutput(["pr", "status", pr104Url]),
    );
    const polling = harness.runPoll();
    await gate.started;
    await harness.callTool("unwatch_pr", "104");
    gate.release();
    await polling;
    assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs, []);
    assert.deepEqual(harness.savedStates.at(-1)?.pendingPrUpdates, []);
    harness.setIdle(true);
    await harness.settleAgent();
    assert.equal(harness.sentMessages.length, 0);
  } finally {
    gate?.release();
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("stopping orchestration during snapshot enrollment cannot keep the worker PR", { timeout: 5_000 }, async () => {
  const original = process.env.PI_ORCHESTRATION_SESSION_ID;
  startsAsOrchestrator("stop-race");
  const harness = createHarness();
  let gate: ReturnType<typeof harness.pauseExec> | undefined;
  try {
    await harness.startSession();
    await harness.writeWorkerSnapshot("stop-race", "worker-one", [104]);
    // Pause before the PR is enrolled.
    gate = harness.pauseExec(
      (command, args) => command === "ghp" && args[0] === "pr" && args[1] === "status" && args.includes(pr104Url),
      harness.ghpOutput(["pr", "status", pr104Url]),
    );
    const polling = harness.runPoll();
    await gate.started;
    await harness.callTool("stop_orchestrating");
    gate.release();
    await polling;
    const stopped = harness.savedStates.at(-1);
    assert.equal(stopped.orchestrationSessionId, undefined);
    assert.deepEqual(stopped.watchedPrs, []);
    assert.deepEqual(stopped.pendingPrUpdates, []);
    assert.equal(stopped.workerSnapshots, undefined);
  } finally {
    gate?.release();
    await harness.shutdown();
    if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
    else process.env.PI_ORCHESTRATION_SESSION_ID = original;
  }
});

test("opt-out during merge CI polling cannot attribute old runs to the replacement SHA", { timeout: 5_000 }, async () => {
  const harness = createHarness();
  await harness.activate(104);
  harness.setIdle(false);
  harness.prs.get(104)!.state = "MERGED";
  harness.prs.get(104)!.mergeCommitSha = "merged104";
  harness.runs.push({ databaseId: 2, status: "in_progress", event: "push" });
  const gate = harness.pauseExec((command, args) => command === "ghp" && args[0] === "runs" && args.includes("merged104"), [
    { value: [{ databaseId: 1, status: "completed", conclusion: "success", event: "push" }], fetchedAt: 1, stale: false, error: null },
  ]);
  try {
    const polling = harness.runPoll();
    await gate.started;
    await harness.callTool("unwatch_pr", "104");
    gate.release();
    await polling;
    assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
    assert.equal(harness.savedStates.at(-1)?.pendingShaUpdate, undefined);
    harness.setIdle(true);
    await harness.settleAgent();
    assert.equal(harness.sentMessages.length, 0);
  } finally {
    gate.release();
    await harness.shutdown();
  }
});

test("new head SHA and deleted feedback prune stale pending updates", async () => {
  const harness = createHarness();
  await harness.activate(104);
  await harness.commands.get("pr-watch")?.handler("pause", harness.ctx);
  harness.checks.set(104, [terminalCheck("old")]);
  harness.reviews.set(104, [{ id: 10, user: { login: "reviewer", type: "User" } }]);
  await harness.runPoll();
  assert.equal(harness.savedStates.at(-1)?.pendingPrUpdates[0]?.feedbackActivities.length, 1);

  harness.prs.get(104)!.headSha = "new104";
  harness.checks.set(104, []);
  harness.reviews.set(104, []);
  await harness.runPoll();

  assert.deepEqual(harness.savedStates.at(-1)?.pendingPrUpdates, []);
  assert.equal(harness.prStatus, "#104");
  assert.match(harness.otherStatus ?? "", /paused$/);
});

test("closing a PR or manually removing it discards its pending updates", async () => {
  const harness = createHarness();
  await harness.activate(104);
  await harness.commands.get("pr-watch")?.handler("pause", harness.ctx);
  harness.checks.set(104, [terminalCheck("104")]);
  await harness.runPoll();

  harness.prs.get(104)!.state = "MERGED";
  await harness.runPoll();
  assert.deepEqual(harness.savedStates.at(-1)?.pendingPrUpdates, []);
  assert.equal(harness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");

  const secondHarness = createHarness();
  await secondHarness.activate(104);
  await secondHarness.commands.get("pr-watch")?.handler("pause", secondHarness.ctx);
  secondHarness.checks.set(104, [terminalCheck("104")]);
  await secondHarness.runPoll();
  await secondHarness.commands.get("pr-watch")?.handler("remove 104", secondHarness.ctx);
  assert.deepEqual(secondHarness.savedStates.at(-1)?.pendingPrUpdates, []);
  assert.equal(secondHarness.savedStates.at(-1)?.watchedSha?.sha, "tip-sha");
});

test("polling stays at one minute however many PRs a session watches", async () => {
  const harness = createHarness();
  harness.prs.set(106, {
    ...harness.prs.get(105)!,
    number: 106,
    url: "https://github.com/eli0shin/repos/pull/106",
    branch: "third-feature",
    headSha: "abc106",
  });
  await harness.activate(104);
  await harness.activate(105);
  await harness.activate(106);
  assert.equal(harness.intervalMs(), 60_000);
});

test("the gh login is looked up once rather than on every poll", async () => {
  const harness = createHarness();
  await harness.activate(104);
  await harness.runPoll();
  await harness.runPoll();
  const userCalls = harness.execCalls.filter(({ command, args }) => command === "ghp" && args[0] === "whoami");
  assert.equal(userCalls.length, 1);
  assert.equal(harness.savedStates.at(-1)?.selfLogin, "eli0shin");
});

test("a poll reads every watched PR in one shared-cache ghp call", async () => {
  const harness = createHarness();
  harness.prs.get(104)!.authorLogin = "another-author";
  harness.reviews.set(104, [{ id: 77, user: { login: "reviewer", type: "User" } }]);
  await harness.activate(104);
  await harness.activate(105);
  const statusCalls = () => harness.execCalls.filter(({ command, args }) => command === "ghp" && args[0] === "pr" && args[1] === "status");
  const before = statusCalls().length;

  await harness.runPoll();
  const pollCalls = statusCalls().slice(before);
  assert.equal(pollCalls.length, 1);
  assert.ok(pollCalls[0]?.args.includes(pr104Url) && pollCalls[0]?.args.includes(pr105Url));
  assert.deepEqual(pollCalls[0]?.args.slice(2, 4), ["--max-age", "30"]);
  assert.ok(!harness.execCalls.some(({ command }) => command === "gh"));
  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs[0]?.seenActivityIds, ["review:77"]);

  harness.reviews.set(104, [
    { id: 77, user: { login: "reviewer", type: "User" } },
    { id: 78, user: { login: "reviewer", type: "User" } },
  ]);
  await harness.runPoll();
  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs[0]?.seenActivityIds, ["review:77", "review:78"]);
});

test("discovery after a command reads only data newer than the command", async () => {
  const harness = createHarness();
  await harness.activate(104);
  const discovery = harness.execCalls.find(({ command, args }) => command === "ghp" && args[0] === "pr" && args[1] === "status");
  assert.deepEqual(discovery?.args.slice(2, 4), ["--max-age", "0"]);
});

test("a rate-limited refresh leaves the seen activity baseline unchanged and reports why", async () => {
  const harness = createHarness();
  harness.reviews.set(104, [{ id: 77, user: { login: "reviewer", type: "User" } }]);
  await harness.activate(104);
  harness.setActivitiesAvailable(false);
  await harness.runPoll();

  assert.deepEqual(harness.savedStates.at(-1)?.watchedPrs[0]?.seenActivityIds, ["review:77"]);
  assert.match(harness.savedStates.at(-1)?.lastError ?? "", /rate limit/);
});

test("a push after a subshell cd watches the session checkout's PR", async () => {
  const harness = createHarness();
  harness.setDirectoryBranch("/work/repos-wt", "second-feature");
  await harness.startSession();

  await runBash(harness, "(cd /work/repos-wt && pnpm test); git push", "");
  await harness.shutdown();

  assert.ok(!harness.savedStates.at(-1)?.watchedPrs.some(({ pr }: any) => pr.number === 105));
  assert.ok(!harness.execCalls.some(({ cwd }) => cwd === "/work/repos-wt"));
});

test("a poll in flight when Pi reloads finishes without touching the stale runtime", { timeout: 5_000 }, async () => {
  const harness = createHarness();
  await harness.startSession();
  await harness.activate(104);
  const savedBeforeReload = JSON.stringify(harness.savedStates);
  const gate = harness.pauseExec(
    (command, args) => command === "ghp" && args[0] === "pr" && args[1] === "status",
    harness.ghpOutput(["pr", "status", pr104Url]),
  );

  const polling = harness.runPoll();
  await gate.started;
  // Pi emits session_shutdown, then invalidates the old runtime.
  await harness.shutdown();
  harness.invalidate();
  gate.release();

  await polling;
  assert.equal(JSON.stringify(harness.savedStates), savedBeforeReload);
});

test("a poll tick after shutdown does nothing", { timeout: 5_000 }, async () => {
  const harness = createHarness();
  await harness.startSession();
  await harness.activate(104);
  await harness.shutdown();
  harness.invalidate();

  await harness.runPoll();
});

// A herdr server autostarted from an orchestrator's tool shell inherited its
// PI_ORCHESTRATION_SESSION_ID and resumed other sessions with it. Each became
// an orchestrator of that orchestration and read its workers' messages.
for (const saved of [true, false]) {
  for (const reason of ["startup", "resume"]) {
    test(`a Pi that inherits PI_ORCHESTRATION_SESSION_ID keeps its own role on ${reason}${saved ? " with saved state" : ""}`, async () => {
      await withWorker(async (worker) => {
        const sent = await worker.callTool("ask_orchestrator", "For my own orchestrator only");
        const inboxFile = join(parentInbox(worker), `${sent.details.messageId}.json`);
        const original = process.env.PI_ORCHESTRATION_SESSION_ID;
        process.env.PI_ORCHESTRATION_SESSION_ID = "session-123";
        const other = createHarness({ stateRoot: worker.stateRoot, sessionId: "unrelated-session" });
        if (saved) {
          other.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: {
            version: 4, mode: "active", watchedPrs: [], pendingPrUpdates: [], pendingWorkerSettlements: [],
            recentGhOutputs: ["the session's own output"],
          } }]);
        }
        try {
          await other.startSession(reason);
          const state = other.savedStates.at(-1);
          assert.equal(state?.orchestrationSessionId, undefined);
          if (saved) assert.deepEqual(state?.recentGhOutputs, ["the session's own output"]);
          assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, undefined);
          assert.ok(other.activeTools().includes("orchestrate"));
          assert.ok(!other.activeTools().includes("stop_orchestrating"));
          assert.ok(other.sentMessages.every((message) => !message.includes("For my own orchestrator only")));
          assert.ok((await stat(inboxFile)).isFile());
        } finally {
          await other.shutdown();
          if (original === undefined) delete process.env.PI_ORCHESTRATION_SESSION_ID;
          else process.env.PI_ORCHESTRATION_SESSION_ID = original;
        }
      });
    });
  }
}

test("a resumed copy of an orchestrator waits on standby and takes the role only after the original exits", async () => {
  await withWorker(async (worker) => {
    await withOrchestrator(async (parent) => {
      const copy = createHarness({ stateRoot: worker.stateRoot, sessionId: "parent-session" });
      copy.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: parent.savedStates.at(-1) }]);
      try {
        await copy.startSession("resume");
        assert.match(copy.otherStatus ?? "", new RegExp(`standby, Pi process ${process.pid} holds this orchestration`));
        // On standby: no exported ID (so no orchestrator prompt) and no role tools.
        assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, undefined);
        assert.deepEqual(roleToolsOf(copy), []);
        // The copy keeps its saved role for its own tools.
        assert.equal(copy.savedStates.at(-1)?.orchestrationSessionId ?? parent.savedStates.at(-1)?.orchestrationSessionId, "session-123");

        await worker.callTool("ask_orchestrator", "First question");
        await copy.runInboxPoll();
        assert.deepEqual(copy.sentMessages, []);
        await parent.runInboxPoll();
        assert.equal(parent.sentMessages.length, 1);
        assert.match(parent.sentMessages[0]!, /First question/);

        await parent.shutdown();
        await worker.callTool("ask_orchestrator", "Second question");
        await copy.runInboxPoll();
        assert.equal(copy.sentMessages.length, 1);
        assert.match(copy.sentMessages[0]!, /Second question/);
        assert.doesNotMatch(copy.sentMessages[0]!, /First question/);
        assert.doesNotMatch(copy.otherStatus ?? "", /standby/);
        assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, "session-123");
        assert.deepEqual(roleToolsOf(copy), ["stop_orchestrating"]);
      } finally {
        await copy.shutdown();
      }
    }, { stateRoot: worker.stateRoot });
  });
});

test("a resumed copy of a worker session never takes the worker's steers", async () => {
  await withWorker(async (worker) => {
    const copy = createHarness({ stateRoot: worker.stateRoot });
    copy.setCurrentBranch("ticket-one");
    copy.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: worker.savedStates.at(-1) }]);
    try {
      await copy.startSession("resume");
      assert.match(copy.otherStatus ?? "", /standby, Pi process \d+ holds this worker session/);
      assert.deepEqual(roleToolsOf(copy), []);
      await assert.rejects(copy.callTool("ask_orchestrator", "From the copy"), /Another live Pi process holds this worker session/);
      const queued = runMessageWorker(["ticket-one", "Only the live worker acts on this."]);
      assert.equal(queued.status, 0, queued.stderr);

      await copy.startAgent();
      await copy.runInboxPoll();
      assert.deepEqual(copy.sentMessages, []);
      await worker.runInboxPoll();
      assert.equal(worker.sentMessages.length, 1);
      assert.match(worker.sentMessages[0]!, /Only the live worker acts on this\./);
    } finally {
      await copy.shutdown();
    }
  });
});

test("an orchestrator takes over a dead process's claim but not a live one's", async () => {
  const exited = spawnSync(process.execPath, ["-e", ""]);
  for (const [holderPid, held] of [[exited.pid, true], [process.ppid, false]] as const) {
    const stateRoot = tempDir("role-holder-");
    const holders = join(stateRoot, "session-123", "holders");
    await mkdir(holders, { recursive: true });
    const claim = join(holders, "orchestrator.json");
    await writeFile(claim, JSON.stringify({ version: 1, pid: holderPid, token: "other", sessionId: "other", claimedAt: 1 }));
    await withWorker(async (worker) => {
      await withOrchestrator(async (parent) => {
        await worker.callTool("ask_orchestrator", "Who reads this?");
        await parent.runInboxPoll();
        const holder = JSON.parse(await readFile(claim, "utf8"));
        if (held) {
          assert.equal(holder.pid, process.pid);
          assert.equal(parent.sentMessages.length, 1);
        } else {
          assert.equal(holder.token, "other");
          assert.deepEqual(parent.sentMessages, []);
          assert.match(parent.otherStatus ?? "", new RegExp(`standby, Pi process ${holderPid} holds this orchestration`));
        }
      }, { stateRoot });
    }, { stateRoot });
    // The holder removes its claim on shutdown; another process's claim stays.
    if (held) await assert.rejects(stat(claim), { code: "ENOENT" });
    else assert.equal(JSON.parse(await readFile(claim, "utf8")).token, "other");
  }
});

test("an orchestrator keeps its claim across /reload and its next instance takes it over", async () => {
  await withWorker(async (worker) => {
    await withOrchestrator(async (parent) => {
      const claim = join(worker.stateRoot, "session-123", "holders", "orchestrator.json");
      const before = JSON.parse(await readFile(claim, "utf8"));
      await parent.handlers.get("session_shutdown")?.({ reason: "reload" }, parent.ctx);
      // Other processes still see this live process holding the role.
      assert.deepEqual(JSON.parse(await readFile(claim, "utf8")), before);

      const reloaded = createHarness({ stateRoot: worker.stateRoot, sessionId: "parent-session" });
      reloaded.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: parent.savedStates.at(-1) }]);
      try {
        await reloaded.startSession("reload");
        assert.notEqual(JSON.parse(await readFile(claim, "utf8")).token, before.token);
        await worker.callTool("ask_orchestrator", "After the reload");
        await reloaded.runInboxPoll();
        assert.match(reloaded.sentMessages.at(-1) ?? "", /After the reload/);
      } finally {
        await reloaded.shutdown();
      }
    }, { stateRoot: worker.stateRoot });
  });
});

test("a standby copy that stops orchestrating starts watching the PRs it keeps", async () => {
  await withWorker(async (worker) => {
    await withOrchestrator(async (parent) => {
      await parent.callTool("watch_pr", "104");
      const copy = createHarness({ stateRoot: worker.stateRoot, sessionId: "parent-session" });
      copy.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: parent.savedStates.at(-1) }]);
      try {
        await copy.startSession("resume");
        assert.match(copy.otherStatus ?? "", /standby/);
        assert.equal(copy.intervalMs(), undefined);

        await copy.callTool("stop_orchestrating");
        assert.ok(copy.intervalMs(), "the kept PR must be polled");
        assert.deepEqual(copy.savedStates.at(-1)?.watchedPrs.map(({ pr }: any) => pr.number), [104]);
        assert.doesNotMatch(copy.otherStatus ?? "", /standby/);
        // The original keeps the orchestration.
        assert.ok((await stat(join(worker.stateRoot, "session-123", "holders", "orchestrator.json"))).isFile());
      } finally {
        await copy.shutdown();
      }
    }, { stateRoot: worker.stateRoot });
  });
});

function questionToolsOf(harness: ReturnType<typeof createHarness>): string[] {
  return harness.activeTools().filter((name) => ["ask_user", "withdraw_question"].includes(name));
}

function roleToolsOf(harness: ReturnType<typeof createHarness>): string[] {
  return harness.activeTools().filter((name) => ["orchestrate", "stop_orchestrating", "ask_orchestrator"].includes(name));
}

// The nine sessions a terminal server resumed with an inherited orchestration
// ID saved it as their own orchestrator role. They must never claim it.
for (const recorded of [false, true]) {
  test(`a saved orchestrator role from another session is dropped${recorded ? " when the owner is recorded" : " without an owner record"}`, async () => {
    await withWorker(async (worker) => {
      const sent = await worker.callTool("ask_orchestrator", "For my own orchestrator only");
      const inboxFile = join(parentInbox(worker), `${sent.details.messageId}.json`);
      const holders = join(worker.stateRoot, "session-123", "holders");
      if (recorded) {
        await mkdir(holders, { recursive: true });
        await writeFile(join(holders, "owner.json"), JSON.stringify({
          version: 1, orchestrationId: "session-123", sessionId: "parent-session", createdAt: 1,
        }));
      }
      const copy = createHarness({ stateRoot: worker.stateRoot, sessionId: "unrelated-session", ownsSavedOrchestrations: false });
      copy.setBranchEntries([
        { type: "message", id: "own-work", message: { role: "user", content: "Diagnose focus switching" } },
        orchestratorStateEntry("session-123"),
      ]);
      try {
        await copy.startSession("resume");
        const state = copy.savedStates.at(-1);
        assert.equal(state?.orchestrationSessionId, undefined);
        assert.match(copy.notifications.at(-1) ?? "", /session-123 belongs to another session/);
        assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, undefined);
        assert.deepEqual(roleToolsOf(copy), ["orchestrate"]);
        assert.deepEqual(copy.sentMessages, []);
        assert.ok((await stat(inboxFile)).isFile());
        // It claims nothing, even with no orchestrator running.
        await assert.rejects(stat(join(holders, "orchestrator.json")), { code: "ENOENT" });
        if (recorded) assert.equal(JSON.parse(await readFile(join(holders, "owner.json"), "utf8")).sessionId, "parent-session");
        else await assert.rejects(stat(join(holders, "owner.json")), { code: "ENOENT" });
      } finally {
        await copy.shutdown();
      }
    });
  });
}

test("an orchestration made before owners were recorded belongs to the session whose transcript created it", async () => {
  await withWorker(async (worker) => {
    const parent = createHarness({ stateRoot: worker.stateRoot, sessionId: "parent-session", ownsSavedOrchestrations: false });
    parent.setBranchEntries([
      orchestratorStateEntry("session-123"),
      { type: "message", id: "created", message: { role: "toolResult", toolName: "orchestrate",
        content: [{ type: "text", text: "This session is now orchestration session-123. Your system prompt includes these instructions" }] } },
    ]);
    try {
      await parent.startSession("resume");
      assert.equal(parent.savedStates.at(-1)?.orchestrationSessionId, "session-123");
      assert.equal(process.env.PI_ORCHESTRATION_SESSION_ID, "session-123");
      const owner = JSON.parse(await readFile(join(worker.stateRoot, "session-123", "holders", "owner.json"), "utf8"));
      assert.equal(owner.sessionId, "parent-session");
      await worker.callTool("ask_orchestrator", "Reaches the creator");
      await parent.runInboxPoll();
      assert.match(parent.sentMessages.at(-1) ?? "", /Reaches the creator/);
    } finally {
      await parent.shutdown();
    }
  });
});

test("orchestrate records the session as its orchestration's owner", async () => {
  const harness = createHarness({ sessionId: "creator-session" });
  try {
    await harness.startSession();
    const result = await harness.callTool("orchestrate");
    const id = String(result.content[0].text.match(/orchestration ([0-9a-f-]{36})/)?.[1]);
    const owner = JSON.parse(await readFile(join(harness.stateRoot, id, "holders", "owner.json"), "utf8"));
    assert.deepEqual([owner.orchestrationId, owner.sessionId], [id, "creator-session"]);
  } finally {
    await harness.shutdown();
  }
});

test("only one of many concurrent claimants takes over a dead claim", async () => {
  const exited = spawnSync(process.execPath, ["-e", ""]).pid!;
  const isLive = (holder: { pid: number; token: string }) => holder.pid !== exited;
  for (let round = 0; round < 25; round += 1) {
    const path = join(tempDir("claim-race-"), "holders", "orchestrator.json");
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, JSON.stringify({ version: 1, pid: exited, token: "dead", sessionId: "old", claimedAt: 1 }));
    const claims = await Promise.all(Array.from({ length: 8 }, (_, index) => claimRoleFile(
      path, { version: 1, pid: process.pid, token: `claimant-${index}`, sessionId: "copy", claimedAt: 2 }, isLive,
    )));
    assert.equal(claims.filter((claim) => claim.held).length, 1, `round ${round}`);
    const winner = JSON.parse(await readFile(path, "utf8")).token;
    for (const [index, claim] of claims.entries()) {
      assert.equal(claim.held, winner === `claimant-${index}`);
      if (!claim.held) assert.equal(claim.holder?.token, winner);
    }
  }
});

test("a claimant that died while taking over a dead claim does not block the next one", async () => {
  const exited = spawnSync(process.execPath, ["-e", ""]).pid!;
  const path = join(tempDir("claim-stuck-"), "holders", "orchestrator.json");
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify({ version: 1, pid: exited, token: "dead", sessionId: "old", claimedAt: 1 }));
  await writeFile(`${path}.takeover.dead`, JSON.stringify({ version: 1, pid: exited, token: "stuck", sessionId: "old", claimedAt: 1 }));
  const claim = await claimRoleFile(path, { version: 1, pid: process.pid, token: "next", sessionId: "s", claimedAt: 2 },
    (holder) => holder.pid !== exited);
  assert.deepEqual(claim, { held: true });
  assert.equal(JSON.parse(await readFile(path, "utf8")).token, "next");
});

// ask_user questions live in the orchestration's store; Horde answers them
// through answer files, which tests write directly.
function questionsDirectory(harness: ReturnType<typeof createHarness>): string {
  return join(harness.stateRoot, "session-123", "questions");
}

async function readStoredQuestion(harness: ReturnType<typeof createHarness>, id: string): Promise<any> {
  return JSON.parse(await readFile(join(questionsDirectory(harness), `${id}.json`), "utf8"));
}

async function writeAnswer(harness: ReturnType<typeof createHarness>, id: string, answer: string): Promise<string> {
  const directory = join(questionsDirectory(harness), "answers");
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${id}.json`);
  await writeFile(`${path}.tmp`, JSON.stringify({ id, answer, answered_ms: Date.now() }));
  await rename(`${path}.tmp`, path);
  return path;
}

// The record that an answer's delivery reached the transcript, beside the
// answer file, which stays.
async function readDelivered(answerFile: string): Promise<any> {
  return JSON.parse(await readFile(join(dirname(dirname(answerFile)), "delivered", basename(answerFile)), "utf8"));
}

async function assertAnswerKept(answerFile: string, answer: string, deliveredAfter: number): Promise<void> {
  assert.equal(JSON.parse(await readFile(answerFile, "utf8")).answer, answer);
  const delivered = await readDelivered(answerFile);
  assert.deepEqual(Object.keys(delivered).sort(), ["delivered_ms", "id"]);
  assert.equal(delivered.id, basename(answerFile, ".json"));
  assert.ok(delivered.delivered_ms >= deliveredAfter && delivered.delivered_ms <= Date.now());
}

const withoutMarker = (message: string) => message.replace(/\n\n<!-- pr-watch-(?:delivery|steer):[^>]+ -->$/, "");

test("ask_user and withdraw_question are declared to orchestrators and ordinary sessions, never workers, with the agreed schemas", async () => {
  const ordinary = createHarness({ sessionId: "solo-session" });
  try {
    await ordinary.startSession();
    assert.deepEqual(questionToolsOf(ordinary), ["ask_user", "withdraw_question"]);
    // Nothing is stored for a session until it asks.
    await assert.rejects(ordinary.withdrawQuestion("q1"), { message: "q1 is not an open question" });
    await assert.rejects(stat(join(ordinary.stateRoot, "session-solo-session")), { code: "ENOENT" });
    const ask = ordinary.tools.get("ask_user")!;
    assert.deepEqual(ask.parameters.required, ["context", "question"]);
    assert.deepEqual(ask.parameters.properties, {
      context: { type: "string", minLength: 1, maxLength: 16000, description: "Markdown. Everything needed to answer, for a reader who has seen nothing else" },
      question: { type: "string", minLength: 1, maxLength: 300, description: "The question, in one line" },
    });
    // When to ask is in the description, so it holds in every session.
    assert.match(ask.description, /^Ask the user for a decision only they can make\. Use it when you need one partway through work, and for any question you asked in chat that they didn't answer\. Never remind them in chat\.\n/);
    assert.match(ask.description, /\nAsk in chat only while you're planning or talking something through with them, and only once\.\n/);
    assert.match(ask.description, / keep doing whatever isn't blocked and leave the question out of your replies\. If everything is blocked, end the turn with one short line saying you asked\.$/);
    assert.doesNotMatch(ask.description, /orchestrat|worker|the map/);
    const withdraw = ordinary.tools.get("withdraw_question")!;
    assert.deepEqual(withdraw.parameters.required, ["id", "reason"]);
    assert.deepEqual(withdraw.parameters.properties, {
      id: { type: "string", description: "The id ask_user returned, such as q4" },
      reason: { type: "string", minLength: 1, maxLength: 300, description: "Why it no longer needs the user, in one sentence. The user sees it if they were mid-answer" },
    });
    assert.equal(withdraw.description, "Withdraw an open ask_user question once it no longer needs the user: events settled it, or the user answered it in chat.");
  } finally {
    await ordinary.shutdown();
  }
  await withWorker(async (worker) => {
    assert.deepEqual(questionToolsOf(worker), []);
    await assert.rejects(worker.askUser("Which way?"), /ask_user is not for workers; ask your orchestrator with ask_orchestrator/);
    await assert.rejects(worker.withdrawQuestion("q1"), /withdraw_question is not for workers/);
    await assert.rejects(stat(join(worker.stateRoot, "session-worker-session")), { code: "ENOENT" });
  });
  await withOrchestrator(async (parent) => {
    assert.deepEqual(questionToolsOf(parent), ["ask_user", "withdraw_question"]);
    parent.handlers.get("session_tree")?.({}, undefined);
    assert.deepEqual(questionToolsOf(parent), ["ask_user", "withdraw_question"]);
    // Back to an ordinary session, which asks too.
    await parent.callTool("stop_orchestrating");
    assert.deepEqual(questionToolsOf(parent), ["ask_user", "withdraw_question"]);
  });
});

test("ask_user stores each question under the next id and returns at once", async () => {
  await withOrchestrator(async (parent) => {
    const first = await parent.askUser("  Ship the fix behind a flag?  ", "  ## Worker report\nCI fails on main.  ");
    assert.deepEqual(first.content, [{ type: "text", text: "Asked q1." }]);
    assert.deepEqual(first.details, { id: "q1" });
    const second = await parent.askUser("Retire the old endpoint?");
    assert.deepEqual(second.details, { id: "q2" });

    const stored = await readStoredQuestion(parent, "q1");
    assert.deepEqual(stored, {
      id: "q1", context: "## Worker report\nCI fails on main.", question: "Ship the fix behind a flag?",
      asked_ms: stored.asked_ms, state: "open",
    });
    assert.ok(Number.isSafeInteger(stored.asked_ms) && stored.asked_ms > 0);
    assert.equal((await stat(join(questionsDirectory(parent), "q1.json"))).mode & 0o777, 0o600);
    assert.equal((await stat(questionsDirectory(parent))).mode & 0o777, 0o700);
    assert.deepEqual((await readdir(questionsDirectory(parent))).sort(), ["q1.json", "q2.json"]);
    // Asking never delivers anything or waits on the user.
    assert.deepEqual(parent.sentMessages, []);

    await assert.rejects(parent.askUser("   "), /non-empty question/);
    await assert.rejects(parent.askUser("Which way?", "  "), /non-empty context/);
    await assert.rejects(parent.askUser("Which way?\nAnd why?"), /in one line/);
    await assert.rejects(parent.askUser("x".repeat(301)), /at most 300/);
    await assert.rejects(parent.askUser("Which way?", "x".repeat(16_001)), /at most 16000/);
    assert.deepEqual((await readdir(questionsDirectory(parent))).sort(), ["q1.json", "q2.json"]);
  });
});

test("question ids continue after the store's highest id, also across restarts", async () => {
  await withOrchestrator(async (parent) => {
    await parent.askUser("First?");
    await parent.askUser("Second?");
    await parent.withdrawQuestion("q2");
  });
  const stateRoot = tempDir("questions-restart-");
  await withOrchestrator(async (parent) => {
    await mkdir(questionsDirectory(parent), { recursive: true });
    await writeFile(join(questionsDirectory(parent), "q7.json"), JSON.stringify({
      id: "q7", context: "Earlier", question: "Earlier?", asked_ms: 1, state: "answered",
    }));
    assert.deepEqual((await parent.askUser("Next?")).details, { id: "q8" });
  }, { stateRoot });
});

test("withdraw_question withdraws an open question with its reason and refuses any other", async () => {
  await withOrchestrator(async (parent) => {
    await parent.askUser("Ship the fix behind a flag?");
    const before = Date.now();
    const result = await parent.withdrawQuestion(" q1 ", "  The worker found the flag already exists.  ");
    assert.deepEqual(result.content, [{ type: "text", text: "Withdrew q1." }]);
    assert.deepEqual(result.details, { id: "q1" });
    const stored = await readStoredQuestion(parent, "q1");
    assert.equal(stored.state, "withdrawn");
    assert.equal(stored.reason, "The worker found the flag already exists.");
    assert.ok(stored.withdrawn_ms >= before && stored.withdrawn_ms <= Date.now());

    await assert.rejects(parent.withdrawQuestion("q1"), { message: "q1 is not an open question" });
    await assert.rejects(parent.withdrawQuestion("q9"), { message: "q9 is not an open question" });
    await assert.rejects(parent.withdrawQuestion("../owner"), { message: "../owner is not an open question" });
    await parent.askUser("Another?");
    await assert.rejects(parent.withdrawQuestion("q2", "   "), /requires a reason/);
    assert.equal((await readStoredQuestion(parent, "q2")).state, "open");
  });
});

test("withdrawing a question the user already answered fails, and the answer is delivered", async () => {
  await withOrchestrator(async (parent) => {
    await parent.askUser("Ship the fix behind a flag?");
    await writeAnswer(parent, "q1", "Yes, behind a flag.");
    await parent.startAgent();
    await assert.rejects(parent.withdrawQuestion("q1"), {
      message: "q1 was already answered; its answer is in a <user-answer> message",
    });
    assert.equal((await readStoredQuestion(parent, "q1")).state, "answered");
    assert.equal(parent.sentMessages.length, 1);
    assert.match(parent.sentMessages[0]!, /^<user-answer>[\s\S]*Yes, behind a flag\.\n<\/user-answer>/);
    assert.deepEqual(parent.sentMessageOptions[0], { triggerTurn: true, deliverAs: "steer" });
    // An answered question stays answered on later attempts too.
    await assert.rejects(parent.withdrawQuestion("q1"), /q1 was already answered/);
  });
});

test("an answer wakes an idle orchestrator with the exact <user-answer> message", async () => {
  await withOrchestrator(async (parent) => {
    await parent.askUser("Ship the fix behind a flag?", "## Worker report\nCI fails on main.\n\nI recommend a flag.");
    const answerFile = await writeAnswer(parent, "q1", "  Yes, but remove the flag next sprint.  ");
    const before = Date.now();
    await parent.runInboxPoll();

    assert.equal(parent.sentMessages.length, 1);
    assert.equal(withoutMarker(parent.sentMessages[0]!), [
      "<user-answer>",
      "The user answered a question you asked.",
      "",
      "Context you gave:",
      "## Worker report\nCI fails on main.\n\nI recommend a flag.",
      "",
      "Question: Ship the fix behind a flag?",
      "",
      "Answer:",
      "Yes, but remove the flag next sprint.",
      "</user-answer>",
    ].join("\n"));
    assert.deepEqual(parent.sentMessageOptions[0], { triggerTurn: true });
    assert.deepEqual(parent.sentMessageDetails[0], {
      label: "user-answer", question: { id: "q1", question: "Ship the fix behind a flag?" },
    });
    assert.equal((await readStoredQuestion(parent, "q1")).state, "answered");
    // The delivery reached the transcript on disk, so it is recorded; the
    // answer file stays as the question's history.
    await assertAnswerKept(answerFile, "  Yes, but remove the flag next sprint.  ", before);
    assert.deepEqual(parent.savedStates.at(-1)?.pendingMessages, []);
    await parent.runInboxPoll();
    assert.equal(parent.sentMessages.length, 1);
  });
});

test("answers steer a running orchestrator, each in its own message apart from worker messages", async () => {
  await withWorker(async (worker) => {
    await withOrchestrator(async (parent) => {
      await parent.askUser("First?");
      await parent.askUser("Second?");
      await parent.startAgent();
      await worker.callTool("ask_orchestrator", "A worker needs a decision.");
      await writeAnswer(parent, "q1", "Answer one.");
      await writeAnswer(parent, "q2", "Answer two.");
      await parent.runInboxPoll();

      assert.equal(parent.sentMessages.length, 3);
      assert.ok(parent.sentMessageOptions.every((options) => JSON.stringify(options) === JSON.stringify({ triggerTurn: true, deliverAs: "steer" })));
      assert.match(parent.sentMessages[0]!, /^<worker-message>[\s\S]*A worker needs a decision\./);
      assert.doesNotMatch(parent.sentMessages[0]!, /user-answer/);
      assert.match(withoutMarker(parent.sentMessages[1]!), /^<user-answer>[\s\S]*Question: First\?\n\nAnswer:\nAnswer one\.\n<\/user-answer>$/);
      assert.match(withoutMarker(parent.sentMessages[2]!), /^<user-answer>[\s\S]*Question: Second\?\n\nAnswer:\nAnswer two\.\n<\/user-answer>$/);
      assert.deepEqual(parent.sentMessageDetails.slice(1), [
        { label: "user-answer", question: { id: "q1", question: "First?" } },
        { label: "user-answer", question: { id: "q2", question: "Second?" } },
      ]);
      assert.deepEqual(parent.savedStates.at(-1)?.pendingSteers, []);
      assert.deepEqual(parent.savedStates.at(-1)?.pendingMessages, []);
    }, { stateRoot: worker.stateRoot });
  });
});

test("an idle orchestrator gets a waiting answer alone first, then the rest after the run", async () => {
  await withWorker(async (worker) => {
    await withOrchestrator(async (parent) => {
      await parent.askUser("Which way?");
      parent.setIdle(false); // Busy without a run, such as a manual compaction.
      await worker.callTool("ask_orchestrator", "Worker blocker.");
      await writeAnswer(parent, "q1", "The left way.");
      await parent.runInboxPoll();
      assert.deepEqual(parent.sentMessages, []);

      parent.setIdle(true);
      await parent.runInboxPoll();
      assert.equal(parent.sentMessages.length, 1);
      assert.match(parent.sentMessages[0]!, /^<user-answer>[\s\S]*The left way\./);
      assert.doesNotMatch(parent.sentMessages[0]!, /Worker blocker/);

      // The answer's turn steers the worker message in.
      await parent.startAgent();
      assert.equal(parent.sentMessages.length, 2);
      assert.match(parent.sentMessages[1]!, /^<worker-message>[\s\S]*Worker blocker\./);
    }, { stateRoot: worker.stateRoot });
  });
});

test("an answer is delivered once even across a restart before its delivery reached the transcript", async () => {
  const stateRoot = tempDir("answer-restart-");
  let answerFile = "";
  await withOrchestrator(async (parent) => {
    await parent.askUser("Which way?");
    parent.setMessageDelivery(false);
    answerFile = await writeAnswer(parent, "q1", "The left way.");
    await parent.runInboxPoll();
    assert.equal(parent.sentMessages.length, 1);
    assert.equal((await readStoredQuestion(parent, "q1")).state, "answered");
    // Never acknowledged: the answer stays pending for the next session.
    assert.ok((await stat(answerFile)).isFile());
    await assert.rejects(stat(join(questionsDirectory(parent), "delivered")), { code: "ENOENT" });
  }, { stateRoot });
  // A new session of the orchestration, without the first one's state.
  await rm(join(stateRoot, "session-123", "holders", "owner.json"));
  const before = Date.now();
  await withOrchestrator(async (parent) => {
    assert.equal(parent.sentMessages.length, 1);
    assert.match(parent.sentMessages[0]!, /^<user-answer>[\s\S]*Question: Which way\?[\s\S]*The left way\./);
    await parent.runInboxPoll();
    assert.equal(parent.sentMessages.length, 1);
    assert.deepEqual(await readdir(join(questionsDirectory(parent), "answers")), ["q1.json"]);
    await assertAnswerKept(answerFile, "The left way.", before);
  }, { stateRoot });
  // Another, also without state: the kept answer was delivered, so it isn't again.
  await rm(join(stateRoot, "session-123", "holders", "owner.json"));
  await rm(join(stateRoot, ".sessions"), { recursive: true, force: true });
  const delivered = await readDelivered(answerFile);
  await withOrchestrator(async (parent) => {
    await parent.startAgent();
    await parent.runInboxPoll();
    assert.deepEqual(parent.sentMessages, []);
    assert.deepEqual(parent.savedStates.at(-1)?.pendingMessages ?? [], []);
    assert.equal((await readStoredQuestion(parent, "q1")).state, "answered");
    assert.deepEqual(await readDelivered(answerFile), delivered);
  }, { stateRoot });
});

test("an answer that raced a withdrawal still reaches the orchestrator", async () => {
  await withOrchestrator(async (parent) => {
    await parent.askUser("Which way?");
    await parent.withdrawQuestion("q1", "The worker found the way.");
    const withdrawn = await readStoredQuestion(parent, "q1");
    const answerFile = await writeAnswer(parent, "q1", "Right, as I wrote before the withdrawal.");
    const before = Date.now();
    await parent.runInboxPoll();
    assert.equal(parent.sentMessages.length, 1);
    assert.match(parent.sentMessages[0]!, /Right, as I wrote before the withdrawal\./);
    // Answered, and the withdrawal it raced stays on record.
    assert.deepEqual(await readStoredQuestion(parent, "q1"), { ...withdrawn, state: "answered" });
    assert.equal(withdrawn.reason, "The worker found the way.");
    assert.ok(Number.isSafeInteger(withdrawn.withdrawn_ms));
    await assertAnswerKept(answerFile, "Right, as I wrote before the withdrawal.", before);
  });
});

test("a question answered before answer files were kept stays answered, with nothing to deliver or record", async () => {
  const stateRoot = tempDir("legacy-answer-");
  const legacy = { id: "q1", context: "Earlier", question: "Earlier?", asked_ms: 1, state: "answered" };
  await mkdir(join(stateRoot, "session-123", "questions"), { recursive: true });
  await writeFile(join(stateRoot, "session-123", "questions", "q1.json"), JSON.stringify(legacy));
  await withOrchestrator(async (parent) => {
    await parent.startAgent();
    await parent.runInboxPoll();
    assert.deepEqual(parent.sentMessages, []);
    assert.deepEqual(await readStoredQuestion(parent, "q1"), legacy);
    assert.deepEqual(await readdir(questionsDirectory(parent)), ["q1.json"]);
    await assert.rejects(parent.withdrawQuestion("q1"), /q1 was already answered/);
  }, { stateRoot });
});

test("an answer without a question, or that does not match its file, is set aside and reported", async () => {
  await withOrchestrator(async (parent) => {
    await parent.askUser("Which way?");
    const stray = await writeAnswer(parent, "q5", "No such question.");
    const mismatched = join(questionsDirectory(parent), "answers", "q1.json");
    await writeFile(mismatched, JSON.stringify({ id: "q2", answer: "Wrong file", answered_ms: 1 }));
    await parent.runInboxPoll();
    assert.deepEqual(parent.sentMessages, []);
    assert.ok((await stat(`${stray}.invalid`)).isFile());
    assert.ok((await stat(`${mismatched}.invalid`)).isFile());
    assert.match(parent.savedStates.at(-1)?.lastError ?? "", /Could not read user answers: q1: answer identity or schema does not match; q5: no question q5 was asked/);
    assert.equal((await readStoredQuestion(parent, "q1")).state, "open");
  });
});

test("a worker never reads its orchestrator's answers", async () => {
  await withWorker(async (worker) => {
    await writeAnswer(worker, "q1", "For the orchestrator only.");
    await worker.runInboxPoll();
    assert.deepEqual(worker.sentMessages, []);
  });
});

test("a user answer renders as one collapsible line naming its question", () => {
  initTheme("dark");
  const renderer = createHarness().messageRenderers.get("pr-watch-harness")!;
  const content = "<user-answer>\nThe user answered a question you asked.\n\nAnswer:\nYes.\n</user-answer>";
  const component = new CustomMessageComponent({ role: "custom", customType: "pr-watch-harness", content, display: true,
    details: { label: "user-answer", question: { id: "q1", question: "Ship the fix behind a flag?" } }, timestamp: 0 }, renderer);
  const plain = () => component.render(80).map(stripTerminalSequences).map((line) => line.trimEnd());
  assert.deepEqual(plain(), ["", " \u25b8 answer to q1 \u00b7 Ship the fix behind a flag?"]);
  component.setExpanded(true);
  assert.match(plain().join("\n"), /\u25be answer to q1 \u00b7 Ship the fix behind a flag\?[\s\S]*Yes\./);
});

test("the line above the orchestrator's editor counts open questions and shows the newest", async () => {
  await withOrchestrator(async (parent) => {
    assert.equal(parent.questionsLine(), undefined);
    await parent.askUser("Ship the fix behind a flag?");
    assert.equal(parent.questionsLine(), " ? 1 question \u00b7 Ship the fix behind a flag?");
    await parent.askUser("Retire the old endpoint?");
    assert.equal(parent.questionsLine(), " ? 2 questions \u00b7 Retire the old endpoint?");
    await parent.withdrawQuestion("q2");
    assert.equal(parent.questionsLine(), " ? 1 question \u00b7 Ship the fix behind a flag?");
    await writeAnswer(parent, "q1", "Yes.");
    await parent.runInboxPoll();
    assert.equal(parent.questionsLine(), undefined);
    // Polls without a change leave the widget alone.
    const calls = parent.widgetCalls();
    await parent.runInboxPoll();
    assert.equal(parent.widgetCalls(), calls);
  });
});

test("the questions line keeps its count in a narrow pane, cutting the question", () => {
  const open = [{ question: "First?" }, { question: "Should the migration run before the deploy or after it finishes?" }];
  const line = questionsLine(open, 70);
  assert.equal(visibleWidth(line), 70);
  assert.match(line, /^ \? 2 questions \u00b7 Should the.*\u2026$/);
  for (const width of [10, 30, 45]) assert.ok(visibleWidth(questionsLine(open, width)) <= width, `width ${width}`);
});

test("a restarted orchestrator shows its open questions from the store", async () => {
  const stateRoot = tempDir("questions-reload-");
  await withOrchestrator(async (parent) => {
    await parent.askUser("Ship the fix behind a flag?");
    await parent.askUser("Retire the old endpoint?");
    await parent.withdrawQuestion("q2");
  }, { stateRoot });
  await withOrchestrator(async (parent) => {
    assert.equal(parent.questionsLine(), " ? 1 question \u00b7 Ship the fix behind a flag?");
  }, { stateRoot });
});

test("stop_orchestrating withdraws the open questions and hides the line", async () => {
  await withOrchestrator(async (parent) => {
    await parent.askUser("Ship the fix behind a flag?");
    await parent.askUser("Retire the old endpoint?");
    await parent.withdrawQuestion("q2", "Settled.");
    await parent.callTool("stop_orchestrating");
    assert.equal(parent.questionsLine(), undefined);
    const stored = await readStoredQuestion(parent, "q1");
    assert.equal(stored.state, "withdrawn");
    assert.equal(stored.reason, "The orchestrator stopped orchestrating.");
    assert.equal((await readStoredQuestion(parent, "q2")).reason, "Settled.");
  });
});

test("a new orchestration in the same session gets its q1 answer, though the last one's q1 was delivered", async () => {
  const harness = createHarness();
  const names = ["HOME", "PI_ORCHESTRATION_SESSION_ID", "PI_PARENT_ORCHESTRATION_SESSION_ID"];
  const saved = names.map((name) => process.env[name]);
  const home = tempDir("pr-watch-home-");
  await mkdir(join(home, ".agents/skills/orchestrator"), { recursive: true });
  await writeFile(join(home, ".agents/skills/orchestrator/SKILL.md"), "# Orchestrator\n");
  process.env.HOME = home;
  delete process.env.PI_ORCHESTRATION_SESSION_ID;
  delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
  const answer = async (orchestrationId: string, text: string) => {
    const directory = join(harness.stateRoot, encodeURIComponent(orchestrationId), "questions", "answers");
    await mkdir(directory, { recursive: true });
    const path = join(directory, "q1.json");
    await writeFile(path, JSON.stringify({ id: "q1", answer: text, answered_ms: Date.now() }));
    return path;
  };
  try {
    await harness.startSession();
    for (const [round, text] of ["First orchestration's answer.", "Second orchestration's answer."].entries()) {
      await harness.callTool("orchestrate");
      const orchestrationId = harness.savedStates.at(-1)?.orchestrationSessionId;
      assert.deepEqual((await harness.askUser(`Question ${round + 1}?`)).details, { id: "q1" });
      const answerFile = await answer(orchestrationId, text);
      const before = Date.now();
      await harness.runInboxPoll();
      assert.equal(harness.sentMessages.length, round + 1);
      assert.match(harness.sentMessages[round]!, new RegExp(`^<user-answer>[\\s\\S]*Question: Question ${round + 1}\\?[\\s\\S]*${text.replace(/[.']/g, "\\$&")}`));
      const stored = JSON.parse(await readFile(join(harness.stateRoot, encodeURIComponent(orchestrationId), "questions", "q1.json"), "utf8"));
      assert.equal(stored.state, "answered");
      await assertAnswerKept(answerFile, text, before);
      await harness.callTool("stop_orchestrating");
    }
  } finally {
    await harness.shutdown();
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
});

// An ordinary session asks too, in its own store: session-<sessionId>.
const SOLO_STORE = "session-solo-session";

async function withOrdinary(
  action: (harness: ReturnType<typeof createHarness>) => Promise<void>,
  options: Parameters<typeof createHarness>[0] = {},
): Promise<void> {
  const harness = createHarness({ sessionId: "solo-session", ...options });
  try {
    await harness.startSession();
    await action(harness);
  } finally {
    await harness.shutdown();
  }
}

function storedQuestionPath(harness: ReturnType<typeof createHarness>, store: string, id: string): string {
  return join(harness.stateRoot, encodeURIComponent(store), "questions", `${id}.json`);
}

async function readQuestionIn(harness: ReturnType<typeof createHarness>, store: string, id: string): Promise<any> {
  return JSON.parse(await readFile(storedQuestionPath(harness, store, id), "utf8"));
}

async function answerIn(harness: ReturnType<typeof createHarness>, store: string, id: string, answer: string): Promise<string> {
  const directory = join(harness.stateRoot, encodeURIComponent(store), "questions", "answers");
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${id}.json`);
  await writeFile(`${path}.tmp`, JSON.stringify({ id, answer, answered_ms: Date.now() }));
  await rename(`${path}.tmp`, path);
  return path;
}

// The orchestrate tool returns the orchestrator skill, read from HOME.
async function withOrchestratorSkill(action: () => Promise<void>): Promise<void> {
  const names = ["HOME", "PI_ORCHESTRATION_SESSION_ID", "PI_PARENT_ORCHESTRATION_SESSION_ID"];
  const saved = names.map((name) => process.env[name]);
  const home = tempDir("pr-watch-home-");
  await mkdir(join(home, ".agents/skills/orchestrator"), { recursive: true });
  await writeFile(join(home, ".agents/skills/orchestrator/SKILL.md"), "# Orchestrator\n");
  process.env.HOME = home;
  delete process.env.PI_ORCHESTRATION_SESSION_ID;
  delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
  try {
    await action();
  } finally {
    names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name];
      else process.env[name] = saved[index];
    });
  }
}

test("an ordinary session asks in its own store and gets each answer as an orchestrator does", async () => {
  await withOrdinary(async (solo) => {
    const first = await solo.askUser("Keep the old flag?", "## Found\nTwo flags guard the same path.");
    assert.deepEqual(first.content, [{ type: "text", text: "Asked q1." }]);
    assert.deepEqual(first.details, { id: "q1" });
    const stored = await readQuestionIn(solo, SOLO_STORE, "q1");
    assert.deepEqual(stored, {
      id: "q1", context: "## Found\nTwo flags guard the same path.", question: "Keep the old flag?", asked_ms: stored.asked_ms, state: "open",
    });
    // This Pi process holds the session's store, as one holds a role.
    const claim = JSON.parse(await readFile(join(solo.stateRoot, SOLO_STORE, "holders", "session.json"), "utf8"));
    assert.deepEqual([claim.pid, claim.sessionId], [process.pid, "solo-session"]);
    assert.equal(solo.questionsLine(), " ? 1 question \u00b7 Keep the old flag?");
    assert.deepEqual(solo.sentMessages, []);

    assert.deepEqual((await solo.askUser("Rename the column?")).details, { id: "q2" });
    await solo.withdrawQuestion("q2", "The migration settled it.");
    assert.deepEqual(
      [(await readQuestionIn(solo, SOLO_STORE, "q2")).state, (await readQuestionIn(solo, SOLO_STORE, "q2")).reason],
      ["withdrawn", "The migration settled it."],
    );
    await assert.rejects(solo.withdrawQuestion("q2"), { message: "q2 is not an open question" });

    // An idle session starts a turn with the answer.
    const answerFile = await answerIn(solo, SOLO_STORE, "q1", "Keep it until the next release.");
    const before = Date.now();
    await solo.runInboxPoll();
    assert.equal(solo.sentMessages.length, 1);
    assert.equal(withoutMarker(solo.sentMessages[0]!), userAnswerMessage({
      context: "## Found\nTwo flags guard the same path.", question: "Keep the old flag?", answer: "Keep it until the next release.",
    }));
    assert.deepEqual(solo.sentMessageOptions[0], { triggerTurn: true });
    assert.deepEqual(solo.sentMessageDetails[0], { label: "user-answer", question: { id: "q1", question: "Keep the old flag?" } });
    assert.equal((await readQuestionIn(solo, SOLO_STORE, "q1")).state, "answered");
    await assertAnswerKept(answerFile, "Keep it until the next release.", before);
    assert.equal(solo.questionsLine(), undefined);
    await assert.rejects(solo.withdrawQuestion("q1"), { message: "q1 was already answered; its answer is in a <user-answer> message" });

    // A running session is steered with it.
    assert.deepEqual((await solo.askUser("Drop the legacy endpoint?")).details, { id: "q3" });
    await solo.startAgent();
    await answerIn(solo, SOLO_STORE, "q3", "Yes.");
    await solo.runInboxPoll();
    assert.equal(solo.sentMessages.length, 2);
    assert.match(solo.sentMessages[1]!, /^<user-answer>[\s\S]*Question: Drop the legacy endpoint\?\n\nAnswer:\nYes\.\n<\/user-answer>/);
    assert.deepEqual(solo.sentMessageOptions[1], { triggerTurn: true, deliverAs: "steer" });
  });
});

test("the Chief of Staff still asks the user and gets each answer, which stays on record, with no PR updates", async () => {
  await withOrdinary(async (solo) => {
    await solo.activate(104);
    await solo.startAgent();
    solo.issueComments.set(104, [{ id: 91, user: { login: "reviewer", type: "User" } }]);
    await solo.runPoll();
    assert.equal(solo.savedStates.at(-1)?.pendingPrUpdates.length, 1);

    setChiefRole("solo-session", "held");
    try {
      solo.setIdle(true);
      await solo.settleAgent();
      assert.deepEqual(solo.sentMessages, []);
      assert.deepEqual((await solo.askUser("Ship the draft map?")).details, { id: "q1" });
      const answerFile = await answerIn(solo, SOLO_STORE, "q1", "Yes, after one more read.");
      const before = Date.now();
      await solo.runInboxPoll();
      assert.equal(solo.sentMessages.length, 1);
      assert.match(solo.sentMessages[0]!, /^<user-answer>[\s\S]*Answer:\nYes, after one more read\.\n<\/user-answer>/);
      assert.doesNotMatch(solo.sentMessages[0]!, /issue-comment|#104/);
      assert.equal((await readQuestionIn(solo, SOLO_STORE, "q1")).state, "answered");
      await assertAnswerKept(answerFile, "Yes, after one more read.", before);

      assert.deepEqual((await solo.askUser("Route it to the existing owner?")).details, { id: "q2" });
      await solo.withdrawQuestion("q2", "The owner picked it up.");
      const withdrawn = await readQuestionIn(solo, SOLO_STORE, "q2");
      assert.deepEqual([withdrawn.state, withdrawn.reason], ["withdrawn", "The owner picked it up."]);
      assert.ok(withdrawn.withdrawn_ms);
    } finally {
      setChiefRole("solo-session", undefined);
    }
  });
});

test("an ordinary session's label lists its questions with their store, which pi-questions lists and answers", { timeout: 20_000 }, async () => {
  await withFakeHc(async (lines) => {
    const solo = createHarness({ sessionId: "solo-session" });
    (solo.ctx as any).mode = "tui";
    try {
      await solo.startSession();
      await solo.askUser("Keep the old flag?");
      const asked = await readQuestionIn(solo, SOLO_STORE, "q1");
      const label = `label t7 ${TERMINAL_LABEL}={"questions":[{"id":"q1","question":"Keep the old flag?","asked_ms":${asked.asked_ms},"store":"${SOLO_STORE}"}]}`;
      assert.deepEqual(await lines(2), [`label t7 ${TERMINAL_LABEL}=`, label]);

      const listed = spawnSync(piQuestions, ["list"], { encoding: "utf8" });
      assert.equal(listed.status, 0, listed.stderr);
      assert.deepEqual(JSON.parse(listed.stdout), [
        { orchestration: SOLO_STORE, id: "q1", question: "Keep the old flag?", context: "Context for: Keep the old flag?", asked_ms: asked.asked_ms },
      ]);
      const got = spawnSync(piQuestions, ["get", SOLO_STORE, "q1"], { encoding: "utf8" });
      assert.equal(JSON.parse(got.stdout).state, "open");
      const answered = spawnSync(piQuestions, ["answer", SOLO_STORE, "q1"], { input: "Keep it.\n", encoding: "utf8" });
      assert.deepEqual([answered.status, answered.stderr], [0, ""]);
      await solo.runInboxPoll();
      assert.match(solo.sentMessages[0]!, /Answer:\nKeep it\.\n<\/user-answer>/);
      assert.deepEqual((await lines(3)).slice(2), [`label t7 ${TERMINAL_LABEL}=`]);
    } finally {
      await solo.shutdown();
    }
  });
});

test("a restarted ordinary session shows its open questions and still gets their answers", async () => {
  const stateRoot = tempDir("solo-restart-");
  await withOrdinary(async (solo) => {
    await solo.askUser("Keep the old flag?");
  }, { stateRoot });
  // The holder removed its claim on exit.
  await assert.rejects(stat(join(stateRoot, SOLO_STORE, "holders", "session.json")), { code: "ENOENT" });
  await withOrdinary(async (solo) => {
    assert.equal(solo.questionsLine(), " ? 1 question \u00b7 Keep the old flag?");
    await answerIn(solo, SOLO_STORE, "q1", "Keep it.");
    await solo.runInboxPoll();
    assert.match(solo.sentMessages[0]!, /^<user-answer>[\s\S]*Question: Keep the old flag\?[\s\S]*Keep it\./);
    assert.deepEqual((await solo.askUser("Next?")).details, { id: "q2" });
  }, { stateRoot });
});

test("a resumed copy of an ordinary session has no question tools and reads no answers until the original exits", async () => {
  const stateRoot = tempDir("solo-copy-");
  const solo = createHarness({ stateRoot, sessionId: "solo-session" });
  const copy = createHarness({ stateRoot, sessionId: "solo-session" });
  try {
    await solo.startSession();
    await solo.askUser("Keep the old flag?");
    await solo.askUser("Rename the column?");
    await copy.startSession("resume");
    assert.deepEqual(questionToolsOf(copy), []);
    assert.equal(copy.questionsLine(), undefined);
    await assert.rejects(copy.askUser("From the copy?"), new RegExp(`Another live Pi process \\(${process.pid}\\) holds this session's questions; ask_user works only there`));
    await assert.rejects(copy.withdrawQuestion("q1"), /withdraw_question works only there/);

    await answerIn(solo, SOLO_STORE, "q1", "Keep it.");
    await copy.runInboxPoll();
    assert.deepEqual(copy.sentMessages, []);
    await solo.runInboxPoll();
    assert.equal(solo.sentMessages.length, 1);

    await solo.shutdown();
    await copy.runInboxPoll();
    assert.deepEqual(questionToolsOf(copy), ["ask_user", "withdraw_question"]);
    assert.equal(copy.questionsLine(), " ? 1 question \u00b7 Rename the column?");
    await answerIn(copy, SOLO_STORE, "q2", "Rename it.");
    await copy.runInboxPoll();
    assert.equal(copy.sentMessages.length, 1);
    assert.match(copy.sentMessages[0]!, /Question: Rename the column\?[\s\S]*Rename it\./);
  } finally {
    await solo.shutdown();
    await copy.shutdown();
  }
});

test("a standby copy of an orchestrator has no question tools", async () => {
  await withOrchestrator(async (parent) => {
    const copy = createHarness({ stateRoot: parent.stateRoot, sessionId: "parent-session" });
    copy.setBranchEntries([{ type: "custom", customType: "pr-watch-state", data: parent.savedStates.at(-1) }]);
    try {
      await copy.startSession("resume");
      assert.match(copy.otherStatus ?? "", /standby/);
      assert.deepEqual(questionToolsOf(copy), []);
      await assert.rejects(copy.askUser("From the copy?"), /Another live Pi process holds this orchestration; ask_user works only there/);
    } finally {
      await copy.shutdown();
    }
  });
});

test("questions asked before orchestrating survive promotion and stop_orchestrating; the orchestration's are withdrawn", async () => {
  await withOrchestratorSkill(async () => {
    await withOrdinary(async (solo) => {
      await solo.askUser("Before one?");
      await solo.askUser("Before two?");
      await solo.askUser("Before three?");
      await solo.callTool("orchestrate");
      const orchestrationId = solo.savedStates.at(-1)?.orchestrationSessionId;
      assert.ok(orchestrationId);
      assert.equal(solo.questionsLine(), " ? 3 questions \u00b7 Before three?");

      // The orchestration's ids continue after the session's own.
      assert.deepEqual((await solo.askUser("During?")).details, { id: "q4" });
      assert.equal((await readQuestionIn(solo, orchestrationId, "q4")).state, "open");
      await assert.rejects(stat(storedQuestionPath(solo, SOLO_STORE, "q4")), { code: "ENOENT" });

      // Answers to the earlier questions still arrive, and they can still be withdrawn.
      await answerIn(solo, SOLO_STORE, "q1", "One.");
      await solo.runInboxPoll();
      assert.equal(solo.sentMessages.length, 1);
      assert.match(solo.sentMessages[0]!, /^<user-answer>[\s\S]*Question: Before one\?[\s\S]*Answer:\nOne\./);
      await solo.withdrawQuestion("q3", "No longer needed.");
      assert.equal((await readQuestionIn(solo, SOLO_STORE, "q3")).state, "withdrawn");
      assert.equal(solo.questionsLine(), " ? 2 questions \u00b7 During?");

      await solo.callTool("stop_orchestrating");
      const during = await readQuestionIn(solo, orchestrationId, "q4");
      assert.deepEqual([during.state, during.reason], ["withdrawn", "The orchestrator stopped orchestrating."]);
      assert.equal((await readQuestionIn(solo, SOLO_STORE, "q2")).state, "open");
      assert.equal(solo.questionsLine(), " ? 1 question \u00b7 Before two?");

      await answerIn(solo, SOLO_STORE, "q2", "Two.");
      await solo.runInboxPoll();
      assert.equal(solo.sentMessages.length, 2);
      assert.match(solo.sentMessages[1]!, /^<user-answer>[\s\S]*Question: Before two\?[\s\S]*Answer:\nTwo\./);
      assert.equal(solo.questionsLine(), undefined);
    });
  });
});

test("an answer waiting when orchestration stops is still delivered if it answers a question asked before", async () => {
  await withOrchestratorSkill(async () => {
    await withOrdinary(async (solo) => {
      await solo.askUser("Before?");
      await solo.callTool("orchestrate");
      await solo.askUser("During?");
      solo.setIdle(false);
      await answerIn(solo, SOLO_STORE, "q1", "Before's answer.");
      const orchestrationId = solo.savedStates.at(-1)?.orchestrationSessionId;
      await answerIn(solo, orchestrationId, "q2", "During's answer.");
      await solo.runInboxPoll();
      assert.deepEqual(solo.sentMessages, []);
      await solo.callTool("stop_orchestrating");
      solo.setIdle(true);
      await solo.runInboxPoll();
      assert.equal(solo.sentMessages.length, 1);
      assert.match(solo.sentMessages[0]!, /Question: Before\?[\s\S]*Before's answer\./);
    });
  });
});

test("after Pi's own compaction a hidden message lists the open questions; the orchestrator checkpoint has them already", async () => {
  const compact = (harness: ReturnType<typeof createHarness>, details?: unknown) =>
    harness.handlers.get("session_compact")?.({ compactionEntry: { details }, fromExtension: false, reason: "threshold", willRetry: false }, harness.ctx);
  const list = (lines: string) => `## Open questions\nAsked with ask_user and still waiting on the user. Withdraw one with withdraw_question once it no longer needs them.\n${lines}`;
  await withOrdinary(async (solo) => {
    await compact(solo);
    assert.deepEqual(solo.sentMessages, []);
    await solo.askUser("Keep the old flag?");
    await solo.askUser("Rename the column?");
    await solo.withdrawQuestion("q2");
    await compact(solo);
    assert.deepEqual(solo.sentMessages, [list("- q1: Keep the old flag?")]);
    assert.deepEqual(solo.sentMessageKinds, [{ customType: "pr-watch-open-questions", display: false }]);
    // It never steers the run an automatic compaction happens in, so it starts no turn.
    assert.deepEqual(solo.sentMessageOptions, [{ triggerTurn: false }]);
  });
  await withOrchestrator(async (parent) => {
    await parent.askUser("Ship it?");
    await compact(parent, { orchestrator: true });
    assert.deepEqual(parent.sentMessages, []);
    // The checkpoint failed and Pi summarized instead.
    await compact(parent);
    assert.deepEqual(parent.sentMessages, [list("- q1: Ship it?")]);
  });
});

// ---------------------------------------------------------------------------
// Hands-on (map 002, D5): the user directs a worker in place of its
// orchestrator, and hands it back with one handoff. Synthetic work only.

const handsOnScript = join(import.meta.dirname, "../../../../.agents/skills/orchestrator/scripts/hands-on");

function runHandsOn(args: string[], orchestrationId = "session-123") {
  return spawnSync(handsOnScript, args, {
    encoding: "utf8",
    env: { ...process.env, PI_ORCHESTRATION_SESSION_ID: orchestrationId },
  });
}

function assistantEntry(id: string, text: string) {
  return { type: "message", id, message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } };
}

async function direct(harness: ReturnType<typeof createHarness>, params: Record<string, unknown>): Promise<string> {
  const tool = harness.tools.get("worker_direction");
  assert.ok(tool, "worker_direction must be registered");
  const result = await harness.withFakeTimer(() => tool.execute("direct", params as any, undefined, undefined, harness.ctx));
  return result.content[0].text as string;
}

async function promptSections(harness: ReturnType<typeof createHarness>): Promise<Record<string, string>> {
  const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
  await harness.handlers.get("before_agent_start")?.(event, harness.ctx);
  return event.systemPromptOptions.sections;
}

async function orchestratorInbox(harness: ReturnType<typeof createHarness>): Promise<any[]> {
  const directory = parentInbox(harness);
  const names = existsSync(directory) ? (await readdir(directory)).filter((name) => name.endsWith(".json")).sort() : [];
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(directory, name), "utf8"))));
}

function workerDirectionFile(harness: ReturnType<typeof createHarness>, workerSessionId = "worker-session"): any {
  return JSON.parse(readFileSync(join(harness.stateRoot, "session-123", "direction", `${workerSessionId}.json`), "utf8"));
}

test("a worker the user takes over holds its orchestrator's messages and runs, then hands back with one handoff", async () => {
  await withWorker(async (worker) => {
    assert.ok(worker.activeTools().includes("worker_direction"), "a worker is offered worker_direction");
    await assert.rejects(direct(worker, { user_directs: false, handoff: "Nothing happened." }), /not directing this worker/);

    assert.match(await direct(worker, { user_directs: true }), /The user directs this worker now/);
    assert.match(await direct(worker, { user_directs: true }), /already directs this worker/);
    const direction = workerDirectionFile(worker);
    assert.equal(direction.director, "user");
    assert.equal(direction.by, "worker");
    assert.equal(direction.branch, "ticket-one");
    assert.match((await promptSections(worker)).hands_on ?? "", /The user directs this worker now: they took it over .*in this conversation/);

    // The orchestrator can't direct it meanwhile, and one message that raced the change waits.
    const refused = runMessageWorker(["ticket-one", "Address review 77 on the retry loop."]);
    assert.equal(refused.status, 3);
    assert.match(refused.stderr, /The user is hands-on with worker ticket-one, directing it since .*nothing was sent/);
    const inbox = worker.workerInbox("session-123", "worker-session");
    await mkdir(inbox, { recursive: true });
    await writeFile(join(inbox, "0001-raced.json"), JSON.stringify({ version: 1, id: "0001-raced", text: "Rebase onto main." }));
    await worker.runInboxPoll();
    assert.deepEqual(worker.sentMessages, []);
    assert.deepEqual(await readdir(inbox), ["0001-raced.json"]);

    // Its runs are the user's conversation: none reaches the orchestrator.
    worker.setBranchEntries([assistantEntry("assistant-hands-on", "Tried the streaming parser with you.")]);
    await worker.settleAgent();
    assert.equal((await worker.readWorkerSnapshot("session-123", "worker-session")).latestSettlement, undefined);

    // Handing back takes a handoff, which is the one message the orchestrator gets.
    await assert.rejects(direct(worker, { user_directs: false, handoff: "  " }), /needs the handoff/);
    assert.match(await direct(worker, {
      user_directs: false,
      handoff: "Switched to the streaming parser. The user decided: \"keep the old flag\". Next: tests.",
    }), /Handed back to your orchestrator with handoff/);
    const sent = await orchestratorInbox(worker);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /^The user handed this worker back to you; they had directed it since \d{4}-\d\d-\d\dT[\d:]+Z\.\n\nHandoff:\nSwitched to the streaming parser\./);
    assert.equal(sent[0].worker.branch, "ticket-one");
    assert.equal(workerDirectionFile(worker).director, "orchestrator");
    assert.equal(workerDirectionFile(worker).handsOnSince, direction.since);
    assert.equal((await promptSections(worker)).hands_on, undefined);

    // The held message arrives now, and the run that handed back is not reported again.
    assert.equal(worker.sentMessages.length, 1);
    assert.match(worker.sentMessages[0] ?? "", /Message from the orchestrator:\n\nRebase onto main\./);
    worker.setBranchEntries([assistantEntry("assistant-handback", "Handed back to the orchestrator.")]);
    await worker.settleAgent();
    assert.equal((await worker.readWorkerSnapshot("session-123", "worker-session")).latestSettlement, undefined);
    worker.setBranchEntries([assistantEntry("assistant-after", "Rebased onto main.")]);
    await worker.settleAgent();
    assert.equal((await worker.readWorkerSnapshot("session-123", "worker-session")).latestSettlement.assistantEntryId, "assistant-after");
    assert.equal((await orchestratorInbox(worker)).length, 1, "one handoff, no other report");
  });
});

test("a worker stays held across a restart until the user hands it back, without a timer", async () => {
  await withWorker(async (worker) => {
    await direct(worker, { user_directs: true });
    const inbox = worker.workerInbox("session-123", "worker-session");
    await mkdir(inbox, { recursive: true });
    await writeFile(join(inbox, "0002-later.json"), JSON.stringify({ version: 1, id: "0002-later", text: "Open the PR." }));
    await worker.shutdown();
    await worker.startSession("resume");
    await worker.runInboxPoll();
    await worker.runInboxPoll();
    assert.deepEqual(worker.sentMessages, []);
    assert.match((await promptSections(worker)).hands_on ?? "", /The user directs this worker now/);
    assert.equal(runHandsOn(["--check", "ticket-one"]).status, 3);
  });
});

test("the user takes a worker over and hands it back in the orchestrator's conversation; a forgetful worker's reply is its handoff", async () => {
  await withWorker(async (worker) => {
    assert.equal(runHandsOn(["--check", "ticket-one"]).status, 0);
    const started = runHandsOn(["ticket-one"]);
    assert.equal(started.status, 0, started.stderr);
    assert.match(started.stdout, /The user directs worker ticket-one now/);
    assert.equal(workerDirectionFile(worker).by, "orchestrator");
    const check = runHandsOn(["--check", "ticket-one"]);
    assert.equal(check.status, 3);
    assert.match(check.stderr, /hands-on with worker ticket-one/);

    // The worker's conversation hears of it once.
    await worker.runInboxPoll();
    await worker.runInboxPoll();
    assert.equal(worker.sentMessages.length, 1);
    assert.match(worker.sentMessages[0] ?? "", /^<orchestrator-message>[\s\S]*The user took this worker over from your orchestrator at .*, in the orchestrator's conversation/);
    assert.equal(worker.savedStates.at(-1)?.orchestratorMessageUnanswered, undefined, "a direction notice is not a message to answer");
    worker.setBranchEntries([assistantEntry("assistant-ack", "Ready for you.")]);
    await worker.settleAgent();
    assert.equal((await worker.readWorkerSnapshot("session-123", "worker-session")).latestSettlement, undefined);

    const ended = runHandsOn(["--end", "ticket-one"]);
    assert.equal(ended.status, 0, ended.stderr);
    assert.match(ended.stdout, /It sends one handoff/);
    assert.equal(runHandsOn(["--end", "ticket-one"]).status, 1, "nothing left to hand back");
    // Its handoff is owed and its Pi runs: no restart, since it sends the handoff itself.
    const owed = runHandsOn(["--check", "ticket-one"]);
    assert.equal(owed.status, 3);
    assert.match(owed.stderr, /handoff has not arrived yet\. Its Pi is running and sends it on its next run\./);

    // Messages may be queued again, and wait for the handoff.
    const queued = runMessageWorker(["ticket-one", "Address review 81."]);
    assert.equal(queued.status, 0, queued.stderr);
    await worker.runInboxPoll();
    assert.equal(worker.sentMessages.length, 2);
    assert.match(worker.sentMessages[1] ?? "", /handed this worker back to your orchestrator at .*Send your handoff now/);
    assert.doesNotMatch(worker.sentMessages[1] ?? "", /Address review 81/);

    // The model ends the run without the tool: its reply goes as the handoff.
    worker.setBranchEntries([assistantEntry("assistant-summary", "Parser switched; the user kept the old flag; tests next.")]);
    await worker.settleAgent();
    const handoffs = await orchestratorInbox(worker);
    assert.equal(handoffs.length, 1);
    assert.match(handoffs[0].text, /handed this worker back to you[\s\S]*Handoff:\nParser switched; the user kept the old flag; tests next\./);
    assert.equal(workerDirectionFile(worker).handoffOwed, undefined);
    assert.equal(runHandsOn(["--check", "ticket-one"]).status, 0);
    assert.equal((await worker.readWorkerSnapshot("session-123", "worker-session")).latestSettlement, undefined);
    await worker.runInboxPoll();
    assert.match(worker.sentMessages.at(-1) ?? "", /Message from the orchestrator:\n\nAddress review 81\./);
  });
});

test("an orchestrator leaves a worker the user directs alone: its PR updates wait, and merging or cleaning it up is refused", async () => {
  await withOrchestrator(async (parent) => {
    await parent.writeWorkerSnapshot("session-123", "worker-one", [104]);
    await parent.runPoll();
    const directory = join(parent.stateRoot, "session-123");
    const handsOn = {
      version: 1, orchestrationId: "session-123", workerSessionId: "worker-one", branch: "branch-worker-one",
      director: "user", since: Date.parse("2026-12-18T10:00:00Z"), by: "worker", handsOnSince: Date.parse("2026-12-18T10:00:00Z"),
    };
    await mkdir(join(directory, "direction"), { recursive: true });
    await writeFile(join(directory, "direction", "worker-one.json"), JSON.stringify(handsOn));
    await parent.runInboxPoll();
    const before = parent.sentMessages.length;

    parent.checks.set(104, [terminalCheck("104")]);
    await parent.runPoll();
    await parent.runInboxPoll();
    assert.equal(parent.sentMessages.length, before, "its CI result waits for the handoff");
    const section = (await promptSections(parent)).hands_on ?? "";
    assert.match(section, /The user is hands-on with these workers[\s\S]*- branch-worker-one, PR #104: since 2026-12-18T10:00:00Z, in its own conversation\./);
    assert.match(section, /hands-on --end <branch>/);
    assert.match(section, /Leave a worker the user directs to them: don't message or restart it\./);
    assert.match(section, /don't merge or clean it up/);
    assert.doesNotMatch(section, /spawn-worker/, "no restart advice while the user directs it");

    const toolCall = (command: string) => parent.handlers.get("tool_call")?.({ toolName: "bash", input: { command } }, parent.ctx) as Promise<any>;
    assert.match((await toolCall("gh pr merge 104 --squash --match-head-commit abc104"))?.reason ?? "", /hands-on with worker branch-worker-one .*merging its PR \(104\) waits/);
    assert.match((await toolCall("gh api -X PUT repos/eli0shin/repos/pulls/104/merge-async -f sha=abc104"))?.reason ?? "", /merging its PR \(#104\)/);
    assert.match((await toolCall("cd /work && repos clean --no-focus branch-worker-one"))?.reason ?? "", /cleaning it up waits/);
    assert.equal(await toolCall("gh pr merge 105 --squash"), undefined);
    assert.equal(await toolCall("gh pr view 104"), undefined);

    // Handed back in the orchestrator's conversation, its handoff not in yet: still held.
    await writeFile(join(directory, "direction", "worker-one.json"), JSON.stringify({ ...handsOn, director: "orchestrator", since: handsOn.since + 60_000, by: "orchestrator", handoffOwed: true }));
    await parent.runInboxPoll();
    await parent.runPoll();
    assert.equal(parent.sentMessages.length, before, "its CI result still waits for the handoff");
    const pending = (await promptSections(parent)).hands_on ?? "";
    assert.match(pending, /handed these workers back to you; each owes its handoff[\s\S]*- branch-worker-one, PR #104: handed back at 2026-12-18T10:01:00Z; its handoff has not arrived yet\./);
    assert.doesNotMatch(pending, /hands-on with these workers|hands-on --end/);
    assert.doesNotMatch(pending, /don't message or restart/, "an owed worker may be resumed");
    assert.match(pending, /don't merge or clean it up/);
    assert.match(pending, /If its Pi has stopped, run `~\/\.agents\/skills\/orchestrator\/scripts\/spawn-worker <branch>`, which resumes that worker's own session to send it\. While its Pi runs, spawn-worker refuses and the hand-back request does the work\./);
    assert.match((await toolCall("gh pr merge 104 --squash"))?.reason ?? "", /handed worker branch-worker-one back at 2026-12-18T10:01:00Z, but its handoff has not arrived yet, so merging its PR \(104\) waits until it does\./);
    assert.match((await toolCall("gh api -X PUT repos/eli0shin/repos/pulls/104/merge-async -f sha=abc104"))?.reason ?? "", /handoff has not arrived yet/);
    assert.match((await toolCall("repos clean --no-focus branch-worker-one"))?.reason ?? "", /handoff has not arrived yet, so cleaning it up waits/);

    // The handoff is in: the update that waited arrives.
    await writeFile(join(directory, "direction", "worker-one.json"), JSON.stringify({ ...handsOn, director: "orchestrator", since: handsOn.since + 60_000, by: "orchestrator" }));
    await parent.runInboxPoll();
    assert.equal(parent.sentMessages.length, before + 1);
    assert.match(parent.sentMessages.at(-1) ?? "", /CI finished for worker PR #104\./);
    assert.equal((await promptSections(parent)).hands_on, undefined);
    assert.equal(await toolCall("gh pr merge 104 --squash"), undefined);
  });
});

test("a worker the user directs labels its terminal with when and where it goes back, and clears it on hand-back", { timeout: 10_000 }, async () => {
  await withFakeHc(async (lines) => {
    const original = process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = "session-123";
    const worker = createHarness();
    (worker.ctx as any).mode = "tui";
    worker.setCurrentBranch("ticket-one");
    try {
      await worker.startSession();
      await direct(worker, { user_directs: true });
      const since = workerDirectionFile(worker).since;
      await direct(worker, { user_directs: false, handoff: "Done with it." });
      // Each label is written in order; wait for the third hands-on write.
      let handsOn: string[] = [];
      for (let count = 1; handsOn.length < 3; count += 1) {
        handsOn = (await lines(count)).filter((line) => line.includes("dotfiles.pi_hands_on"));
      }
      assert.deepEqual(handsOn, [
        // Clears whatever an earlier Pi in this terminal left.
        "label t7 dotfiles.pi_hands_on=",
        `label t7 dotfiles.pi_hands_on={"since_ms":${since},"from":"orchestrator","orchestration":"session-123"}`,
        "label t7 dotfiles.pi_hands_on=",
      ]);
    } finally {
      await worker.shutdown();
      if (original === undefined) delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
      else process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = original;
    }
  });
});

test("a stack merge from above a worker the user directs is refused, while the PRs beneath it and other stacks still merge", async () => {
  await withOrchestrator(async (parent) => {
    // A synthetic stack: main ← #104 (low) ← #105 (held) ← #106 (top), and a separate #107 on main.
    parent.prs.get(104)!.branch = "stack-low";
    Object.assign(parent.prs.get(105)!, { branch: "stack-held", base: "stack-low" });
    parent.prs.set(106, { number: 106, url: "https://github.com/eli0shin/repos/pull/106", branch: "stack-top", base: "stack-held", headSha: "abc106", state: "OPEN", authorLogin: "eli0shin", headRepo: "eli0shin/repos", mergeable: "MERGEABLE" });
    parent.prs.set(107, { number: 107, url: "https://github.com/eli0shin/repos/pull/107", branch: "other-work", headSha: "abc107", state: "OPEN", authorLogin: "eli0shin", headRepo: "eli0shin/repos", mergeable: "MERGEABLE" });
    const worker = (id: string, branch: string, number: number) =>
      parent.writeWorkerSnapshot("session-123", id, [number], { branch, assistantEntryId: `${id}-1`, response: "Ready.", hadWatchedPr: true });
    await worker("worker-low", "stack-low", 104);
    await worker("worker-held", "stack-held", 105);
    await worker("worker-top", "stack-top", 106);
    await worker("worker-other", "other-work", 107);
    await parent.runPoll();
    const directory = join(parent.stateRoot, "session-123", "direction");
    const since = Date.parse("2026-12-18T11:00:00Z");
    const held = { version: 1, orchestrationId: "session-123", workerSessionId: "worker-held", branch: "stack-held", director: "user", since, by: "worker", handsOnSince: since };
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "worker-held.json"), JSON.stringify(held));
    await parent.runInboxPoll();

    const toolCall = async (command: string) =>
      ((await parent.handlers.get("tool_call")?.({ toolName: "bash", input: { command } }, parent.ctx)) as any)?.reason as string | undefined;
    const mergeAsync = (number: number) => `gh api -X PUT repos/eli0shin/repos/pulls/${number}/merge-async -f sha=abc${number} -f merge_method=squash -f merge_action=direct_merge`;
    assert.match(await toolCall(mergeAsync(106)) ?? "", /hands-on with worker stack-held .*merging #106, which would take its PR #105 along from beneath it in the stack, waits .*The PRs beneath its PR can merge now\./);
    // gh stack merge names a stack, not a PR, so it can't rule the hold out.
    assert.match(await toolCall("gh stack merge 106") ?? "", /merging stack 106, which could take its PR along in a stack, waits .*merge the ready PRs beneath its PR one at a time by number\./);
    assert.match(await toolCall("gh stack merge --yes --squash") ?? "", /merging the current branch's stack, which could take its PR along/);
    assert.match(await toolCall("cd /work && gh stack merge") ?? "", /the current branch's stack/);
    // Redirects end the arguments, as for every other gh command.
    for (const command of ["gh stack merge --yes 2>&1", "gh stack merge --yes > merge.log", "gh stack merge --yes 2>&1 | tail -5", "gh stack merge 106 2>&1"]) {
      assert.match(await toolCall(command) ?? "", /which could take its PR along in a stack/, command);
    }
    assert.match(await toolCall(`${mergeAsync(106)} 2>&1 | tail -3`) ?? "", /would take its PR #105 along/);
    // gh api fills {owner}/{repo} from the current repo.
    const placeholder = (number: number, path = "{owner}/{repo}") => `gh api -X PUT repos/${path}/pulls/${number}/merge-async -f sha=abc${number} -f merge_method=squash`;
    assert.match(await toolCall(placeholder(105)) ?? "", /merging its PR \(#105\)/);
    assert.match(await toolCall(placeholder(106)) ?? "", /would take its PR #105 along/);
    assert.match(await toolCall(placeholder(106, ":owner/:repo")) ?? "", /would take its PR #105 along/);
    assert.equal(await toolCall(placeholder(104)), undefined);
    assert.equal(await toolCall(placeholder(107)), undefined);
    assert.match(await toolCall(mergeAsync(105)) ?? "", /merging its PR \(#105\)/);
    // Ready work below the hold and in another stack keeps moving.
    assert.equal(await toolCall(mergeAsync(104)), undefined);
    assert.equal(await toolCall("gh pr merge 104 --squash --match-head-commit abc104"), undefined);
    assert.equal(await toolCall("gh pr merge 104 --squash 2>&1 | tail -3"), undefined);
    assert.equal(await toolCall(`${mergeAsync(104)} 2>&1`), undefined);
    assert.equal(await toolCall(mergeAsync(107)), undefined);

    // A stack that can't be read while a hold exists is refused, not guessed at.
    parent.unavailablePrs.add(106);
    assert.match(await toolCall(mergeAsync(106)) ?? "", /whose stack could not be read to rule out its PR/);
    parent.unavailablePrs.delete(106);

    // Handed back from the orchestrator's conversation: held until its handoff is in.
    await writeFile(join(directory, "worker-held.json"), JSON.stringify({ ...held, director: "orchestrator", since: since + 60_000, by: "orchestrator", handoffOwed: true }));
    await parent.runInboxPoll();
    assert.match(await toolCall(mergeAsync(106)) ?? "", /handed worker stack-held back at .*handoff has not arrived yet, so merging #106, which would take its PR #105 along/);
    assert.match(await toolCall(placeholder(105)) ?? "", /handoff has not arrived yet, so merging its PR \(#105\)/);
    assert.match(await toolCall("gh stack merge --yes") ?? "", /handoff has not arrived yet/);
    assert.equal(await toolCall(mergeAsync(104)), undefined);
    assert.equal(await toolCall(mergeAsync(107)), undefined);

    // The handoff is in: the whole stack may merge again. Nothing above was a real merge.
    await writeFile(join(directory, "worker-held.json"), JSON.stringify({ ...held, director: "orchestrator", since: since + 60_000, by: "orchestrator" }));
    await parent.runInboxPoll();
    assert.equal(await toolCall(placeholder(105)), undefined);
    assert.equal(await toolCall(mergeAsync(106)), undefined);
    assert.equal(await toolCall("gh stack merge --yes"), undefined);
    assert.equal(parent.execCalls.some((call) => call.args.includes("merge-async")), false);
  });
});

test("a worker resumed in its own session after exiting owes the same handoff, and its next reply sends it once", async () => {
  await withWorker(async (worker) => {
    assert.equal(runHandsOn(["ticket-one"]).status, 0);
    await worker.runInboxPoll();
    assert.equal(runHandsOn(["--end", "ticket-one"]).status, 0);
    await worker.runInboxPoll();
    const notices = worker.sentMessages.length;
    // Its Pi exits before the handoff; spawn-worker later reopens the same
    // session, so only its saved state makes it a worker again.
    await worker.shutdown();
    const original = process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    delete process.env.PI_PARENT_ORCHESTRATION_SESSION_ID;
    try {
      await worker.startSession("startup");
      await worker.runInboxPoll();
      // The request had arrived before it exited: one copy wakes the resumed session.
      assert.equal(worker.sentMessages.length, notices + 1);
      assert.match(worker.sentMessages.at(-1) ?? "", /^<orchestrator-message>[\s\S]*Your Pi started again in this session while your handoff was still owed\.[\s\S]*Send your handoff now/);
      await worker.runInboxPoll();
      assert.equal(worker.sentMessages.length, notices + 1, "once per start");
      assert.equal(worker.savedStates.at(-1)?.orchestratorMessageUnanswered, undefined, "a request, not an orchestrator message to answer");
      assert.match((await promptSections(worker)).hands_on ?? "", /Send your handoff now/);
      worker.setBranchEntries([assistantEntry("assistant-resumed", "Resumed: parser done with the user, tests next.")]);
      await worker.settleAgent();
      const handoffs = await orchestratorInbox(worker);
      assert.equal(handoffs.length, 1);
      assert.match(handoffs[0].text, /Handoff:\nResumed: parser done with the user, tests next\./);
      assert.equal(handoffs[0].worker.orchestrationId, "session-123");
      assert.equal(workerDirectionFile(worker).handoffOwed, undefined);
      assert.equal(runHandsOn(["--check", "ticket-one"]).status, 0);
    } finally {
      if (original !== undefined) process.env.PI_PARENT_ORCHESTRATION_SESSION_ID = original;
    }
  });
});

test("a worker whose Pi was down when it was handed back gets the hand-back request once on resume, and a reload sends none", async () => {
  await withWorker(async (worker) => {
    assert.equal(runHandsOn(["ticket-one"]).status, 0);
    await worker.runInboxPoll();
    const before = worker.sentMessages.length;
    await worker.shutdown();
    // Handed back while its Pi was down.
    assert.equal(runHandsOn(["--end", "ticket-one"]).status, 0);
    await worker.startSession("startup");
    await worker.runInboxPoll();
    const requests = worker.sentMessages.slice(before).filter((message) => /Send your handoff now/.test(message));
    assert.equal(requests.length, 1);
    assert.doesNotMatch(requests[0]!, /started again/, "the request it never had, not a recovery copy");

    // The request reached the transcript; a /reload sends nothing more.
    const delivered = { type: "custom_message", customType: "pr-watch-harness", content: requests[0], display: true };
    worker.setBranchEntries([delivered]);
    await worker.settleAgent();
    const count = worker.sentMessages.length;
    await worker.shutdown();
    await worker.startSession("reload");
    await worker.runInboxPoll();
    assert.equal(worker.sentMessages.length, count);
  });
});

test("ending a hold wakes a live idle worker once with the hand-back request, while ordinary orchestrator messages keep waiting", async () => {
  await withWorker(async (worker) => {
    assert.equal(runHandsOn(["ticket-one"]).status, 0);
    await worker.runInboxPoll();
    const delivered = (content: string) => ({ type: "custom_message", customType: "pr-watch-harness", content, display: true });
    // The takeover notice reached the transcript, and the worker went idle.
    worker.setBranchEntries([delivered(worker.sentMessages.at(-1)!)]);
    await worker.settleAgent();
    // An ordinary message queued while it is held starts nothing.
    assert.equal(runMessageWorker(["ticket-one", "Rebase onto main."]).status, 3);
    const inbox = worker.workerInbox("session-123", "worker-session");
    await mkdir(inbox, { recursive: true });
    await writeFile(join(inbox, "0003-held.json"), JSON.stringify({ version: 1, id: "0003-held", text: "Rebase onto main." }));
    await worker.runInboxPoll();
    const before = worker.sentMessages.length;

    // The orchestrator ends the hold; the idle worker's next inbox poll starts a turn with the request.
    assert.equal(runHandsOn(["--end", "ticket-one"]).status, 0);
    await worker.runInboxPoll();
    assert.equal(worker.sentMessages.length, before + 1);
    assert.match(worker.sentMessages.at(-1) ?? "", /handed this worker back to your orchestrator at .*Send your handoff now/);
    assert.doesNotMatch(worker.sentMessages.at(-1) ?? "", /Rebase onto main/);
    assert.deepEqual(worker.sentMessageOptions.at(-1), { triggerTurn: true }, "it starts a turn by itself");

    // Delivered: no further wake, however many polls follow.
    worker.setBranchEntries([delivered(worker.sentMessages.at(-1)!)]);
    await worker.handlers.get("turn_start")?.({}, worker.ctx);
    await worker.runInboxPoll();
    await worker.runInboxPoll();
    assert.equal(worker.sentMessages.length, before + 1);
  });
});

test("ending a hold while the worker is mid-run steers the hand-back request into that run, once", async () => {
  await withWorker(async (worker) => {
    assert.equal(runHandsOn(["ticket-one"]).status, 0);
    await worker.runInboxPoll();
    worker.setBranchEntries([{ type: "custom_message", customType: "pr-watch-harness", content: worker.sentMessages.at(-1)!, display: true }]);
    await worker.settleAgent();
    await worker.startAgent();
    const before = worker.sentMessages.length;
    assert.equal(runHandsOn(["--end", "ticket-one"]).status, 0);
    await worker.runInboxPoll();
    await worker.runInboxPoll();
    assert.equal(worker.sentMessages.length, before + 1);
    assert.deepEqual(worker.sentMessageOptions.at(-1), { triggerTurn: true, deliverAs: "steer" });
    assert.match(worker.sentMessages.at(-1) ?? "", /Send your handoff now/);
  });
});
