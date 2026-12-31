// How each interactive Pi session ended, and the one place to ask whether a
// restart ended it (docs/agents/restart.md). The session file can't tell: it
// ends a turn the same way for a shutdown and for Esc.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { pendingQuotaWait } from "../usage-limit-resume/state.ts";

type Session = ExtensionContext["sessionManager"];

// This process, told apart from an earlier one that had its PID.
const PROCESS = `${process.pid}-${performance.timeOrigin}`;

export type UnfinishedCall = { name: string; arguments: unknown };

// A session has a record while a Pi has it open, and after a restart ended
// that Pi. Quitting, and leaving for another session, remove it.
type SessionRecord = {
  process: string;
  pid: number;
  // When this was written.
  at: number;
  // The herdr-core terminal, whose ID survives a reboot.
  terminal?: string;
  // Whether a run was going.
  running: boolean;
  // Set by a shutdown signal or the loss of the terminal: the tool calls
  // without a result at that moment.
  ended?: { unfinished: UnfinishedCall[] };
};

export type Restart = {
  // When it ended the session. Not exact when Pi died without warning: then
  // this is the last thing the session is known to have done.
  at: number;
  exact: boolean;
  // The herdr-core terminal the session was in.
  terminal?: string;
  // The run it cut off, with the tool calls that had no result yet. Undefined
  // when the session was idle.
  run?: { unfinished: UnfinishedCall[] };
};

function recordPath(session: Session): string {
  const state = process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  return join(state, "pi", "restart", `${session.getSessionId()}.json`);
}

function readRecord(session: Session): SessionRecord | undefined {
  try {
    return JSON.parse(readFileSync(recordPath(session), "utf8"));
  } catch {
    return undefined;
  }
}

// NaN when no process has the PID.
function startedAt(pid: number): number {
  const { stdout } = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  return Date.parse(stdout);
}

function isLive(record: SessionRecord): boolean {
  if (record.ended) return false;
  if (record.pid === process.pid) return record.process === PROCESS;
  // After a reboot, or a restart of the container it was in, something else
  // can have the PID. It started after this was written; ps can be a second off.
  return startedAt(record.pid) < record.at + 1000;
}

function write(session: Session, state: Pick<SessionRecord, "running" | "ended">): void {
  const path = recordPath(session);
  const record: SessionRecord = { process: PROCESS, pid: process.pid, at: Date.now(), terminal: process.env.HC_TERMINAL_ID, ...state };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flush: true });
  renameSync(temporary, path);
}

// Whether another process wrote the record. It can be about a run that was cut
// off, so a Pi without a run of its own, such as an idle copy, leaves it alone.
function isAnothers(session: Session): boolean {
  const record = readRecord(session);
  return record !== undefined && record.process !== PROCESS;
}

export function recordIdle(session: Session): void {
  if (!isAnothers(session)) write(session, { running: false });
}

export function recordRun(session: Session): void {
  write(session, { running: true });
}

export function recordRestart(session: Session, running: boolean): void {
  if (!running && isAnothers(session)) return;
  write(session, { running, ended: { unfinished: running ? unfinishedCalls(session.getBranch()) : [] } });
}

export function removeRecord(session: Session): void {
  if (!isAnothers(session)) rmSync(recordPath(session), { force: true });
}

function unfinishedCalls(branch: readonly SessionEntry[]): UnfinishedCall[] {
  const finished = new Set<string>();
  for (const entry of [...branch].reverse()) {
    if (entry.type !== "message") continue;
    if (entry.message.role === "toolResult") finished.add(entry.message.toolCallId);
    if (entry.message.role !== "assistant") continue;
    // Calls in an answer that was itself cut off never started.
    if (entry.message.stopReason !== "toolUse") return [];
    return entry.message.content.flatMap((block) =>
      block.type === "toolCall" && !finished.has(block.id) ? [{ name: block.name, arguments: block.arguments }] : []);
  }
  return [];
}

function lastMessageAt(branch: readonly SessionEntry[]): number {
  const last = [...branch].reverse().find((entry) => entry.type === "message" || entry.type === "custom_message");
  return last ? Date.parse(last.timestamp) : 0;
}

/**
 * The restart that ended this session: a shutdown signal, the loss of its
 * terminal, or Pi dying without warning. Undefined when the user quit, and
 * while Pi runs normally.
 *
 * True to ask from any extension at any time. While Pi shuts down it answers
 * for this shutdown, before any extension hears that the run settled. After
 * the next start it answers for the last one, until the next run starts, or
 * until startup is over when the agent has nothing to hear about it.
 */
export function restartOf(session: Session): Restart | undefined {
  const record = readRecord(session);
  return record && !isLive(record) ? restartFrom(record, session) : undefined;
}

// The sessions a shutdown signal or a lost terminal is ending in this Pi. On
// globalThis, because Pi loads this file again for each extension.
const ENDING = Symbol.for("dotfiles.restart.ending");

function ending(): Set<string> {
  const globals = globalThis as typeof globalThis & { [ENDING]?: Set<string> };
  return (globals[ENDING] ??= new Set());
}

export function markEnding(session: Session): void {
  ending().add(session.getSessionId());
}

/**
 * Whether a restart is ending this Pi now, for what should survive it but not
 * quitting. Unlike restartOf, it is false when the user quits while the agent
 * hasn't heard about an earlier restart yet.
 */
export function restartIsEnding(session: Session): boolean {
  return ending().has(session.getSessionId());
}

/**
 * Whether a restart is ending this Pi now and the session continues by itself
 * once this terminal reopens: its run was cut off here, or it is waiting out a
 * usage limit. Then it isn't a stop to report.
 */
export function continuesAfterRestart(ctx: ExtensionContext): boolean {
  const terminal = process.env.HC_TERMINAL_ID;
  if (!terminal || !restartIsEnding(ctx.sessionManager)) return false;
  if (pendingQuotaWait(ctx)) return true;
  const restart = restartOf(ctx.sessionManager);
  return restart?.run !== undefined && restart.terminal === terminal;
}

function restartFrom({ at, terminal, running, ended }: SessionRecord, session: Session): Restart {
  if (ended) return { at, exact: true, terminal, run: running ? ended : undefined };
  const branch = session.getBranch();
  return {
    at: Math.max(at, lastMessageAt(branch)),
    exact: false,
    terminal,
    run: running ? { unfinished: unfinishedCalls(branch) } : undefined,
  };
}

/**
 * Records that this Pi has the session open, unless another live Pi has it or
 * a restart ended it, which this returns. The record is read once: the other
 * Pi can end at any moment, and a second look could take its cut-off run for
 * a session that is free.
 */
export function openSession(session: Session): Restart | undefined {
  const record = readRecord(session);
  if (record && !isLive(record)) return restartFrom(record, session);
  if (!record || record.process === PROCESS) write(session, { running: false });
  return undefined;
}

// Nobody has anything to tell the agent about the restart that ended this idle session.
export function forgetRestart(session: Session): void {
  if (!readRecord(session)?.running) write(session, { running: false });
}

const LINES_EVENT = "dotfiles.restart.lines";
type LinesRequest = { restart: Restart; session: Session; lines: string[] };

/**
 * Adds lines to the message an agent gets after a restart, such as the
 * background work it ended. Register while the extension loads: a run can
 * start before its session_start, which is why it is given the session. A line
 * is enough for an idle session to get the message and start a turn. It can be
 * asked more than once for one message, so it must return at once and change
 * nothing.
 */
export function addRestartLines(pi: ExtensionAPI, lines: (restart: Restart, session: Session) => string[]): void {
  pi.events.on(LINES_EVENT, (request) => {
    const { restart, session, lines: all } = request as LinesRequest;
    all.push(...lines(restart, session));
  });
}

export function restartLines(pi: ExtensionAPI, restart: Restart, session: Session): string[] {
  const lines: string[] = [];
  pi.events.emit(LINES_EVENT, { restart, session, lines } satisfies LinesRequest);
  return lines;
}
