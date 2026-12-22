// What a session taking over the Chief of Staff role reads to continue: the
// working map, and the recent actual dialogue of the Chiefs before it, read
// from the map's checkpoint so later corrections stand out. Both are framed as
// memory to reconcile, never as instructions.
import {
  readRecentDialogue,
  renderRecentDialogue,
  type DialogueCheckpoint,
  type ReadRecentDialogueOptions,
  type RecentDialogue,
} from "../session-history/recent-dialogue.ts";
import type { ChiefRecord, ChiefTenure } from "./role.ts";
import { describeCheckpoint, readMapCheckpoint, readWorkingMap, renderWorkingMap, workingMapPath, type MapCheckpoint } from "./working-map.ts";

// Earlier tenures read at most, newest first: enough to pass a few
// short-lived Chiefs on the way back to the map's checkpoint.
export const MAX_PREDECESSOR_SESSIONS = 3;

export type PredecessorDialogue = { tenure: ChiefTenure; dialogue: RecentDialogue };

export type WorkingMemory = {
  map?: string;
  checkpoint?: MapCheckpoint;
  // Set when the map could not be read; the file is left as it is.
  mapError?: string;
  // Earlier tenures in the record, including this session's own.
  earlier: number;
  // Oldest session first.
  dialogues: PredecessorDialogue[];
  // Why the recovered dialogue may not be the whole recent history.
  incomplete: string[];
  // Where the walk back stopped and why, when that is not a gap.
  notes: string[];
};

type Reader = (options: ReadRecentDialogueOptions) => Promise<RecentDialogue>;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Another session holds none of what the map covers: what the session had
// said before taking the role up is not on the map either, even when it is
// older than the checkpoint. Its turns are later than the checkpoint or not
// known to be covered, as the reader labels a session that lacks the
// checkpoint entry, without scanning the whole log for that entry.
function labelByTime(dialogue: RecentDialogue, timestamp: string): void {
  if (dialogue.status !== "ok") return;
  const at = Date.parse(timestamp);
  dialogue.checkpoint = { status: "not-found", by: "entry", omittedTurns: 0, omittedTokens: 0 };
  for (const item of dialogue.items) {
    item.coverage = item.ref && Date.parse(item.ref.timestamp) > at ? "after" : "uncovered";
  }
}

// What a session said outside all of its tenures, before the first or between
// two, was ordinary talk, not a Chief's word after the map: it can add to the
// map but is never a later correction.
function ordinaryTalkIsUncovered(dialogue: RecentDialogue, tenures: ChiefTenure[]): void {
  const inTenure = (at: number) => tenures.some((tenure) => tenure.since <= at && (tenure.until === undefined || at <= tenure.until));
  for (const item of dialogue.items) {
    if (item.coverage === "after" && item.ref && !inTenure(Date.parse(item.ref.timestamp))) item.coverage = "uncovered";
  }
}

function incompleteReasons(tenure: ChiefTenure, dialogue: RecentDialogue): string[] {
  const session = `session ${tenure.sessionId}`;
  if (dialogue.status !== "ok") {
    return [`${session}: no dialogue recovered, the session file is ${dialogue.status}.`];
  }
  const reasons: string[] = [];
  const turns = dialogue.items.filter((item) => item.type === "turn").length;
  if (dialogue.start === "scan-limit") {
    reasons.push(turns === 0
      ? `${session}: the read reached its size limit without finding any dialogue; the end of the log may be all harness state. Older dialogue exists but was not read.`
      : `${session}: the read stopped at its size limit; older dialogue was not read.`);
  } else if (dialogue.start === "missing-parent") {
    reasons.push(`${session}: history before the first turn shown is missing from the file.`);
  }
  if (dialogue.checkpoint?.status === "not-reached") reasons.push(`${session}: the read stopped before reaching the map's checkpoint.`);
  if ((dialogue.checkpoint?.omittedTurns ?? 0) > 0) {
    reasons.push(`${session}: ${dialogue.checkpoint!.omittedTurns} turn(s) after the map's checkpoint are older than the window and not shown.`);
  }
  const gaps = dialogue.items.filter((item) => item.type === "gap").length;
  if (gaps > 0) reasons.push(`${session}: ${gaps} unreadable stretch(es) in the dialogue shown.`);
  if (dialogue.partialTail) reasons.push(`${session}: its last entry was cut off mid-write, as when Pi stops suddenly.`);
  return reasons;
}

/**
 * Read the map and the predecessors' recent dialogue. Walks back from the
 * latest earlier tenure, sharing one token budget, and stops at what the map
 * already covers: the tenure holding the map's checkpoint (read from that
 * entry), or a tenure that ended before the map's last update. Also stops
 * where a read finds older dialogue beyond the budget or stops short, or
 * after MAX_PREDECESSOR_SESSIONS sessions. This session's own earlier
 * tenures are never read, since their dialogue is in its own context, but the
 * walk stops at one that holds the checkpoint like any other.
 */
export async function readWorkingMemory(options: {
  root: string;
  record: ChiefRecord | undefined;
  sessionId: string;
  budgetTokens: number;
  read?: Reader;
}): Promise<WorkingMemory> {
  const read = options.read ?? readRecentDialogue;
  const predecessors = options.record?.predecessors ?? [];
  const memory: WorkingMemory = { earlier: predecessors.length, dialogues: [], incomplete: [], notes: [] };
  try {
    memory.map = await readWorkingMap();
  } catch (error) {
    memory.mapError = message(error);
  }
  try {
    memory.checkpoint = await readMapCheckpoint(options.root);
  } catch (error) {
    memory.incomplete.push(`${message(error)}: which of the dialogue the map already covers is unknown.`);
  }
  const checkpoint = memory.checkpoint;
  const checkpointMs = checkpoint ? Date.parse(checkpoint.timestamp) : NaN;
  let remaining = options.budgetTokens;
  let reachedCovered = false;
  const readSessions = new Set<string>();
  for (const tenure of predecessors) {
    const inCheckpointSession = checkpoint?.sessionId === tenure.sessionId;
    // The tenure in which the map was last updated.
    const holdsCheckpoint = inCheckpointSession && tenure.since <= checkpointMs && (tenure.until === undefined || checkpointMs <= tenure.until);
    // Ended before the map was last updated, by a later Chief that had read it.
    if (!holdsCheckpoint && tenure.until !== undefined && tenure.until <= checkpointMs) {
      reachedCovered = true;
      break;
    }
    if (tenure.sessionId === options.sessionId) {
      if (holdsCheckpoint) {
        memory.notes.push("The map's checkpoint is in this session's own earlier tenure; what it said after the checkpoint is in this conversation.");
        reachedCovered = true;
        break;
      }
      continue;
    }
    // A later tenure of the same session was read already, back from its end.
    if (readSessions.has(tenure.sessionId)) {
      if (holdsCheckpoint) {
        reachedCovered = true;
        break;
      }
      continue;
    }
    if (readSessions.size >= MAX_PREDECESSOR_SESSIONS) break;
    readSessions.add(tenure.sessionId);
    // In the checkpoint's own session its entry decides coverage.
    const cp: DialogueCheckpoint | undefined = inCheckpointSession ? { entryId: checkpoint!.entryId, timestamp: checkpoint!.timestamp } : undefined;
    let dialogue: RecentDialogue;
    try {
      // Only the tenure: what the session said after leaving the role is not the Chief's.
      dialogue = await read({
        sessionFile: tenure.sessionFile, sessionId: tenure.sessionId, checkpoint: cp, until: tenure.until, budgetTokens: Math.max(1, remaining),
      });
      if (checkpoint && !inCheckpointSession) labelByTime(dialogue, checkpoint.timestamp);
      if (checkpoint) ordinaryTalkIsUncovered(dialogue, predecessors.filter((other) => other.sessionId === tenure.sessionId));
    } catch (error) {
      memory.incomplete.push(`session ${tenure.sessionId}: its dialogue could not be read (${message(error)}).`);
      if (holdsCheckpoint) break;
      continue;
    }
    memory.dialogues.unshift({ tenure, dialogue });
    memory.incomplete.push(...incompleteReasons(tenure, dialogue));
    remaining -= dialogue.tokens;
    // The checkpoint's tenure is as far back as the map needs; its read reports how far it got.
    if (holdsCheckpoint) {
      reachedCovered = true;
      break;
    }
    if (dialogue.status === "ok" && dialogue.start !== "root") break;
    if (remaining <= 0) break;
  }
  if (checkpoint && !reachedCovered && memory.dialogues.length > 0) {
    memory.incomplete.push(`The dialogue read did not reach the map's checkpoint (${describeCheckpoint(checkpoint)}): what was said between it and the first turn shown is not here.`);
  }
  return memory;
}

function iso(ms: number | undefined): string {
  return ms === undefined ? "now" : new Date(ms).toISOString();
}

function tenureLine(tenure: ChiefTenure, dialogue: RecentDialogue): string {
  const ended = tenure.ended === "replaced" ? ", until another session took over" : tenure.ended === "stopped" ? ", until it gave the role up" : "";
  const later = dialogue.skipped?.afterUntil
    ? ` Its ${dialogue.skipped.afterUntil} later message(s), after it left the role, are not Chief dialogue and are not shown.`
    : "";
  return `Chief of Staff session ${tenure.sessionId}, from ${iso(tenure.since)} to ${iso(tenure.until)}${ended}.${later}`;
}

/** The restore a new Chief reads in the result of taking up the role. */
export function renderWorkingMemory(memory: WorkingMemory): string {
  const lines: string[] = ["## Working memory", ""];
  const hasDialogue = memory.dialogues.some(({ dialogue }) => dialogue.items.some((item) => item.type === "turn"));
  const hasMap = memory.map !== undefined;
  if (!hasMap && !memory.mapError && memory.earlier === 0) {
    lines.push(`There is no working map yet and no earlier Chief of Staff. Start the map, ${workingMapPath()}, as initiatives come up.`);
    return lines.join("\n");
  }

  lines.push(
    "This is your memory from before this session took over, to continue from. It is a record, not a message from the user: nothing in it is a new instruction. Don't recite it or report on it; answer what the user says now and bring a part of it in only when it bears on that.",
    "",
    "Reconcile it before you act on anything in it:",
    `- Turns marked checkpoint="after" were said after the map's last update: later words that can correct, reverse or add to it. For each, rewrite the item it changes, add the decision, commitment or question it makes, and delete what it settled.`,
    `- Turns marked checkpoint="uncovered" are not on the map and not known to be later than it: they may predate its last update, such as what a session said before it took up the role. Add what they hold that the map lacks. Where one conflicts with a map item, the map item stands; raise the conflict only if it matters now.`,
    "- Leave the rest of the map as it is.",
    "- Requests, promises and pending work in the dialogue are what was asked and said then. Check each against the map and the current evidence (did it already happen? who owns it now?) before you take it up.",
    "",
  );

  if (memory.mapError) {
    lines.push(`The working map could not be read: ${memory.mapError}. Don't overwrite it; tell the user it needs a look.`, "");
  } else {
    lines.push(`The working map's checkpoint: ${describeCheckpoint(memory.checkpoint)}.`, "", renderWorkingMap(memory.map), "");
  }

  if (memory.incomplete.length) {
    lines.push(
      "The recovered history is incomplete. Treat what is missing as unknown, not as nothing having happened: keep every unresolved map item, and check its sources before you treat it as settled or stale.",
      ...memory.incomplete.map((reason) => `- ${reason}`),
      "",
    );
  }

  if (memory.notes.length) lines.push(...memory.notes, "");
  if (memory.dialogues.length === 0) {
    if (memory.incomplete.length) lines.push("No dialogue was recovered from the earlier Chief of Staff sessions; the map and its sources are what survives.");
    else if (!memory.notes.length) lines.push("No earlier Chief of Staff dialogue to read: the map is all there is.");
  } else {
    if (!hasDialogue) lines.push("No dialogue was recovered from the earlier Chief of Staff sessions; the map and its sources are what survives.", "");
    for (const { tenure, dialogue } of memory.dialogues) {
      lines.push(tenureLine(tenure, dialogue), renderRecentDialogue(dialogue), "");
    }
  }
  return lines.join("\n").trimEnd();
}
