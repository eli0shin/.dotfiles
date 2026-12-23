// Starts a Pi session for the Chief of Staff in Horde: on a machine hc
// reaches, in a tab of its own, with a session ID chosen beforehand so the
// Chief can record the assignment and link the session before it exists.
// Like spawn-worker, it uses herdr-core's layout (hc-layout) rather than the
// Horde window, and starts the terminal with `hc run --bg --keep
// --no-parent`, so the session outlives the Chief's own Pi and terminal and
// is recovered in place if its terminal is lost. Unlike spawn-worker, it
// creates no worktree, no orchestration role and no PR Watch membership.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { basename } from "node:path";

export type LaunchMachine = { id: string; name: string | null; local: boolean };

export type LaunchSpec = {
  sessionId: string;
  machine: LaunchMachine;
  // Where the session runs; the machine's home when left out.
  cwd?: string;
  // The space's name: an existing space with it gets the new tab. Pi gets
  // no session name, so auto-session-name names it and the tab.
  space: string;
  // Pi's first input, such as "/orchestrate"; none starts it idle.
  command?: string;
  labels?: Record<string, string>;
};

export type LaunchResult = {
  // hc's address for the terminal from this machine (t7, or devbox/t7).
  terminal: string;
  spaceId: string;
  tabId: string;
  // Whether hc-layout put it in its tab; it still runs when this fails.
  placed: boolean;
  warning?: string;
};

export type Launcher = (spec: LaunchSpec) => Promise<LaunchResult>;

export type Run = (command: string, args: string[]) => Promise<string>;

function defaultRun(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr).trim().split("\n").pop() || error.message));
      else resolve(String(stdout));
    });
  });
}

// Variables that would carry an orchestration role into the new session.
export const ROLE_VARIABLES = [
  "PI_ORCHESTRATION_SESSION_ID", "PI_PARENT_ORCHESTRATION_SESSION_ID",
  "OPENCODE_ORCHESTRATION_SESSION_ID", "OPENCODE_PARENT_ORCHESTRATION_SESSION_ID",
];

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$/;
const SAFE_COMMAND = /^\/[a-z][a-z0-9:-]*$/;

// The line the login shell runs: Pi without any orchestration role, then the
// shell again, so the terminal stays open after Pi exits, as Horde does.
export function launchLine(spec: Pick<LaunchSpec, "sessionId" | "command">): string {
  if (!SAFE_ID.test(spec.sessionId)) throw new Error(`${spec.sessionId} is not a session ID Pi accepts`);
  if (spec.command !== undefined && !SAFE_COMMAND.test(spec.command)) throw new Error(`${spec.command} is not a command this launcher runs`);
  const unset = ROLE_VARIABLES.map((name) => `-u ${name}`).join(" ");
  const pi = ["pi", "--session-id", spec.sessionId, ...(spec.command ? [spec.command] : [])].join(" ");
  return `env ${unset} ${pi}; exec $SHELL -li`;
}

// The argv hc runs. This machine's login shell is known; another machine's
// is whatever its own SHELL says.
export function launchArgv(spec: LaunchSpec, shell = process.env.SHELL || "/bin/bash"): string[] {
  const line = launchLine(spec);
  return spec.machine.local
    ? [shell, "-lic", line]
    : ["sh", "-c", 'exec "${SHELL:-/bin/sh}" -lic "$1"', "sh", line];
}

type Space = { id?: string; name?: string; folder?: string };
type Layout = { value?: { spaces?: Array<Space> } };

// The space a launch joins: one with the name it asks for. An unnamed space
// counts by its folder's name, so a folder's own space is joined too. Of
// several, the one for the session's folder, else the first.
export function joinedSpace(spaces: Space[], spec: Pick<LaunchSpec, "space" | "cwd">): string | undefined {
  const shown = (space: Space) => space.name || (space.folder ? basename(space.folder) : "");
  const matching = spaces.filter((space) => space.id && shown(space) === spec.space);
  return (matching.find((space) => spec.cwd && space.folder === spec.cwd) ?? matching[0])?.id;
}

export function hcLauncher(options: { run?: Run; hc?: string; hcLayout?: string } = {}): Launcher {
  const run = options.run ?? defaultRun;
  const hc = options.hc ?? "hc";
  const hcLayout = options.hcLayout ?? "hc-layout";
  return async (spec) => {
    const on = spec.machine.local ? [] : ["--on", spec.machine.name ?? spec.machine.id];
    if (!spec.machine.local && !spec.machine.name) throw new Error(`hc has no name for machine ${spec.machine.id}`);
    const layout = JSON.parse(await run(hcLayout, [...on, "get"])) as Layout;
    const existing = joinedSpace(layout.value?.spaces ?? [], spec);
    const spaceId = existing ?? `sp${randomBytes(16).toString("hex")}`;
    const tabId = `tb${randomBytes(16).toString("hex")}`;
    const labels = { "herdr.space": spaceId, "herdr.tab": tabId, ...(spec.labels ?? {}) };
    const args = [
      "run", "--bg", "--keep", "--no-parent", "--json", ...on,
      ...(spec.cwd ? ["--cwd", spec.cwd] : []),
      ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
      "--", ...launchArgv(spec),
    ];
    const started = JSON.parse(await run(hc, args)) as { address?: unknown };
    if (typeof started.address !== "string" || !started.address) throw new Error("hc run did not say where it started the session");
    const terminal = started.address;
    // Another machine's layout names its terminals without the machine.
    const local = spec.machine.local ? terminal : terminal.slice(terminal.indexOf("/") + 1);
    try {
      await run(hcLayout, [
        ...on, "place", local, "--space", spaceId, "--tab", tabId,
        ...(spec.cwd ? ["--folder", spec.cwd] : []),
        ...(existing ? [] : ["--space-name", spec.space]),
      ]);
      return { terminal, spaceId, tabId, placed: true };
    } catch (error) {
      return { terminal, spaceId, tabId, placed: false, warning: `it runs, but could not be placed in a Horde tab: ${error instanceof Error ? error.message : String(error)}` };
    }
  };
}

// Moves Horde's focus to the session's pane. Only on the user's request.
export type Focus = (terminal: string) => Promise<void>;

export function hordeFocus(options: { run?: Run; horde?: string } = {}): Focus {
  const run = options.run ?? defaultRun;
  const horde = options.horde ?? "horde";
  return async (terminal) => {
    await run(horde, ["do", "agent.focus", "--terminal", terminal]);
  };
}
