import assert from "node:assert/strict";
import test from "node:test";
import hcWaitGuard, { blockReason, findBlockingWait } from "../hc-wait-guard.ts";

function kind(command: string): string | undefined {
  return findBlockingWait(command)?.kind;
}

test("blocks long sleeps seen in past sessions", () => {
  assert.equal(kind("sleep 240; gh pr checks 71 2>&1 | head"), "sleep");
  assert.equal(kind("cd ~/code/repos && sleep 60; gh run list -L 4"), "sleep");
  assert.equal(kind("sleep 2m && tail -3 /tmp/build.log"), "sleep");
  assert.equal(kind("sleep 5 5"), "sleep");
  assert.equal(kind("timeout 900 sleep 600"), "sleep");
});

test("allows short or backgrounded sleeps", () => {
  assert.equal(kind("sleep 1; herdr-app shot"), undefined);
  assert.equal(kind("sleep 9.5"), undefined);
  assert.equal(kind("sleep 30 & echo started"), undefined);
  assert.equal(kind('sleep "$delay"'), undefined);
});

test("allows background jobs however they are written", () => {
  assert.equal(kind("sleep 30 >/dev/null 2>&1 &"), undefined);
  assert.equal(kind("(sleep 30; open http://localhost:3000) &"), undefined);
  assert.equal(kind("{ sleep 60; kill $PID; } &"), undefined);
  assert.equal(kind("while true; do date >> /tmp/x; sleep 5; done &"), undefined);
  assert.equal(kind("nohup bash -c 'sleep 60; echo hi' >/tmp/log 2>&1 &"), undefined);
  assert.equal(kind("gh run watch 1 &>/tmp/watch.log &"), undefined);
  assert.equal(kind("sleep 2; (sleep 30 >/dev/null 2>&1 &); echo ok"), undefined);
  assert.equal(kind("(cd app && (sleep 30; touch x) &)"), undefined);
});

test("still blocks foreground waits next to redirects and background jobs", () => {
  assert.equal(kind("sleep 30 >/dev/null 2>&1; echo done"), "sleep");
  assert.equal(kind("(sleep 30; echo hi)"), "sleep");
  assert.equal(kind("bun dev & sleep 30"), "sleep");
  assert.equal(kind("echo a &>/dev/null && sleep 60"), "sleep");
  assert.equal(kind("while true; do sleep 5; done; echo after &"), "poll-loop");
  assert.equal(kind("(bun dev & sleep 30)"), "sleep");
  assert.equal(kind("(echo a &); sleep 30"), "sleep");
});

test("ignores heredoc bodies but not commands after them", () => {
  assert.equal(kind("cat > wait.sh <<'EOF'\nuntil curl -sf localhost; do sleep 2; done\nEOF"), undefined);
  assert.equal(kind("cat <<-EOF > x\n\tsleep 60\n\tEOF\nchmod +x x"), undefined);
  assert.equal(kind("cat > x <<EOF\nhello\nEOF\nsleep 60"), "sleep");
  assert.equal(kind("cat <<<x\nsleep 60"), "sleep");
});

test("checks heredocs that a shell runs", () => {
  assert.equal(kind("bash <<'EOF'\nuntil curl -sf localhost:3000; do sleep 2; done\nEOF"), "poll-loop");
  assert.equal(kind("sh -s <<EOF\nsleep 60\nEOF"), "sleep");
  assert.equal(kind("cat <<'EOF' | bash\nsleep 60\nEOF"), "sleep");
  assert.equal(kind("cat > run.sh <<'EOF'\n#!/bin/bash\nsleep 60\nEOF"), undefined);
  assert.equal(kind("python3 - <<'EOF'\nimport time; time.sleep(60)\nEOF"), undefined);
});

test("blocks sleep loops of any duration", () => {
  assert.equal(kind("until mkdir /tmp/build.lock 2>/dev/null; do sleep 15; done; cargo build"), "poll-loop");
  assert.equal(kind("while ! curl -sf localhost:3000; do sleep 1; done"), "poll-loop");
  assert.equal(kind("for i in $(seq 30); do gh pr checks 9 && break; sleep 2; done"), "poll-loop");
  assert.equal(kind("bash -c 'until test -f done.txt; do sleep 5; done'"), "poll-loop");
});

test("allows loops without sleep", () => {
  assert.equal(kind("for f in *.ts; do wc -l $f; done; sleep 1"), undefined);
});

test("blocks gh watch commands", () => {
  assert.equal(kind("gh run watch 123 --exit-status"), "gh-watch");
  assert.equal(kind("gh pr checks 86 --watch"), "gh-watch");
  assert.equal(kind("gh pr checks 86"), undefined);
});

test("ignores waits handed to a background hc terminal and quoted text", () => {
  assert.equal(kind("hc run --bg --rm --name ci -- gh run watch 123 --exit-status"), undefined);
  assert.equal(kind("hc run --bg --name vm 'until ssh host true; do sleep 10; done'"), undefined);
  assert.equal(kind("hc run --name=vm --bg -- sh -c 'sleep 60'"), undefined);
  assert.equal(kind("hc run --bg --name w07 'qm disk move 118 scsi3 pve-hdd' 2>&1 | tail -1"), undefined);
  assert.equal(kind("rg -c 'sleep [0-9]+' sessions/*.jsonl"), undefined);
  assert.equal(kind("ssh host 'sleep 30'"), undefined);
});

test("blocks hc wait in every form, as seen in past sessions", () => {
  assert.equal(kind("hc wait w07-disk-move --timeout 600 2>&1 | tail -1; hc read w07-disk-move 2>&1 | tail -4"), "hc-wait");
  assert.equal(kind("hc wait build"), "hc-wait");
  assert.equal(kind("hc wait web --output ready --timeout 30"), "hc-wait");
  assert.equal(kind("hc wait --children all"), "hc-wait");
  assert.equal(kind("cd app && hc run --bg --name t cargo test && hc wait t"), "hc-wait");
  assert.equal(kind("hc send --wait review 'Recheck the fix'"), "hc-wait");
  assert.equal(kind("hc send review 'Focus on the first bug'"), undefined);
  assert.equal(kind("hc read build --lines 40; hc rm build"), undefined);
});

test("blocks hc run in the foreground or without its exit note", () => {
  assert.equal(kind("hc run cargo test"), "hc-foreground");
  assert.equal(kind("hc run --timeout 900 --name x 'make deploy'"), "hc-foreground");
  assert.equal(kind("hc run --bg --rm --no-notify --name build cargo build --release"), "hc-no-notify");
  assert.equal(kind("hc exec --on devbox --cwd app git status"), undefined);
});

test("blocks hc watchers on PR checks, which PR Watch reports", () => {
  const seen = "hc run --bg --name pr280-ci 'gh pr checks 280 --watch --interval 30 >/dev/null 2>&1; gh pr checks 280'";
  assert.equal(kind(seen), "hc-pr-watch");
  assert.equal(kind("hc run --bg --name ci -- gh pr checks 86 --watch"), "hc-pr-watch");
  assert.equal(kind("hc run --bg --name ci -- timeout 600 gh pr checks 1 --watch"), "hc-pr-watch");
  assert.equal(kind("hc run --bg --name ci -- bash -c 'gh pr checks 1 --watch'"), "hc-pr-watch");
  assert.equal(kind("hc run --bg --name ci 'timeout 600 gh pr checks 1 --watch'"), "hc-pr-watch");
  // A specific workflow run or rerun is fine to watch.
  assert.equal(kind("hc run --bg --name rerun -- gh run watch 123 --exit-status"), undefined);
  assert.match(blockReason({ kind: "hc-pr-watch", ci: false }, "t1"), /PR Watch/);
});

test("block reasons say to end the turn and never offer hc wait", () => {
  for (const waitKind of ["sleep", "poll-loop", "gh-watch", "hc-wait", "hc-foreground", "hc-no-notify", "hc-pr-watch"] as const) {
    const reason = blockReason({ kind: waitKind, ci: true }, "t1");
    assert.match(reason, /end your turn/);
    assert.doesNotMatch(reason, /`hc wait </);
  }
});

test("flags CI polling so the reason can point at PR Watch", () => {
  assert.equal(findBlockingWait("sleep 60; gh pr checks 86")?.ci, true);
  assert.equal(findBlockingWait("sleep 600; gh api repos/o/r/actions/runs/1/jobs")?.ci, true);
  assert.equal(findBlockingWait("sleep 60; ssh host uptime")?.ci, false);
  assert.match(blockReason({ kind: "sleep", ci: true }, "t1"), /PR Watch/);
  assert.doesNotMatch(blockReason({ kind: "sleep", ci: false }, "t1"), /PR Watch/);
});

test("only blocks bash calls inside a herdr-core terminal", async () => {
  let handler: ((event: unknown) => Promise<unknown>) | undefined;
  hcWaitGuard({ on: (_name: string, fn: typeof handler) => (handler = fn) } as never);
  assert.ok(handler);
  const previous = process.env.HC_TERMINAL_ID;
  try {
    delete process.env.HC_TERMINAL_ID;
    assert.equal(await handler({ toolName: "bash", input: { command: "sleep 60" } }), undefined);

    process.env.HC_TERMINAL_ID = "t42";
    assert.equal(await handler({ toolName: "read", input: { command: "sleep 60" } }), undefined);
    const result = (await handler({ toolName: "bash", input: { command: "sleep 60" } })) as {
      block: boolean;
      reason: string;
    };
    assert.equal(result.block, true);
    assert.match(result.reason, /herdr-core terminal t42/);
    assert.match(result.reason, /hc skill/);
  } finally {
    if (previous === undefined) delete process.env.HC_TERMINAL_ID;
    else process.env.HC_TERMINAL_ID = previous;
  }
});
