import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const functionsDir = resolve(import.meta.dirname, "../../../../.config/fish/functions");
const spawnWorker = resolve(import.meta.dirname, "../../../../.agents/skills/orchestrator/scripts/spawn-worker");
for (const name of [
  "HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID",
  "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE", "TMUX",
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

// A legacy Herdr pane (HERDR_ENV=1): once repos has opened the worker's
// Managed Workspace, spawn-worker runs the launcher in its first pane.
async function legacyHerdr(
  fakeBin: string,
  workspace: { label: string; created: string },
  record: { calls?: string; command?: string } = {},
): Promise<void> {
  const log = record.calls
    ? `printf 'herdr' >> ${JSON.stringify(record.calls)}
for arg in "$@"; do printf ' <%s>' "$arg" >> ${JSON.stringify(record.calls)}; done
printf '\\n' >> ${JSON.stringify(record.calls)}
`
    : "";
  const command = record.command ? `printf '%s' "$4" > ${JSON.stringify(record.command)}; ` : "";
  await executable(join(fakeBin, "herdr"), `#!/bin/sh
${log}case "$1 $2" in
  "workspace list")
    if [ -f ${JSON.stringify(workspace.created)} ]; then
      echo '{"result":{"workspaces":[{"workspace_id":"w1","label":${JSON.stringify(workspace.label)}}]}}'
    else echo '{"result":{"workspaces":[]}}'; fi ;;
  "pane list") echo '{"result":{"panes":[{"workspace_id":"w1","pane_id":"w1:p1"}]}}' ;;
  "pane run") ${command}exit "\${FAIL_DISPATCH:-0}" ;;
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
  const match = calls.match(/<bash (\/tmp\/pi-worker\.[A-Za-z0-9]+)>/);
  assert.ok(match, "Pi launch command must contain only a short launcher path");
  const launcher = match[1];
  const { root, fakeBin } = await fixture();
  try {
    assert.equal((await stat(launcher)).mode & 0o777, 0o600);
    await executable(join(fakeBin, "pi"), `#!/bin/sh
[ -z "\${PI_ORCHESTRATION_SESSION_ID+x}" ] || exit 3
[ -z "\${OPENCODE_ORCHESTRATION_SESSION_ID+x}" ] || exit 6
[ -z "\${PI_LAUNCH_ORCHESTRATION_SESSION_ID+x}" ] || exit 7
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
        PI_LAUNCH_ORCHESTRATION_SESSION_ID: "outer-launch",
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

test("orchestrate-pi launches Pi with a fresh UUID launch request and forwards every Pi argument", async () => {
  const { root, fakeBin } = await fixture();
  const output = join(root, "pi-output");
  await executable(join(fakeBin, "uuidgen"), "#!/bin/sh\nprintf '123e4567-e89b-12d3-a456-426614174000\\n'\n");
  await executable(
    join(fakeBin, "pi"),
    `#!/bin/sh\nprintf '%s\\n' "$PI_LAUNCH_ORCHESTRATION_SESSION_ID" > ${JSON.stringify(output)}\n[ -z "\${OPENCODE_ORCHESTRATION_SESSION_ID+x}" ] || exit 3\n[ -z "\${OPENCODE_PARENT_ORCHESTRATION_SESSION_ID+x}" ] || exit 4\n[ -z "\${OPENCODE_LAUNCH_ORCHESTRATION_SESSION_ID+x}" ] || exit 6\nprintf '%s\\n' "$@" >> ${JSON.stringify(output)}\n`,
  );

  try {
    const result = spawnSync(
      "fish",
      [
        "--no-config",
        "-c",
        "source $argv[1]; orchestrate-pi $argv[2..-1]",
        join(functionsDir, "orchestrate-pi.fish"),
        "--model",
        "test-model",
        "hello world",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH}`,
          OPENCODE_ORCHESTRATION_SESSION_ID: "outer-opencode",
          OPENCODE_PARENT_ORCHESTRATION_SESSION_ID: "outer-opencode-parent",
          OPENCODE_LAUNCH_ORCHESTRATION_SESSION_ID: "outer-opencode-launch",
        },
      },
    );

    assert.equal(result.status, 0, result.error?.message ?? result.stderr ?? "");
    assert.equal(
      await readFile(output, "utf8"),
      "123e4567-e89b-12d3-a456-426614174000\n--model\ntest-model\nhello world\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("orchestrate-opencode launches OpenCode with a fresh UUID launch request and forwards every OpenCode argument", async () => {
  const { root, fakeBin } = await fixture();
  const output = join(root, "opencode-output");
  await executable(join(fakeBin, "uuidgen"), "#!/bin/sh\nprintf '123e4567-e89b-12d3-a456-426614174000\\n'\n");
  await executable(
    join(fakeBin, "opencode"),
    `#!/bin/sh\nprintf '%s\\n' "$OPENCODE_LAUNCH_ORCHESTRATION_SESSION_ID" > ${JSON.stringify(output)}\n[ -z "\${PI_ORCHESTRATION_SESSION_ID+x}" ] || exit 3\n[ -z "\${PI_PARENT_ORCHESTRATION_SESSION_ID+x}" ] || exit 4\n[ -z "\${PI_LAUNCH_ORCHESTRATION_SESSION_ID+x}" ] || exit 6\nprintf '%s\\n' "$@" >> ${JSON.stringify(output)}\n`,
  );

  try {
    const result = spawnSync(
      "fish",
      [
        "--no-config",
        "-c",
        "source $argv[1]; orchestrate-opencode $argv[2..-1]",
        join(functionsDir, "orchestrate-opencode.fish"),
        "--model",
        "test-model",
        "hello world",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH}`,
          PI_ORCHESTRATION_SESSION_ID: "outer-pi",
          PI_PARENT_ORCHESTRATION_SESSION_ID: "outer-pi-parent",
          PI_LAUNCH_ORCHESTRATION_SESSION_ID: "outer-pi-launch",
        },
      },
    );

    assert.equal(result.status, 0, result.error?.message ?? result.stderr ?? "");
    assert.equal(
      await readFile(output, "utf8"),
      "123e4567-e89b-12d3-a456-426614174000\n--standalone\n--model\ntest-model\nhello world\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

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
  await executable(join(fakeBin, "repos"), `#!/bin/sh\ntouch ${JSON.stringify(created)}\n`);
  await legacyHerdr(fakeBin, { label: "repo@ticket-one", created }, { command: commandFile });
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
    HERDR_ENV: "1",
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

test("orchestrate-pi does not start Pi when UUID generation fails", async () => {
  const { root, fakeBin } = await fixture();
  const piRan = join(root, "pi-ran");
  await executable(join(fakeBin, "uuidgen"), "#!/bin/sh\nexit 1\n");
  await executable(join(fakeBin, "pi"), `#!/bin/sh\ntouch ${JSON.stringify(piRan)}\n`);

  try {
    const result = spawnSync(
      "fish",
      ["--no-config", "-c", "source $argv[1]; orchestrate-pi", join(functionsDir, "orchestrate-pi.fish")],
      { encoding: "utf8", env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` } },
    );

    assert.notEqual(result.status, 0);
    await assert.rejects(readFile(piRan));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("orchestrate-opencode does not start OpenCode when UUID generation fails", async () => {
  const { root, fakeBin } = await fixture();
  const opencodeRan = join(root, "opencode-ran");
  await executable(join(fakeBin, "uuidgen"), "#!/bin/sh\nexit 1\n");
  await executable(join(fakeBin, "opencode"), `#!/bin/sh\ntouch ${JSON.stringify(opencodeRan)}\n`);

  try {
    const result = spawnSync(
      "fish",
      ["--no-config", "-c", "source $argv[1]; orchestrate-opencode", join(functionsDir, "orchestrate-opencode.fish")],
      { encoding: "utf8", env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` } },
    );
    assert.notEqual(result.status, 0);
    await assert.rejects(readFile(opencodeRan));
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
    `#!/bin/sh\nprintf 'repos %s\\n' "$*" >> ${JSON.stringify(calls)}\ntouch ${JSON.stringify(sessionCreated)}\n`,
  );
  await legacyHerdr(fakeBin, { label: "configured-repo@042-implement-widget", created: sessionCreated }, { calls });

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
          HERDR_ENV: "1",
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
    assert.equal(
      log.replace(/<bash \/tmp\/pi-worker\.[A-Za-z0-9]+>/, "<bash LAUNCHER>"),
      "git branch --show-current\n" +
        "git rev-parse --abbrev-ref --symbolic-full-name @{upstream}\n" +
        "git rev-parse HEAD\n" +
        "git rev-parse @{upstream}\n" +
        "tickets show 042-implement-widget\n" +
        "git show-ref --verify --quiet refs/heads/042-implement-widget\n" +
        "git ls-remote --exit-code --heads origin refs/heads/042-implement-widget\n" +
        "repos stack --no-focus 042-implement-widget\n" +
        "git rev-parse --path-format=absolute --git-common-dir\n" +
        "herdr <workspace> <list>\n" +
        "herdr <pane> <list>\n" +
        "herdr <pane> <run> <w1:p1> <bash LAUNCHER>\n",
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
          HERDR_ENV: "1",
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

test("spawn-worker launches Pi in the new Herdr Managed Workspace", async () => {
  const { root, fakeBin } = await fixture();
  const calls = join(root, "calls");
  const workspaceCreated = join(root, "workspace-created");
  const ticket = "042-implement-widget";

  await executable(join(fakeBin, "tickets"), "#!/bin/sh\nexit 0\n");
  await executable(
    join(fakeBin, "git"),
    "#!/bin/sh\ncase \"$*\" in\n  \"branch --show-current\") printf 'main\\n' ;;\n  \"rev-parse --abbrev-ref --symbolic-full-name @{upstream}\") printf 'origin/main\\n' ;;\n  \"rev-parse HEAD\"|\"rev-parse @{upstream}\") printf 'abc123\\n' ;;\n  \"rev-parse --path-format=absolute --git-common-dir\") printf '/work/repo/.git\\n' ;;\nesac\n",
  );
  await executable(join(fakeBin, "repos"), `#!/bin/sh\ntouch ${JSON.stringify(workspaceCreated)}\n`);
  await executable(
    join(fakeBin, "herdr"),
    `#!/bin/sh
printf 'herdr' >> ${JSON.stringify(calls)}
for arg in "$@"; do printf ' <%s>' "$arg" >> ${JSON.stringify(calls)}; done
printf '\n' >> ${JSON.stringify(calls)}
if [ "$1 $2" = "workspace list" ]; then
  if [ -f ${JSON.stringify(workspaceCreated)} ]; then
    printf '%s\n' '{"id":"test","result":{"type":"workspace_list","workspaces":[{"workspace_id":"w2","label":"repo@main"},{"workspace_id":"w3","label":"repo@042-implement-widget"}]}}'
  else
    printf '%s\n' '{"id":"test","result":{"type":"workspace_list","workspaces":[{"workspace_id":"w2","label":"repo@main"}]}}'
  fi
fi
if [ "$1 $2" = "pane list" ]; then
  printf '%s\n' '{"id":"test","result":{"type":"pane_list","panes":[{"workspace_id":"w2","pane_id":"w2:p1"},{"workspace_id":"w3","pane_id":"w3:p1"}]}}'
fi
`,
  );

  try {
    const result = spawnSync(spawnWorker, [ticket, "--context", "Keep API stable."], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        HERDR_ENV: "1",
        PI_ORCHESTRATION_SESSION_ID: "session-123",
      },
    });

    assert.equal(result.status, 0, result.error?.message ?? result.stderr ?? "");
    const log = await readFile(calls, "utf8");
    assert.match(log, /herdr <workspace> <list>/);
    assert.doesNotMatch(log, /--json/);
    assert.match(log, /herdr <pane> <run> <w3:p1>/);
    assert.match(log, /<w3:p1> <bash \/tmp\/pi-worker\./);
    assert.equal(await readInitialPrompt(log), "/skill:ticket-worker \n\nTicket: 042-implement-widget\nWorker identity: repo@042-implement-widget\nPR base: main\n\nContext:\nKeep API stable.");
    assert.doesNotMatch(log, /tmux/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("spawn-worker launches Pi in a Herdr app space without changing focus", async () => {
  const { root, fakeBin } = await fixture();
  const calls = join(root, "calls");
  const received = join(root, "received");
  const existingSpace = join(root, "existing-space");
  const adopted = join(root, "adopted");
  const worktree = join(root, "repo-042-implement-widget");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(worktree));

  await executable(join(fakeBin, "tickets"), "#!/bin/sh\nexit 0\n");
  await executable(join(fakeBin, "git"), `#!/bin/sh
case "$*" in
  "branch --show-current") echo main ;;
  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}") echo origin/main ;;
  "rev-parse --path-format=absolute --git-common-dir") echo /work/repo/.git ;;
  show-ref*) test -f ${JSON.stringify(existingSpace)} ;;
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
  // The app adopts a labeled core terminal into the space it names.
  await executable(join(fakeBin, "hc"), `#!/bin/sh
printf '%s' "\${PI_ORCHESTRATION_SESSION_ID-unset}" > ${JSON.stringify(join(root, "hc-role"))}
printf 'hc' >> ${JSON.stringify(calls)}
for arg in "$@"; do
  printf ' <%s>' "$arg" >> ${JSON.stringify(calls)}
  case "$arg" in herdr.space=*) printf '%s' "\${arg#herdr.space=}" > ${JSON.stringify(adopted)} ;; esac
done
printf '\\n' >> ${JSON.stringify(calls)}
exit "\${FAIL_DISPATCH:-0}"
`);
  // Both frontends' CLIs: ~/.config/herdr/frontend picks the one called.
  for (const frontend of ["herdr-app", "herdr-frontend"]) await executable(join(fakeBin, frontend), `#!/bin/sh
printf '%s' "\${0##*/}" >> ${JSON.stringify(calls)}
for arg in "$@"; do printf ' <%s>' "$arg" >> ${JSON.stringify(calls)}; done
printf '\\n' >> ${JSON.stringify(calls)}
case "$1 $2" in
  "ls ")
    extra=
    if [ -f ${JSON.stringify(adopted)} ] && [ -z "\${FAIL_DISPATCH:-}" ]; then
      extra=",{\\"id\\":\\"$(cat ${JSON.stringify(adopted)})\\",\\"name\\":\\"\\",\\"machine\\":null,\\"tabs\\":[]}"
    fi
    if [ -f ${JSON.stringify(existingSpace)} ]; then
      echo '{"spaces":[{"id":"vps/sp9","name":"repo@042-implement-widget","machine":"vps","tabs":[{"terminals":[{"terminal":"vps/t4"}]}]},{"id":"sp1","name":"repo@main","machine":null,"tabs":[{"terminals":[{"terminal":"t4"}]}]},{"id":"sp2","name":"repo@042-implement-widget","machine":null,"tabs":[]}'"$extra"']}'
    else
      echo '{"spaces":[{"id":"sp1","name":"repo@main","machine":null,"tabs":[{"terminals":[{"terminal":"t4"}]}]}'"$extra"']}'
    fi ;;
  "do space.rename") echo '{"ok":true}' ;;
esac
`);
  await executable(join(fakeBin, "tmux"), `#!/bin/sh\nprintf 'tmux %s\\n' "$*" >> ${JSON.stringify(calls)}\n`);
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
    XDG_CONFIG_HOME: root,
    HC_TERMINAL_ID: "t4",
    PI_ORCHESTRATION_SESSION_ID: "session-123",
  };
  const launcherOf = (log: string) => {
    const match = log.match(/<bash> <(\/tmp\/pi-worker\.[A-Za-z0-9]+)>/);
    assert.ok(match, log);
    return match[1];
  };
  const normalize = (log: string) =>
    log.replace(launcherOf(log), "LAUNCHER").replace(/sp[0-9a-f]{32}/g, "SPACE").replace(/tb[0-9a-f]{32}/g, "TAB");
  const launch = (space: string) =>
    `hc <run> <--bg> <--keep> <--no-parent> <--cwd> <${worktree}> <--label> <herdr.space=${space}> <--label> <herdr.tab=TAB> ` +
    "<--> </usr/local/bin/fish> <-lic> <command $argv[2..]; exec $argv[1] -li> </usr/local/bin/fish> <bash> <LAUNCHER>\n";

  try {
    const result = spawnSync(spawnWorker, ["042-implement-widget", "--context", "Keep API stable."], { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    let log = await readFile(calls, "utf8");
    const launcher = launcherOf(log);
    assert.equal(
      normalize(log),
      "herdr-app <ls>\n" +
        "repos stack --no-tmux 042-implement-widget\n" +
        "herdr-app <ls>\n" +
        launch("SPACE") +
        "herdr-app <ls>\n" +
        "herdr-app <do> <space.rename> <--id> <SPACE> <--name> <repo@042-implement-widget>\n",
    );
    assert.doesNotMatch(log, /focus|space\.new|tab\.new/);
    // The terminal hc opens outlives the worker; it must not inherit the orchestrator's role.
    assert.equal(await readFile(join(root, "hc-role"), "utf8"), "unset");
    const launched = spawnSync("bash", [launcher], { encoding: "utf8", env });
    assert.equal(launched.status, 0, launched.stderr);
    await assert.rejects(stat(launcher), { code: "ENOENT" });
    assert.equal(
      await readFile(received, "utf8"),
      "/skill:ticket-worker \n\nTicket: 042-implement-widget\nWorker identity: repo@042-implement-widget\nPR base: main\n\nContext:\nKeep API stable.",
    );

    // A recovered worker reuses its branch and gets a new tab in its local space.
    await rm(calls);
    await writeFile(existingSpace, "");
    const recovered = spawnSync(spawnWorker, ["042-implement-widget"], { encoding: "utf8", env, input: "" });
    assert.equal(recovered.status, 0, recovered.stderr);
    log = await readFile(calls, "utf8");
    assert.equal(
      normalize(log),
      "herdr-app <ls>\n" +
        "repos work --no-tmux 042-implement-widget\n" +
        "herdr-app <ls>\n" +
        launch("sp2"),
    );
    await rm(launcherOf(log));

    // A failed launch removes the launcher and names no space.
    await rm(calls);
    await rm(existingSpace);
    const failed = spawnSync(spawnWorker, ["042-implement-widget"], {
      encoding: "utf8", env: { ...env, FAIL_DISPATCH: "1" }, input: "",
    });
    assert.equal(failed.status, 1, failed.stderr);
    log = await readFile(calls, "utf8");
    await assert.rejects(stat(launcherOf(log)), { code: "ENOENT" });
    assert.doesNotMatch(log, /space\.rename/);
    await writeFile(existingSpace, "");

    // A terminal this window doesn't show, such as one on another machine
    // with the same markers, gets no worker. repos would open a legacy Herdr
    // workspace, and start a Herdr server that inherits this environment.
    await rm(calls);
    const elsewhere = spawnSync(spawnWorker, ["042-implement-widget"], {
      encoding: "utf8", env: { ...env, HC_TERMINAL_ID: "t2" }, input: "",
    });
    assert.equal(elsewhere.status, 2, elsewhere.stderr);
    assert.match(elsewhere.stderr, /must run in a terminal that this computer's herdr-app window shows, or in a legacy Herdr pane/);
    assert.equal(await readFile(calls, "utf8"), "herdr-app <ls>\n");

    // repos no longer drives tmux, so tmux inside the Herdr app opens a space too.
    await rm(calls);
    const inTmux = spawnSync(spawnWorker, ["042-implement-widget"], {
      encoding: "utf8", env: { ...env, TMUX: "/tmp/tmux-1/default,1,0" }, input: "",
    });
    assert.equal(inTmux.status, 0, inTmux.stderr);
    log = await readFile(calls, "utf8");
    assert.equal(normalize(log), "herdr-app <ls>\nrepos work --no-tmux 042-implement-widget\nherdr-app <ls>\n" + launch("sp2"));
    assert.doesNotMatch(log, /tmux (has-session|send-keys)/);
    await rm(launcherOf(log));

    // With herdr-frontend selected, the same flow drives herdr-frontend's CLI.
    await rm(calls);
    await rm(existingSpace);
    await import("node:fs/promises").then(({ mkdir }) => mkdir(join(root, "herdr")));
    await writeFile(join(root, "herdr", "frontend"), "herdr-frontend\n");
    const viaFrontend = spawnSync(spawnWorker, ["042-implement-widget"], { encoding: "utf8", env, input: "" });
    assert.equal(viaFrontend.status, 0, viaFrontend.stderr);
    log = await readFile(calls, "utf8");
    assert.equal(
      normalize(log),
      "herdr-frontend <ls>\n" +
        "repos stack --no-tmux 042-implement-widget\n" +
        "herdr-frontend <ls>\n" +
        launch("SPACE") +
        "herdr-frontend <ls>\n" +
        "herdr-frontend <do> <space.rename> <--id> <SPACE> <--name> <repo@042-implement-widget>\n",
    );
    await rm(launcherOf(log));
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
  await executable(join(fakeBin, "repos"), `#!/bin/sh\ntouch ${JSON.stringify(sessionCreated)}\n`);
  await legacyHerdr(fakeBin, { label: "repo@ticket-one", created: sessionCreated }, { calls });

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
          HERDR_ENV: "1",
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
          HERDR_ENV: "1",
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
    await executable(join(fakeBin, "repos"), `#!/bin/sh\ntouch ${JSON.stringify(created)}\n`);
    await legacyHerdr(fakeBin, { label: "repo@ticket-one", created }, { command: commandFile });
    await executable(join(fakeBin, "pi"), `#!/bin/sh
[ -z "\${PI_ORCHESTRATION_SESSION_ID+x}" ] || exit 3
[ "$PI_PARENT_ORCHESTRATION_SESSION_ID" = session-123 ] || exit 4
[ "$#" = 1 ] || exit 5
printf '%s' "$1" > ${JSON.stringify(received)}
`);
    const env = {
      ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, TMPDIR: root,
      PI_ORCHESTRATION_SESSION_ID: "session-123", HERDR_ENV: "1",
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
      `#!/bin/sh\nprintf 'repos %s\\n' "$*" >> ${JSON.stringify(calls)}\ntouch ${JSON.stringify(sessionCreated)}\n`,
    );
    await legacyHerdr(fakeBin, { label: "repo@fcc-1619-pod-identity", created: sessionCreated }, { calls });

    try {
      const task = "Make the cache server wait for its Pod Identity association.\nKeep the PR a draft.";
      const result = spawnSync(
        spawnWorker,
        input === "argument" ? ["--branch", "fcc-1619/pod-identity", "--task", `  ${task}  `] : ["--branch", "fcc-1619/pod-identity"],
        {
          encoding: "utf8",
          input: input === "stdin" ? `\n${task}\n` : "Piped text must be ignored.\n",
          env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, HERDR_ENV: "1", PI_ORCHESTRATION_SESSION_ID: "session-123" },
        },
      );

      assert.equal(result.status, 0, result.stderr);
      const log = await readFile(calls, "utf8");
      assert.doesNotMatch(log, /^tickets /m);
      assert.match(log, /^repos stack --no-focus fcc-1619\/pod-identity$/m);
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
    `#!/bin/sh\nprintf 'repos %s in %s\\n' "$*" "$PWD" >> ${JSON.stringify(calls)}\ntouch ${JSON.stringify(sessionCreated)}\n`,
  );
  await legacyHerdr(fakeBin, { label: "other-repo@fix-cache", created: sessionCreated }, { calls });

  try {
    const result = spawnSync(spawnWorker, ["--branch", "fix-cache", "--repo", otherRepo, "--task", "Fix the cache."], {
      encoding: "utf8",
      cwd: root,
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, HERDR_ENV: "1", PI_ORCHESTRATION_SESSION_ID: "session-123" },
    });

    assert.equal(result.status, 0, result.stderr);
    const log = await readFile(calls, "utf8");
    assert.match(log, new RegExp(`^repos stack --no-focus fix-cache in ${otherRepo}$`, "m"));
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
  for (const command of ["git", "tickets", "repos", "herdr"]) {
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
    for (const command of ["tickets", "repos", "herdr"]) {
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
  for (const command of ["tickets", "repos", "herdr"]) {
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
test("spawn-worker refuses a terminal outside Herdr instead of letting repos start a Herdr server", async () => {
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
  for (const command of ["repos", "herdr", "hc", "tmux"]) {
    await executable(join(fakeBin, command), `#!/bin/sh\ntouch ${JSON.stringify(called)}\n`);
  }

  try {
    for (const extra of [{}, { TMUX: "/tmp/tmux-1/default,1,0" }, { HC_TERMINAL_ID: "t4" }]) {
      const result = spawnSync(spawnWorker, ["ticket-one"], {
        encoding: "utf8",
        input: "",
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, XDG_CONFIG_HOME: root, PI_ORCHESTRATION_SESSION_ID: "session-123", ...extra },
      });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /must run in a terminal that this computer's herdr-app window shows, or in a legacy Herdr pane/);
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
    "PI_ORCHESTRATION_SESSION_ID", "PI_PARENT_ORCHESTRATION_SESSION_ID", "PI_LAUNCH_ORCHESTRATION_SESSION_ID",
    "OPENCODE_ORCHESTRATION_SESSION_ID", "OPENCODE_PARENT_ORCHESTRATION_SESSION_ID", "OPENCODE_LAUNCH_ORCHESTRATION_SESSION_ID",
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
`);
  await legacyHerdr(fakeBin, { label: "repo@ticket-one", created });

  try {
    const result = spawnSync(spawnWorker, ["ticket-one"], {
      encoding: "utf8",
      input: "",
      env: {
        ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, TMPDIR: root, HERDR_ENV: "1",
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
    await executable(join(fakeBin, "repos"), `#!/bin/sh\ntouch ${JSON.stringify(created)}\n`);
    await legacyHerdr(fakeBin, { label: "repo@ticket-one", created }, { command: commandFile });
    await executable(join(fakeBin, "pi"), `#!/bin/sh
[ "$#" = 3 ] && [ "$1" = --model ] || exit 5
printf '%s\\n%s' "$2" "$3" > ${JSON.stringify(received)}
`);
    const env = {
      ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, TMPDIR: root,
      HERDR_ENV: "1", PI_ORCHESTRATION_SESSION_ID: "session-123", PI_CODING_AGENT_DIR: agentDir,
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
    for (const command of ["git", "tickets", "repos", "herdr"]) {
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
