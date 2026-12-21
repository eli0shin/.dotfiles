// The Chief of Staff: one opt-in role for a Workbench Pi session, taken up
// and given up when the user asks. One session owns the role (owner.json, see
// role.ts) and one live Pi process holds it. The owner keeps the role across
// /reload and resume; another session takes it over only explicitly, after
// the holder's Pi has exited. The role comes from the record alone, never
// from the environment, so forks, new sessions and the processes the Chief
// starts are ordinary sessions.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { savedCoordinationRole, type RoleHolder } from "../pr-watch.ts";
import { DEFAULT_DIALOGUE_BUDGET_TOKENS } from "../session-history/recent-dialogue.ts";
import { chiefCompaction, mapSection } from "./checkpoint.ts";
import { readWorkingMemory, renderWorkingMemory } from "./memory.ts";
import {
  chiefHolderTokens,
  chiefRole,
  coordinationRole,
  onRoleChange,
  setChiefRefresher,
  setChiefRole,
  type ChiefRole,
} from "./registry.ts";
import chiefIntel from "./intel-extension.ts";
import { chiefLabelPublisher } from "./label.ts";
import chiefMail from "./mail-extension.ts";
import { inWorkbench, workbenchDirectory } from "./paths.ts";
import {
  chiefOfStaffRoot,
  holdsChiefRole,
  readChiefRecord,
  releaseChiefRole,
  resumeChiefRole,
  stopChiefRole,
  takeUpChiefRole,
} from "./role.ts";
import {
  ITEM_KINDS,
  WORKING_MAP_OPS,
  applyChanges,
  readWorkingMap,
  renderChanged,
  renderWorkingMap,
  writeWorkingMap,
  type MapCheckpoint,
  type WorkingMapChange,
} from "./working-map.ts";

export const BECOME_TOOL = "become_chief_of_staff";
export const STOP_TOOL = "stop_being_chief_of_staff";
export const READ_MAP_TOOL = "read_working_map";
export const UPDATE_MAP_TOOL = "update_working_map";
const HOLDER_TOOLS = [STOP_TOOL, READ_MAP_TOOL, UPDATE_MAP_TOOL];
const CHIEF_TOOLS = [BECOME_TOOL, ...HOLDER_TOOLS];
// The hidden message that carries the map past a compaction the Chief's own
// checkpoint did not write.
export const MAP_MESSAGE_TYPE = "chief-of-staff-working-map";
const STATUS_KEY = "chief-of-staff";
// The holder checks its claim, and a standby copy retries, this often.
const CHECK_INTERVAL_MS = 5_000;

export async function chiefOfStaffInstructions(): Promise<string> {
  const skill = await readFile(join(homedir(), ".agents", "skills", "chief-of-staff", "SKILL.md"), "utf8");
  return skill.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim();
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// How much recent dialogue a successor reads: Pi's keepRecentTokens for the
// current model, as compaction keeps it.
export function dialogueBudget(settings: any, model: { provider: string; id: string } | undefined): number {
  const compaction = settings?.compaction;
  const override = model ? compaction?.modelOverrides?.[`${model.provider}/${model.id}`]?.keepRecentTokens : undefined;
  const value = override ?? compaction?.keepRecentTokens;
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_DIALOGUE_BUDGET_TOKENS;
}

// The entry the session has reached: the map now accounts for it and every
// entry before it on the path. Pi saves an assistant message before running
// its tool calls, so this is at least the message making the update.
function currentCheckpoint(ctx: ExtensionContext, sessionId: string): MapCheckpoint | undefined {
  const leaf = ctx.sessionManager.getLeafEntry?.();
  if (!leaf) return undefined;
  const sessionFile = ctx.sessionManager.getSessionFile();
  return { sessionId, ...(sessionFile ? { sessionFile } : {}), entryId: leaf.id, timestamp: leaf.timestamp };
}

const CHANGE = Type.Object({
  op: Type.Unsafe<(typeof WORKING_MAP_OPS)[number]>(StringEnum(WORKING_MAP_OPS, {
    description: "add_thread: a new initiative (title; state, status, links). update_thread: edit a thread (thread; title, state, status, links to add, removeLinks). add_item: a new item (thread, kind, text; reason, sources). update_item: edit an item in place or settle it (item; text, reason, status, sources to add). supersede_item: replace an item whose substance changed (item, text; reason, sources, kind), keeping the old one as superseded.",
  })),
  thread: Type.Optional(Type.String({ description: "Thread id (t3), or the exact title of a thread that is not closed, including one this call adds." })),
  item: Type.Optional(Type.String({ description: "Item id (i12)." })),
  title: Type.Optional(Type.String()),
  state: Type.Optional(Type.String({ description: "Where the thread stands now, in a line or two. Empty clears it." })),
  status: Type.Optional(Type.String({ description: "Thread: active, paused or closed. Item: current, done (answered, kept, finished) or dropped." })),
  kind: Type.Optional(Type.Unsafe<(typeof ITEM_KINDS)[number]>(StringEnum(ITEM_KINDS, {
    description: "decision and rejected in the user's own words, with the reason; alternative: an option still open; question: unresolved; commitment: what you or someone promised; next: the next step; note: other context worth keeping.",
  }))),
  text: Type.Optional(Type.String()),
  reason: Type.Optional(Type.String({ description: "Why, in the user's words where they gave one. Empty clears it." })),
  sources: Type.Optional(Type.Array(Type.String(), { description: "Where it came from: session ID and entry, ticket, PR, file, URL, meeting." })),
  links: Type.Optional(Type.Array(Type.String(), { description: "Who carries the thread: orchestrator or independent session IDs, project map tickets, PRs, documents." })),
  removeLinks: Type.Optional(Type.Array(Type.String())),
});

// The role; the mail between the Chief and the sessions it links, which
// runs in every session: the Chief's side in the holder, a linked session's
// in its own; and what the Chief hears from the background collectors, with
// its silent finish.
export default function chiefOfStaffExtension(pi: ExtensionAPI): void {
  chiefOfStaffRole(pi);
  chiefMail(pi);
  chiefIntel(pi);
}

export { inWorkbench, workbenchDirectory };

export function chiefOfStaffRole(pi: ExtensionAPI): void {
  const root = chiefOfStaffRoot();
  // Identifies this extension instance in the holder file.
  const token = randomUUID();
  let sessionId: string | undefined;
  let role: ChiefRole | undefined;
  let standbyHolder: RoleHolder | undefined;
  let currentCtx: ExtensionContext | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  const label = chiefLabelPublisher();
  // This interactive Pi's herdr-core terminal. Headless modes share the
  // terminal of the Pi that started them, so they never label it.
  let labelTerminal: string | undefined;
  // Set from session_shutdown to the next session_start: Pi invalidates this
  // instance's pi and ctx on reload, so late work must not touch them.
  let disposed = false;
  // Serializes claims, checks and tool calls.
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  function holder(): RoleHolder {
    return { version: 1, pid: process.pid, token, sessionId: sessionId!, claimedAt: Date.now() };
  }

  function holderIsLive(current: RoleHolder): boolean {
    if (current.token === token) return true;
    // Another instance in this process, such as one before a reload, holds
    // the role only until it shuts down.
    if (current.pid === process.pid) return chiefHolderTokens().has(current.token);
    try {
      process.kill(current.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  // The Chief tools that fit this session: give the role up while holding
  // it, take it up as an ordinary saved Workbench session, neither otherwise.
  function syncTools(ctx: ExtensionContext): void {
    const canBecome = !role && !coordinationRole(sessionId) && inWorkbench(ctx.cwd) &&
      Boolean(ctx.sessionManager.getSessionFile());
    const visible = role === "held" ? HOLDER_TOOLS : canBecome ? [BECOME_TOOL] : [];
    const active = pi.getActiveTools();
    const next = [...active.filter((name) => !CHIEF_TOOLS.includes(name)), ...visible];
    if (CHIEF_TOOLS.some((name) => active.includes(name) !== next.includes(name))) pi.setActiveTools(next);
  }

  function setRole(next: ChiefRole | undefined, ctx: ExtensionContext, holder?: RoleHolder): void {
    role = next;
    standbyHolder = next === "standby" ? holder : undefined;
    if (next === "held") chiefHolderTokens().add(token);
    else chiefHolderTokens().delete(token);
    if (sessionId) setChiefRole(sessionId, next);
    void label.publish(labelTerminal, next === "held");
    syncTools(ctx);
    ctx.ui.setStatus(STATUS_KEY, next === "held" ? "Chief of Staff" : next === "standby" ? "Chief of Staff: standby" : undefined);
  }

  // Resolves the role of a session that already owns it.
  async function resume(ctx: ExtensionContext): Promise<void> {
    if (!sessionId) return;
    if (coordinationRole(sessionId)) {
      setRole(undefined, ctx);
      return;
    }
    const result = await resumeChiefRole(root, { sessionId, holder: holder(), isLive: holderIsLive });
    if (disposed) {
      if (result.outcome === "held") await releaseChiefRole(root, token);
      return;
    }
    if (result.outcome === "held") setRole("held", ctx);
    else if (result.outcome === "standby") setRole("standby", ctx, result.holder);
    else {
      const wasChief = Boolean(role);
      setRole(undefined, ctx);
      if (wasChief) ctx.ui.notify("Another session took over the Chief of Staff role, so this session is an ordinary session again.", "warning");
    }
  }

  // Rereads the role: the holder confirms it still holds it, a standby copy
  // takes it once the process holding it exits, and an ordinary copy of a
  // session that another Pi process made the Chief of Staff goes on standby.
  async function check(): Promise<void> {
    const ctx = currentCtx;
    if (disposed || !ctx || !sessionId) return;
    await serialized(async () => {
      if (disposed) return;
      try {
        if (role === "held" && await holdsChiefRole(root, sessionId!, token)) return;
        if (!role && (await readChiefRecord(root))?.owner?.sessionId !== sessionId) return;
        if (disposed) return;
        await resume(ctx);
      } catch {
        // An unreadable record leaves the role as it is until it reads again.
      }
    });
  }

  // An orchestration role and the Chief role never share a session.
  function onRoleChanged(changed: string): void {
    const ctx = currentCtx;
    if (disposed || !ctx || changed !== sessionId) return;
    if (role && coordinationRole(sessionId)) {
      void serialized(async () => {
        if (disposed || !role) return;
        await releaseChiefRole(root, token);
        if (disposed) return;
        setRole(undefined, ctx);
        ctx.ui.notify("This session has an orchestration role, so it does not hold the Chief of Staff role.", "warning");
      });
      return;
    }
    syncTools(ctx);
  }

  async function become(ctx: ExtensionContext): Promise<string> {
    if (role === "held") return "This session is already the Chief of Staff.";
    if (role === "standby") {
      throw new Error(`Another live Pi process (${standbyHolder?.pid ?? "unknown"}) runs this session as the Chief of Staff; it is the Chief of Staff there`);
    }
    // Another Pi process running a copy of this session may have given it an
    // orchestration role since this one started; its saved state says so.
    const other = coordinationRole(sessionId) ?? await savedCoordinationRole(sessionId!);
    if (other) throw new Error(`An ${other} session cannot become the Chief of Staff`);
    if (!inWorkbench(ctx.cwd)) throw new Error(`The Chief of Staff works from the Workbench, ${workbenchDirectory()}; start it in a Pi session there`);
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionId || !sessionFile) throw new Error("The Chief of Staff needs a saved Pi session");
    const result = await takeUpChiefRole(root, { sessionId, sessionFile, holder: holder(), isLive: holderIsLive });
    if (!result.held) {
      const current = result.holder;
      throw new Error(current
        ? `Session ${current.sessionId} is the Chief of Staff in a running Pi (process ${current.pid}). Quit that Pi first, then ask again here.`
        : "Could not claim the Chief of Staff role; ask again in a moment");
    }
    if (disposed) {
      await releaseChiefRole(root, token);
      throw new Error("The session changed while taking up the Chief of Staff role");
    }
    setRole("held", ctx);
    const predecessor = result.predecessor
      ? ` It takes over from session ${result.predecessor.sessionId}.`
      : "";
    const instructions = `This session is now the Chief of Staff.${predecessor} Your system prompt includes these instructions from the next turn; follow them now:\n\n${await chiefOfStaffInstructions()}`;
    if (!result.tookOver) return instructions;
    let memory: string;
    try {
      memory = renderWorkingMemory(await readWorkingMemory({
        root,
        record: result.record,
        sessionId: sessionId!,
        budgetTokens: dialogueBudget(typeof pi.getSettings === "function" ? pi.getSettings() : undefined, ctx.model),
      }));
    } catch (error) {
      memory = `## Working memory\n\nThe working memory could not be restored: ${message(error)}. The map file is left as it is; read it with ${READ_MAP_TOOL} once that works.`;
    }
    return `${instructions}\n\n${memory}`;
  }

  async function updateMap(ctx: ExtensionContext, changes: WorkingMapChange[]): Promise<string> {
    if (role !== "held") throw new Error("Only the Chief of Staff changes the working map");
    // Another process may have taken the role since the last check.
    if (!await holdsChiefRole(root, sessionId!, token)) {
      await resume(ctx);
      throw new Error("This session no longer holds the Chief of Staff role, so it cannot change the working map");
    }
    const now = Date.now();
    const result = applyChanges(await readWorkingMap(root), changes, { now, checkpoint: currentCheckpoint(ctx, sessionId!) });
    await writeWorkingMap(root, result.map);
    const touched = new Set([
      ...result.map.threads.filter((thread) => thread.updatedAt === now).map((thread) => thread.id),
      ...result.map.threads.flatMap((thread) => thread.items.filter((item) => item.updatedAt === now).map((item) => item.id)),
    ]);
    const checkpoint = result.map.checkpoint ? ` The map now covers the conversation through entry ${result.map.checkpoint.entryId}.` : "";
    if (changes.length === 0) return `No changes; the map is up to date.${checkpoint}`;
    return `${result.summary.join("; ")}.${checkpoint}\n\n${renderChanged(result.map, touched)}`;
  }

  async function stop(ctx: ExtensionContext): Promise<string> {
    if (role !== "held") throw new Error("This session is not the Chief of Staff");
    await stopChiefRole(root, { sessionId: sessionId!, token });
    if (!disposed) setRole(undefined, ctx);
    return "This session is no longer the Chief of Staff. Disregard the Chief of Staff instructions from now on.";
  }

  pi.on("session_start", async (_event, ctx) => {
    disposed = false;
    currentCtx = ctx;
    role = undefined;
    sessionId = ctx.sessionManager.getSessionId();
    labelTerminal = ctx.mode === "tui" ? process.env.HC_TERMINAL_ID || undefined : undefined;
    unsubscribe?.();
    unsubscribe = onRoleChange(onRoleChanged);
    if (interval) clearInterval(interval);
    interval = undefined;
    syncTools(ctx);
    // Only a saved Workbench session can hold the role, and Pi resumes a
    // session in its own directory, so every copy of the Chief's session runs
    // there too. Other sessions never read the role's record. A session that
    // does not hold the role clears the label a Chief's Pi that was killed
    // left on this terminal.
    if (!ctx.sessionManager.getSessionFile() || !inWorkbench(ctx.cwd)) {
      void label.publish(labelTerminal, false);
      return;
    }
    // The check runs whether or not the session has the role, so a copy
    // notices another Pi process taking the role up for its session.
    setChiefRefresher(sessionId, check);
    interval = setInterval(() => check().catch(() => undefined), CHECK_INTERVAL_MS);
    await serialized(async () => {
      try {
        await resume(ctx);
      } catch (error) {
        if (!disposed) ctx.ui.notify(`Could not restore the Chief of Staff role: ${message(error)}`, "warning");
      }
      if (!disposed) void label.publish(labelTerminal, role === "held");
    });
  });

  pi.on("session_shutdown", async (event) => {
    disposed = true;
    currentCtx = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    if (interval) clearInterval(interval);
    interval = undefined;
    if (sessionId) setChiefRefresher(sessionId, undefined);
    chiefHolderTokens().delete(token);
    if (sessionId) setChiefRole(sessionId, undefined);
    // On reload the holder file stays: this process still runs the session,
    // and the next extension instance takes it over, as this token no longer
    // holds the role here. Another process cannot take it meanwhile.
    if (role === "held" && event.reason !== "reload") await releaseChiefRole(root, token).catch(() => undefined);
    // Pi waits for this, so the label is gone before it exits.
    if (event.reason !== "reload") await label.publish(labelTerminal, false);
    else label.release();
    role = undefined;
  });

  // Tree navigation restores the tool loadout recorded on the target branch.
  pi.on("session_tree", (_event, ctx) => {
    syncTools(ctx);
  });

  pi.on("before_agent_start", async (event) => {
    if (role !== "held") return;
    event.systemPromptOptions.sections.chief_of_staff = await chiefOfStaffInstructions();
  });

  // Every compaction while holding the role, Pi's threshold or /compact. If
  // the Chief's checkpoint fails, Pi's default runs instead.
  pi.on("session_before_compact", async (event, ctx) => {
    if (role !== "held") return undefined;
    return chiefCompaction(event, ctx, root);
  });

  // Pi's own summary follows no map, so after it a hidden message carries the
  // current map; triggerTurn false keeps it from starting a turn.
  pi.on("session_compact", async (event) => {
    if (disposed || role !== "held") return;
    const details: any = event.compactionEntry.details;
    if (details?.chiefOfStaff === true) return;
    let map: string;
    try {
      map = renderWorkingMap(await readWorkingMap(root));
    } catch (error) {
      map = `The working map could not be read: ${message(error)}.`;
    }
    if (disposed || role !== "held") return;
    pi.sendMessage({ customType: MAP_MESSAGE_TYPE, content: mapSection(map).trim(), display: false }, { triggerTurn: false });
  });

  pi.registerTool({
    name: BECOME_TOOL,
    label: "Become Chief of Staff",
    description: "Make this Workbench session the user's Chief of Staff, when the user asks it to take up that role. A previous Chief of Staff session must have exited first; the role passes to this session from it.",
    parameters: Type.Object({}),
    executionMode: "sequential",
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const text = await serialized(() => become(ctx));
      return { content: [{ type: "text", text }], details: undefined };
    },
  });

  pi.registerTool({
    name: READ_MAP_TOOL,
    label: "Read working map",
    description: "Read the Chief of Staff's working map: every open initiative's thread with its current decisions, rejections, alternatives, open questions, commitments and next steps.",
    parameters: Type.Object({
      closed: Type.Optional(Type.Boolean({ description: "Also list closed threads that have nothing current, one line each." })),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      if (role !== "held") throw new Error("Only the Chief of Staff reads the working map");
      const map = await serialized(() => readWorkingMap(root));
      return { content: [{ type: "text", text: renderWorkingMap(map, { closed: params.closed === true }) }], details: undefined };
    },
  });

  pi.registerTool({
    name: UPDATE_MAP_TOOL,
    label: "Update working map",
    description: "Change the Chief of Staff's working map, item by item, as the conversation changes it: a new initiative, a decision in the user's words, a rejection and why, an open question, a commitment, a next step, an item answered, kept or dropped, a decision the user reversed. Every other thread and item stays as it is. All changes apply or none do. Each update records that the map now covers the conversation so far; call it with no changes to record that after reconciling.",
    promptSnippet: "Update the Chief of Staff's working map item by item",
    parameters: Type.Object({
      changes: Type.Array(CHANGE, { description: "Applied in order. Empty records that the map is up to date." }),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const text = await serialized(() => updateMap(ctx, params.changes as WorkingMapChange[]));
      return { content: [{ type: "text", text }], details: undefined };
    },
  });

  pi.registerTool({
    name: STOP_TOOL,
    label: "Stop being Chief of Staff",
    description: "Return this Chief of Staff session to an ordinary session, when the user asks it to leave the role.",
    parameters: Type.Object({}),
    executionMode: "sequential",
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const text = await serialized(() => stop(ctx));
      return { content: [{ type: "text", text }], details: undefined };
    },
  });
}

// For later tickets: whether a session in this process is the Chief of Staff.
export { chiefRole };
