import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

// Nothing here tells an idle agent which of its hc terminals a restart ended,
// because herdr-core does. This fails when it no longer does.

const PI = process.env.RESTART_TEST_PI ?? resolve(import.meta.dirname, "../node_modules/.bin/pi");

function hasHc(): boolean {
  try {
    execFileSync("hc", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function until<T>(what: string, found: () => T | undefined | false): Promise<T> {
  for (const end = Date.now() + 60_000; Date.now() < end; await sleep(200)) {
    const value = found();
    if (value) return value;
  }
  assert.fail(`never happened: ${what}`);
}

test("after a restart herdr-core tells an idle agent which background terminal ended", { skip: !hasHc() && "hc is not installed" }, async (t) => {
  // A herdr-core of its own. Its socket's path has to be short.
  const scratch = mkdtempSync("/tmp/restart-hc-");
  const path = (name: string) => join(scratch, name);
  for (const name of ["agent", "agent/extensions", "bin", "run"]) mkdirSync(path(name), { mode: 0o700 });
  writeFileSync(path("log"), "");
  writeFileSync(path("agent/settings.json"), JSON.stringify({ defaultProvider: "fake", defaultModel: "fake" }));
  for (const [name, source] of [["model", "fixtures/restart-pi.ts"], ["restart", "../restart/index.ts"]]) {
    writeFileSync(path(`agent/extensions/${name}.ts`), `export { default } from ${JSON.stringify(resolve(import.meta.dirname, source))};\n`);
  }
  // herdr-core resumes a lost Pi with the command Pi told it, which is found on PATH.
  writeFileSync(path("bin/pi"), `#!/bin/sh\nexec "${PI}" "$@"\n`);
  chmodSync(path("bin/pi"), 0o755);
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(HC|HERDR|HORDE|PI)_/.test(name))),
    HC_SESSION: `restart-test-${process.pid}`, PATH: `${path("bin")}:${process.env.PATH}`,
    XDG_RUNTIME_DIR: path("run"), XDG_STATE_HOME: path("state"), XDG_CONFIG_HOME: path("config"), XDG_DATA_HOME: path("data"),
    PI_CODING_AGENT_DIR: path("agent"), PI_OFFLINE: "1", RESTART_TEST_LOG: path("log"),
  };
  const hc = (...args: string[]) => execFileSync("hc", args, { env, cwd: scratch, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => {
    hc("server", "stop");
    rmSync(scratch, { recursive: true, force: true });
  });
  const logged = () => readFileSync(path("log"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const settled = (pid: number) => logged().some((entry) => entry.pid === pid && entry.event === "settled");

  hc("server", "start");
  hc("run", "--bg", "--keep", "--name", "parent", "pi", "--no-mcp", "--no-skills", "--no-context-files", "--no-approve");
  const { pid } = await until("Pi starts", () => logged().find((entry) => entry.event === "opened"));
  hc("send", "parent", "run hc run --bg --name child sleep 600");
  await until("the agent is idle", () => settled(pid));

  // What a reboot does: the core first, then everything else.
  const child = JSON.parse(hc("get", "child")).pid;
  const { pid: core, holders } = JSON.parse(hc("server", "status"));
  process.kill(core, "SIGTERM");
  await sleep(500);
  for (const each of [pid, child, ...holders.map((holder: { pid: number }) => holder.pid)]) process.kill(each, "SIGTERM");
  await sleep(2000);
  hc("server", "start");

  const request = await until("the reopened Pi asks the model something", () => logged().find((entry) => entry.pid !== pid && entry.event === "request"));
  assert.match(request.messages.at(-1).text, /^<hc>\S+ child exited \(stopped_by_restart\)/);
});
