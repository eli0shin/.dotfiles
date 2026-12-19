// The Chief of Staff's assignments: work it handed to a session, with what
// was asked, its limits, who owns it and what result was promised. They are
// written before anything is sent or started, and they belong to the role,
// not a Pi session, so a replacement Chief carries on with them:
//   <chief root>/assignments/open/<id>.json    every assignment not resolved
//   <chief root>/assignments/closed/<id>.json  done or cancelled ones
//   <chief root>/assignments/counter.json      the next id's number
// Only the Chief's holder writes them. An assignment's status is its own:
// a delivered or answered message never resolves it. Only the Chief does,
// with the user, once its result is accepted or the work is called off.
// No Pi imports, so tests and later tools can read the store directly.
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isAssignmentDirection, time, type AssignmentDirection } from "./direction.ts";
import type { MailRecord, Quote } from "./mail.ts";

export const ASSIGNMENT_KINDS = ["errand", "orchestrator", "session"] as const;
export type AssignmentKind = (typeof ASSIGNMENT_KINDS)[number];

// prepared: written, nothing sent or started yet. dispatched: sent or
// started, not yet in the owner's conversation. working: the owner has it.
// help: the owner asked the Chief for something. reported: a result came
// back for the Chief to check. review: a result is ready for the user's
// hands-on review, and stays open until the user has acted on it. failed:
// the launch or a run failed. stopped: the owner stopped, or never got it,
// without returning a result.
export const OPEN_STATUSES = ["prepared", "dispatched", "working", "help", "reported", "review", "failed", "stopped"] as const;
export const CLOSED_STATUSES = ["done", "cancelled"] as const;
export type OpenStatus = (typeof OPEN_STATUSES)[number];
export type AssignmentStatus = OpenStatus | (typeof CLOSED_STATUSES)[number];

// What a session's own Pi reports without being asked: the reply a run
// ended with, a run that ended in an error, and its Pi exiting.
export const REPORT_KINDS = ["settled", "failed", "stopped"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

// Every assignment carries these, whoever writes it and whatever it says.
// The user's own authorizations, listed with the assignment, go ahead
// without a second approval; a hands-on review still waits for the user.
export const STANDING_LIMITS = [
  "No load or stress tests on the user's machine, including forcing CPU saturation to reproduce a flake.",
  "Write to anyone as the user (Slack, email or any other message) only with the user's specific authority for that message.",
  "Ask before an irreversible step, anything that reaches other people, or new work, unless the user authorized that specific step.",
];

export type AssignmentOwner = {
  // <machine core id>/<Pi session id>, the mail link's key.
  key: string;
  machineId: string;
  sessionId: string;
  local: boolean;
  machineName?: string;
};

// Where the owner runs. Display and the way back; identity is owner.key.
export type AssignmentPlace = {
  cwd?: string;
  terminal?: string;
  spaceId?: string;
  tabId?: string;
  space?: string;
};

export type AssignmentEventKind =
  | "prepared" | "launched" | "launch-failed" | "sent" | "delivered" | "undelivered"
  | "help" | "report" | "failed" | "stopped" | "late" | "resolved" | "reopened" | "resumed" | "note"
  | "hands-on" | "handed-back";

export type AssignmentEvent = {
  id: string;
  at: number;
  kind: AssignmentEventKind;
  text: string;
  messageId?: string;
  // It arrived after this: the assignment had been recorded stopped or
  // failed, or was resolved.
  late?: string;
  // The Chief hears of it as an <assignment-notice>, since no message
  // carries it; noticedAt once that notice is in its transcript on disk.
  notice?: boolean;
  noticedAt?: number;
};

export type Assignment = {
  version: 1;
  id: string;
  kind: AssignmentKind;
  title: string;
  task: string;
  limits: string[];
  // Specific actions the user authorized for this work, in their words.
  authorized: string[];
  expected: string;
  destination?: string;
  handsOn: boolean;
  // Who directs it now, when the user has ever taken it over (direction.ts).
  // Apart from handsOn, which holds a result for the user's review.
  direction?: AssignmentDirection;
  quotes: Quote[];
  map?: string;
  // The background evidence it acts on, such as a meeting's
  // meeting:<recording>@r<revision>#C2, recorded so the other assignments on
  // the same evidence can be named.
  evidence?: string[];
  owner: AssignmentOwner;
  place: AssignmentPlace;
  // The owner's own Pi reports each settled or failed run and its exit
  // (errands and ordinary sessions). An orchestrator writes only on purpose.
  reports: boolean;
  // Started by the Chief, so it can be started again in the same session.
  launched: boolean;
  status: AssignmentStatus;
  createdAt: number;
  updatedAt: number;
  launchedAt?: number;
  // The Chief's messages carrying it, the assignment first, and those not
  // yet delivered or cancelled.
  messages: string[];
  pending: string[];
  events: AssignmentEvent[];
  resolution?: { outcome: "done" | "cancelled"; note: string; at: number };
};

// What a session knows of the assignments it owns, sent with its link.
export type AssignmentBrief = {
  id: string;
  kind: AssignmentKind;
  title: string;
  expected: string;
  limits: string[];
  authorized?: string[];
  destination?: string;
  handsOn: boolean;
  reports: boolean;
  // The Chief's view of who directs it.
  direction?: AssignmentDirection;
};

const MAX_EVENTS = 200;
const MAX_TITLE = 200;
const MAX_FIELD = 4_000;
const MAX_TASK = 12_000;
const MAX_LIMITS = 12;
const ASSIGNMENT_ID = /^a[1-9]\d{0,8}$/;

export function isAssignmentId(value: unknown): value is string {
  return typeof value === "string" && ASSIGNMENT_ID.test(value);
}

// Evidence keys compare without case or surrounding space.
export function evidenceKey(key: string): string {
  return key.trim().toLowerCase();
}

// Assignments already acting on any of these evidence keys, open ones first.
export function sameEvidence(assignments: Assignment[], keys: string[] | undefined): Assignment[] {
  const wanted = new Set((keys ?? []).map(evidenceKey).filter(Boolean));
  if (wanted.size === 0) return [];
  return assignments
    .filter((assignment) => (assignment.evidence ?? []).some((key) => wanted.has(evidenceKey(key))))
    .sort((a, b) => Number(isOpen(b.status)) - Number(isOpen(a.status)) || b.createdAt - a.createdAt);
}

export function isOpen(status: AssignmentStatus): status is OpenStatus {
  return (OPEN_STATUSES as readonly string[]).includes(status);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isMissing(error: unknown): boolean {
  return isObject(error) && error.code === "ENOENT";
}

export function isAssignmentBrief(value: unknown): value is AssignmentBrief {
  return isObject(value) && isAssignmentId(value.id) &&
    (ASSIGNMENT_KINDS as readonly unknown[]).includes(value.kind) &&
    typeof value.title === "string" && typeof value.expected === "string" &&
    Array.isArray(value.limits) && value.limits.every((limit) => typeof limit === "string") &&
    (value.authorized === undefined || (Array.isArray(value.authorized) && value.authorized.every((item) => typeof item === "string"))) &&
    (value.destination === undefined || typeof value.destination === "string") &&
    typeof value.handsOn === "boolean" && typeof value.reports === "boolean" &&
    (value.direction === undefined || isAssignmentDirection(value.direction));
}

function isAssignment(value: unknown): value is Assignment {
  return isObject(value) && value.version === 1 && isAssignmentId(value.id) &&
    (ASSIGNMENT_KINDS as readonly unknown[]).includes(value.kind) &&
    typeof value.title === "string" && typeof value.task === "string" &&
    isObject(value.owner) && typeof value.owner.key === "string" &&
    typeof value.status === "string" && Array.isArray(value.events) &&
    Array.isArray(value.messages) && Array.isArray(value.pending);
}

export function assignmentsDirectory(root: string): string {
  return join(root, "assignments");
}

function pathOf(root: string, id: string, open: boolean): string {
  return join(assignmentsDirectory(root), open ? "open" : "closed", `${id}.json`);
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (isMissing(error)) return undefined;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

async function writeAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function createOnce(path: string, value: unknown): Promise<boolean> {
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await link(temporary, path);
    return true;
  } catch (error) {
    if (isObject(error) && error.code === "EEXIST") return false;
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

function clean(text: string | undefined, max: number, what: string): string {
  const value = (text ?? "").trim();
  if (value.length > max) throw new Error(`The ${what} is ${value.length} characters; the limit is ${max}`);
  return value;
}

// What the Chief writes; the rest of the assignment is filled in here.
export type AssignmentDraft = {
  kind: AssignmentKind;
  title: string;
  task: string;
  expected: string;
  limits?: string[];
  authorized?: string[];
  destination?: string;
  handsOn?: boolean;
  quotes?: Quote[];
  map?: string;
  evidence?: string[];
  owner: AssignmentOwner;
  place?: AssignmentPlace;
  reports: boolean;
  launched: boolean;
};

// Checks a draft before anything is written, with errors a model can act on.
export function checkDraft(draft: AssignmentDraft): AssignmentDraft {
  const title = clean(draft.title, MAX_TITLE, "title");
  const task = clean(draft.task, MAX_TASK, "task");
  const expected = clean(draft.expected, MAX_FIELD, "expected result");
  if (!title) throw new Error("The assignment needs a short title");
  if (!task) throw new Error("The assignment needs its task: what the session is to do");
  if (!expected) throw new Error("The assignment needs its expected result: what comes back, and in what form");
  const limits = (draft.limits ?? []).map((limit) => clean(limit, MAX_FIELD, "limit")).filter(Boolean);
  if (limits.length > MAX_LIMITS) throw new Error(`At most ${MAX_LIMITS} limits fit in one assignment`);
  const authorized = (draft.authorized ?? []).map((item) => clean(item, MAX_FIELD, "authorization")).filter(Boolean);
  if (authorized.length > MAX_LIMITS) throw new Error(`At most ${MAX_LIMITS} authorizations fit in one assignment`);
  const destination = clean(draft.destination, MAX_FIELD, "destination") || undefined;
  const map = clean(draft.map, MAX_TITLE, "map") || undefined;
  const evidence = [...new Set((draft.evidence ?? []).map((key) => evidenceKey(clean(key, MAX_TITLE, "evidence key"))).filter(Boolean))];
  if (evidence.length > MAX_LIMITS) throw new Error(`At most ${MAX_LIMITS} evidence keys fit in one assignment`);
  return { ...draft, title, task, expected, limits, authorized, destination, map, evidence };
}

// Writes a new assignment, prepared, with the next free id. check sees the
// assignment as it will be written, id included, and throws to stop it
// before anything is on disk, such as when the message carrying it would
// not fit.
export async function createAssignment(
  root: string,
  input: AssignmentDraft,
  now = Date.now(),
  check: (assignment: Assignment) => void = () => undefined,
): Promise<Assignment> {
  const draft = checkDraft(input);
  const counterPath = join(assignmentsDirectory(root), "counter.json");
  const counter = await readJson(counterPath);
  let next = isObject(counter) && Number.isSafeInteger(counter.next) && (counter.next as number) > 0 ? counter.next as number : 1;
  for (;;) {
    const id = `a${next}`;
    next += 1;
    if (await readJson(pathOf(root, id, false)) !== undefined) continue;
    const assignment: Assignment = {
      version: 1,
      id,
      kind: draft.kind,
      title: draft.title,
      task: draft.task,
      limits: draft.limits ?? [],
      authorized: draft.authorized ?? [],
      expected: draft.expected,
      ...(draft.destination ? { destination: draft.destination } : {}),
      handsOn: draft.handsOn ?? false,
      quotes: draft.quotes ?? [],
      ...(draft.map ? { map: draft.map } : {}),
      ...(draft.evidence && draft.evidence.length > 0 ? { evidence: draft.evidence } : {}),
      owner: draft.owner,
      place: draft.place ?? {},
      reports: draft.reports,
      launched: draft.launched,
      status: "prepared",
      createdAt: now,
      updatedAt: now,
      messages: [],
      pending: [],
      events: [],
    };
    addEvent(assignment, "prepared", `Recorded for ${draft.owner.key} before anything was sent.`, { at: now });
    check(assignment);
    if (!(await createOnce(pathOf(root, id, true), assignment))) continue;
    await writeAtomic(counterPath, { next });
    return assignment;
  }
}

export async function readAssignment(root: string, id: string): Promise<Assignment | undefined> {
  if (!isAssignmentId(id)) return undefined;
  for (const open of [true, false]) {
    const value = await readJson(pathOf(root, id, open));
    if (isAssignment(value)) return value;
  }
  return undefined;
}

// Open assignments live in open/, resolved ones in closed/. The new file is
// written before the old one goes, so a crash between leaves both, and the
// open one wins until the next write.
export async function writeAssignment(root: string, assignment: Assignment): Promise<void> {
  const open = isOpen(assignment.status);
  await writeAtomic(pathOf(root, assignment.id, open), assignment);
  await rm(pathOf(root, assignment.id, !open), { force: true });
}

// Removes an assignment whose recording failed partway, before anything
// was sent for it, so it neither blocks a retry nor waits on nothing.
export async function discardAssignment(root: string, id: string): Promise<void> {
  if (!isAssignmentId(id)) return;
  await rm(pathOf(root, id, true), { force: true });
}

async function readFolder(root: string, open: boolean): Promise<Assignment[]> {
  let names: string[];
  try {
    names = (await readdir(join(assignmentsDirectory(root), open ? "open" : "closed"))).filter((name) => name.endsWith(".json"));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const items: Assignment[] = [];
  for (const name of names) {
    const value = await readJson(join(assignmentsDirectory(root), open ? "open" : "closed", name));
    if (isAssignment(value) && `${value.id}.json` === name && isOpen(value.status) === open) items.push(value);
  }
  return items.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
}

export function openAssignments(root: string): Promise<Assignment[]> {
  return readFolder(root, true);
}

export async function allAssignments(root: string): Promise<Assignment[]> {
  const [open, closed] = await Promise.all([readFolder(root, true), readFolder(root, false)]);
  const seen = new Set(open.map((item) => item.id));
  return [...open, ...closed.filter((item) => !seen.has(item.id))]
    .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
}

export function addEvent(
  assignment: Assignment,
  kind: AssignmentEventKind,
  text: string,
  options: { at?: number; messageId?: string; notice?: boolean; late?: string } = {},
): AssignmentEvent {
  const at = options.at ?? Date.now();
  const last = assignment.events.at(-1);
  const number = last ? Number(last.id.slice(1)) + 1 : 1;
  const event: AssignmentEvent = {
    id: `e${number}`,
    at,
    kind,
    text,
    ...(options.messageId ? { messageId: options.messageId } : {}),
    ...(options.late ? { late: options.late } : {}),
    ...(options.notice ? { notice: true } : {}),
  };
  assignment.events.push(event);
  // The first events say what was asked and started; the rest, newest.
  if (assignment.events.length > MAX_EVENTS) assignment.events.splice(3, assignment.events.length - MAX_EVENTS);
  assignment.updatedAt = Math.max(assignment.updatedAt, at);
  return event;
}

function setStatus(assignment: Assignment, status: AssignmentStatus, at: number): void {
  assignment.status = status;
  assignment.updatedAt = Math.max(assignment.updatedAt, at);
}

export function brief(assignment: Assignment): AssignmentBrief {
  return {
    id: assignment.id,
    kind: assignment.kind,
    title: assignment.title,
    expected: assignment.expected,
    limits: [...STANDING_LIMITS, ...assignment.limits],
    ...((assignment.authorized ?? []).length > 0 ? { authorized: [...assignment.authorized] } : {}),
    ...(assignment.destination ? { destination: assignment.destination } : {}),
    handsOn: assignment.handsOn,
    reports: assignment.reports,
    ...(assignment.direction ? { direction: { ...assignment.direction } } : {}),
  };
}

const UNFINISHED: readonly AssignmentStatus[] = ["prepared", "dispatched", "working", "help"];

export type Applied = { changed: boolean; previous: AssignmentStatus };

// A message from the owner, applied once (keyed by its ID). A result
// reopens an assignment recorded as stopped or failed: the report was late,
// not lost. A resolved assignment keeps its resolution and records it.
export function applyOwnerMessage(assignment: Assignment, record: MailRecord, now = Date.now()): Applied {
  const previous = assignment.status;
  if (assignment.events.some((event) => event.messageId === record.id)) return { changed: false, previous };
  const line = record.text.trim().split("\n")[0]?.slice(0, 200) ?? "";
  if (!isOpen(assignment.status)) {
    addEvent(assignment, "late", line, { at: now, messageId: record.id, late: `it was resolved (${assignment.status}); it stays resolved` });
    return { changed: true, previous };
  }
  if (record.report === "stopped") {
    addEvent(assignment, "stopped", line, { at: now, messageId: record.id });
    if (UNFINISHED.includes(assignment.status)) setStatus(assignment, "stopped", now);
    return { changed: true, previous };
  }
  if (record.report === "failed") {
    addEvent(assignment, "failed", line, { at: now, messageId: record.id });
    // A result already back stands, and a hands-on review stays pending.
    if (assignment.status !== "reported" && assignment.status !== "review") setStatus(assignment, "failed", now);
    return { changed: true, previous };
  }
  if (!record.report && record.expectsReply) {
    addEvent(assignment, "help", line, { at: now, messageId: record.id });
    setStatus(assignment, "help", now);
    return { changed: true, previous };
  }
  // A run that ends after asking the Chief something waits on the answer:
  // its reply is recorded, and the question stays what it waits on.
  if (record.report === "settled" && previous === "help") {
    addEvent(assignment, "report", line, { at: now, messageId: record.id });
    return { changed: true, previous };
  }
  const late = previous === "stopped" || previous === "failed" ? `it had been recorded ${previous}; it is open again with this result` : undefined;
  addEvent(assignment, late ? "late" : "report", line, { at: now, messageId: record.id, ...(late ? { late } : {}) });
  setStatus(assignment, assignment.handsOn ? "review" : "reported", now);
  return { changed: true, previous };
}

// The owner's Pi says the user took the assignment over in its session, or
// handed it back there with this handoff. Applied once, by message ID, and
// only when newer than what the Chief has: a hand-back the user made in the
// Chief's conversation stands, and this handoff settles what it owed.
export function applyDirectionMessage(assignment: Assignment, record: MailRecord, now = Date.now()): boolean {
  if (!record.director || assignment.events.some((event) => event.messageId === record.id)) return false;
  const current = assignment.direction;
  if (record.director === "user") {
    if (current && current.since >= record.createdAt) return false;
    assignment.direction = { director: "user", since: record.createdAt, by: "session", handsOnSince: record.createdAt };
    addEvent(assignment, "hands-on", `The user took it over in its session at ${time(record.createdAt)}.`, { at: now, messageId: record.id });
    return true;
  }
  const handsOnSince = current?.handsOnSince ?? (current?.director === "user" ? current.since : undefined);
  if (current?.handoffOwed) {
    const { handoffOwed: _settled, ...rest } = current;
    assignment.direction = rest;
  } else if (!current || current.since < record.createdAt) {
    assignment.direction = { director: "chief-of-staff", since: record.createdAt, by: "session", ...(handsOnSince ? { handsOnSince } : {}) };
  }
  addEvent(assignment, "handed-back", `Handed back with its handoff: ${record.text.trim().split("\n").find((line) => line.trim() && !line.startsWith("The user handed"))?.slice(0, 200) ?? ""}`, { at: now, messageId: record.id });
  // The handoff is a result for the Chief to check, or for the user's review.
  if (isOpen(assignment.status)) setStatus(assignment, assignment.handsOn ? "review" : "reported", now);
  return true;
}

// One of the Chief's messages carrying the assignment reached the owner's
// conversation, or never will (its link ended first, or its machine refused
// it). Returns true when the Chief needs a notice.
export function applyDelivery(assignment: Assignment, record: MailRecord, now = Date.now()): boolean {
  if (!assignment.pending.includes(record.id)) return false;
  if (record.deliveredAt) {
    assignment.pending = assignment.pending.filter((id) => id !== record.id);
    const first = record.id === assignment.messages[0];
    const late = assignment.status === "stopped" || assignment.status === "failed";
    addEvent(assignment, late ? "late" : "delivered",
      `${first ? "The assignment" : "A follow-up"} reached the owner's conversation${late ? ` after it was recorded ${assignment.status}` : ""}.`,
      { at: now, messageId: record.id });
    // A follow-up, such as a change the user asked for during a hands-on
    // review, puts the owner back to work; its next result is reviewed again.
    // A receipt that arrives after a result written later (IDs sort by
    // time) leaves the result standing.
    const result = [...assignment.events].reverse().find((event) => (event.kind === "report" || event.kind === "late") && event.messageId);
    const superseded = (assignment.status === "reported" || assignment.status === "review") && result?.messageId && result.messageId > record.id;
    if (isOpen(assignment.status) && !superseded) setStatus(assignment, "working", now);
    return false;
  }
  if (record.cancelledAt) {
    assignment.pending = assignment.pending.filter((id) => id !== record.id);
    addEvent(assignment, "undelivered",
      `${record.id === assignment.messages[0] ? "The assignment" : "A follow-up"} never reached the owner: ${record.cancelReason ?? "cancelled"}.`,
      { at: now, messageId: record.id, notice: isOpen(assignment.status) });
    if (UNFINISHED.includes(assignment.status)) setStatus(assignment, "stopped", now);
    return isOpen(assignment.status);
  }
  return false;
}

// The owner's Pi is not running and the assignment has no result. Returns
// true when that changed its status. The Chief gets a notice when a launch
// was never confirmed, or a reporting owner stopped; an orchestrator that
// stopped shows in the assignment's state.
export function applyAbsence(assignment: Assignment, why: string, now = Date.now()): boolean {
  if (!UNFINISHED.includes(assignment.status)) return false;
  const never = assignment.status === "prepared";
  addEvent(assignment, "stopped", never
    ? `Its launch was never confirmed: ${why}.`
    : `Its session stopped without returning a result: ${why}.`, { at: now, notice: never || assignment.reports });
  setStatus(assignment, never ? "failed" : "stopped", now);
  return true;
}

export function resolveAssignment(assignment: Assignment, outcome: "done" | "cancelled", note: string, now = Date.now()): void {
  if (!isOpen(assignment.status)) throw new Error(`${assignment.id} is already ${assignment.status}`);
  const text = note.trim();
  if (!text) throw new Error("Say what settled it: the result accepted, or why the work was called off");
  addEvent(assignment, "resolved", `${outcome}: ${text}`, { at: now });
  for (const event of assignment.events) if (event.notice && !event.noticedAt) event.noticedAt = now;
  assignment.resolution = { outcome, note: text, at: now };
  setStatus(assignment, outcome, now);
}

// Notices the Chief has not yet had in its conversation, oldest first.
export function pendingNotices(assignments: Assignment[]): Array<{ assignment: Assignment; event: AssignmentEvent }> {
  return assignments.flatMap((assignment) => assignment.events.filter((event) => event.notice && !event.noticedAt)
    .map((event) => ({ assignment, event })));
}

export function noticeKey(assignmentId: string, eventId: string): string {
  return `${assignmentId}/${eventId}`;
}

// ---------------------------------------------------------------------------
// Words.

const STATUS_WORDS: Record<AssignmentStatus, string> = {
  prepared: "recorded, not yet sent",
  dispatched: "sent, not yet in the owner's conversation",
  working: "the owner has it",
  help: "the owner asked you for something",
  reported: "a result came back for you to check",
  review: "ready for the user's hands-on review; open until they have acted on it",
  failed: "failed",
  stopped: "stopped without returning a result",
  done: "done",
  cancelled: "cancelled",
};

export function statusWords(status: AssignmentStatus): string {
  return STATUS_WORDS[status];
}

export function kindWords(kind: AssignmentKind): string {
  return kind === "errand" ? "errand" : kind === "orchestrator" ? "new orchestrator" : "routed to a session";
}

// Prepare-only work stays prepared, whatever else was authorized.
export const HANDS_ON = "Hands-on review: the user reviews the result in person before it is final. Prepare it and stop there; the final step (submit, send, merge, publish) waits for the user's approval, even when it is listed as authorized.";

// The message that hands the assignment to its owner.
export function assignmentText(assignment: Assignment, peerTool: string): string {
  const item = brief(assignment);
  const lines = [`Assignment ${assignment.id}: ${assignment.title}`, "", assignment.task, "", `Expected result: ${assignment.expected}`];
  if (assignment.map) lines.push(`Project map: ${assignment.map}`);
  if (assignment.destination) lines.push(`Deliver it to: ${assignment.destination}`);
  lines.push("", "Limits, for everything you do on this assignment and anything you hand on:", ...item.limits.map((limit) => `- ${limit}`));
  if (item.authorized) {
    lines.push("", "Authorized by the user for this work; go ahead with these without asking again:", ...item.authorized.map((action) => `- ${action}`));
  }
  if (assignment.handsOn) lines.push("", HANDS_ON);
  lines.push("", assignment.reports
    ? `Reporting: when you finish, or cannot go on, end your turn with the result or what blocks you; the reply that ends a turn the Chief's messages started reaches the Chief of Staff on its own. When you need a decision first, ask with ${peerTool} and expects_reply.`
    : `Reporting: send the Chief of Staff the result, a blocker or a decision you need with ${peerTool}. Your turns, their errors and your exit are not sent to it.`);
  return lines.join("\n");
}

// One assignment as the Chief reads it in a list or a notice.
export function describeAssignment(assignment: Assignment, options: { where?: string; events?: number } = {}): string {
  const lines = [
    `- ${assignment.id} · ${kindWords(assignment.kind)} · "${assignment.title}" · ${assignment.status}: ${statusWords(assignment.status)}`,
    `  owner: ${assignment.owner.key}${assignment.owner.local ? " (this machine)" : ` (machine ${assignment.owner.machineName ?? assignment.owner.machineId})`}`,
  ];
  if (options.where) lines.push(`  where: ${options.where}`);
  lines.push(`  expected: ${assignment.expected}`);
  if (assignment.destination) lines.push(`  destination: ${assignment.destination}`);
  if (assignment.map) lines.push(`  map: ${assignment.map}`);
  if ((assignment.evidence ?? []).length > 0) lines.push(`  evidence: ${assignment.evidence!.join(", ")}`);
  if ((assignment.authorized ?? []).length > 0) lines.push(`  authorized: ${assignment.authorized.join("; ")}`);
  if (assignment.handsOn) lines.push("  hands-on review by the user before it is final");
  const direction = assignment.direction;
  if (direction?.director === "user") {
    lines.push(`  the user directs it, since ${time(direction.since)} (they took it over in ${direction.by === "session" ? "its session" : "your conversation"}); it comes back to you with a handoff`);
  } else if (direction?.handoffOwed) {
    lines.push(`  handed back to you at ${time(direction.since)}; its handoff has not arrived yet`);
  }
  if (assignment.resolution) lines.push(`  resolved ${assignment.resolution.outcome}: ${assignment.resolution.note}`);
  const shown = assignment.events.slice(-(options.events ?? 2));
  for (const event of shown) lines.push(`  ${new Date(event.at).toISOString().replace(/\.\d{3}Z$/, "Z")} ${event.kind}: ${event.text}`);
  return lines.join("\n");
}
