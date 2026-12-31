import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const EXTENSION = resolve(import.meta.dirname, "../prompt-text.ts");
const PI = resolve(import.meta.dirname, "../node_modules/.bin/pi");
const DATA = 0;
const CREDIT = 1;
const AUTOMATIC_INPUT = 6;

type Report = { pid: number; focus: number; ack: number };

/** A herdr-core of its own, away from the one that runs the user's terminals. */
function isolatedCore(t: TestContext) {
  // A socket path has room for about 100 characters, which macOS's own temporary folder nearly fills.
  const scratch = mkdtempSync("/tmp/prompt-text-");
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("HC_")));
  env.HC_SESSION = `test-${scratch.slice("/tmp/".length)}`;
  for (const name of ["STATE_HOME", "CONFIG_HOME", "RUNTIME_DIR", "DATA_HOME", "CACHE_HOME"]) {
    const dir = join(scratch, name);
    mkdirSync(dir);
    env[`XDG_${name}`] = dir;
  }
  execFileSync("hc", ["server", "start"], { env, stdio: "ignore" });
  const connection = spawn("hc", ["connect"], { env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => {
    // Output still in the pipe would be answered with credit, on a connection that is gone.
    connection.stdout.destroy();
    connection.kill();
    execFileSync("hc", ["server", "stop"], { env, stdio: "ignore" });
    rmSync(scratch, { recursive: true, force: true });
  });

  let received = Buffer.alloc(0);
  let framed = false;
  let lastId = 0;
  const calls = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void }>();
  const output = new Map<number, string>();
  const frame = (channel: number, kind: number, payload: Buffer) => {
    const header = Buffer.alloc(9);
    header.writeUInt32LE(channel, 0);
    header.writeUInt8(kind, 4);
    header.writeUInt32LE(payload.length, 5);
    connection.stdin.write(Buffer.concat([header, payload]));
  };
  const answer = (json: string) => {
    const { id, result, error } = JSON.parse(json);
    const call = calls.get(id);
    if (error) call?.reject(new Error(JSON.stringify(error)));
    else call?.resolve(result);
  };
  connection.stdout.on("data", (data: Buffer) => {
    received = Buffer.concat([received, data]);
    if (!framed) {
      const end = received.indexOf("\n");
      if (end < 0) return;
      framed = true;
      answer(received.subarray(0, end).toString());
      received = received.subarray(end + 1);
    }
    while (received.length >= 9 && received.length >= 9 + received.readUInt32LE(5)) {
      const [channel, kind, length] = [received.readUInt32LE(0), received.readUInt8(4), received.readUInt32LE(5)];
      const payload = received.subarray(9, 9 + length);
      received = received.subarray(9 + length);
      if (kind !== DATA) continue;
      if (channel === 0) {
        answer(payload.toString());
        continue;
      }
      output.set(channel, (output.get(channel) ?? "") + payload.toString("latin1"));
      const credit = Buffer.alloc(4);
      credit.writeUInt32LE(length);
      frame(channel, CREDIT, credit);
    }
  });
  const call = (method: string, params: object) => new Promise<any>((resolve, reject) => {
    const id = ++lastId;
    calls.set(id, { resolve, reject });
    const request = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    if (framed) frame(0, DATA, Buffer.from(request));
    else connection.stdin.write(`${request}\n`);
  });

  return {
    scratch,
    connect: () => call("hello", { generation: 1, framed: true }),
    /** Starts a program in a terminal of its own and watches what it writes. */
    async run(argv: string[]) {
      const { address } = await call("terminal.run", {
        argv, cwd: scratch, env: { PI_CODING_AGENT_DIR: join(scratch, "agent"), PI_OFFLINE: "1" },
      });
      const { channel } = await call("terminal.attach", { terminal: address, cols: 100, rows: 30 });
      const reports = (): Report[] => [...(output.get(channel) ?? "").matchAll(/\x1b\]7173;pid=(\d+):focus=(\d):ack=(\d+)/g)]
        .map(([, pid, focus, ack]) => ({ pid: Number(pid), focus: Number(focus), ack: Number(ack) }));
      return {
        type: (text: string) => frame(channel, DATA, Buffer.from(text)),
        ask: (question: number) => frame(channel, AUTOMATIC_INPUT, Buffer.from(`\x1b]7173;?${question}\x1b\\`)),
        output: () => output.get(channel) ?? "",
        reports,
        /** What herdr-core names, which is nothing for a moment after a program starts. */
        async foreground(): Promise<number> {
          let pid: number | undefined;
          await until(async () => {
            pid = (await call("terminal.get", { terminal: address })).foreground?.pid;
            return pid !== undefined;
          }, () => "the terminal has no foreground program");
          return pid!;
        },
        /** herdr-core notices a new foreground program a moment later. */
        async becomesForeground(pid: number): Promise<void> {
          await until(async () => await this.foreground() === pid, () => `${pid} never became the foreground pid`);
        },
        /** The last report, once it says this about the focus. */
        async report(focus: number): Promise<Report> {
          await until(() => reports().at(-1)?.focus === focus, () => `no focus=${focus} in ${JSON.stringify(output.get(channel))}`);
          return reports().at(-1)!;
        },
      };
    },
  };
}

async function until(done: () => boolean | Promise<boolean>, why: () => string): Promise<void> {
  for (const end = Date.now() + 30_000; !(await done());) {
    if (Date.now() > end) assert.fail(why());
    await sleep(20);
  }
}

/** The process that runs Pi, which writes its pid before it becomes Pi. */
function launcher(scratch: string, name: string) {
  const path = join(scratch, name);
  writeFileSync(path, `echo "Pi is $$."\nexec ${PI} --no-session --no-extensions --no-mcp --no-approve -e ${EXTENSION}\n`);
  return path;
}
const piPid = (output: string) => Number(/Pi is (\d+)\./.exec(output)![1]);

const fish = execFileSync("fish", ["-c", "status fish-path"], { encoding: "utf8" }).trim();

test("Pi started from a shell reports the terminal's foreground pid", async (t) => {
  const core = isolatedCore(t);
  await core.connect();
  const terminal = await core.run([fish, "-l"]);
  const shell = await terminal.foreground();
  terminal.type(`bash ${launcher(core.scratch, "pi.sh")}\r`);
  const { pid } = await terminal.report(1);
  await terminal.becomesForeground(pid);
  assert.equal(pid, piPid(terminal.output()));

  process.kill(pid, "SIGKILL");
  await terminal.becomesForeground(shell);
  assert.notEqual(terminal.reports().at(-1)!.pid, shell);
});

// As `hc run` starts Pi, and as spawn-worker does, which leaves a shell behind.
for (const [name, line] of [["fish -lic", "command $argv[2..]"], ["a worker's fish -lic", "command $argv[2..]; exec $argv[1] -li"]] as const) {
  test(`Pi started by ${name} reports the terminal's foreground pid`, async (t) => {
    const core = isolatedCore(t);
    await core.connect();
    const terminal = await core.run([fish, "-lic", line, fish, "bash", launcher(core.scratch, "pi.sh")]);
    const { pid } = await terminal.report(1);
    await terminal.becomesForeground(pid);
    assert.notEqual(pid, piPid(terminal.output()), "fish leads the group");
    terminal.ask(7);
    await until(() => terminal.reports().at(-1)!.ack === 7, () => "Pi never answered");
    assert.deepEqual(terminal.reports().at(-1), { pid, focus: 1, ack: 7 });
  });
}

test("a shell that takes over from a killed Pi, under the same pid, has no prompt", async (t) => {
  const core = isolatedCore(t);
  await core.connect();
  const terminal = await core.run([fish, "-lic", "command $argv[2..]; exec $argv[1] -li", fish, "bash", launcher(core.scratch, "pi.sh")]);
  const { pid } = await terminal.report(1);
  process.kill(piPid(terminal.output()), "SIGKILL");
  assert.equal((await terminal.report(0)).pid, pid);
  terminal.type("echo shell is (math 40 + 2)\r");
  await until(() => terminal.output().includes("shell is 42"), () => JSON.stringify(terminal.output()));
  assert.equal(await terminal.foreground(), pid);
  // As Horde does if it was away when Pi died. fish takes it without typing it.
  terminal.ask(9);
  terminal.type("echo then (math 40 + 3)\r");
  await until(() => terminal.output().includes("then 43"), () => JSON.stringify(terminal.output()));
  assert.equal(terminal.reports().at(-1)!.focus, 0);
});
