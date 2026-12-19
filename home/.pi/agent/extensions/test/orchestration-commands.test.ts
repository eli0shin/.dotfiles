import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const spawnWorker = resolve(import.meta.dirname, "../../../../.agents/skills/orchestrator/scripts/spawn-worker");
for (const name of [
  "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE",
]) {
  delete process.env[name];
}
// spawn-worker reads worker models from $PI_CODING_AGENT_DIR/roles.json. An
// empty agent directory keeps this machine's roles out of every test.
const { mkdtempSync } = await import("node:fs");
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "orchestration-agent-"));
test.after(() => rm(process.env.PI_CODING_AGENT_DIR!, { recursive: true, force: true }));

async function executable(path: string, content: string): Promise<void> {
  await writeFile(path, content, "utf8");
  await chmod(path, 0o755);
}

// herdr-core and Horde's layout: hc-layout says this terminal (t4) is in the
// layout and lists `spaces`; hc starts the worker's terminal as t9, or exits
// with FAIL_DISPATCH. `calls` logs both; `command` gets `bash <launcher>`.
async function fakeCore(
  fakeBin: string,
  record: { calls?: string; command?: string; spaces?: unknown[] } = {},
): Promise<void> {
  const log = (name: string) => record.calls
    ? `printf '${name}' >> ${JSON.stringify(record.calls)}
for arg in "$@"; do printf ' <%s>' "$arg" >> ${JSON.stringify(record.calls)}; done
printf '\\n' >> ${JSON.stringify(record.calls)}
`
    : "";
  const command = record.command ? `for last; do :; done; printf 'bash %s' "$last" > ${JSON.stringify(record.command)}; ` : "";
  await executable(join(fakeBin, "hc"), `#!/bin/sh
${log("hc")}case "$1" in
  run) ${command}[ "\${FAIL_DISPATCH:-0}" = 0 ] || exit "$FAIL_DISPATCH"; echo '{"address":"t9"}' ;;
esac
`);
  const layout = JSON.stringify({ version: 1, value: { spaces: record.spaces ?? [] } });
  await executable(join(fakeBin, "hc-layout"), `#!/bin/sh
${log("hc-layout")}case "$1" in
  find) [ "$2" = t4 ] ;;
  get) printf '%s\\n' '${layout}' ;;
  place) echo tab ;;
esac
`);
}

async function fixture(): Promise<{ root: string; fakeBin: string }> {
  const root = await mkdtemp(join(tmpdir(), "orchestration-command-"));
  const fakeBin = join(root, "bin");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(fakeBin));
  return { root, fakeBin };
}

async function readInitialPrompt(calls: string): Promise<string> {
  const match = calls.match(/<(\/tmp\/pi-worker\.[A-Za-z0-9]+)>/);
  assert.ok(match, "Pi launch command must contain only a short launcher path");
  const launcher = match[1];
  const { root, fakeBin } = await fixture();
  try {
    assert.equal((await stat(launcher)).mode & 0o777, 0o600);
    await executable(join(fakeBin, "pi"), `#!/bin/sh
[ -z "\${PI_ORCHESTRATION_SESSION_ID+x}" ] || exit 3
[ -z "\${OPENCODE_ORCHESTRATION_SESSION_ID+x}" ] || exit 6
[ "$PI_PARENT_ORCHESTRATION_SESSION_ID" = session-123 ] || exit 4
[ "$#" = 1 ] || exit 5
printf '%s' "$1"
`);
    const result = spawnSync("fish", ["--no-config", "-c", `bash ${launcher}`], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        PI_ORCHESTRATION_SESSION_ID: "outer-session",
        OPENCODE_ORCHESTRATION_SESSION_ID: "outer-opencode-session",
      },
    });
    assert.equal(result.status, 0, result.stderr);
    await assert.rejects(stat(launcher), { code: "ENOENT" });
    return result.stdout;
  } finally {
    await rm(launcher, { force: true });
    await rm(root, { recursive: true, force: true });
  }
}

test("spawn-worker launches a full-TUI OpenCode worker with only the OpenCode parent marker", async () => {
  const { root, fakeBin } = await fixture();
  const created = join(root, "created");
  const commandFile = join(root, "command");
  const received = join(root, "received");
  await executable(join(fakeBin, "tickets"), "#!/bin/sh\nexit 0\n");
  await executable(join(fakeBin, "git"), `#!/bin/sh
case "$*" in
  "branch --show-current") echo main ;;
  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}") echo origin/main ;;
  "rev-parse --path-format=absolute --git-common-dir") echo /work/repo/.git ;;
  show-ref*|ls-remote*) exit 1 ;;
  *) echo abc123 ;;
esac
`);
  await executable(join(fakeBin, "repos"), `#!/bin/sh\ntouch ${JSON.stringify(created)}\npwd\n`);
  await fakeCore(fakeBin, { command: commandFile });
  await executable(join(fakeBin, "opencode"), `#!/bin/sh
[ -z "\${OPENCODE_ORCHESTRATION_SESSION_ID+x}" ] || exit 3
[ -z "\${PI_ORCHESTRATION_SESSION_ID+x}" ] || exit 4
[ -z "\${PI_PARENT_ORCHESTRATION_SESSION_ID+x}" ] || exit 5
[ "$OPENCODE_PARENT_ORCHESTRATION_SESSION_ID" = session-123 ] || exit 6
[ "$1" = --standalone ] && [ "$2" = --prompt ] && [ "$#" = 3 ] || exit 7
printf '%s' "$3" > ${JSON.stringify(received)}
`);
  const env = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH}`,
    TMPDIR: root,
    HC_TERMINAL_ID: "t4",
    OPENCODE_ORCHESTRATION_SESSION_ID: "session-123",
  };

  try {
    const result = spawnSync(spawnWorker, ["ticket-one"], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    const command = await readFile(commandFile, "utf8");
    const launched = spawnSync("fish", ["--no-config", "-c", command], { encoding: "utf8", env });
    assert.equal(launched.status, 0, launched.stderr);
    assert.equal(
      await readFile(received, "utf8"),
      "/skill:ticket-worker \n\nTicket: ticket-one\nWorker identity: repo@ticket-one\nPR base: main",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("spawn-worker adds explicit context to the exact ticket handoff", async () => {
  const { root, fakeBin } = await fixture();
  const calls = join(root, "calls");
  const sessionCreated = join(root, "session-created");
  const ticket = "042-implement-widget";

  await executable(join(fakeBin, "tickets"), `#!/bin/sh\nprintf 'tickets %s\\n' "$*" >> ${JSON.stringify(calls)}\n`);
  await executable(
    join(fakeBin, "git"),
    `#!/bin/sh\nprintf 'git %s\\n' "$*" >> ${JSON.stringify(calls)}\ncase "$*" in\n  "branch --show-current") printf 'integration/epic\\n' ;;\n  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}") printf 'origin/integration/epic\\n' ;;\n  "rev-parse HEAD"|"rev-parse @{upstream}") printf 'abc123\\n' ;;\n  "rev-parse --path-format=absolute --git-common-dir") printf '/work/configured-repo/.git\\n' ;;\n  show-ref*|ls-remote*) exit 1 ;;\nesac\n`,
  );
  await executable(
    join(fakeBin, "repos"),
    `#!/bin/sh\nprintf 'repos %s\\n' "$*" >> ${JSON.stringify(calls)}\ntouch ${JSON.stringify(sessionCreated)}\npwd\n`,
  );
  await fakeCore(fakeBin, { calls });

  try {
    const result = spawnSync(
      spawnWorker,
      [ticket, "--context", "  Keep API stable.\nAvoid migrations.  "],
      {
        encoding: "utf8",
        input: "This piped text must be ignored.\n",
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH}`,
          SHELL: "/bin/bash",
          HC_TERMINAL_ID: "t4",
          PI_ORCHESTRATION_SESSION_ID: "session-123",
        },
      },
    );

    assert.equal(result.status, 0, result.error?.message ?? result.stderr ?? "");
    const prompt =
      "/skill:ticket-worker \n\n" +
      "Ticket: 042-implement-widget\n" +
      "Worker identity: configured-repo@042-implement-widget\n" +
      "PR base: integration/epic\n\n" +
      "Context:\n" +
      "Keep API stable.\n" +
      "Avoid migrations.";
    const log = await readFile(calls, "utf8");
    assert.equal(await readInitialPrompt(log), prompt);
    const cwd = process.cwd();
    assert.equal(
      log.replace(/\/tmp\/pi-worker\.[A-Za-z0-9]+/, "LAUNCHER").replace(/sp[0-9a-f]{32}/g, "SPACE").replace(/tb[0-9a-f]{32}/g, "TAB"),
      "git branch --show-current\n" +
        "git rev-parse --abbrev-ref --symbolic-full-name @{upstream}\n" +
        "git rev-parse HEAD\n" +
        "git rev-parse @{upstream}\n" +
        "tickets show 042-implement-widget\n" +
        "hc-layout <find> <t4>\n" +
        "git show-ref --verify --quiet refs/heads/042-implement-widget\n" +
        "git ls-remote --exit-code --heads origin refs/heads/042-implement-widget\n" +
        "repos stack --no-tmux 042-implement-widget\n" +
        "git rev-parse --path-format=absolute --git-common-dir\n" +
        "hc-layout <get>\n" +
        `hc <run> <--bg> <--keep> <--no-parent> <--json> <--cwd> <${cwd}> <--label> <herdr.space=SPACE> <--label> <herdr.tab=TAB> ` +
        '<--> </bin/bash> <-lic> <bash "$1"; exec "$0" -li> </bin/bash> <LAUNCHER>\n' +
        `hc-layout <place> <t9> <--space> <SPACE> <--tab> <TAB> <--folder> <${cwd}> <--space-name> <configured-repo@042-implement-widget>\n`,
    );

    await rm(calls, { force: true });
    await rm(sessionCreated, { force: true });
    const emptyContextResult = spawnSync(
      spawnWorker,
      [ticket, "--context", "  \n"],
      {
        encoding: "utf8",
        input: "This piped text must still be ignored.\n",
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH}`,
          HC_TERMINAL_ID: "t4",
          PI_ORCHESTRATION_SESSION_ID: "session-123",
        },
      },
    );
    assert.equal(emptyContextResult.status, 0, emptyContextResult.error?.message ?? emptyContextResult.stderr ?? "");
    assert.doesNotMatch(await readInitialPrompt(await readFile(calls, "utf8")), /Context:/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("spawn-worker places Pi in Horde's layout without changing focus", async () => {
  const { root, fakeBin } = await fixture();
  const calls = join(root, "calls");
  const received = join(root, "received");
  const existingBranch = join(root, "existing-branch");
  const worktree = join(root, "repo-042-implement-widget");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(worktree));

  await executable(join(fakeBin, "tickets"), "#!/bin/sh\nexit 0\n");
  await executable(join(fakeBin, "git"), `#!/bin/sh
case "$*" in
  "branch --show-current") echo main ;;
  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}") echo origin/main ;;
  "rev-parse --path-format=absolute --git-common-dir") echo /work/repo/.git ;;
  show-ref*) test -f ${JSON.stringify(existingBranch)} ;;
  ls-remote*) exit 1 ;;
  *) echo abc123 ;;
esac
`);
  await executable(join(fakeBin, "repos"), `#!/bin/sh
printf 'repos %s\\n' "$*" >> ${JSON.stringify(calls)}
echo "Creating worktree..." >&2
echo "setup output"
echo ${JSON.stringify(worktree)}
`);
  await executable(join(fakeBin, "pi"), `#!/bin/sh
[ -z "\${PI_ORCHESTRATION_SESSION_ID+x}" ] || exit 3
[ "$PI_PARENT_ORCHESTRATION_SESSION_ID" = session-123 ] || exit 4
printf '%s' "$1" > ${JSON.stringify(received)}
`);
  const env = {
    ...process.env,
    PATH: `${fakeBin}:${process.env.PATH}`,
    TMPDIR: root,
    SHELL: "/usr/local/bin/fish",
    HC_TERMINAL_ID: "t4",
    PI_ORCHESTRATION_SESSION_ID: "session-123",
  };
  const launcherOf = (log: string) => {
    const match = log.match(/<(\/tmp\/pi-worker\.[A-Za-z0-9]+)>/);
    assert.ok(match, log);
    return match[1];
  };
  const normalize = (log: string) =>
    log.replace(launcherOf(log), "LAUNCHER").replace(/sp[0-9a-f]{32}/g, "SPACE").replace(/tb[0-9a-f]{32}/g, "TAB");
  const launch = (space: string) =>
    `hc <run> <--bg> <--keep> <--no-parent> <--json> <--cwd> <${worktree}> <--label> <herdr.space=${space}> <--label> <herdr.tab=TAB> ` +
    "<--> </usr/local/bin/fish> <-lic> <command $argv[2..]; exec $argv[1] -li> </usr/local/bin/fish> <bash> <LAUNCHER>\n";
  const place = (space: string, name?: string) =>
    `hc-layout <place> <t9> <--space> <${space}> <--tab> <TAB> <--folder> <${worktree}>${name ? ` <--space-name> <${name}>` : ""}\n`;

  try {
    // A new worker gets a new space, placed and named in the layout.
    await fakeCore(fakeBin, { calls });
    const result = spawnSync(spawnWorker, ["042-implement-widget", "--context", "Keep API stable."], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    let log = await readFile(calls, "utf8");
    const launcher = launcherOf(log);
    assert.equal(
      normalize(log),
      "hc-layout <find> <t4>\n" +
        "repos stack --no-tmux 042-implement-widget\n" +
        "hc-layout <get>\n" +
        launch("SPACE") +
        place("SPACE", "repo@042-implement-widget"),
    );
    assert.doesNotMatch(log, /horde|focus/);
    const launched = spawnSync("bash", [launcher], { encoding: "utf8", env });
    assert.equal(launched.status, 0, launched.stderr);
    await assert.rejects(stat(launcher), { code: "ENOENT" });
    assert.equal(
      await readFile(received, "utf8"),
      "/skill:ticket-worker \n\nTicket: 042-implement-widget\nWorker identity: repo@042-implement-widget\nPR base: main\n\nContext:\nKeep API stable.",
    );

    // A recovered worker reuses its branch and gets a new tab in its space.
    await rm(calls);
    await writeFile(existingBranch, "");
    await fakeCore(fakeBin, {
      calls,
      spaces: [{ id: "sp1", name: "repo@main", tabs: [] }, { id: "sp2", name: "repo@042-implement-widget", tabs: [] }],
    });
    const recovered = spawnSync(spawnWorker, ["042-implement-widget"], { encoding: "utf8", env, input: "" });
    assert.equal(recovered.status, 0, recovered.stderr);
    log = await readFile(calls, "utf8");
    assert.equal(
      normalize(log),
      "hc-layout <find> <t4>\nrepos work --no-tmux 042-implement-widget\nhc-layout <get>\n" + launch("sp2") + place("sp2"),
    );
    await rm(launcherOf(log));

    // A failed launch removes the launcher and places nothing.
    await rm(calls);
    const failed = spawnSync(spawnWorker, ["042-implement-widget"], {
      encoding: "utf8", env: { ...env, FAIL_DISPATCH: "1" }, input: "",
    });
    assert.equal(failed.status, 1, failed.stderr);
    log = await readFile(calls, "utf8");
    await assert.rejects(stat(launcherOf(log)), { code: "ENOENT" });
    assert.doesNotMatch(log, /place/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("spawn-worker uses non-empty piped stdin as context", async () => {
  const { root, fakeBin } = await fixture();
  const calls = join(root, "calls");
  const sessionCreated = join(root, "session-created");

  await executable(join(fakeBin, "tickets"), "#!/bin/sh\nexit 0\n");
  await executable(
    join(fakeBin, "git"),
    "#!/bin/sh\ncase \"$*\" in\n  \"branch --show-current\") printf 'main\\n' ;;\n  \"rev-parse --abbrev-ref --symbolic-full-name @{upstream}\") printf 'origin/main\\n' ;;\n  \"rev-parse HEAD\"|\"rev-parse @{upstream}\") printf 'abc123\\n' ;;\n  \"rev-parse --path-format=absolute --git-common-dir\") printf '/work/repo/.git\\n' ;;\nesac\n",
  );
  await executable(join(fakeBin, "repos"), `#!/bin/sh\ntouch ${JSON.stringify(sessionCreated)}\npwd\n`);
  await fakeCore(fakeBin, { calls });

  try {
    const result = spawnSync(
      spawnWorker,
      ["ticket-one"],
      {
        encoding: "utf8",
        input: "  Prefer the existing adapter.\nKeep the constructor.  \n",
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH}`,
          HC_TERMINAL_ID: "t4",
          PI_ORCHESTRATION_SESSION_ID: "session-123",
        },
      },
    );

    assert.equal(result.status, 0, result.error?.message ?? result.stderr ?? "");
    assert.match(
      await readInitialPrompt(await readFile(calls, "utf8")),
      /\n\nContext:\nPrefer the existing adapter\.\nKeep the constructor\.$/,
    );

    await rm(calls, { force: true });
    await rm(sessionCreated, { force: true });
    const emptyContextResult = spawnSync(
      spawnWorker,
      ["ticket-one"],
      {
        encoding: "utf8",
        input: "  \n",
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH}`,
          HC_TERMINAL_ID: "t4",
          PI_ORCHESTRATION_SESSION_ID: "session-123",
        },
      },
    );
    assert.equal(emptyContextResult.status, 0, emptyContextResult.error?.message ?? emptyContextResult.stderr ?? "");
    assert.doesNotMatch(await readInitialPrompt(await readFile(calls, "utf8")), /Context:/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("spawn-worker delivers long context without sending it through terminal input", async () => {
  for (const input of ["argument", "stdin"] as const) {
    const { root, fakeBin } = await fixture();
    const created = join(root, "created");
    const commandFile = join(root, "command");
    const received = join(root, "received");
    const context = "Steering: keep café labels. 'quoted' \"text\" $HOME $(false) `false` \\path\n".repeat(20);
    await executable(join(fakeBin, "tickets"), "#!/bin/sh\nexit 0\n");
    await executable(join(fakeBin, "git"), `#!/bin/sh
case "$*" in
  "branch --show-current") echo main ;;
  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}") echo origin/main ;;
  "rev-parse --path-format=absolute --git-common-dir") echo /work/repo/.git ;;
  show-ref*|ls-remote*) exit 1 ;;
  *) echo abc123 ;;
esac
`);
    await executable(join(fakeBin, "repos"), `#!/bin/sh\ntouch ${JSON.stringify(created)}\npwd\n`);
    await fakeCore(fakeBin, { command: commandFile });
    await executable(join(fakeBin, "pi"), `#!/bin/sh
[ -z "\${PI_ORCHESTRATION_SESSION_ID+x}" ] || exit 3
[ "$PI_PARENT_ORCHESTRATION_SESSION_ID" = session-123 ] || exit 4
[ "$#" = 1 ] || exit 5
printf '%s' "$1" > ${JSON.stringify(received)}
`);
    const env = {
      ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, TMPDIR: root,
      PI_ORCHESTRATION_SESSION_ID: "session-123", HC_TERMINAL_ID: "t4",
    };
    try {
      // Exercise both context input forms. Run the terminal command only after the
      // spawner exits, as the real pane does during shell startup.
      const result = spawnSync(spawnWorker, input === "argument" ? ["ticket-one", "--context", context] : ["ticket-one"], {
        encoding: "utf8", env, input: input === "stdin" ? context : "",
      });
      assert.equal(result.status, 0, result.stderr);
      const command = await readFile(commandFile, "utf8");
      assert.ok(Buffer.byteLength(command) < 1024, `${input}: terminal command is ${Buffer.byteLength(command)} bytes`);
      assert.match(command, /^bash \/tmp\/pi-worker\.[A-Za-z0-9]+$/);
      const launcher = command.slice("bash ".length);
      assert.equal((await stat(launcher)).mode & 0o777, 0o600);
      const launched = spawnSync("fish", ["--no-config", "-c", command], { encoding: "utf8", env });
      assert.equal(launched.status, 0, launched.stderr);
      await assert.rejects(stat(launcher), { code: "ENOENT" });
      assert.equal(await readFile(received, "utf8"),
        "/skill:ticket-worker \n\nTicket: ticket-one\nWorker identity: repo@ticket-one\nPR base: main\n\nContext:\n" + context.trim());

      const failed = spawnSync(spawnWorker, ["ticket-one"], {
        encoding: "utf8", env: { ...env, FAIL_DISPATCH: "7" }, input: "",
      });
      assert.equal(failed.status, 7, failed.stderr);
      const failedCommand = await readFile(commandFile, "utf8");
      await assert.rejects(stat(failedCommand.slice("bash ".length)), { code: "ENOENT" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("spawn-worker --branch hands off a task without a ticket", async () => {
  for (const input of ["argument", "stdin"] as const) {
    const { root, fakeBin } = await fixture();
    const calls = join(root, "calls");
    const sessionCreated = join(root, "session-created");
    await executable(join(fakeBin, "tickets"), `#!/bin/sh\nprintf 'tickets %s\\n' "$*" >> ${JSON.stringify(calls)}\nexit 1\n`);
    await executable(join(fakeBin, "git"), `#!/bin/sh
case "$*" in
  "branch --show-current") echo main ;;
  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}") echo origin/main ;;
  "rev-parse --path-format=absolute --git-common-dir") echo /work/repo/.git ;;
  show-ref*|ls-remote*) exit 1 ;;
  *) echo abc123 ;;
esac
`);
    await executable(
      join(fakeBin, "repos"),
      `#!/bin/sh\nprintf 'repos %s\\n' "$*" >> ${JSON.stringify(calls)}\ntouch ${JSON.stringify(sessionCreated)}\npwd\n`,
    );
    await fakeCore(fakeBin, { calls });

    try {
      const task = "Make the cache server wait for its Pod Identity association.\nKeep the PR a draft.";
      const result = spawnSync(
        spawnWorker,
        input === "argument" ? ["--branch", "fcc-1619/pod-identity", "--task", `  ${task}  `] : ["--branch", "fcc-1619/pod-identity"],
        {
          encoding: "utf8",
          input: input === "stdin" ? `\n${task}\n` : "Piped text must be ignored.\n",
          env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, HC_TERMINAL_ID: "t4", PI_ORCHESTRATION_SESSION_ID: "session-123" },
        },
      );

      assert.equal(result.status, 0, result.stderr);
      const log = await readFile(calls, "utf8");
      assert.doesNotMatch(log, /^tickets /m);
      assert.match(log, /^repos stack --no-tmux fcc-1619\/pod-identity$/m);
      assert.equal(
        await readInitialPrompt(log),
        "/skill:ticket-worker \n\nBranch: fcc-1619/pod-identity\nWorker identity: repo@fcc-1619-pod-identity\nPR base: main\n\n" +
          `Task:\n${task}`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("spawn-worker --repo stacks the worker on another checkout's landing branch", async () => {
  const { root, fakeBin } = await fixture();
  const calls = join(root, "calls");
  const otherRepo = join(root, "other-repo");
  const sessionCreated = join(root, "session-created");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(otherRepo));
  await executable(join(fakeBin, "git"), `#!/bin/sh
case "$*" in
  "branch --show-current") [ "$PWD" = ${JSON.stringify(otherRepo)} ] && echo develop ;;
  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}") echo origin/develop ;;
  "rev-parse --path-format=absolute --git-common-dir") echo "$PWD/.git" ;;
  show-ref*|ls-remote*) exit 1 ;;
  *) echo abc123 ;;
esac
`);
  await executable(
    join(fakeBin, "repos"),
    `#!/bin/sh\nprintf 'repos %s in %s\\n' "$*" "$PWD" >> ${JSON.stringify(calls)}\ntouch ${JSON.stringify(sessionCreated)}\npwd\n`,
  );
  await fakeCore(fakeBin, { calls });

  try {
    const result = spawnSync(spawnWorker, ["--branch", "fix-cache", "--repo", otherRepo, "--task", "Fix the cache."], {
      encoding: "utf8",
      cwd: root,
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, HC_TERMINAL_ID: "t4", PI_ORCHESTRATION_SESSION_ID: "session-123" },
    });

    assert.equal(result.status, 0, result.stderr);
    const log = await readFile(calls, "utf8");
    assert.match(log, new RegExp(`^repos stack --no-tmux fix-cache in ${otherRepo}$`, "m"));
    assert.equal(
      await readInitialPrompt(log),
      "/skill:ticket-worker \n\nBranch: fix-cache\nWorker identity: other-repo@fix-cache\nPR base: develop\n\nTask:\nFix the cache.",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("spawn-worker rejects invalid handoffs before calling dependencies", async () => {
  const { root, fakeBin } = await fixture();
  const called = join(root, "called");
  for (const command of ["git", "tickets", "repos", "hc", "hc-layout"]) {
    await executable(join(fakeBin, command), `#!/bin/sh\ntouch ${JSON.stringify(called)}\n`);
  }
  const source = spawnWorker;

  try {
    const cases = [
      { args: [] as string[], sessionId: "session-123" },
      { args: ["one", "two"], sessionId: "session-123" },
      { args: ["one"], sessionId: undefined },
      { args: ["--branch"], sessionId: "session-123" },
      { args: ["--branch", "fix-cache"], sessionId: "session-123" },
      { args: ["--branch", "fix-cache", "--task", "  "], sessionId: "session-123" },
      { args: ["--branch", "fix-cache", "--context", "Fix it."], sessionId: "session-123" },
      { args: ["--branch", "--task", "Fix it."], sessionId: "session-123" },
      { args: ["--repo"], sessionId: "session-123" },
      { args: ["one", "--repo"], sessionId: "session-123" },
      { args: ["--repo", "/nonexistent/spawn-worker-repo", "one"], sessionId: "session-123" },
      { args: ["--repo", root, "--repo", root, "one"], sessionId: "session-123" },
      { args: ["--model"], sessionId: "session-123" },
      { args: ["--model", "--repo", root, "one"], sessionId: "session-123" },
      { args: ["--model", "a", "--model", "b", "one"], sessionId: "session-123" },
    ];
    for (const fixtureCase of cases) {
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` };
      if (fixtureCase.sessionId === undefined) delete env.PI_ORCHESTRATION_SESSION_ID;
      else env.PI_ORCHESTRATION_SESSION_ID = fixtureCase.sessionId;
      const result = spawnSync(source, fixtureCase.args, { encoding: "utf8", env });
      assert.equal(result.status, 2);
    }
    await assert.rejects(readFile(called));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("spawn-worker rejects an unpublished landing branch before creating a worker", async () => {
  const cases = [
    {
      git: "#!/bin/sh\ncase \"$*\" in\n  \"branch --show-current\") printf 'integration/epic\\n' ;;\n  *) exit 1 ;;\nesac\n",
      error: /track a same-named remote branch/,
    },
    {
      git: "#!/bin/sh\ncase \"$*\" in\n  \"branch --show-current\") printf 'integration/epic\\n' ;;\n  \"rev-parse --abbrev-ref --symbolic-full-name @{upstream}\") printf 'origin/integration/epic\\n' ;;\n  \"rev-parse HEAD\") printf 'local-sha\\n' ;;\n  \"rev-parse @{upstream}\") printf 'remote-sha\\n' ;;\nesac\n",
      error: /exactly match its upstream/,
    },
  ];

  for (const fixtureCase of cases) {
    const { root, fakeBin } = await fixture();
    const called = join(root, "called");
    await executable(join(fakeBin, "git"), fixtureCase.git);
    for (const command of ["tickets", "repos", "hc", "hc-layout"]) {
      await executable(join(fakeBin, command), `#!/bin/sh\ntouch ${JSON.stringify(called)}\n`);
    }

    try {
      const result = spawnSync(
        spawnWorker,
        ["one"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH}`,
            PI_ORCHESTRATION_SESSION_ID: "session-123",
          },
        },
      );

      assert.equal(result.status, 2);
      assert.match(result.stderr, fixtureCase.error);
      await assert.rejects(readFile(called));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("spawn-worker rejects a detached HEAD before creating a worker", async () => {
  const { root, fakeBin } = await fixture();
  const called = join(root, "called");
  await executable(join(fakeBin, "git"), "#!/bin/sh\nexit 0\n");
  for (const command of ["tickets", "repos", "hc", "hc-layout"]) {
    await executable(join(fakeBin, command), `#!/bin/sh\ntouch ${JSON.stringify(called)}\n`);
  }

  try {
    const result = spawnSync(
      spawnWorker,
      ["one"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH}`,
          PI_ORCHESTRATION_SESSION_ID: "session-123",
        },
      },
    );

    assert.equal(result.status, 2);
    assert.match(result.stderr, /requires a named current Git branch/);
    await assert.rejects(readFile(called));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// A Herdr server that repos autostarted from an orchestrator's shell
// restored nine saved sessions with that orchestrator's role.
test("spawn-worker refuses a terminal outside Horde's layout before creating a worktree", async () => {
  const { root, fakeBin } = await fixture();
  const called = join(root, "called");
  await executable(join(fakeBin, "tickets"), "#!/bin/sh\nexit 0\n");
  await executable(join(fakeBin, "git"), `#!/bin/sh
case "$*" in
  "branch --show-current") echo main ;;
  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}") echo origin/main ;;
  *) echo abc123 ;;
esac
`);
  await fakeCore(fakeBin);
  for (const command of ["repos", "hc"]) {
    await executable(join(fakeBin, command), `#!/bin/sh\ntouch ${JSON.stringify(called)}\n`);
  }

  try {
    // No herdr-core terminal, or one the layout doesn't show (such as one on another machine).
    for (const extra of [{}, { HC_TERMINAL_ID: "t2" }]) {
      const result = spawnSync(spawnWorker, ["ticket-one"], {
        encoding: "utf8",
        input: "",
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, PI_ORCHESTRATION_SESSION_ID: "session-123", ...extra },
      });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /must run in a herdr-core terminal in Horde's layout/);
      await assert.rejects(readFile(called));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("spawn-worker gives repos no orchestration role to hand on", async () => {
  const { root, fakeBin } = await fixture();
  const created = join(root, "created");
  const reposEnvironment = join(root, "repos-environment");
  const names = [
    "PI_ORCHESTRATION_SESSION_ID", "PI_PARENT_ORCHESTRATION_SESSION_ID",
    "OPENCODE_ORCHESTRATION_SESSION_ID", "OPENCODE_PARENT_ORCHESTRATION_SESSION_ID",
  ];
  await executable(join(fakeBin, "tickets"), "#!/bin/sh\nexit 0\n");
  await executable(join(fakeBin, "git"), `#!/bin/sh
case "$*" in
  "branch --show-current") echo main ;;
  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}") echo origin/main ;;
  "rev-parse --path-format=absolute --git-common-dir") echo /work/repo/.git ;;
  show-ref*|ls-remote*) exit 1 ;;
  *) echo abc123 ;;
esac
`);
  await executable(join(fakeBin, "repos"), `#!/bin/sh
${names.map((name) => `printf '%s=%s\\n' ${name} "\${${name}-unset}" >> ${JSON.stringify(reposEnvironment)}`).join("\n")}
touch ${JSON.stringify(created)}
pwd
`);
  await fakeCore(fakeBin);

  try {
    const result = spawnSync(spawnWorker, ["ticket-one"], {
      encoding: "utf8",
      input: "",
      env: {
        ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, TMPDIR: root, HC_TERMINAL_ID: "t4",
        ...Object.fromEntries(names.map((name) => [name, name === "PI_ORCHESTRATION_SESSION_ID" ? "session-123" : "inherited"])),
        OPENCODE_ORCHESTRATION_SESSION_ID: "",
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(reposEnvironment, "utf8"), names.map((name) => `${name}=unset\n`).join(""));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Writes an agent directory whose roles.json configures the worker role.
async function agentWithWorkerModels(root: string, worker: { default?: string; eligible?: string[] } | undefined): Promise<string> {
  const { mkdir } = await import("node:fs/promises");
  const agentDir = join(root, "agent");
  await mkdir(agentDir, { recursive: true });
  if (worker) await writeFile(join(agentDir, "roles.json"), JSON.stringify({ worker }));
  return agentDir;
}

test("spawn-worker launches Pi on the named eligible model, else the worker default", async () => {
  const cases = [
    { args: ["--model", "claude-fable-5-2", "ticket-one"], model: "claude-bridge/claude-fable-5-2" },
    { args: ["ticket-one"], model: "claude-bridge/claude-opus-5-5" },
  ];
  for (const fixtureCase of cases) {
    const { root, fakeBin } = await fixture();
    const created = join(root, "created");
    const commandFile = join(root, "command");
    const received = join(root, "received");
    const agentDir = await agentWithWorkerModels(root, {
      default: "claude-bridge/claude-opus-5-5",
      eligible: ["claude-bridge/claude-fable-5-2"],
    });
    await executable(join(fakeBin, "tickets"), "#!/bin/sh\nexit 0\n");
    await executable(join(fakeBin, "git"), `#!/bin/sh
case "$*" in
  "branch --show-current") echo main ;;
  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}") echo origin/main ;;
  "rev-parse --path-format=absolute --git-common-dir") echo /work/repo/.git ;;
  show-ref*|ls-remote*) exit 1 ;;
  *) echo abc123 ;;
esac
`);
    await executable(join(fakeBin, "repos"), `#!/bin/sh\ntouch ${JSON.stringify(created)}\npwd\n`);
    await fakeCore(fakeBin, { command: commandFile });
    await executable(join(fakeBin, "pi"), `#!/bin/sh
[ "$#" = 3 ] && [ "$1" = --model ] || exit 5
printf '%s\\n%s' "$2" "$3" > ${JSON.stringify(received)}
`);
    const env = {
      ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, TMPDIR: root,
      HC_TERMINAL_ID: "t4", PI_ORCHESTRATION_SESSION_ID: "session-123", PI_CODING_AGENT_DIR: agentDir,
    };

    try {
      const result = spawnSync(spawnWorker, fixtureCase.args, { encoding: "utf8", env, input: "" });
      assert.equal(result.status, 0, result.stderr);
      const launched = spawnSync("fish", ["--no-config", "-c", await readFile(commandFile, "utf8")], { encoding: "utf8", env });
      assert.equal(launched.status, 0, launched.stderr);
      assert.equal(
        await readFile(received, "utf8"),
        `${fixtureCase.model}\n/skill:ticket-worker \n\nTicket: ticket-one\nWorker identity: repo@ticket-one\nPR base: main`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("spawn-worker --list-models prints eligible model names without providers", async () => {
  const { root } = await fixture();
  try {
    const agentDir = await agentWithWorkerModels(root, {
      default: "claude-bridge/claude-opus-5-5",
      eligible: ["claude-bridge/claude-opus-5-5", "openai-codex/gpt-6.1-sol"],
    });
    const result = spawnSync(spawnWorker, ["--list-models"], {
      encoding: "utf8",
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "claude-opus-5-5 (default)\ngpt-6.1-sol\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("spawn-worker rejects a model that does not name exactly one eligible model", async () => {
  const cases = [
    { worker: { eligible: ["claude-bridge/claude-opus-5-5"] }, model: "claude-sonnet-5-5", error: /not an eligible worker model; eligible: claude-opus-5-5/ },
    { worker: { eligible: ["claude-bridge/claude-opus-5-5"] }, model: "claude-bridge/claude-opus-5-5", error: /not an eligible worker model/ },
    { worker: { eligible: ["claude-bridge/claude-opus-5-5", "amazon-bedrock/claude-opus-5-5"] }, model: "claude-opus-5-5", error: /more than one eligible model/ },
    { worker: undefined, model: "claude-opus-5-5", error: /eligible: none/ },
    { worker: { eligible: ["claude-bridge/claude-opus-5-5"] }, model: "claude-opus-5-5", harness: "opencode", error: /only Pi workers/ },
  ];
  for (const fixtureCase of cases) {
    const { root, fakeBin } = await fixture();
    const called = join(root, "called");
    for (const command of ["git", "tickets", "repos", "hc", "hc-layout"]) {
      await executable(join(fakeBin, command), `#!/bin/sh\ntouch ${JSON.stringify(called)}\n`);
    }
    try {
      const agentDir = await agentWithWorkerModels(root, fixtureCase.worker);
      const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, PI_CODING_AGENT_DIR: agentDir };
      delete env.PI_ORCHESTRATION_SESSION_ID;
      delete env.OPENCODE_ORCHESTRATION_SESSION_ID;
      env[fixtureCase.harness === "opencode" ? "OPENCODE_ORCHESTRATION_SESSION_ID" : "PI_ORCHESTRATION_SESSION_ID"] = "session-123";
      const result = spawnSync(spawnWorker, ["--model", fixtureCase.model, "one"], { encoding: "utf8", env });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, fixtureCase.error);
      await assert.rejects(readFile(called));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("spawn-worker resumes, in its own session, a worker whose Pi exited owing its handoff, and leaves a running one alone", async () => {
  const { root, fakeBin } = await fixture();
  const calls = join(root, "calls");
  await executable(join(fakeBin, "tickets"), "#!/bin/sh\nexit 0\n");
  await executable(join(fakeBin, "git"), `#!/bin/sh
case "$*" in
  "branch --show-current") echo main ;;
  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}") echo origin/main ;;
  "rev-parse --path-format=absolute --git-common-dir") echo /work/repo/.git ;;
  show-ref*) exit 0 ;;
  *) echo abc123 ;;
esac
`);
  await executable(join(fakeBin, "repos"), `#!/bin/sh\nprintf 'repos %s\\n' "$*" >> ${JSON.stringify(calls)}\npwd\n`);
  await fakeCore(fakeBin, { calls });
  const stateRoot = join(root, "state");
  const orchestration = join(stateRoot, "session-123");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(orchestration, "direction"), { recursive: true });
  await writeFile(join(orchestration, "worker-one.json"), JSON.stringify({
    version: 2, orchestrationId: "session-123", workerSessionId: "worker-one", revision: 1, branch: "042-widget", watchedPrs: [],
    gitCommonDir: "/work/repo/.git",
  }));
  await writeFile(join(orchestration, "direction", "worker-one.json"), JSON.stringify({
    version: 1, orchestrationId: "session-123", workerSessionId: "worker-one", branch: "042-widget",
    director: "orchestrator", since: Date.parse("2026-12-18T10:00:00Z"), by: "orchestrator", handoffOwed: true,
  }));
  const env = {
    ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, TMPDIR: root, HC_TERMINAL_ID: "t4",
    PI_ORCHESTRATION_SESSION_ID: "session-123", PI_PR_WATCH_STATE_DIR: stateRoot,
  };
  try {
    // Its Pi still runs (a live process holds the worker's role): nothing starts.
    await mkdir(join(orchestration, "holders"), { recursive: true });
    await writeFile(join(orchestration, "holders", "worker-worker-one.json"), JSON.stringify({ version: 1, pid: process.pid, token: "t", sessionId: "worker-one", claimedAt: 1 }));
    const running = spawnSync(spawnWorker, ["042-widget"], { encoding: "utf8", env });
    assert.equal(running.status, 3, running.stderr);
    assert.match(running.stderr, /handoff has not arrived yet\. Its Pi is running and sends it on its next run\./);
    await assert.rejects(readFile(calls));

    // Its Pi exited, leaving a claim nobody holds: the same session is resumed, linked to this orchestration.
    await writeFile(join(orchestration, "holders", "worker-worker-one.json"), JSON.stringify({ version: 1, pid: 2 ** 30, token: "t", sessionId: "worker-one", claimedAt: 1 }));
    const resumed = spawnSync(spawnWorker, ["042-widget"], { encoding: "utf8", env });
    assert.equal(resumed.status, 0, resumed.stderr);
    const log = await readFile(calls, "utf8");
    assert.match(log, /^repos work --no-tmux 042-widget$/m, "it reuses the worktree");
    const launcher = log.match(/<(\/[^>]*pi-worker\.[A-Za-z0-9]+)>/)?.[1];
    assert.ok(launcher, "launched through spawn-worker's own launcher");
    const script = await readFile(launcher, "utf8");
    await rm(launcher, { force: true });
    assert.match(script, /^export PI_PARENT_ORCHESTRATION_SESSION_ID=session-123$/m);
    // No message of its own: the worker's PR Watch asks for the handoff, once.
    assert.match(script, /^exec pi --session worker-one$/m);
    assert.doesNotMatch(script, /ticket-worker/, "the session keeps its ticket; it is not handed it again");

    // The same branch's owed worker in another repo is refused, never resumed here.
    await writeFile(calls, "");
    await writeFile(join(orchestration, "worker-one.json"), JSON.stringify({
      version: 2, orchestrationId: "session-123", workerSessionId: "worker-one", revision: 1, branch: "042-widget", watchedPrs: [],
      gitCommonDir: "/work/other-repo/.git",
    }));
    const elsewhere = spawnSync(spawnWorker, ["042-widget"], { encoding: "utf8", env });
    assert.equal(elsewhere.status, 3, elsewhere.stderr);
    assert.match(elsewhere.stderr, /handoff has not arrived yet\. It works in \/work\/other-repo; resume it with spawn-worker from there\./);
    assert.doesNotMatch(await readFile(calls, "utf8"), /repos|hc /, "nothing was started");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("spawn-worker refuses to restart a worker the user is hands-on with, before touching anything", async () => {
  const { root, fakeBin } = await fixture();
  const called = join(root, "called");
  for (const command of ["git", "tickets", "repos", "hc", "hc-layout"]) {
    await executable(join(fakeBin, command), `#!/bin/sh\ntouch ${JSON.stringify(called)}\n`);
  }
  const stateRoot = join(root, "state");
  const orchestration = join(stateRoot, "session-123");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(join(orchestration, "direction"), { recursive: true }));
  await writeFile(join(orchestration, "worker-one.json"), JSON.stringify({
    version: 2, orchestrationId: "session-123", workerSessionId: "worker-one", revision: 1, branch: "042-widget", watchedPrs: [],
  }));
  await writeFile(join(orchestration, "direction", "worker-one.json"), JSON.stringify({
    version: 1, orchestrationId: "session-123", workerSessionId: "worker-one", branch: "042-widget",
    director: "user", since: Date.parse("2026-12-18T10:00:00Z"), by: "worker",
  }));
  try {
    const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, PI_ORCHESTRATION_SESSION_ID: "session-123", PI_PR_WATCH_STATE_DIR: stateRoot };
    const refused = spawnSync(spawnWorker, ["042-widget"], { encoding: "utf8", env });
    assert.equal(refused.status, 3, refused.stderr);
    assert.match(refused.stderr, /The user is hands-on with worker 042-widget, directing it since 2026-12-18T10:00:00Z/);
    await assert.rejects(readFile(called));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
