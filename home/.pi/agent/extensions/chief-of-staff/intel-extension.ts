// What reaches the Chief of Staff from the background collectors (map 002,
// D8, D9). Only the process holding the Chief role does any of this; every
// other session is untouched.
//   - Every minute it reads the collectors' artifacts and the other
//     sessions' question history (intel.ts) and records what changed. Every change goes to the
//     Chief as an <intel-notice> as soon as a round finds it, the way Chief
//     mail does: steered into a running turn, or starting one when idle.
//     Nothing ranks, filters or holds a change; what it means, what to do
//     and whether to mention it are the Chief's judgment.
//   - A notice is sent until its marker is in the transcript on disk, and
//     one steered into a running turn waits for that run to settle first.
//   - read_briefing lists the journal from the Chief's own read receipt.
//   - A turn the Chief ends with yield_turn reports `idle` to the terminal
//     (quiet.ts). Nothing reads or rewrites what the model wrote.
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { coordinationRoot, readQuestionHistory, sessionStore } from "../questions/store.ts";
import { openAssignments } from "./assignments.ts";
import {
  NOTICE_MARKER,
  applyRound,
  confirmNotices,
  gatherFacts,
  markRead,
  nextNotice,
  readIntelState,
  renderBriefing,
  renderNotice,
  writeIntelState,
  type IntelNotice,
  type IntelSources,
  type IntelState,
} from "./intel.ts";
import { chiefOfStaffRoot, inWorkbench, workbenchDirectory } from "./paths.ts";
import { IDLE_STATUS, callsYield, reportsProgramStatus, type AssistantLike } from "./quiet.ts";
import { chiefRole, onRoleChange } from "./registry.ts";

export const INTEL_MESSAGE_TYPE = "chief-intel";
export const BRIEFING_TOOL = "read_briefing";
const TICK_MS = 60_000;
// A notice sent but not in the transcript is sent again after this.
const RESEND_MS = 60_000;

export type IntelOptions = {
  sources?: () => Promise<IntelSources>;
  now?: () => number;
  writeTerminal?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  tickMs?: number;
};

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function program(): string {
  return process.env.PI_CHIEF_INTEL_PROGRAM?.trim() || join(homedir(), ".agents", "skills", "workbench-intel", "scripts", "workbench-intel");
}

// The real sources: `workbench-intel status --json`, the Workbench's
// artifacts and this machine's question history. Reads only.
export function workbenchSources(): Promise<IntelSources> {
  const workbench = workbenchDirectory();
  const status = new Promise<IntelSources["status"]>((done) => {
    execFile(program(), ["status", "--json"], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) return done(new Error(`workbench-intel status failed: ${message(error).split("\n")[0]}`));
      try {
        const value = JSON.parse(stdout);
        done(Array.isArray(value?.collectors) ? value : new Error("workbench-intel status --json has no collectors"));
      } catch (parse) {
        done(new Error(`workbench-intel status --json is not JSON: ${message(parse)}`));
      }
    });
  });
  const readJson = async (path: string): Promise<unknown> => {
    let text: string;
    try {
      text = await readFile(join(workbench, path), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    return JSON.parse(text);
  };
  const questions = readQuestionHistory(coordinationRoot()).catch((error) => (error instanceof Error ? error : new Error(String(error))));
  return Promise.all([status, questions]).then(([statusValue, questionValue]) => ({ status: statusValue, readJson, questions: questionValue }));
}

export default function chiefIntel(pi: ExtensionAPI, options: IntelOptions = {}): void {
  const now = options.now ?? Date.now;
  const env = options.env ?? process.env;
  const sources = options.sources ?? workbenchSources;
  const writeTerminal = options.writeTerminal ?? ((text: string) => process.stdout.write(text));
  let sessionId: string | undefined;
  let currentCtx: ExtensionContext | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  let disposed = false;
  let lastError: string | undefined;
  let running = false;
  let lastAssistant: AssistantLike | undefined;
  // Notices steered into the running turn: Pi writes them once its tool
  // calls finish, so they are not resent before it settles.
  const steered = new Set<string>();
  // Notices this process sent, by ID, with when.
  const sent = new Map<string, number>();

  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const held = () => !disposed && chiefRole(sessionId) === "held";
  const root = () => chiefOfStaffRoot();

  pi.registerMessageRenderer(INTEL_MESSAGE_TYPE, (entry, { expanded, outputPad }, theme) => {
    const box = new Box(outputPad, 0);
    const details = entry.details as { label?: string } | undefined;
    box.addChild(new Text(theme.fg("customMessageLabel", `${expanded ? "▾" : "▸"} ${details?.label ?? "intel-notice"}`), 0, 0));
    if (expanded) {
      const text = typeof entry.content === "string"
        ? entry.content
        : entry.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
      box.addChild(new Markdown(text.replace(NOTICE_MARKER, "").trim(), 0, 0, getMarkdownTheme(), {
        color: (value) => theme.fg("customMessageText", value),
      }));
    }
    return box;
  });

  function syncTools(): void {
    const active = pi.getActiveTools();
    const visible = held();
    if (active.includes(BRIEFING_TOOL) === visible) return;
    pi.setActiveTools(visible ? [...active, BRIEFING_TOOL] : active.filter((name) => name !== BRIEFING_TOOL));
  }

  // Notice IDs whose marker is in the branch, and whether the session file
  // is on disk (Pi writes a new session's file after its first reply).
  async function inTranscript(ctx: ExtensionContext): Promise<{ ids: Set<string>; onDisk: boolean }> {
    const ids = new Set<string>();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom_message" || entry.customType !== INTEL_MESSAGE_TYPE) continue;
      const content = typeof entry.content === "string"
        ? entry.content
        : entry.content.map((block: any) => (block.type === "text" ? block.text ?? "" : "")).join("\n");
      for (const match of content.matchAll(NOTICE_MARKER)) ids.add(match[1]!);
    }
    const file = ctx.sessionManager.getSessionFile();
    const onDisk = Boolean(file && (await stat(file).catch(() => undefined))?.isFile());
    return { ids, onDisk };
  }

  // Reads the sources and records what changed. An unreadable state file
  // is left alone.
  async function refresh(ctx: ExtensionContext): Promise<IntelState | undefined> {
    let state: IntelState;
    try {
      state = await readIntelState(root());
    } catch (error) {
      lastError = message(error);
      return undefined;
    }
    // The Chief's own questions and their answers are already in its
    // conversation; other sessions' reach it as evidence.
    const read = await sources();
    const own = sessionId ? sessionStore(sessionId) : undefined;
    const others = own && Array.isArray(read.questions) ? { ...read, questions: read.questions.filter((question) => question.store !== own) } : read;
    applyRound(state, await gatherFacts(others, state.facts), now());
    const transcript = await inTranscript(ctx);
    if (transcript.onDisk) confirmNotices(state, transcript.ids, now());
    lastError = undefined;
    return state;
  }

  // Open assignments acting on an earlier revision of a meeting in the
  // notice: correlation for the Chief, not a choice.
  async function relatedAssignments(state: IntelState, notice: IntelNotice): Promise<string[]> {
    const meetings = state.journal.filter((change) => notice.seqs.includes(change.seq) && change.kind === "meeting");
    if (meetings.length === 0) return [];
    const open = await openAssignments(root()).catch(() => []);
    const lines: string[] = [];
    for (const change of meetings) {
      const prefix = `${change.key.toLowerCase()}@`;
      const current = change.evidence.toLowerCase();
      for (const assignment of open) {
        const earlier = (assignment.evidence ?? []).filter((key) => key.startsWith(prefix) && key !== current && !key.startsWith(`${current}#`));
        if (earlier.length > 0) lines.push(`${assignment.id} "${assignment.title}" (${assignment.status}) acts on ${earlier.join(", ")}`);
      }
    }
    return lines;
  }

  // Sends the notice due, as Chief mail is sent: steering a running turn,
  // starting one when idle.
  async function deliver(ctx: ExtensionContext, state: IntelState, seen: Set<string>): Promise<void> {
    const busy = running && !ctx.isIdle();
    if (!busy && !ctx.isIdle()) return;
    const notice = nextNotice(state, now());
    if (!notice || seen.has(notice.id) || steered.has(notice.id)) return;
    const last = sent.get(notice.id) ?? notice.sentAt;
    if (last !== undefined && now() - last < RESEND_MS) return;
    const count = notice.seqs.length;
    const content = renderNotice(state, notice, { related: await relatedAssignments(state, notice) });
    try {
      pi.sendMessage(
        { customType: INTEL_MESSAGE_TYPE, content, display: true, details: { label: `intel-notice · ${count} change${count === 1 ? "" : "s"}`, notice: notice.id } },
        busy ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: true },
      );
    } catch (error) {
      lastError = message(error);
      return;
    }
    if (busy) steered.add(notice.id);
    notice.sentAt = now();
    sent.set(notice.id, notice.sentAt);
  }

  async function tick(): Promise<void> {
    const ctx = currentCtx;
    if (!ctx || !held()) return;
    await serialized(async () => {
      if (!held()) return;
      const state = await refresh(ctx);
      if (!state || !held()) return;
      await deliver(ctx, state, (await inTranscript(ctx)).ids);
      await writeIntelState(root(), state);
    }).catch((error) => {
      lastError = message(error);
    });
  }

  async function briefing(ctx: ExtensionContext, since: number | undefined): Promise<string> {
    return serialized(async () => {
      const state = await refresh(ctx);
      if (!state) throw new Error(`The intel state could not be read: ${lastError}. It is left as it is.`);
      const { text, through } = renderBriefing(state, since !== undefined ? { since } : {});
      markRead(state, through, now());
      await writeIntelState(root(), state);
      return text;
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    disposed = false;
    currentCtx = ctx;
    sessionId = ctx.sessionManager.getSessionId();
    running = false;
    sent.clear();
    steered.clear();
    unsubscribe?.();
    unsubscribe = onRoleChange((changed) => {
      if (changed !== sessionId || disposed) return;
      syncTools();
      if (held()) void tick();
    });
    if (interval) clearInterval(interval);
    interval = undefined;
    syncTools();
    if (!ctx.sessionManager.getSessionFile() || !inWorkbench(ctx.cwd)) return;
    interval = setInterval(() => void tick(), options.tickMs ?? TICK_MS);
  });

  pi.on("session_shutdown", async () => {
    disposed = true;
    currentCtx = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    if (interval) clearInterval(interval);
    interval = undefined;
  });

  pi.on("session_tree", () => syncTools());

  pi.on("agent_start", async () => {
    running = true;
    lastAssistant = undefined;
  });

  // Read only, to know whether the turn ended by yielding.
  pi.on("message_end", async (event) => {
    if (event.message.role === "assistant") lastAssistant = event.message as AssistantLike;
  });

  pi.on("agent_settled", async (event, ctx) => {
    running = false;
    steered.clear();
    if (!held()) return;
    // The Chief ended the turn on purpose with no reply. Pi reports `done`
    // after this handler, so the idle report follows it, unless another run
    // started.
    if (event.aborted || !callsYield(lastAssistant) || !reportsProgramStatus(env, (ctx as { mode?: string }).mode === "tui")) return;
    setTimeout(() => {
      if (!running && !disposed) writeTerminal(IDLE_STATUS);
    }, 0);
  });

  pi.registerTool({
    name: BRIEFING_TOOL,
    label: "Read briefing",
    description: "Which Workbench artifacts are new or changed (meeting evidence files, daily-update evidence, reports) and the questions asked across sessions, from where you last read it or since a time, with each collector's health and the open questions. Where sessions stand is in the agent inventory, agents/status.md, to read directly.",
    parameters: Type.Object({
      since: Type.Optional(Type.String({ description: "An ISO time to list changes from, instead of from where you last read." })),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!held()) throw new Error("Only the Chief of Staff reads its briefing");
      let since: number | undefined;
      if (params.since !== undefined) {
        since = Date.parse(params.since);
        if (!Number.isFinite(since)) throw new Error(`${params.since} is not a time`);
      }
      const text = await briefing(ctx, since);
      return { content: [{ type: "text", text }], details: undefined };
    },
  });
}
