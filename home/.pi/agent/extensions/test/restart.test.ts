import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { exchange } from "../chief-of-staff/mail.ts";
import type { Restart } from "../restart/record.ts";

// RESTART_TEST_PI runs these against another Pi, such as the installed one.
const PI = process.env.RESTART_TEST_PI ?? resolve(import.meta.dirname, "../node_modules/.bin/pi");
const EXTENSIONS = ["fixtures/restart-pi.ts", "fixtures/restart-waits.ts", "../restart/index.ts"].flatMap((path) => ["-e", resolve(import.meta.dirname, path)]);
const TERMINAL = resolve(import.meta.dirname, "fixtures/terminal.py");

type Logged = {
  event: "start" | "opened" | "request" | "settled" | "shutdown";
  pid: number;
  reason?: string;
  session?: string;
  restart?: Restart;
  messages?: { role: string; text: string }[];
};
type Pi = Awaited<ReturnType<ReturnType<typeof machine>["open"]>>;

async function until<T>(what: string, found: () => T | undefined | false): Promise<T> {
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(20)) {
    const value = found();
    if (value) return value;
  }
  assert.fail(`never happened: ${what}`);
}

/** A machine of its own for real Pi processes: scratch settings, sessions and state. */
function machine(t: TestContext) {
  const scratch = mkdtempSync(join(tmpdir(), "restart-"));
  const log = join(scratch, "log");
  writeFileSync(log, "");
  mkdirSync(join(scratch, "agent"));
  const running = new Set<() => void>();
  t.after(() => {
    for (const stop of running) stop();
    rmSync(scratch, { recursive: true, force: true });
  });
  const logged = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Logged);

  return {
    scratch,
    records: () => {
      const directory = join(scratch, "state", "pi", "restart");
      return existsSync(directory) ? readdirSync(directory) : [];
    },
    /** Starts Pi in a terminal, on a new session or a saved one. */
    async open({ session, terminal = "t1", signal = true, lines, starts, slowSettle, slowPs, later, model = "fake/fake", args = [], extensions = [], variables = {} }:
      { session?: string; terminal?: string; signal?: boolean; lines?: string; starts?: string; slowSettle?: boolean; slowPs?: boolean; later?: number; model?: string; args?: string[]; extensions?: string[]; variables?: NodeJS.ProcessEnv } = {}) {
      const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(HC|PI)_/.test(name)));
      Object.assign(env, {
        PI_CODING_AGENT_DIR: join(scratch, "agent"), PI_OFFLINE: "1", XDG_STATE_HOME: join(scratch, "state"),
        HC_TERMINAL_ID: terminal, RESTART_TEST_LOG: log,
      });
      if (lines) env.RESTART_TEST_LINES = lines;
      if (starts) env.RESTART_TEST_STARTS = starts;
      if (later) env.RESTART_TEST_LATER = String(later);
      if (slowSettle) env.RESTART_TEST_SLOW_SETTLE = "1";
      if (slowPs) {
        // Answers at once and takes a second to exit.
        mkdirSync(join(scratch, "bin"));
        writeFileSync(join(scratch, "bin", "ps"), `#!/bin/sh\nPATH="${process.env.PATH}"\nps "$@"\nsleep 1\n`);
        chmodSync(join(scratch, "bin", "ps"), 0o755);
        env.PATH = `${join(scratch, "bin")}:${process.env.PATH}`;
      }
      Object.assign(env, variables);
      const before = logged().length;
      const child = spawn("python3", [
        TERMINAL, signal ? "signal" : "no-signal", PI, "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files",
        "--no-approve", "--session-dir", join(scratch, "sessions"), "--model", model, ...extensions, ...EXTENSIONS,
        ...(session ? ["--session", session] : []), ...args,
      ], { env, cwd: scratch, stdio: ["pipe", "pipe", "inherit"] });
      let output = "";
      child.stdout.on("data", (data) => { output += data; });
      child.stdin.on("error", () => {});
      const events = (event: Logged["event"]) => logged().slice(before).filter((entry) => entry.pid === pid && entry.event === event);
      let pid = 0;
      const started = await until("Pi starts", () => logged().slice(before).find((entry) => entry.event === "start"));
      pid = started.pid;
      const alive = () => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      running.add(() => {
        child.kill("SIGKILL");
        if (alive()) process.kill(pid, "SIGKILL");
      });
      const pi = {
        session: started.session!,
        restart: started.restart,
        events,
        output: () => output,
        type: (text: string) => child.stdin.write(text),
        kill: (name: NodeJS.Signals) => process.kill(pid, name),
        loseTerminal: () => child.kill("SIGKILL"),
        exited: () => until("Pi exits", () => !alive()),
        requests: (count: number) => until(`request ${count}`, () => events("request").length >= count && events("request")),
        settled: (count: number) => until(`run ${count} settles`, () => events("settled").length >= count && events("settled")),
        /** The run is over and the record says so, which can be a moment after extensions hear it. */
        async idle() {
          await pi.settled(1);
          const record = join(scratch, "state", "pi", "restart", `${pi.session}.json`);
          await until("the record says the run is over", () => JSON.parse(readFileSync(record, "utf8")).running === false);
        },
        /** Asks for something and returns what the model received. */
        async ask(prompt: string) {
          const earlier = events("request").length;
          const asked = () => events("request").slice(earlier).find((entry) => entry.messages!.some(({ text }) => text === prompt));
          child.stdin.write(`${prompt}\r`);
          return (await until(`the model gets "${prompt}"`, asked)).messages!;
        },
        async quit() {
          child.stdin.write("\x04");
          await pi.exited();
        },
      };
      // With slowPs the test acts while Pi is still opening the session.
      if (!slowPs) await until("every extension has the session", () => events("opened").length > 0);
      return pi;
    },
  };
}

const notices = (messages: { text: string }[]) => messages.map(({ text }) => text).filter((text) => text.startsWith("<restart-notice>"));

/** Nothing was started or said since Pi opened: the first thing the model gets is this prompt. */
async function assertQuiet(pi: Pi) {
  const messages = await pi.ask("anything new?");
  assert.equal(pi.events("request").length, 1);
  assert.equal(messages.at(-1)!.text, "anything new?");
}

const endings: Record<string, { end: (pi: Pi) => void; signal?: boolean; graceful: boolean }> = {
  SIGTERM: { end: (pi) => pi.kill("SIGTERM"), graceful: true },
  SIGHUP: { end: (pi) => pi.kill("SIGHUP"), graceful: true },
  "a terminal that disappears": { end: (pi) => pi.loseTerminal(), graceful: true },
  "a terminal that disappears without a signal": { end: (pi) => pi.loseTerminal(), signal: false, graceful: true },
  SIGKILL: { end: (pi) => pi.kill("SIGKILL"), graceful: false },
};

for (const [name, { end, signal, graceful }] of Object.entries(endings)) {
  test(`${name} while answering: the agent continues by itself, once`, async (t) => {
    const { open } = machine(t);
    const first = await open({ signal });
    await first.ask("hang");
    end(first);
    await first.exited();
    if (graceful) {
      // Any extension can ask during the shutdown, as soon as the run settles.
      for (const event of ["settled", "shutdown"] as const) {
        assert.deepEqual(first.events(event).map(({ restart }) => restart?.run), [{ unfinished: [] }]);
      }
    } else {
      assert.deepEqual(first.events("shutdown"), []);
    }

    const second = await open({ session: first.session });
    assert.deepEqual(second.restart, { at: second.restart!.at, exact: graceful, terminal: "t1", run: { unfinished: [] } });
    const [{ messages }] = await second.requests(1);
    assert.equal(messages![0].text, "hang");
    const [notice] = notices([messages!.at(-1)!]);
    assert.match(notice, graceful ? /^<restart-notice>\nPi was cut off at / : /^<restart-notice>\nPi was cut off some time after /);
    assert.match(notice, /which did not finish\.\n\nContinue\.\n<\/restart-notice>$/);
    assert.equal((await second.settled(1))[0].restart, undefined);
    await second.quit();

    const third = await open({ session: first.session });
    assert.equal(third.restart, undefined);
    assert.equal(notices(await third.ask("again")).length, 1, "the first notice is still in the conversation");
    assert.equal(third.events("request").length, 1);
  });

  test(`${name} while a command runs: the agent is told which, and it isn't rerun`, async (t) => {
    const { open, scratch } = machine(t);
    const marker = join(scratch, "marker");
    const command = `echo $$ >> ${marker}; exec sleep 60`;
    const first = await open({ signal });
    await first.ask(`run ${command}`);
    const pid = await until("the command runs", () => existsSync(marker) && readFileSync(marker, "utf8"));
    // A killed Pi leaves its command running.
    if (!graceful) t.after(() => process.kill(Number(pid), "SIGKILL"));
    end(first);
    await first.exited();

    const second = await open({ session: first.session });
    const [{ messages }] = await second.requests(1);
    const [notice] = notices([messages!.at(-1)!]);
    assert.ok(notice.includes(`Each may or may not have finished, so check before you repeat one:\n- bash ${JSON.stringify({ command })}\n`), notice);
    await second.settled(1);
    assert.equal(second.events("request").length, 1);
    assert.equal(readFileSync(marker, "utf8"), pid);
  });

  test(`${name} after the run finished: nothing happens`, async (t) => {
    const { open } = machine(t);
    const first = await open({ signal });
    await first.ask("hello");
    await first.idle();
    end(first);
    await first.exited();
    await assertQuiet(await open({ session: first.session }));
  });

  test(`${name} after Esc: nothing happens`, async (t) => {
    const { open } = machine(t);
    const first = await open({ signal });
    await first.ask("hang");
    first.type("\x1b");
    await first.idle();
    end(first);
    await first.exited();
    await assertQuiet(await open({ session: first.session }));
  });

  test(`${name}, then opened in another terminal: the next turn carries the message`, async (t) => {
    const { open } = machine(t);
    const first = await open({ signal });
    await first.ask("hang");
    end(first);
    await first.exited();

    // Looking and leaving doesn't use the message up.
    const look = await open({ session: first.session, terminal: "t2" });
    await sleep(500);
    await look.quit();
    assert.deepEqual(look.events("request"), []);

    const second = await open({ session: first.session, terminal: "t2" });
    const messages = await second.ask("what happened?");
    assert.equal(second.events("request").length, 1);
    assert.equal(messages.at(-2)!.text, "what happened?");
    assert.match(messages.at(-1)!.text, /which did not finish\.\n<\/restart-notice>$/);
    await second.settled(1);
    assert.equal(notices(await second.ask("and now?")).length, 1);
  });
}

for (const [name, prompt] of [["answering", "hang"], ["running a command", "run sleep 60"]]) {
  test(`quitting while ${name}: nothing happens`, async (t) => {
    const { open, records } = machine(t);
    const first = await open();
    await first.ask(prompt);
    await first.quit();
    assert.equal(first.events("shutdown")[0].restart, undefined);
    assert.deepEqual(records(), []);
    await assertQuiet(await open({ session: first.session }));
  });
}

for (const end of ["SIGTERM", "SIGKILL"] as const) {
  test(`${end} after the run finished, while another extension still handles that: nothing happens`, async (t) => {
    const { open } = machine(t);
    const first = await open({ slowSettle: true });
    await first.ask("hello");
    await first.idle();
    first.kill(end);
    await first.exited();
    await assertQuiet(await open({ session: first.session }));
  });
}

test("a run that another extension starts while Pi starts up continues too", async (t) => {
  const { open } = machine(t);
  const first = await open({ starts: "hang" });
  await first.requests(1);
  first.kill("SIGTERM");
  await first.exited();
  const second = await open({ session: first.session });
  assert.equal(notices((await second.requests(1))[0].messages!).length, 1);
});

test("a run that another extension starts while Pi starts up carries the message", async (t) => {
  const { open } = machine(t);
  const first = await open();
  await first.ask("hang");
  first.kill("SIGKILL");
  await first.exited();
  const second = await open({ session: first.session, starts: "mail" });
  const [{ messages }] = await second.requests(1);
  assert.equal(messages!.at(-2)!.text, "mail");
  assert.equal(notices([messages!.at(-1)!]).length, 1);
  await second.settled(1);
  assert.equal(notices(await second.ask("and now?")).length, 1);
  assert.equal(second.events("request").length, 2);
});

test("a run that another extension starts in a session that was idle carries nothing", async (t) => {
  const { open } = machine(t);
  const first = await open();
  await first.ask("hello");
  await first.idle();
  first.kill("SIGTERM");
  await first.exited();
  const second = await open({ session: first.session, starts: "mail" });
  assert.equal((await second.requests(1))[0].messages!.at(-1)!.text, "mail");
});

test("a run cut off again continues again", async (t) => {
  const { open } = machine(t);
  const first = await open();
  await first.ask("hang");
  first.kill("SIGKILL");
  await first.exited();
  const second = await open({ session: first.session });
  await second.settled(1);
  await second.ask("hang");
  second.kill("SIGTERM");
  await second.exited();
  const third = await open({ session: first.session });
  assert.equal(notices((await third.requests(1))[0].messages!).length, 2);
});

test("a copy opened while the session's Pi still works doesn't take it for cut off", async (t) => {
  const { open } = machine(t);
  const first = await open();
  await first.ask("hang");
  const copy = await open({ session: first.session, terminal: "t2" });
  assert.equal(copy.restart, undefined);
  await copy.quit();
  first.kill("SIGKILL");
  await first.exited();
  assert.ok((await open({ session: first.session })).restart?.run);
});

// Two Pis can have one session, such as an orchestrator and its standby copy.
const withCopy: Record<string, (working: Pi, copy: Pi) => Promise<void>> = {
  "its idle copy gets SIGHUP, then it gets SIGKILL": async (working, copy) => {
    copy.kill("SIGHUP");
    await copy.exited();
    working.kill("SIGKILL");
    await working.exited();
  },
  "it gets SIGTERM, then the user quits its idle copy": async (working, copy) => {
    working.kill("SIGTERM");
    await working.exited();
    await copy.quit();
  },
  "both get SIGTERM, the idle copy last": async (working, copy) => {
    working.kill("SIGTERM");
    await working.exited();
    copy.kill("SIGTERM");
    await copy.exited();
  },
  "it gets SIGKILL, then its idle copy gets SIGTERM": async (working, copy) => {
    working.kill("SIGKILL");
    await working.exited();
    copy.kill("SIGTERM");
    await copy.exited();
  },
};
for (const [name, end] of Object.entries(withCopy)) {
  test(`${name}: the run continues`, async (t) => {
    const { open } = machine(t);
    const working = await open();
    await working.ask("hang");
    await end(working, await open({ session: working.session, terminal: "t2" }));
    const again = await open({ session: working.session });
    assert.equal(notices((await again.requests(1))[0].messages!).length, 1);
  });
}

test("a run cut off while a copy is just opening continues", async (t) => {
  const { open } = machine(t);
  const working = await open();
  await working.ask("hang");
  const copy = await open({ session: working.session, terminal: "t2", slowPs: true });
  working.kill("SIGTERM");
  await working.exited();
  await until("the copy has opened", () => copy.events("opened").length > 0);
  await copy.quit();
  const again = await open({ session: working.session });
  assert.equal(notices((await again.requests(1))[0].messages!).length, 1);
});

test("a copy whose own run ends after the session's Pi was killed leaves that run to continue", async (t) => {
  const { open } = machine(t);
  const working = await open();
  await working.ask("hello");
  await working.idle();
  const copy = await open({ session: working.session, terminal: "t2" });
  await copy.ask("hang");
  await working.ask("hang");
  working.kill("SIGKILL");
  await working.exited();
  copy.type("\x1b");
  await copy.settled(1);
  await copy.quit();
  const again = await open({ session: working.session });
  assert.equal(notices((await again.requests(1))[0].messages!).length, 1);
});

test("a PID that something else has after the restart doesn't pass for the session's Pi", async (t) => {
  const { open, scratch, records } = machine(t);
  const first = await open();
  await first.ask("hang");
  first.kill("SIGKILL");
  await first.exited();
  const [name] = records();
  const path = join(scratch, "state", "pi", "restart", name);
  const record = JSON.parse(readFileSync(path, "utf8"));
  // This test's own PID, in a record from before this test started.
  writeFileSync(path, JSON.stringify({ ...record, pid: process.pid, at: performance.timeOrigin - 5000 }));
  const second = await open({ session: first.session });
  assert.equal(notices((await second.requests(1))[0].messages!).length, 1);
});

test("other extensions' lines come in the same message, and start a turn for an idle session", async (t) => {
  const { open } = machine(t);
  const lines = "- t7 `npm run build` ended";
  const idle = await open();
  await idle.ask("hello");
  await idle.settled(1);
  idle.kill("SIGTERM");
  await idle.exited();
  const told = await open({ session: idle.session, lines });
  const [{ messages }] = await told.requests(1);
  assert.match(messages!.at(-1)!.text, /^<restart-notice>\nPi was cut off at [^\n]+\n\n- t7 `npm run build` ended\n<\/restart-notice>$/);
  await told.settled(1);
  await told.ask("hang");
  told.kill("SIGKILL");
  await told.exited();
  const both = await open({ session: idle.session, lines });
  assert.match((await both.requests(1))[0].messages!.at(-1)!.text, /did not finish\.\n\n- t7 `npm run build` ended\n\nContinue\.\n/);
  await both.quit();
  // Quitting isn't a restart, so nobody is asked for lines.
  await assertQuiet(await open({ session: idle.session, lines }));
});

/** Runs a command that replaces or reloads the session, picking the first choice when it offers some. */
async function command(pi: Pi, text: string, reason: string, search?: string) {
  await sleep(300);
  pi.type(text);
  await sleep(300);
  pi.type("\r");
  if (search !== undefined) {
    await sleep(500);
    pi.type(search);
    await sleep(500);
    pi.type("\r");
  }
  return until(`${text} starts a session`, () => pi.events("start").find((entry) => entry.reason === reason));
}

test("a fork of a cut-off session, /reload, /new and /fork start nothing and leave nothing behind", async (t) => {
  const { open, records } = machine(t);
  const cut = await open();
  await cut.ask("hang");
  cut.kill("SIGKILL");
  await cut.exited();

  const pi = await open({ args: ["--fork", cut.session] });
  assert.notEqual(pi.session, cut.session);
  await assertQuiet(pi);
  await pi.settled(1);
  assert.equal((await command(pi, "/reload", "reload")).restart, undefined);
  assert.equal((await command(pi, "/new", "new")).restart, undefined);
  // Leaving a session mid-run is the user's choice.
  await pi.ask("hang");
  assert.equal((await command(pi, "/fork", "fork", "")).restart, undefined);
  assert.equal(pi.events("request").length, 2);
  pi.type("\x03"); // Clears the prompt the fork put back, which Ctrl+D needs.
  await sleep(100);
  await pi.quit();
  assert.deepEqual(pi.events("shutdown").map(({ reason, restart }) => [reason, restart]),
    [["reload", undefined], ["new", undefined], ["fork", undefined], ["quit", undefined]]);
  assert.deepEqual(records(), [`${cut.session}.json`]);
});

test("a cut-off session picked with /resume starts nothing, and its next turn carries the message, after /reload too", async (t) => {
  const { open } = machine(t);
  const cut = await open();
  await cut.ask("hang");
  cut.kill("SIGTERM");
  await cut.exited();

  const pi = await open();
  assert.ok((await command(pi, "/resume", "resume", "hang")).restart?.run);
  assert.ok((await command(pi, "/reload", "reload")).restart?.run);
  const messages = await pi.ask("what happened?");
  assert.equal(pi.events("request").length, 1);
  assert.equal(notices([messages.at(-1)!]).length, 1);
});

for (const end of ["SIGTERM", "SIGKILL"] as const) {
  test(`${end} during a new session's first answer keeps the session`, async (t) => {
    const { open, scratch } = machine(t);
    const first = await open();
    assert.ok(!existsSync(join(scratch, "sessions")) || readdirSync(join(scratch, "sessions")).length === 0);
    await first.ask("hang");
    assert.equal(readdirSync(join(scratch, "sessions")).length, 1);
    first.kill(end);
    await first.exited();
    const second = await open({ session: first.session });
    assert.equal((await second.requests(1))[0].messages![0].text, "hang");
  });
}

const REVIEW_ENDED = /\n\nThese background code reviews you started ended with it, before their findings reached you\. Start a new review with run_code_review if one is still needed:\n- Review session ID: review-1 · Reviewer model: fake\/reviewer · Task context: PR 12\n/;

/** The run that started the review is over, and the agent waits for its findings. */
async function waitForReview(pi: Pi) {
  await pi.ask("review PR 12");
  await pi.requests(2);
  await pi.idle();
}

for (const [name, { end, signal }] of Object.entries(endings)) {
  test(`${name} while the agent waits for a code review: it hears once that the review ended`, async (t) => {
    const { open } = machine(t);
    const first = await open({ signal });
    await waitForReview(first);
    end(first);
    await first.exited();

    const second = await open({ session: first.session });
    const [{ messages }] = await second.requests(1);
    const [notice] = notices([messages!.at(-1)!]);
    assert.match(notice, REVIEW_ENDED);
    assert.doesNotMatch(notice, /did not finish|Continue\./);
    await second.idle();
    second.kill("SIGTERM");
    await second.exited();

    const third = await open({ session: first.session });
    assert.equal(notices(await third.ask("anything new?")).length, 1);
    assert.equal(third.events("request").length, 1);
  });

  test(`${name} while the agent waits for its usage limit to reset: it still resumes then, once`, async (t) => {
    const { open } = machine(t);
    const model = "claude-bridge/fake";
    const first = await open({ signal, model });
    await first.ask("limit");
    await first.idle();
    end(first);
    await first.exited();

    // Not due yet, and it survives another restart.
    const second = await open({ session: first.session, signal, model });
    await sleep(500);
    end(second);
    await second.exited();
    assert.deepEqual(second.events("request"), []);

    const third = await open({ session: first.session, model, later: 5 * 60_000 });
    const [{ messages }] = await third.requests(1);
    assert.equal(messages!.at(-1)!.text, "Continue.");
    assert.deepEqual(notices(messages!), []);
    await third.idle();
    third.kill("SIGTERM");
    await third.exited();
    await assertQuiet(await open({ session: first.session, model, later: 10 * 60_000 }));
  });
}

test("a run cut off while a code review was running: one message says both", async (t) => {
  const { open } = machine(t);
  const first = await open();
  await waitForReview(first);
  await first.ask("hang");
  first.kill("SIGTERM");
  await first.exited();
  const second = await open({ session: first.session });
  const [{ messages }] = await second.requests(1);
  const found = notices(messages!);
  assert.equal(found.length, 1);
  assert.match(found[0], /did not finish\./);
  assert.match(found[0], REVIEW_ENDED);
  assert.match(found[0], /\n\nContinue\.\n/);
});

test("a code review that ended, then opened in another terminal: the next turn says so", async (t) => {
  const { open } = machine(t);
  const first = await open();
  await waitForReview(first);
  first.kill("SIGTERM");
  await first.exited();
  // Looking and leaving doesn't use the message up.
  const look = await open({ session: first.session, terminal: "t2" });
  await sleep(500);
  await look.quit();
  assert.deepEqual(look.events("request"), []);
  const second = await open({ session: first.session, terminal: "t2" });
  assert.match(notices(await second.ask("what happened?"))[0], REVIEW_ENDED);
  assert.equal(second.events("request").length, 1);
});

test("a run that another extension starts while Pi starts up says which code review ended", async (t) => {
  const { open } = machine(t);
  const first = await open();
  await waitForReview(first);
  first.kill("SIGKILL");
  await first.exited();
  const second = await open({ session: first.session, starts: "mail" });
  const [{ messages }] = await second.requests(1);
  assert.equal(messages!.at(-2)!.text, "mail");
  assert.match(notices([messages!.at(-1)!])[0], REVIEW_ENDED);
});

test("quitting while the agent waits: the code review is dropped and the usage limit doesn't resume", async (t) => {
  const { open } = machine(t);
  const model = "claude-bridge/fake";
  const first = await open({ model });
  await waitForReview(first);
  await first.ask("limit");
  await first.settled(2);
  await first.quit();
  await assertQuiet(await open({ session: first.session, model, later: 5 * 60_000 }));
});

test("quitting before the agent heard about a restart cancels the usage-limit resume too", async (t) => {
  const { open } = machine(t);
  const model = "claude-bridge/fake";
  const first = await open({ model });
  await waitForReview(first);
  await first.ask("limit");
  await first.settled(2);
  first.kill("SIGTERM");
  await first.exited();
  const look = await open({ session: first.session, terminal: "t2", model });
  await look.quit();
  const second = await open({ session: first.session, terminal: "t2", model, later: 5 * 60_000 });
  await sleep(500);
  assert.deepEqual(second.events("request"), []);
});

/** A machine whose Pis have PR Watch and the Chief of Staff's mail, and reach neither GitHub nor herdr-core. */
function reportingMachine(t: TestContext) {
  const { open, scratch } = machine(t);
  const bin = join(scratch, "stubs");
  mkdirSync(bin);
  for (const name of ["gh", "ghp", "hc", "pi-roster"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  execFileSync("git", ["init", "--quiet", "-b", "ticket-one"], { cwd: scratch });
  // Pi loads extensions by name, so these before restart/ and usage-limit-resume/.
  const extensions = ["../chief-of-staff/index.ts", "../pr-watch.ts"].flatMap((path) => ["-e", resolve(import.meta.dirname, path)]);
  return {
    scratch,
    open: ({ variables = {}, ...options }: Parameters<typeof open>[0] = {}) => open({
      ...options,
      extensions,
      variables: { PATH: `${bin}:${process.env.PATH}`, PI_PR_WATCH_STATE_DIR: join(scratch, "pr-watch"), ...variables },
    }),
  };
}

/** A worker, and what its orchestrator reads about it. */
function workerMachine(t: TestContext) {
  const { open, scratch } = reportingMachine(t);
  const session = randomUUID();
  const orchestration = join(scratch, "pr-watch", "parent");
  type Settlement = { assistantEntryId: string; response: string };
  const snapshot = (): { latestSettlement?: Settlement; replies?: Settlement[]; quotaWait?: object } | undefined => {
    const path = join(orchestration, `${session}.json`);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  };
  return {
    open,
    snapshot,
    start: (options: Parameters<typeof open>[0] = {}) => open({
      ...options, args: ["--session-id", session], variables: { PI_PARENT_ORCHESTRATION_SESSION_ID: "parent", ...options.variables },
    }),
    reported: (response: string) => until(`the orchestrator hears "${response}"`, () => snapshot()?.latestSettlement?.response === response && snapshot()),
    orchestratorSays(text: string) {
      const inbox = join(orchestration, "inbox", session);
      mkdirSync(inbox, { recursive: true });
      writeFileSync(join(inbox, "m1.json"), JSON.stringify({ version: 1, id: "m1", text }));
    },
  };
}

/** A session with an assignment from the Chief, and the reports it sends the Chief. */
async function assignedMachine(t: TestContext) {
  const { open, scratch } = reportingMachine(t);
  const session = randomUUID();
  const root = join(scratch, "state", "pi", "chief-of-staff");
  const reports = async () => (await exchange(root, {
    version: 1, deliver: [], awaiting: [], acknowledge: [], receipts: [],
    links: [{
      sessionId: session, linkId: "link-1", state: "linked", since: 1,
      assignments: [{ id: "a1", kind: "errand", title: "Synthetic errand", reports: true }],
    }],
  })).outgoing.map(({ report }) => report);
  await reports();
  return {
    open,
    reports,
    /** Opens the session and lets one run finish, so its Pi is known to report. */
    async start(options: Parameters<typeof open>[0] = {}) {
      const pi = await open({ ...options, args: ["--session-id", session] });
      await pi.ask("hello");
      for (const end = Date.now() + 30_000; (await reports()).length === 0; await sleep(20)) assert.ok(Date.now() < end, "the first run is reported");
      return pi;
    },
  };
}

/**
 * Waits for an idle Pi to exit. Without a signal it only notices that its
 * terminal is gone when it next writes to it, which can take a minute with
 * these extensions. A resize makes it write.
 */
async function idleExited(pi: Pi) {
  const resize = setInterval(() => {
    try {
      pi.kill("SIGWINCH");
    } catch {
      // It exited.
    }
  }, 100);
  try {
    await pi.exited();
  } finally {
    clearInterval(resize);
  }
}

for (const [name, { end, signal }] of Object.entries(endings)) {
  test(`${name}: the orchestrator hears nothing of the cut-off, and the continued run answers its message`, async (t) => {
    const { start, open, snapshot, reported, orchestratorSays } = workerMachine(t);
    const first = await start({ signal });
    await first.ask("hello");
    const { latestSettlement } = await reported("answered");
    orchestratorSays("hang");
    await first.requests(2);
    end(first);
    await first.exited();
    assert.deepEqual(snapshot()!.latestSettlement, latestSettlement);
    assert.equal(snapshot()!.replies, undefined);

    await open({ session: first.session });
    const { replies } = await until("the continued run answers", () => snapshot()!.replies && snapshot()!);
    assert.deepEqual(replies!.map(({ response }) => response), ["answered"]);
    assert.notEqual(replies![0].assistantEntryId, latestSettlement!.assistantEntryId);
  });

  test(`${name}: the Chief hears nothing of the cut-off, and gets the continued run's report`, async (t) => {
    const { start, open, reports } = await assignedMachine(t);
    const first = await start({ signal });
    await first.ask("hang");
    end(first);
    await first.exited();
    assert.deepEqual(await reports(), ["settled"]);

    const second = await open({ session: first.session });
    await second.settled(1);
    for (const end = Date.now() + 30_000; (await reports()).length < 2; await sleep(20)) assert.ok(Date.now() < end, "the continued run is reported");
    assert.deepEqual(await reports(), ["settled", "settled"]);
  });

  test(`${name} while a worker waits for its usage limit to reset: its orchestrator hears of the pause alone, then of the resumed run`, async (t) => {
    const { start, open, snapshot, reported } = workerMachine(t);
    const model = "claude-bridge/fake";
    const first = await start({ signal, model });
    await first.ask("limit");
    const { quotaWait } = await until("the orchestrator hears of the pause", () => snapshot()?.quotaWait && snapshot()!);
    await first.idle();
    end(first);
    await idleExited(first);
    assert.deepEqual(snapshot()!.quotaWait, quotaWait);
    assert.equal(snapshot()!.latestSettlement, undefined);

    await open({ session: first.session, model, later: 5 * 60_000 });
    assert.equal((await reported("answered")).quotaWait, undefined);
  });

  test(`${name} while an assigned session waits for its usage limit to reset: the Chief hears of the pause alone, then of the resumed run`, async (t) => {
    const { start, open, reports } = await assignedMachine(t);
    const model = "claude-bridge/fake";
    const first = await start({ signal, model });
    await first.ask("limit");
    for (const end = Date.now() + 30_000; (await reports()).length < 2; await sleep(20)) assert.ok(Date.now() < end, "the pause is reported");
    await first.idle();
    end(first);
    await idleExited(first);
    assert.deepEqual(await reports(), ["settled", "paused"]);

    await open({ session: first.session, model, later: 5 * 60_000 });
    for (const end = Date.now() + 30_000; (await reports()).length < 3; await sleep(20)) assert.ok(Date.now() < end, "the resumed run is reported");
    assert.deepEqual(await reports(), ["settled", "paused", "settled"]);
  });
}

const DAY = 24 * 60 * 60_000;

test("an assigned session reopened more than a day after its usage limit reset: the Chief hears once that it stopped", async (t) => {
  const { start, open, reports } = await assignedMachine(t);
  const model = "claude-bridge/fake";
  const first = await start({ model });
  await first.ask("limit");
  await first.idle();
  first.kill("SIGTERM");
  await first.exited();
  assert.deepEqual(await reports(), ["settled", "paused"]);
  const second = await open({ session: first.session, model, later: DAY + 5 * 60_000 });
  for (const end = Date.now() + 30_000; (await reports()).length < 3; await sleep(20)) assert.ok(Date.now() < end, "the stop is reported");
  assert.deepEqual(second.events("request"), []);
  // Its next run is reported as any other, and the stop isn't repeated.
  await second.ask("go on");
  for (const end = Date.now() + 30_000; (await reports()).length < 4; await sleep(20)) assert.ok(Date.now() < end, "the next run is reported");
  assert.deepEqual(await reports(), ["settled", "paused", "stopped", "settled"]);
});

const stops: Record<string, { stop: (pi: Pi) => Promise<void> | void; variables?: NodeJS.ProcessEnv }> = {
  Esc: { stop: (pi) => void pi.type("\x1b") },
  "quitting mid-run": { stop: (pi) => pi.quit() },
  // Nothing reopens it, so it doesn't continue by itself.
  "SIGTERM outside herdr-core": { stop: (pi) => void pi.kill("SIGTERM"), variables: { HC_TERMINAL_ID: undefined } },
};

for (const [name, { stop, variables }] of Object.entries(stops)) {
  test(`${name}: the orchestrator hears that the worker stopped`, async (t) => {
    const { start, reported } = workerMachine(t);
    const pi = await start({ variables });
    await pi.ask("hang");
    await stop(pi);
    await reported("Operation aborted");
  });

  test(`${name}: the Chief hears that Pi exited`, async (t) => {
    const { start, reports } = await assignedMachine(t);
    const pi = await start({ variables });
    await pi.ask("hang");
    await stop(pi);
    if (name === "Esc") {
      await pi.settled(2);
      assert.deepEqual(await reports(), ["settled"], "an interrupted run isn't a result");
      await pi.idle();
      pi.kill("SIGTERM");
    }
    await pi.exited();
    assert.deepEqual(await reports(), ["settled", "stopped"]);
  });
}

test("quitting a cut-off session opened in another terminal: the Chief hears that Pi exited", async (t) => {
  const { start, open, reports } = await assignedMachine(t);
  const first = await start();
  await first.ask("hang");
  first.kill("SIGTERM");
  await first.exited();
  const look = await open({ session: first.session, terminal: "t2" });
  await look.quit();
  assert.deepEqual(look.events("request"), []);
  assert.deepEqual(await reports(), ["settled", "stopped"]);
});
