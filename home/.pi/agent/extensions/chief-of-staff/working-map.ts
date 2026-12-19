// The Chief of Staff's working map: its memory outside the conversation log.
// One current, itemized map of every initiative the Chief and the user have
// going, kept in working-map.json beside the role's record (role.ts). Each
// thread is one initiative: an orchestrated effort, an independent session's
// work, or a design thread with no session yet. Its items are the decisions,
// rejections, alternatives, open questions, commitments, next steps and notes
// that stand now. Changes edit single items in place and leave every other
// thread alone; a changed decision supersedes the old item instead of being
// summarized over it.
//
// The checkpoint names the last session entry the map accounts for, by entry
// and time, so a successor can tell dialogue the map covers from dialogue
// that came after it (session-history/recent-dialogue.ts).
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const ITEM_KINDS = ["decision", "rejected", "alternative", "question", "commitment", "next", "note"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
// current: stands now (a decision in force, an open question, an outstanding
// commitment). done: answered, kept or finished. dropped: no longer pursued.
// superseded: replaced by the item in supersededBy.
export const ITEM_STATUSES = ["current", "done", "dropped", "superseded"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
export const THREAD_STATUSES = ["active", "paused", "closed"] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];

export type MapItem = {
  id: string;
  kind: ItemKind;
  // A decision, rejection or correction in the user's own words.
  text: string;
  // Why: the user's reason for a decision or rejection.
  reason?: string;
  status: ItemStatus;
  // Where it came from: a session and entry, a ticket, a file, a URL.
  sources: string[];
  supersedes?: string;
  supersededBy?: string;
  createdAt: number;
  updatedAt: number;
};

export type MapThread = {
  id: string;
  title: string;
  status: ThreadStatus;
  // Where the thread stands now, in a line or two.
  state?: string;
  // Who carries the work: orchestrator and independent sessions, project
  // maps and tickets, PRs, documents.
  links: string[];
  items: MapItem[];
  createdAt: number;
  updatedAt: number;
};

// The last session entry the map accounts for.
export type MapCheckpoint = {
  sessionId: string;
  sessionFile?: string;
  entryId: string;
  timestamp: string;
};

export type WorkingMap = {
  version: 1;
  updatedAt: number;
  checkpoint?: MapCheckpoint;
  threads: MapThread[];
  // The next thread and item numbers: ids are never reused.
  nextThread: number;
  nextItem: number;
};

export const WORKING_MAP_OPS = ["add_thread", "update_thread", "add_item", "update_item", "supersede_item"] as const;
export type WorkingMapOp = (typeof WORKING_MAP_OPS)[number];

// One change, as the update_working_map tool takes it. Fields a change does
// not use are rejected, so a mistaken call fails instead of half-applying.
export type WorkingMapChange = {
  op: WorkingMapOp;
  thread?: string;
  item?: string;
  title?: string;
  state?: string;
  status?: string;
  kind?: string;
  text?: string;
  reason?: string;
  sources?: string[];
  links?: string[];
  removeLinks?: string[];
};

const FIELDS: Record<WorkingMapOp, (keyof WorkingMapChange)[]> = {
  add_thread: ["title", "state", "status", "links"],
  update_thread: ["thread", "title", "state", "status", "links", "removeLinks"],
  add_item: ["thread", "kind", "text", "reason", "sources"],
  update_item: ["item", "text", "reason", "status", "sources"],
  supersede_item: ["item", "text", "reason", "sources", "kind"],
};

const MAX_TEXT = 4_000;
const MAX_TITLE = 200;
const MAX_REF = 1_000;
// Finished, dropped and superseded items kept for reference, newest first.
// Current items are never pruned.
const MAX_SETTLED_ITEMS = 300;
// Closed threads kept once they have no current items, newest first.
const MAX_CLOSED_THREADS = 100;

export function workingMapPath(root: string): string {
  return join(root, "working-map.json");
}

export function emptyWorkingMap(now = Date.now()): WorkingMap {
  return { version: 1, updatedAt: now, threads: [], nextThread: 1, nextItem: 1 };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === "string");
const isTime = (value: unknown): boolean => Number.isSafeInteger(value);

function isItem(value: unknown): value is MapItem {
  return (
    isObject(value) && typeof value.id === "string" && ITEM_KINDS.includes(value.kind as ItemKind) &&
    typeof value.text === "string" && (value.reason === undefined || typeof value.reason === "string") &&
    ITEM_STATUSES.includes(value.status as ItemStatus) && isStrings(value.sources) &&
    (value.supersedes === undefined || typeof value.supersedes === "string") &&
    (value.supersededBy === undefined || typeof value.supersededBy === "string") &&
    isTime(value.createdAt) && isTime(value.updatedAt)
  );
}

function isThread(value: unknown): value is MapThread {
  return (
    isObject(value) && typeof value.id === "string" && typeof value.title === "string" &&
    THREAD_STATUSES.includes(value.status as ThreadStatus) &&
    (value.state === undefined || typeof value.state === "string") && isStrings(value.links) &&
    Array.isArray(value.items) && value.items.every(isItem) && isTime(value.createdAt) && isTime(value.updatedAt)
  );
}

function isCheckpoint(value: unknown): value is MapCheckpoint {
  return (
    isObject(value) && typeof value.sessionId === "string" && typeof value.entryId === "string" &&
    typeof value.timestamp === "string" && (value.sessionFile === undefined || typeof value.sessionFile === "string")
  );
}

function isWorkingMap(value: unknown): value is WorkingMap {
  return (
    isObject(value) && value.version === 1 && isTime(value.updatedAt) &&
    (value.checkpoint === undefined || isCheckpoint(value.checkpoint)) &&
    Array.isArray(value.threads) && value.threads.every(isThread) &&
    Number.isSafeInteger(value.nextThread) && Number.isSafeInteger(value.nextItem)
  );
}

// The map, or undefined before the first update. An unreadable map throws
// rather than reading as empty, so no update can write over what it holds.
export async function readWorkingMap(root: string): Promise<WorkingMap | undefined> {
  let text: string;
  try {
    text = await readFile(workingMapPath(root), "utf8");
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (!isWorkingMap(value)) throw new Error(`The working map ${workingMapPath(root)} is not readable; it was left as it is`);
  return value;
}

// One atomic rename, so an interrupted write leaves the whole previous map.
export async function writeWorkingMap(root: string, map: WorkingMap): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = join(root, `.working-map.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, workingMapPath(root));
  } finally {
    await rm(temporary, { force: true });
  }
}

// --- Changes -------------------------------------------------------------------------

export type ChangeResult = {
  map: WorkingMap;
  // One line per change, naming the ids it touched.
  summary: string[];
};

function text(value: string | undefined, field: string, max: number, required: boolean): string | undefined {
  if (value === undefined) {
    if (required) throw new Error(`needs ${field}`);
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    if (required) throw new Error(`needs a non-empty ${field}`);
    return undefined;
  }
  if (trimmed.length > max) throw new Error(`${field} is longer than ${max} characters`);
  return trimmed;
}

function refs(values: string[] | undefined, field: string): string[] {
  const result: string[] = [];
  for (const value of values ?? []) {
    const ref = text(value, field, MAX_REF, false);
    if (ref && !result.includes(ref)) result.push(ref);
  }
  return result;
}

function merge(existing: string[], added: string[]): string[] {
  return [...existing, ...added.filter((ref) => !existing.includes(ref))];
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], field: string): T | undefined {
  if (value === undefined) return undefined;
  if (!allowed.includes(value as T)) throw new Error(`${field} must be one of ${allowed.join(", ")}`);
  return value as T;
}

// A thread by its id, or by its exact title (ignoring case) among threads
// that are not closed, so a change can name a thread added earlier in the
// same call.
function findThread(map: WorkingMap, name: string | undefined): MapThread {
  const wanted = text(name, "thread", MAX_TITLE, true)!;
  const byId = map.threads.find((thread) => thread.id === wanted);
  if (byId) return byId;
  const lower = wanted.toLowerCase();
  const byTitle = map.threads.filter((thread) => thread.status !== "closed" && thread.title.toLowerCase() === lower);
  if (byTitle.length === 1) return byTitle[0];
  if (byTitle.length > 1) throw new Error(`more than one open thread is titled "${wanted}"; name it by id`);
  throw new Error(`no thread ${wanted}`);
}

function findItem(map: WorkingMap, id: string | undefined): { thread: MapThread; item: MapItem } {
  const wanted = text(id, "item", MAX_TITLE, true)!;
  for (const thread of map.threads) {
    const item = thread.items.find((candidate) => candidate.id === wanted);
    if (item) return { thread, item };
  }
  throw new Error(`no item ${wanted}`);
}

function apply(map: WorkingMap, change: WorkingMapChange, now: number): string {
  const op = oneOf(change.op, WORKING_MAP_OPS, "op");
  if (!op) throw new Error("needs an op");
  const allowed = new Set<string>(["op", ...FIELDS[op]]);
  const extra = Object.entries(change).filter(([key, value]) => value !== undefined && !allowed.has(key)).map(([key]) => key);
  if (extra.length) throw new Error(`${op} does not take ${extra.join(", ")}`);

  if (op === "add_thread") {
    const title = text(change.title, "title", MAX_TITLE, true)!;
    const lower = title.toLowerCase();
    const same = map.threads.find((thread) => thread.status !== "closed" && thread.title.toLowerCase() === lower);
    if (same) throw new Error(`thread ${same.id} is already titled "${same.title}"; update it instead`);
    const thread: MapThread = {
      id: `t${map.nextThread++}`,
      title,
      status: oneOf(change.status, THREAD_STATUSES, "status") ?? "active",
      ...(change.state?.trim() ? { state: text(change.state, "state", MAX_TEXT, false) } : {}),
      links: refs(change.links, "links"),
      items: [],
      createdAt: now,
      updatedAt: now,
    };
    map.threads.push(thread);
    return `added thread ${thread.id} "${thread.title}"`;
  }

  if (op === "update_thread") {
    const thread = findThread(map, change.thread);
    const title = text(change.title, "title", MAX_TITLE, false);
    if (title) thread.title = title;
    if (change.state !== undefined) {
      const state = text(change.state, "state", MAX_TEXT, false);
      if (state) thread.state = state;
      else delete thread.state;
    }
    const status = oneOf(change.status, THREAD_STATUSES, "status");
    if (status) thread.status = status;
    const removed = refs(change.removeLinks, "removeLinks");
    thread.links = merge(thread.links.filter((link) => !removed.includes(link)), refs(change.links, "links"));
    thread.updatedAt = now;
    return `updated thread ${thread.id}`;
  }

  if (op === "add_item") {
    const thread = findThread(map, change.thread);
    const kind = oneOf(change.kind, ITEM_KINDS, "kind");
    if (!kind) throw new Error("needs kind");
    const item: MapItem = {
      id: `i${map.nextItem++}`,
      kind,
      text: text(change.text, "text", MAX_TEXT, true)!,
      ...(change.reason?.trim() ? { reason: text(change.reason, "reason", MAX_TEXT, false) } : {}),
      status: "current",
      sources: refs(change.sources, "sources"),
      createdAt: now,
      updatedAt: now,
    };
    thread.items.push(item);
    thread.updatedAt = now;
    return `added ${item.kind} ${item.id} to ${thread.id}`;
  }

  if (op === "update_item") {
    const { thread, item } = findItem(map, change.item);
    const updated = text(change.text, "text", MAX_TEXT, false);
    if (updated) item.text = updated;
    if (change.reason !== undefined) {
      const reason = text(change.reason, "reason", MAX_TEXT, false);
      if (reason) item.reason = reason;
      else delete item.reason;
    }
    const status = oneOf(change.status, ITEM_STATUSES, "status");
    if (status === "superseded") throw new Error("use supersede_item to replace an item");
    if (status) item.status = status;
    item.sources = merge(item.sources, refs(change.sources, "sources"));
    item.updatedAt = now;
    thread.updatedAt = now;
    return `updated ${item.id}${status ? ` (${status})` : ""}`;
  }

  // supersede_item: the replacement takes the old item's place in its thread.
  const { thread, item } = findItem(map, change.item);
  if (item.status === "superseded") throw new Error(`${item.id} was already superseded by ${item.supersededBy}`);
  const replacement: MapItem = {
    id: `i${map.nextItem++}`,
    kind: oneOf(change.kind, ITEM_KINDS, "kind") ?? item.kind,
    text: text(change.text, "text", MAX_TEXT, true)!,
    ...(change.reason?.trim() ? { reason: text(change.reason, "reason", MAX_TEXT, false) } : {}),
    status: "current",
    sources: refs(change.sources, "sources"),
    supersedes: item.id,
    createdAt: now,
    updatedAt: now,
  };
  item.status = "superseded";
  item.supersededBy = replacement.id;
  item.updatedAt = now;
  thread.items.splice(thread.items.indexOf(item) + 1, 0, replacement);
  thread.updatedAt = now;
  return `${replacement.id} supersedes ${item.id} in ${thread.id}`;
}

// Keeps the file bounded without losing anything that stands: only settled
// items, and closed threads with nothing current, are pruned, oldest first.
function prune(map: WorkingMap): void {
  const settled = map.threads.flatMap((thread) => thread.items.filter((item) => item.status !== "current"));
  if (settled.length > MAX_SETTLED_ITEMS) {
    const drop = new Set(
      settled.sort((a, b) => b.updatedAt - a.updatedAt).slice(MAX_SETTLED_ITEMS).map((item) => item.id),
    );
    for (const thread of map.threads) thread.items = thread.items.filter((item) => !drop.has(item.id));
  }
  const closed = map.threads
    .filter((thread) => thread.status === "closed" && !thread.items.some((item) => item.status === "current"))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (closed.length > MAX_CLOSED_THREADS) {
    const drop = new Set(closed.slice(MAX_CLOSED_THREADS).map((thread) => thread.id));
    map.threads = map.threads.filter((thread) => !drop.has(thread.id));
  }
}

// Applies every change or none: the first change that fails throws, naming it,
// and the map passed in is left as it was.
export function applyChanges(
  map: WorkingMap | undefined,
  changes: WorkingMapChange[],
  options: { now?: number; checkpoint?: MapCheckpoint } = {},
): ChangeResult {
  const now = options.now ?? Date.now();
  const next: WorkingMap = structuredClone(map ?? emptyWorkingMap(now));
  const summary: string[] = [];
  changes.forEach((change, index) => {
    try {
      summary.push(apply(next, change, now));
    } catch (error) {
      throw new Error(`Change ${index + 1} (${change.op ?? "no op"}): ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  prune(next);
  next.updatedAt = now;
  if (options.checkpoint) next.checkpoint = options.checkpoint;
  return { map: next, summary };
}

// --- Rendering -------------------------------------------------------------------------

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

// Keep map text from closing the map's own tag early.
function escape(value: string): string {
  return value.replace(/<\/(working-map)>/g, "<\\/$1>");
}

function attribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function renderItem(item: MapItem): string {
  const parts = [`- ${item.id} ${item.kind}: ${escape(item.text)}`];
  if (item.reason) parts.push(` Why: ${escape(item.reason)}`);
  if (item.supersedes) parts.push(` (replaces ${item.supersedes})`);
  if (item.sources.length) parts.push(` Sources: ${escape(item.sources.join("; "))}`);
  return parts.join("");
}

export function describeCheckpoint(checkpoint: MapCheckpoint | undefined): string {
  return checkpoint
    ? `entry ${checkpoint.entryId} of session ${checkpoint.sessionId}, at ${checkpoint.timestamp}`
    : "none yet";
}

/**
 * The working set as the Chief reads it, on takeover, at compaction and by
 * default from read_working_map: every thread that is not closed, with its
 * current items grouped by kind, and closed threads that still have current
 * items. Settled and superseded items stay in the file but never render; an
 * item that replaced one says which. Closed threads with nothing current are
 * only counted, unless `closed` asks for them, one line each.
 */
export function renderWorkingMap(map: WorkingMap | undefined, options: { closed?: boolean } = {}): string {
  const lines: string[] = [];
  if (!map || map.threads.length === 0) {
    lines.push(`<working-map${map ? ` updated="${iso(map.updatedAt)}"` : ""}>`, "The working map is empty: no threads yet.", "</working-map>");
    return lines.join("\n");
  }
  lines.push(`<working-map updated="${iso(map.updatedAt)}" checkpoint="${attribute(describeCheckpoint(map.checkpoint))}">`);
  const open = map.threads.filter((thread) => thread.status !== "closed");
  const closed = map.threads.filter((thread) => thread.status === "closed");
  const hasCurrent = (thread: MapThread) => thread.items.some((item) => item.status === "current");
  for (const thread of [...open.filter((t) => t.status === "active"), ...open.filter((t) => t.status === "paused")]) {
    lines.push("", `## ${thread.id} · ${escape(thread.title)} · ${thread.status}`);
    if (thread.state) lines.push(`Where it stands: ${escape(thread.state)}`);
    if (thread.links.length) lines.push(`Links: ${escape(thread.links.join("; "))}`);
    const current = thread.items.filter((item) => item.status === "current");
    for (const kind of ITEM_KINDS) for (const item of current.filter((candidate) => candidate.kind === kind)) lines.push(renderItem(item));
    if (current.length === 0) lines.push("(no current items)");
  }
  const shown = options.closed ? closed : closed.filter(hasCurrent);
  if (shown.length) {
    lines.push("", options.closed ? "## Closed threads" : "## Closed threads with items still current");
    for (const thread of shown) {
      lines.push(`- ${thread.id} · ${escape(thread.title)}${thread.state ? `: ${escape(thread.state)}` : ""}`);
      for (const item of thread.items.filter((candidate) => candidate.status === "current")) lines.push(`  ${renderItem(item)}`);
    }
  }
  const hidden = closed.length - shown.length;
  if (hidden > 0) lines.push("", `${hidden} closed thread(s) with nothing current are left out; read_working_map with closed: true lists them.`);
  lines.push("</working-map>");
  return lines.join("\n");
}

// The items one update touched, as they stand after it, for the tool result.
export function renderChanged(map: WorkingMap, ids: Set<string>): string {
  const lines: string[] = [];
  for (const thread of map.threads) {
    if (ids.has(thread.id)) {
      lines.push(`${thread.id} · ${thread.title} · ${thread.status}${thread.state ? ` · ${thread.state}` : ""}${thread.links.length ? ` · Links: ${thread.links.join("; ")}` : ""}`);
    }
    for (const item of thread.items) {
      if (!ids.has(item.id)) continue;
      const status = item.status === "current" ? "" : ` [${item.status}${item.supersededBy ? ` by ${item.supersededBy}` : ""}]`;
      lines.push(`${renderItem(item).slice(2)} (thread ${thread.id})${status}`);
    }
  }
  return lines.join("\n");
}
