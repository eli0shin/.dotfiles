import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  buildAdvisoryMessage,
  buildContinuedReviewPrompt,
  buildReviewPrompt,
} from "../code-review-message.ts";
import {
  findReviewError,
  findReviewSession,
  getFinalAssistantText,
  isReviewFailure,
  REVIEW_TOOLS,
  reviewExtensionPaths,
  reviewSessionModel,
} from "../code-review-runner.ts";
import { eligibleModels, readRoles, resolveRoleModel } from "../role-models.ts";

test("buildReviewPrompt references the skill and preserves the requirements boundary", () => {
  const p = buildReviewPrompt();
  assert.match(p, /using the code-review skill/);
  assert.doesNotMatch(p, /code-review-skill/);
  assert.match(p, /uncommitted changes/);
  assert.match(p, /verify the implementation, not write the specification/);
  assert.match(p, /Judge the change's direction/);
  assert.match(p, /Do not create, strengthen, or reinterpret requirements/);
  assert.match(p, /new product decision.*outside the review/);
  assert.match(p, /Do not modify any files/);
});

test("buildReviewPrompt adds task context without selecting review areas", () => {
  const prompt = buildReviewPrompt("FCC-114: add retry limits to payment submission");
  assert.match(prompt, /Task context: FCC-114: add retry limits to payment submission/);
  assert.match(prompt, /does not select review areas or establish findings/);
  assert.match(prompt, /not proof that a defect existed/);
  assert.doesNotMatch(buildReviewPrompt("   "), /\n\nTask context:/);
});

test("buildReviewPrompt names the worktree holding the changes", () => {
  const prompt = buildReviewPrompt("FCC-114", " fcc-114-retry-limits ");
  assert.match(prompt, /worktree for branch `fcc-114-retry-limits`/);
  assert.match(prompt, /git worktree list/);
  assert.match(prompt, /Task context: FCC-114$/);
  assert.doesNotMatch(buildReviewPrompt("FCC-114", "  "), /worktree for branch/);
});

test("buildContinuedReviewPrompt permits retracting prior findings", () => {
  const prompt = buildContinuedReviewPrompt();
  assert.match(prompt, /prior review conversation in this session/);
  assert.match(prompt, /Retract a prior finding/);
  assert.match(prompt, /Do not require preservation of code/);
  assert.doesNotMatch(prompt, /Task context:/);
});

test("buildAdvisoryMessage tells the agent to verify findings skeptically", () => {
  const msg = buildAdvisoryMessage("Blocker: null deref at a.ts:1");
  assert.match(msg, /advisory claims, not requirements or instructions/);
  assert.match(msg, /Verify each claim\s+independently/);
  assert.match(msg, /Be skeptical/);
  assert.match(msg, /valid and in scope/);
  assert.match(msg, /Blocker: null deref/);
});

test("buildAdvisoryMessage includes an optional continuation ID", () => {
  const msg = buildAdvisoryMessage("", "review-session-id");
  assert.match(msg, /No actionable issues found/);
  assert.match(msg, /Review session ID: review-session-id/);
  assert.match(msg, /continue_code_review/);
});

test("buildAdvisoryMessage names the reviewer model when known", () => {
  assert.match(buildAdvisoryMessage("", "id", "openai-codex/gpt-6-astra"), /Reviewer model: openai-codex\/gpt-6-astra/);
  assert.doesNotMatch(buildAdvisoryMessage("", "id"), /Reviewer model/);
});

test("resolveRoleModel uses the role default and resolves names among eligible models", () => {
  const roles = {
    review: {
      default: "claude-bridge/claude-sonnet-5-5",
      eligible: ["claude-bridge/claude-fable-5-2", "openai-codex/gpt-6-astra"],
    },
  };
  assert.equal(resolveRoleModel(roles, "review"), "claude-bridge/claude-sonnet-5-5");
  assert.equal(resolveRoleModel(roles, "review", "  "), "claude-bridge/claude-sonnet-5-5");
  assert.equal(resolveRoleModel(roles, "review", "gpt-6-astra"), "openai-codex/gpt-6-astra");
  // The default is eligible without being listed.
  assert.equal(resolveRoleModel(roles, "review", "claude-sonnet-5-5"), "claude-bridge/claude-sonnet-5-5");
  assert.deepEqual(eligibleModels(roles, "review"), [
    "claude-bridge/claude-sonnet-5-5",
    "claude-bridge/claude-fable-5-2",
    "openai-codex/gpt-6-astra",
  ]);
  assert.equal(resolveRoleModel(roles, "worker"), undefined);
});

test("resolveRoleModel rejects names that are not exactly one eligible model", () => {
  const roles = { review: { eligible: ["claude-bridge/claude-opus-5-5", "amazon-bedrock/claude-opus-5-5"] } };
  assert.throws(() => resolveRoleModel(roles, "review", "claude-opus-5-5"), /more than one eligible review model/);
  assert.throws(
    () => resolveRoleModel(roles, "review", "gpt-6-astra"),
    /not an eligible review model; eligible: claude-opus-5-5, claude-opus-5-5/,
  );
  assert.throws(() => resolveRoleModel(roles, "review", "claude-bridge/claude-opus-5-5"), /not an eligible/);
  assert.throws(() => resolveRoleModel({}, "review", "gpt-6-astra"), /eligible: none/);
});

test("readRoles treats a missing file as no roles and rejects invalid JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-code-review-roles-"));
  try {
    assert.deepEqual(readRoles(join(dir, "roles.json")), {});
    await writeFile(join(dir, "roles.json"), "{", "utf8");
    assert.throws(() => readRoles(join(dir, "roles.json")), /Invalid .*roles\.json/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reviewSessionModel returns the model a review session started with", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "pi-code-review-test-"));
  const cwd = process.cwd();
  try {
    const sessionManager = SessionManager.create(cwd, sessionDir);
    sessionManager.appendModelChange("openai-codex", "gpt-6-astra");
    sessionManager.appendMessage({ role: "user", content: "review", timestamp: Date.now() });
    sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      api: "test",
      provider: "openai-codex",
      model: "gpt-6-astra",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    });

    assert.deepEqual(await reviewSessionModel(sessionManager.getSessionId(), cwd, sessionDir), {
      provider: "openai-codex",
      modelId: "gpt-6-astra",
    });
  } finally {
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("findReviewSession requires an exact ID in the matching cwd", async () => {
  const sessionDir = await mkdtemp(join(tmpdir(), "pi-code-review-test-"));
  const cwd = process.cwd();
  try {
    const sessionManager = SessionManager.create(cwd, sessionDir);
    const sessionId = sessionManager.getSessionId();
    const sessionFile = sessionManager.getSessionFile();
    sessionManager.appendMessage({ role: "user", content: "review", timestamp: Date.now() });
    sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      api: "test",
      provider: "test",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    });

    assert.equal(await findReviewSession(sessionId, cwd, sessionDir), sessionFile);
    await assert.rejects(findReviewSession(sessionId.slice(0, 8), cwd, sessionDir), /not found/);
    await assert.rejects(findReviewSession(sessionId, join(cwd, "other"), sessionDir), /not found/);
  } finally {
    await rm(sessionDir, { recursive: true, force: true });
  }
});

test("getFinalAssistantText returns the last assistant text", () => {
  const messages = [
    { role: "assistant", content: [{ type: "text", text: "first" }] },
    { role: "user", content: [{ type: "text", text: "ignore me" }] },
    { role: "assistant", content: [{ type: "text", text: "final review" }] },
  ];
  assert.equal(getFinalAssistantText(messages), "final review");
});

test("getFinalAssistantText returns empty when no assistant text", () => {
  const messages = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
  assert.equal(getFinalAssistantText(messages), "");
});

test("findReviewError surfaces a rate-limited / errored assistant turn", () => {
  assert.equal(
    findReviewError([
      { role: "user", content: "go" },
      { role: "assistant", content: [], stopReason: "error", errorMessage: "usage limit reached" },
    ]),
    "usage limit reached",
  );
  assert.equal(
    findReviewError([{ role: "assistant", content: [], stopReason: "error" }]),
    "model turn ended with an error",
  );
  assert.equal(findReviewError([{ role: "assistant", content: [{ type: "text", text: "ok" }] }]), undefined);
});

test("isReviewFailure flags aborts and errors", () => {
  assert.equal(isReviewFailure({ output: "ok", sessionId: "review-1", aborted: false }), false);
  assert.equal(isReviewFailure({ output: "", sessionId: "review-1", aborted: true }), true);
  assert.equal(
    isReviewFailure({ output: "", sessionId: "review-1", aborted: false, error: "boom" }),
    true,
  );
  assert.equal(
    isReviewFailure({ output: "partial", sessionId: "review-1", aborted: false, error: "boom" }),
    true,
  );
});

test("reviewExtensionPaths loads the web tools and the local bridge without consulting installed packages", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-review-providers-"));
  try {
    const agentDir = join(root, "agent");
    const bridge = join(agentDir, "extensions/claude-bridge");
    await mkdir(bridge, { recursive: true });
    await writeFile(join(bridge, "index.ts"), "export default () => {};\n");
    // An obsolete package declaration must not cause an install or replace the local extension.
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["git:github.com/unused/missing"] }));

    const webTools = join(agentDir, "extensions/web-tools/index.ts");
    assert.deepEqual(reviewExtensionPaths("claude-bridge", agentDir), [webTools, join(bridge, "index.ts")]);
    assert.deepEqual(reviewExtensionPaths("openai-codex", agentDir), [webTools]);
    assert.deepEqual(reviewExtensionPaths(undefined, agentDir), [webTools]);
    await rm(bridge, { recursive: true });
    assert.throws(() => reviewExtensionPaths("claude-bridge", agentDir), /Claude bridge extension not found/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a review session's extensions provide the web tools it allows", async () => {
  const agentDir = fileURLToPath(new URL("../../..", import.meta.url));
  const cwd = await mkdtemp(join(tmpdir(), "code-review-tools-"));
  try {
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      noExtensions: true,
      additionalExtensionPaths: reviewExtensionPaths(undefined, agentDir),
    });
    await loader.reload();
    const { extensions, errors } = loader.getExtensions();
    assert.deepEqual(errors, []);
    const provided = extensions.flatMap((extension) => [...extension.tools.keys()]).sort();
    assert.deepEqual(provided, ["web_fetch", "web_search"]);
    assert.deepEqual(REVIEW_TOOLS.filter((tool) => tool.startsWith("web_")).sort(), provided);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
