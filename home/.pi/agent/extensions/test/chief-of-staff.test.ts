import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, beforeEach } from "node:test";

import { BECOME_TOOL, chiefOfStaffRole as chiefOfStaff, STOP_TOOL } from "../chief-of-staff/index.ts";
import { chiefRole, coordinationRole, refreshChiefRole, setCoordinationRole } from "../chief-of-staff/registry.ts";
import { CHIEF_LABEL } from "../chief-of-staff/label.ts";
import { CHIEF_OF_STAFF_ADDRESS, readChiefRecord } from "../chief-of-staff/role.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "chief-of-staff-tests-"));
const savedEnv = Object.fromEntries(
  ["HOME", "PI_CHIEF_OF_STAFF_STATE_DIR", "PI_CHIEF_OF_STAFF_WORKBENCH", "PI_PR_WATCH_STATE_DIR"].map((name) => [name, process.env[name]]),
);
after(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

// The role instructions the extension reads from HOME: the real shared
// skill, and the real work skill in the folder settings.work.json loads.
const home = mkdtempSync(join(tempRoot, "home-"));
const skill = readFileSync(resolve(import.meta.dirname, "../../../../.agents/skills/chief-of-staff/SKILL.md"), "utf8");
mkdirSync(join(home, ".agents/skills/chief-of-staff"), { recursive: true });
writeFileSync(join(home, ".agents/skills/chief-of-staff/SKILL.md"), skill);
const workSkill = readFileSync(resolve(import.meta.dirname, "../../../../.agents/skills-work/chief-of-staff-work/SKILL.md"), "utf8");
mkdirSync(join(home, ".agents/skills-work/chief-of-staff-work"), { recursive: true });
writeFileSync(join(home, ".agents/skills-work/chief-of-staff-work/SKILL.md"), workSkill);
mkdirSync(join(home, ".agents/skills-work/jira-acli"), { recursive: true });
process.env.HOME = home;
const workSettings = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../settings.work.json"), "utf8"));
const personalSettings = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../settings.personal.json"), "utf8"));

const workbench = mkdtempSync(join(tempRoot, "workbench-"));
process.env.PI_CHIEF_OF_STAFF_WORKBENCH = workbench;
let stateRoot = "";
let prWatchRoot = "";
beforeEach(() => {
  stateRoot = mkdtempSync(join(tempRoot, "state-"));
  process.env.PI_CHIEF_OF_STAFF_STATE_DIR = stateRoot;
  prWatchRoot = mkdtempSync(join(tempRoot, "pr-watch-"));
  process.env.PI_PR_WATCH_STATE_DIR = prWatchRoot;
});

// A process that has exited, whose PID names no live process.
function deadPid(): number {
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  assert.ok(pid);
  return pid;
}

function writeHolder(pid: number, sessionId: string): void {
  writeFileSync(join(stateRoot, "holder.json"), JSON.stringify({ version: 1, pid, token: `token-${pid}`, sessionId, claimedAt: 1 }));
}

function writeRecord(record: unknown): void {
  writeFileSync(join(stateRoot, "owner.json"), JSON.stringify(record));
}

const tenure = (sessionId: string, since = 1) => ({ sessionId, sessionFile: `/sessions/${sessionId}.jsonl`, since });

// Waits for work a role change starts in the background.
async function eventually(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "condition never held");
    await new Promise((done) => setTimeout(done, 5));
  }
}

// One Pi extension instance for one session, as a process loads it.
function harness(sessionId: string, options: { cwd?: string; sessionFile?: string | null; mode?: string; settings?: unknown } = {}) {
  const handlers = new Map<string, (event: any, ctx: any) => unknown>();
  const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
  let activeTools = ["bash", "read"];
  const notifications: string[] = [];
  let status: string | undefined;
  let check: (() => unknown) | undefined;
  chiefOfStaff({
    on(name: string, handler: (event: any, ctx: any) => unknown) {
      handlers.set(name, handler);
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
      activeTools.push(tool.name);
    },
    getActiveTools: () => [...activeTools],
    setActiveTools(names: string[]) {
      activeTools = [...names];
    },
    ...(options.settings ? { getSettings: () => structuredClone(options.settings) } : {}),
  } as any);
  const ctx = {
    cwd: options.cwd ?? workbench,
    mode: options.mode,
    ui: {
      notify: (text: string) => notifications.push(text),
      setStatus: (_key: string, text: string | undefined) => {
        status = text;
      },
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => options.sessionFile === null ? undefined : options.sessionFile ?? `/sessions/${sessionId}.jsonl`,
    },
  };
  async function withTimer<T>(action: () => Promise<T>): Promise<T> {
    const original = globalThis.setInterval;
    globalThis.setInterval = ((callback: () => unknown, ms?: number) => {
      if (ms === 5_000) check = callback;
      return { fake: true };
    }) as any;
    try {
      return await action();
    } finally {
      globalThis.setInterval = original;
    }
  }
  return {
    notifications,
    status: () => status,
    activeTools: () => activeTools.filter((name) => name === BECOME_TOOL || name === STOP_TOOL),
    start: (reason = "startup") => withTimer(async () => handlers.get("session_start")?.({ reason }, ctx)),
    shutdown: (reason = "quit") => handlers.get("session_shutdown")?.({ reason }, ctx),
    call: (name: string) => withTimer(async () => {
      const tool = tools.get(name);
      assert.ok(tool, `${name} must be registered`);
      return (await tool.execute("call", {}, undefined, undefined, ctx)).content[0].text as string;
    }),
    hasCheck: () => check !== undefined,
    // The interval that confirms the claim, or retries it on standby.
    tick: async () => {
      assert.ok(check, "the role check interval must be running");
      await withTimer(async () => check?.());
    },
    sections: async () => {
      const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
      await handlers.get("before_agent_start")?.(event, ctx);
      return event.systemPromptOptions.sections;
    },
  };
}

test("an ordinary Workbench session becomes the Chief of Staff and gets its instructions and tools", async () => {
  const chief = harness("chief-activation");
  await chief.start();
  try {
    assert.deepEqual(chief.activeTools(), [BECOME_TOOL]);
    assert.deepEqual(await chief.sections(), {});
    const envBefore = { ...process.env };

    const result = await chief.call(BECOME_TOOL);
    assert.match(result, /^This session is now the Chief of Staff\. Your system prompt includes these instructions/);
    assert.match(result, /# Chief of Staff\n/);
    assert.doesNotMatch(result, /disable-model-invocation/);
    assert.deepEqual(chief.activeTools(), [STOP_TOOL]);
    assert.equal(chief.status(), "Chief of Staff");
    assert.equal(chiefRole("chief-activation"), "held");
    assert.match((await chief.sections()).chief_of_staff ?? "", /^# Chief of Staff\n/);
    // Nothing a child process could inherit marks the role.
    assert.deepEqual({ ...process.env }, envBefore);

    const record = await readChiefRecord(stateRoot);
    assert.equal(record?.address, CHIEF_OF_STAFF_ADDRESS);
    assert.equal(record?.owner?.sessionId, "chief-activation");
    assert.equal(record?.owner?.sessionFile, "/sessions/chief-activation.jsonl");
    assert.deepEqual(record?.predecessors, []);
    assert.equal(JSON.parse(readFileSync(join(stateRoot, "holder.json"), "utf8")).pid, process.pid);

    assert.equal(await chief.call(BECOME_TOOL), "This session is already the Chief of Staff.");
  } finally {
    await chief.shutdown();
  }
  assert.equal(chiefRole("chief-activation"), undefined);
});

test("the work Chief's instructions add the work skill after the shared one, and only where settings load skills-work", async () => {
  const workOnly = /Never raise on-call|FireHydrant|personal Chief of Staff handles/;
  assert.doesNotMatch(skill, workOnly);

  const work = harness("chief-work-profile", { settings: workSettings });
  await work.start();
  try {
    const result = await work.call(BECOME_TOOL);
    const sections = (await work.sections()).chief_of_staff ?? "";
    for (const text of [result, sections]) {
      assert.match(text, /# Chief of Staff\n[\s\S]*\n\n## At work\n[\s\S]*\*\*Never raise on-call\*\* shifts or FireHydrant notices/);
      assert.match(text, /\*\*Work only\.\*\* The user's personal Chief of Staff handles their personal matters/);
      assert.doesNotMatch(text, /disable-model-invocation|name: chief-of-staff-work/);
    }
    assert.ok(sections.startsWith("# Chief of Staff\n"));
  } finally {
    await work.shutdown();
  }

  for (const [sessionId, settings] of [["chief-personal-profile", personalSettings], ["chief-no-settings", undefined]] as const) {
    const chief = harness(sessionId, { settings });
    await chief.start();
    try {
      assert.doesNotMatch(await chief.call(BECOME_TOOL), workOnly);
      const sections = (await chief.sections()).chief_of_staff ?? "";
      assert.match(sections, /^# Chief of Staff\n/);
      assert.doesNotMatch(sections, workOnly);
    } finally {
      await chief.call(STOP_TOOL);
      await chief.shutdown();
    }
  }
});

test("only Workbench sessions with a saved session are offered the role", async () => {
  const elsewhere = harness("chief-elsewhere", { cwd: join(tempRoot, "other-repo") });
  const nested = harness("chief-nested", { cwd: join(workbench, "people") });
  const unsaved = harness("chief-unsaved", { sessionFile: null });
  try {
    await elsewhere.start();
    assert.deepEqual(elsewhere.activeTools(), []);
    await assert.rejects(elsewhere.call(BECOME_TOOL), /works from the Workbench/);

    await nested.start();
    assert.deepEqual(nested.activeTools(), [BECOME_TOOL]);

    await unsaved.start();
    assert.deepEqual(unsaved.activeTools(), []);
    await assert.rejects(unsaved.call(BECOME_TOOL), /needs a saved Pi session/);
    assert.equal(await readChiefRecord(stateRoot), undefined);
    assert.equal(existsSync(join(stateRoot, "holder.json")), false);
  } finally {
    await elsewhere.shutdown();
    await nested.shutdown();
    await unsaved.shutdown();
  }
});

test("the Chief keeps its role across reload and resume, and a fork does not inherit it", async () => {
  const first = harness("chief-continuing");
  await first.start();
  await first.call(BECOME_TOOL);
  await first.shutdown("reload");
  // The next instance in the same process takes the holder file over.
  const reloaded = harness("chief-continuing");
  await reloaded.start("reload");
  assert.equal(reloaded.status(), "Chief of Staff");
  assert.deepEqual(reloaded.activeTools(), [STOP_TOOL]);
  await reloaded.shutdown();
  assert.equal(existsSync(join(stateRoot, "holder.json")), false);

  const fork = harness("chief-continuing-fork");
  await fork.start("fork");
  assert.deepEqual(fork.activeTools(), [BECOME_TOOL]);
  assert.equal(chiefRole("chief-continuing-fork"), undefined);
  await fork.shutdown();

  const resumed = harness("chief-continuing");
  await resumed.start("resume");
  try {
    assert.equal(resumed.status(), "Chief of Staff");
    assert.equal((await readChiefRecord(stateRoot))?.owner?.sessionId, "chief-continuing");
  } finally {
    await resumed.shutdown();
  }
});

test("a resumed copy waits on standby while the Chief's Pi runs, then takes the role when it exits", async () => {
  writeRecord({ version: 1, address: CHIEF_OF_STAFF_ADDRESS, owner: tenure("chief-copy"), predecessors: [] });
  // The parent process stands in for another live Pi running the session.
  writeHolder(process.ppid, "chief-copy");
  const copy = harness("chief-copy");
  await copy.start("resume");
  try {
    assert.equal(copy.status(), "Chief of Staff: standby");
    assert.equal(chiefRole("chief-copy"), "standby");
    assert.deepEqual(copy.activeTools(), []);
    assert.deepEqual(await copy.sections(), {});
    await assert.rejects(copy.call(BECOME_TOOL), /Another live Pi process \(\d+\) runs this session/);

    writeHolder(deadPid(), "chief-copy");
    await copy.tick();
    assert.equal(copy.status(), "Chief of Staff");
    assert.deepEqual(copy.activeTools(), [STOP_TOOL]);
  } finally {
    await copy.shutdown();
  }
});

test("a second session cannot claim the role while the Chief's Pi runs, and takes it over once it exits", async () => {
  const first = harness("chief-first");
  const second = harness("chief-second");
  await first.start();
  await second.start();
  try {
    await first.call(BECOME_TOOL);
    await assert.rejects(second.call(BECOME_TOOL), /Session chief-first is the Chief of Staff in a running Pi \(process \d+\)\. Quit that Pi first/);
    assert.equal(chiefRole("chief-second"), undefined);
    assert.equal((await readChiefRecord(stateRoot))?.owner?.sessionId, "chief-first");

    // Nothing passes the role on by itself when its Pi exits.
    await first.shutdown();
    assert.equal(chiefRole("chief-second"), undefined);
    assert.equal((await readChiefRecord(stateRoot))?.owner?.sessionId, "chief-first");

    assert.match(await second.call(BECOME_TOOL), /^This session is now the Chief of Staff\. It takes over from session chief-first\./);
    const record = await readChiefRecord(stateRoot);
    assert.equal(record?.owner?.sessionId, "chief-second");
    assert.equal(record?.predecessors[0]?.sessionId, "chief-first");
    assert.equal(record?.predecessors[0]?.ended, "replaced");
    assert.ok(record?.predecessors[0]?.until);
  } finally {
    await second.shutdown();
  }

  // The replaced session resumes as an ordinary session.
  const replaced = harness("chief-first");
  await replaced.start("resume");
  try {
    assert.equal(replaced.status(), undefined);
    assert.deepEqual(replaced.activeTools(), [BECOME_TOOL]);
  } finally {
    await replaced.shutdown();
  }
});

test("a takeover that stops partway keeps the predecessor for the next one", async () => {
  writeRecord({ version: 1, address: CHIEF_OF_STAFF_ADDRESS, owner: tenure("chief-old"), predecessors: [tenure("chief-older")] });
  // chief-interrupted claimed the holder file and exited before recording itself.
  writeHolder(deadPid(), "chief-interrupted");
  const interrupted = harness("chief-interrupted");
  await interrupted.start("resume");
  assert.equal(interrupted.status(), undefined);
  await interrupted.shutdown();

  const next = harness("chief-next");
  await next.start();
  try {
    assert.match(await next.call(BECOME_TOOL), /takes over from session chief-old\./);
    const record = await readChiefRecord(stateRoot);
    assert.deepEqual(record?.predecessors.map((entry) => entry.sessionId), ["chief-old", "chief-older"]);
  } finally {
    await next.shutdown();
  }

  // A Chief that exits right after its takeover still names its predecessor.
  const resumed = harness("chief-next");
  await resumed.start("resume");
  try {
    assert.equal(resumed.status(), "Chief of Staff");
    assert.equal((await readChiefRecord(stateRoot))?.predecessors[0]?.sessionId, "chief-old");
  } finally {
    await resumed.shutdown();
  }
});

test("an unreadable record is never written over", async () => {
  writeFileSync(join(stateRoot, "owner.json"), "{not json");
  const chief = harness("chief-unreadable");
  await chief.start();
  try {
    assert.match(chief.notifications.join("\n"), /Could not restore the Chief of Staff role: .*not readable/);
    await assert.rejects(chief.call(BECOME_TOOL), /not readable/);
    assert.equal(readFileSync(join(stateRoot, "owner.json"), "utf8"), "{not json");
    assert.equal(existsSync(join(stateRoot, "holder.json")), false);
  } finally {
    await chief.shutdown();
  }
});

test("the Chief leaves the role on request, and the next one takes over from it", async () => {
  const chief = harness("chief-leaving");
  await chief.start();
  try {
    await chief.call(BECOME_TOOL);
    assert.match(await chief.call(STOP_TOOL), /no longer the Chief of Staff\. Disregard the Chief of Staff instructions/);
    assert.deepEqual(chief.activeTools(), [BECOME_TOOL]);
    assert.equal(chief.status(), undefined);
    assert.deepEqual(await chief.sections(), {});
    await assert.rejects(chief.call(STOP_TOOL), /not the Chief of Staff/);
    const record = await readChiefRecord(stateRoot);
    assert.equal(record?.owner, undefined);
    assert.equal(record?.predecessors[0]?.sessionId, "chief-leaving");
    assert.equal(record?.predecessors[0]?.ended, "stopped");
    assert.equal(existsSync(join(stateRoot, "holder.json")), false);
  } finally {
    await chief.shutdown();
  }

  // It resumes as an ordinary session; the next Chief takes over from it.
  const resumed = harness("chief-leaving");
  await resumed.start("resume");
  assert.equal(resumed.status(), undefined);
  await resumed.shutdown();
  const next = harness("chief-after-leaving");
  await next.start();
  try {
    assert.match(await next.call(BECOME_TOOL), /takes over from session chief-leaving\./);
  } finally {
    await next.shutdown();
  }
});

test("the holder notices when another session took the role over", async () => {
  const chief = harness("chief-displaced");
  await chief.start();
  try {
    await chief.call(BECOME_TOOL);
    writeRecord({ version: 1, address: CHIEF_OF_STAFF_ADDRESS, owner: tenure("chief-displacer"), predecessors: [] });
    await chief.tick();
    assert.equal(chief.status(), undefined);
    assert.equal(chiefRole("chief-displaced"), undefined);
    assert.match(chief.notifications.join("\n"), /Another session took over the Chief of Staff role/);
  } finally {
    await chief.shutdown();
  }
});

test("orchestrators and workers never hold the Chief role", async () => {
  setCoordinationRole("chief-orchestrator", "orchestrator");
  const orchestrator = harness("chief-orchestrator");
  const chief = harness("chief-later-worker");
  try {
    await orchestrator.start();
    assert.deepEqual(orchestrator.activeTools(), []);
    await assert.rejects(orchestrator.call(BECOME_TOOL), /An orchestrator session cannot become the Chief of Staff/);
    assert.equal(await readChiefRecord(stateRoot), undefined);

    // A saved Chief whose session also has an orchestration role lets the role go.
    await chief.start();
    await chief.call(BECOME_TOOL);
    setCoordinationRole("chief-later-worker", "worker");
    await eventually(() => chiefRole("chief-later-worker") === undefined);
    assert.deepEqual(chief.activeTools(), []);
    assert.equal(existsSync(join(stateRoot, "holder.json")), false);
    assert.match(chief.notifications.join("\n"), /has an orchestration role/);

    setCoordinationRole("chief-later-worker", undefined);
    assert.deepEqual(chief.activeTools(), [BECOME_TOOL]);
  } finally {
    setCoordinationRole("chief-orchestrator", undefined);
    setCoordinationRole("chief-later-worker", undefined);
    await orchestrator.shutdown();
    await chief.shutdown();
  }
  assert.equal(coordinationRole("chief-orchestrator"), undefined);
});

// Two Pi processes run copies of one session. The other process is modeled
// by what it writes: its holder file and the role's record.
function anotherProcessTookTheRole(sessionId: string): void {
  writeRecord({ version: 1, address: CHIEF_OF_STAFF_ADDRESS, owner: tenure(sessionId), predecessors: [] });
  writeHolder(process.ppid, sessionId);
}

test("an ordinary copy of a session goes on standby once another process makes the session the Chief", async () => {
  const copy = harness("chief-two-copies");
  await copy.start();
  try {
    assert.deepEqual(copy.activeTools(), [BECOME_TOOL]);
    anotherProcessTookTheRole("chief-two-copies");
    // The periodic check runs for every saved session, not only role holders.
    await copy.tick();
    assert.equal(chiefRole("chief-two-copies"), "standby");
    assert.equal(copy.status(), "Chief of Staff: standby");
    assert.deepEqual(copy.activeTools(), []);
    assert.deepEqual(await copy.sections(), {});
    await assert.rejects(copy.call(BECOME_TOOL), /Another live Pi process \(\d+\) runs this session/);
  } finally {
    await copy.shutdown();
  }
});

test("a reread before acting finds the other process's Chief role without waiting for the periodic check", async () => {
  const copy = harness("chief-two-copies-reread");
  await copy.start();
  try {
    anotherProcessTookTheRole("chief-two-copies-reread");
    assert.equal(chiefRole("chief-two-copies-reread"), undefined);
    await refreshChiefRole("chief-two-copies-reread");
    assert.equal(chiefRole("chief-two-copies-reread"), "standby");
  } finally {
    await copy.shutdown();
  }
  // Each session rereads only through its own running instance.
  await refreshChiefRole("chief-two-copies-reread");
  assert.equal(chiefRole("chief-two-copies-reread"), undefined);
});

test("a copy cannot become the Chief once another process's saved state gives the session an orchestration role", async () => {
  const copy = harness("chief-orchestrating-copy");
  await copy.start();
  try {
    assert.deepEqual(copy.activeTools(), [BECOME_TOOL]);
    for (const [field, role] of [["workerOrchestrationSessionId", "worker"], ["orchestrationSessionId", "orchestrator"]] as const) {
      mkdirSync(join(prWatchRoot, ".sessions"), { recursive: true });
      writeFileSync(join(prWatchRoot, ".sessions", "chief-orchestrating-copy.json"), JSON.stringify({
        version: 4, mode: "active", watchedPrs: [], pendingPrUpdates: [], [field]: "orchestration-elsewhere",
      }));
      await assert.rejects(copy.call(BECOME_TOOL), new RegExp(`An ${role} session cannot become the Chief of Staff`));
    }
    assert.equal(await readChiefRecord(stateRoot), undefined);
    assert.equal(existsSync(join(stateRoot, "holder.json")), false);
  } finally {
    await copy.shutdown();
  }
});

test("sessions outside the Workbench and unsaved sessions never read the role, even when the record names them", async () => {
  for (const [sessionId, options] of [
    ["chief-unrelated", { cwd: join(tempRoot, "other-repo") }],
    ["chief-unrelated-unsaved", { sessionFile: null }],
  ] as const) {
    // A record naming the session, as a stale one or another process would leave.
    writeRecord({ version: 1, address: CHIEF_OF_STAFF_ADDRESS, owner: tenure(sessionId), predecessors: [] });
    const unrelated = harness(sessionId, options);
    await unrelated.start("resume");
    try {
      assert.equal(unrelated.hasCheck(), false);
      assert.equal(chiefRole(sessionId), undefined);
      assert.equal(unrelated.status(), undefined);
      assert.deepEqual(unrelated.activeTools(), []);
      assert.deepEqual(await unrelated.sections(), {});
      // A reread before a PR Watch action does nothing for it either.
      writeHolder(process.ppid, sessionId);
      await refreshChiefRole(sessionId);
      assert.equal(chiefRole(sessionId), undefined);
      assert.deepEqual(unrelated.notifications, []);
    } finally {
      await unrelated.shutdown();
    }
    rmSync(join(stateRoot, "holder.json"), { force: true });
  }
});

// Puts a fake hc first on PATH in herdr-core terminal t7 and returns the
// calls it has received so far, one line each.
async function withFakeHc(action: (calls: () => string[]) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tempRoot, "hc-"));
  const log = join(root, "calls.log");
  writeFileSync(join(root, "hc"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
  const saved = { PATH: process.env.PATH, HC_TERMINAL_ID: process.env.HC_TERMINAL_ID };
  process.env.PATH = `${root}:${process.env.PATH}`;
  process.env.HC_TERMINAL_ID = "t7";
  try {
    await action(() => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const SET = `label t7 ${CHIEF_LABEL}=1`;
const CLEAR = `label t7 ${CHIEF_LABEL}=`;

test("the Chief's Pi labels its terminal while it holds the role and removes the label when it stops", async () => {
  await withFakeHc(async (calls) => {
    // Headless modes share the terminal of the Pi that started them.
    const headless = harness("chief-label-headless");
    await headless.start();
    await headless.call(BECOME_TOOL);
    await headless.call(STOP_TOOL);
    await headless.shutdown();
    assert.deepEqual(calls(), []);

    const chief = harness("chief-label", { mode: "tui" });
    await chief.start();
    try {
      // Whatever a Chief's Pi that was killed left on this terminal goes.
      await eventually(() => calls().length === 1);
      assert.deepEqual(calls(), [CLEAR]);
      await chief.call(BECOME_TOOL);
      await eventually(() => calls().length === 2);
      assert.equal(calls()[1], SET);
      await chief.call(STOP_TOOL);
      await eventually(() => calls().length === 3);
      assert.equal(calls()[2], CLEAR);
    } finally {
      await chief.shutdown();
    }
    assert.deepEqual(calls(), [CLEAR, SET, CLEAR]);
  });
});

test("the Chief's label stays across reload and goes when Pi exits or the role passes to another process", async () => {
  await withFakeHc(async (calls) => {
    const first = harness("chief-label-exit", { mode: "tui" });
    await first.start();
    await first.call(BECOME_TOOL);
    await eventually(() => calls().length === 2);
    await first.shutdown("reload");
    const reloaded = harness("chief-label-exit", { mode: "tui" });
    await reloaded.start("reload");
    await eventually(() => calls().length === 3);
    // Pi waits for the shutdown handler, so the label is gone once it returns.
    await reloaded.shutdown();
    assert.deepEqual(calls(), [CLEAR, SET, SET, CLEAR]);

    const displaced = harness("chief-label-standby", { mode: "tui" });
    await displaced.start();
    try {
      await displaced.call(BECOME_TOOL);
      await eventually(() => calls().length === 6);
      // Another Pi process running a copy of the session took the role up.
      anotherProcessTookTheRole("chief-label-standby");
      await displaced.tick();
      assert.equal(chiefRole("chief-label-standby"), "standby");
      await eventually(() => calls().length === 7);
    } finally {
      await displaced.shutdown();
    }
    assert.deepEqual(calls().slice(4), [CLEAR, SET, CLEAR]);
  });
});

test("a standby copy of the Chief's session never labels its terminal", async () => {
  await withFakeHc(async (calls) => {
    anotherProcessTookTheRole("chief-label-copy");
    const copy = harness("chief-label-copy", { mode: "tui" });
    await copy.start("resume");
    try {
      assert.equal(chiefRole("chief-label-copy"), "standby");
      await copy.tick();
      await eventually(() => calls().length === 1);
    } finally {
      await copy.shutdown();
    }
    assert.deepEqual(calls(), [CLEAR]);
  });
});

// Pi exits on an uncaught exception with process.exit and no session_shutdown.
test("a Chief's Pi that crashes removes its label as the process exits", async () => {
  await withFakeHc(async (calls) => {
    const exitListeners = () => process.listeners("exit");
    const before = exitListeners();
    const chief = harness("chief-label-crash", { mode: "tui" });
    await chief.start();
    try {
      await chief.call(BECOME_TOOL);
      await eventually(() => calls().length === 2);
      const added = exitListeners().filter((listener) => !before.includes(listener));
      assert.equal(added.length, 1);
      (added[0] as () => void)();
      assert.deepEqual(calls(), [CLEAR, SET, CLEAR]);

      // Once the role is gone, nothing is left to clear on exit.
      await chief.call(STOP_TOOL);
      assert.deepEqual(exitListeners(), before);
      await chief.call(BECOME_TOOL);
      await chief.shutdown("reload");
      assert.deepEqual(exitListeners(), before);
      const reloaded = harness("chief-label-crash", { mode: "tui" });
      await reloaded.start("reload");
      assert.equal(exitListeners().filter((listener) => !before.includes(listener)).length, 1);
      await reloaded.shutdown();
    } finally {
      await chief.shutdown();
    }
    assert.deepEqual(exitListeners(), before);
  });
});
