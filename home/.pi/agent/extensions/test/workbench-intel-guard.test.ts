import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import workbenchIntelGuard, { bashViolation, toolViolation, writeRoots } from "../workbench-intel/guard.ts";

// Paths outside temp (temp is always writable); nothing here is created.
const workbench = path.join(os.homedir(), ".wi-guard-test-workbench-never-created");
const changes = path.join(workbench, "changes");
const outside = path.join(os.homedir(), "wi-guard-outside-never-created");
const env = { ...process.env, WORKBENCH_INTEL_WRITE_ROOTS: changes, HOME: os.homedir() };
const roots = writeRoots(env);

function blocked(command: string, cwd = workbench): boolean {
  return bashViolation(command, cwd, roots, env) !== undefined;
}

test("allows the reads an FFS scan makes", () => {
  for (const command of [
    ".agents/skills/ffs-changes/scripts/gather --since 2026-01-01T00:00:00Z --until 2026-01-01T01:00:00Z --out /tmp/ffs-changes/x.md",
    "cd ~/code/repo && git fetch -q origin main && git log --oneline origin/main -5",
    "git -C ~/code/repo show --stat abc123 | head -40",
    "gh pr view 12 --repo owner/repo --json title,body",
    "gh pr list --state merged --search 'merged:>2026-01-01'",
    "gh api repos/owner/repo/pulls/12/files --paginate",
    "gh api graphql -f query='query { viewer { login } }'",
    "gh search prs --author someone",
    "ldcli flags get --project p --flag f --env production",
    "slackcli conversations read C123 --limit 20",
    "acli jira workitem view ABC-1",
    "rg -n 'Covers-Through' changes/efforts.md",
    "curl -s https://example.com/status",
    "find ~/meetings -name meeting.md -exec rg -l word {} +",
  ]) {
    assert.equal(bashViolation(command, workbench, roots, env), undefined, command);
  }
});

test("allows writes under the write roots and temp", () => {
  assert.equal(blocked(`cat > ${changes}/efforts.md <<'EOF'\nx\nEOF`), false);
  assert.equal(blocked("echo x >> changes/2026-01-01-0100.md"), false);
  assert.equal(blocked("mkdir -p /tmp/ffs-changes && echo hi > /tmp/ffs-changes/a 2>/dev/null"), false);
  assert.equal(blocked("sed -i '' 's/a/b/' changes/efforts.md"), false);
  assert.equal(blocked("cmd 2>&1 | tee -a /tmp/log"), false);
});

test("blocks commits, pushes and other repository changes", () => {
  assert.equal(blocked("git commit -m x"), true);
  assert.equal(blocked("git -C ~/code/workbench add -A"), true);
  assert.equal(blocked("git push origin main"), true);
  assert.equal(blocked("echo ok && bash -c 'git reset --hard'"), true);
  assert.equal(blocked("echo $(git stash)"), true);
});

test("blocks outward GitHub, Slack, LaunchDarkly and Jira writes", () => {
  assert.equal(blocked("gh pr comment 12 --body thanks"), true);
  assert.equal(blocked("gh pr merge 12"), true);
  assert.equal(blocked("gh pr review 12 --approve"), true);
  assert.equal(blocked("gh api -X POST repos/o/r/issues/1/comments -f body=x"), true);
  assert.equal(blocked("gh api --method=PATCH repos/o/r"), true);
  assert.equal(blocked("gh api repos/o/r/issues/1/comments -f body=x"), true);
  assert.equal(blocked("gh api graphql -f query='mutation { x }'"), true);
  assert.equal(blocked("slackcli messages send --channel C1 --text hi"), true);
  assert.equal(blocked("slackcli conversations members add C1 U1"), true);
  assert.equal(blocked("ldcli flags update --flag f"), true);
  assert.equal(blocked("acli jira workitem transition ABC-1"), true);
  assert.equal(blocked("curl -X POST https://hooks.example.com -d x"), true);
  assert.equal(blocked("curl --data-raw x https://hooks.example.com"), true);
});

test("blocks agents, hc and desktop actions, however they are wrapped", () => {
  for (const command of [
    "hc run --bg pi 'do things'",
    "env FOO=1 pi -p hi",
    "nohup claude -p hi &",
    "timeout 30 spawn-worker x",
    "osascript -e 'display notification \"x\"'",
    "open https://example.com",
    "terminal-notifier -message hi",
    "launchctl bootout gui/501/x",
    "echo x | xargs -I{} message-worker {}",
    "find . -name x -exec git push \\;",
  ]) {
    assert.equal(blocked(command), true, command);
  }
});

test("blocks file writes outside the write roots", () => {
  assert.equal(blocked(`echo x > ${outside}`), true);
  assert.equal(blocked("echo x > notes/today.md"), true);
  assert.equal(blocked("rm -f updates/2026-01-01.md"), true);
  assert.equal(blocked(`cp /tmp/a ${outside}`), true);
  assert.equal(blocked(`mv changes/x ${outside}`), true);
  assert.equal(blocked("sed -i '' 's/a/b/' people.md"), true);
  assert.equal(blocked("find . -delete"), true);
  assert.equal(blocked("cd /etc && touch hosts"), true);
  assert.equal(blocked('echo x > "$UNSET_WORKBENCH_INTEL_VAR/x"'), true);
});

test("restricts tools and write/edit paths", () => {
  assert.equal(toolViolation("read", { path: "/etc/hosts" }, workbench, env), undefined);
  assert.equal(toolViolation("write", { path: "changes/efforts.md" }, workbench, env), undefined);
  assert.equal(toolViolation("edit", { path: path.join(changes, "a.md") }, "/", env), undefined);
  assert.notEqual(toolViolation("write", { path: "people.md" }, workbench, env), undefined);
  assert.notEqual(toolViolation("edit", { path: `${changes}/../people.md` }, workbench, env), undefined);
  assert.notEqual(toolViolation("ask_user", { question: "x" }, workbench, env), undefined);
  assert.notEqual(toolViolation("watch_pr", { pr: "1" }, workbench, env), undefined);
});

test("with no write roots configured only temp is writable", () => {
  const bare = { ...env, WORKBENCH_INTEL_WRITE_ROOTS: "" };
  assert.notEqual(toolViolation("write", { path: "changes/efforts.md" }, workbench, bare), undefined);
  assert.equal(toolViolation("write", { path: "/tmp/ffs-changes/x.md" }, workbench, bare), undefined);
});

test("the extension blocks through tool_call with a reason", async () => {
  let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
  const previous = process.env.WORKBENCH_INTEL_WRITE_ROOTS;
  process.env.WORKBENCH_INTEL_WRITE_ROOTS = changes;
  try {
    workbenchIntelGuard({ on: (_name: string, fn: typeof handler) => (handler = fn) } as never);
    const ok = await handler!({ toolName: "bash", input: { command: "git log -1" } }, { cwd: workbench });
    assert.equal(ok, undefined);
    const result = (await handler!({ toolName: "bash", input: { command: "git push" } }, { cwd: workbench })) as {
      block: boolean;
      reason: string;
    };
    assert.equal(result.block, true);
    assert.match(result.reason, /unattended Workbench collector/);
  } finally {
    if (previous === undefined) delete process.env.WORKBENCH_INTEL_WRITE_ROOTS;
    else process.env.WORKBENCH_INTEL_WRITE_ROOTS = previous;
  }
});
