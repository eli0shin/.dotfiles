// Mail between the Chief of Staff and the sessions it links, kept in files
// under the Chief of Staff root (paths.ts) on each machine. No Pi imports:
// pi-mail runs exchange() on the machines the Chief's peers run on.
//
// On the Chief's machine, mail/chief/ is the Chief's side. It belongs to the
// role, not to a Pi session, so a replacement Chief carries on with it:
//   state.json          links, the queues below, and machine reachability
//   messages/<id>.json  every message in either direction, kept for history
// On every machine, mail/sessions/<session id>/ is one session's side:
//   link.json           whether it is linked now, and the link's id
//   inbox/<id>.json     messages from the Chief
//   delivered/<id>.json their delivery into the session's transcript
//   closed/<id>.json    those its link ended before the session read them
//   outbox/<id>.json    messages to the Chief, until the Chief has them
//   sent/<id>.json      those messages afterwards, with their delivery
//   assignments.json    the open assignments it owns (assignments.ts)
//   reported/<entry>.json  the runs its Pi has reported on its own
//   failing/<id>.json   an assignment's failure already reported, until a run works
//   holder.json         the one live Pi process that reads this session's mail
//
// Only the Chief's holder moves mail between the two sides, with exchange()
// on each machine: in process for its own machine, through hc for others.
// Every step is idempotent and keyed by message ID, so an exchange that
// fails or stops partway is repeated, never lost or doubled. A message is
// queued until its recipient's Pi has it in the transcript on disk
// (delivered), and a message that asks for a reply is answered once one
// names it in reply_to. When a link ends (unlinked, or replaced by a new
// link), the session's own Pi settles each message of the old link it has
// not reported: delivered if its transcript has it, closed if not. The Chief
// cancels a message only once the session's side says it is closed.
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { REPORT_KINDS, isAssignmentBrief, isAssignmentId, type AssignmentBrief, type ReportKind } from "./assignments.ts";
import type { Director } from "./direction.ts";
import { chiefOfStaffRoot } from "./paths.ts";

export const MAX_MAIL_TEXT = 16_000;
export const MAX_QUOTES = 5;
const MAX_QUOTE = 2_000;
const MAX_SOURCE = 500;

// A decision in the user's words, as the sender reports them, and where the
// sender found them (a session, a meeting, a map ticket).
export type Quote = { text: string; source: string };

// One message as it travels. from says which side wrote it; the session it
// came from or goes to is where it is filed, never a field of its own, so
// a message cannot claim another sender.
export type Envelope = {
  version: 1;
  id: string;
  linkId: string;
  from: "chief-of-staff" | "session";
  text: string;
  quotes: Quote[];
  replyTo?: string;
  expectsReply: boolean;
  createdAt: number;
  // The assignment it is about (assignments.ts), and, from a session, a
  // report its own Pi wrote without the model: the reply a run ended with,
  // a run's error, a usage-limit pause, or its Pi exiting.
  assignment?: string;
  report?: ReportKind;
  // From a session only: who directs the assignment from now. "user": the
  // user took it over there. "chief-of-staff": they handed it back there,
  // and its text is the handoff (direction.ts).
  director?: Director;
};

export type SessionLink = {
  version: 1;
  linkId: string;
  state: "linked" | "unlinked";
  since: number;
};

// What the Chief knew about a linked session when it last saw it in the
// roster. Display only: identity is the key.
export type PeerLabel = {
  role: string;
  title?: string;
  ticket?: string;
  orchestration?: string;
  workspace?: string;
  tab?: string;
  cwd?: string;
  machineName?: string;
  rosterId?: string;
};

export type PeerLink = {
  // <machine core id>/<Pi session id>, as pi-roster's session.key.
  key: string;
  machineId: string;
  sessionId: string;
  // On the Chief's machine, which never changes for the role.
  local: boolean;
  linkId: string;
  state: "linked" | "unlinked";
  since: number;
  // The peer's machine has this state in its link.json.
  synced: boolean;
  // Earlier links' ids: a message sent under one is still from this session.
  pastLinkIds: string[];
  label: PeerLabel;
  // The open assignments the session owns, sent to its machine each round.
  assignments?: AssignmentBrief[];
};

export type MachineContact = {
  state: "reachable" | "unreachable";
  since: number;
  checkedAt: number;
  error?: string;
};

type SessionRef = { sessionId: string; id: string };

export type ChiefMailState = {
  version: 1;
  links: Record<string, PeerLink>;
  // Messages to sessions not yet on their machine, and on it but not yet
  // delivered; messages from sessions not yet delivered to the Chief.
  outgoing: string[];
  awaiting: string[];
  inbound: string[];
  // Per machine ID: messages the Chief stored and the session's outbox can
  // drop, and deliveries to the Chief to report back to the sender.
  acks: Record<string, SessionRef[]>;
  receipts: Record<string, Array<SessionRef & { deliveredAt: number }>>;
  machines: Record<string, MachineContact>;
};

export type MailRecord = Envelope & {
  direction: "to-session" | "from-session";
  peer: string;
  acceptedAt?: number;
  deliveredAt?: number;
  cancelledAt?: number;
  cancelReason?: string;
};

export type MailStatus = "queued" | "on-its-machine" | "delivered" | "answered" | "cancelled";

export type MailHistoryItem = MailRecord & { status: MailStatus; answeredBy?: string };

export function mailRoot(root = chiefOfStaffRoot()): string {
  return join(root, "mail");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isMissing(error: unknown): boolean {
  return isObject(error) && error.code === "ENOENT";
}

let lastIdTime = 0n;

export function newMailId(): string {
  // Nanoseconds since the epoch, increasing within this process, so one
  // sender's IDs sort in the order it wrote them.
  const now = BigInt(Date.now()) * 1_000_000n;
  lastIdTime = now > lastIdTime ? now : lastIdTime + 1n;
  return `${String(lastIdTime).padStart(20, "0")}-${randomUUID().replaceAll("-", "")}`;
}

const MAIL_ID = /^\d{20}-[0-9a-f]{32}$/;

export function isMailId(value: unknown): value is string {
  return typeof value === "string" && MAIL_ID.test(value);
}

function isQuote(value: unknown): value is Quote {
  return isObject(value) && typeof value.text === "string" && Boolean(value.text.trim()) &&
    value.text.length <= MAX_QUOTE && typeof value.source === "string" && Boolean(value.source.trim()) &&
    value.source.length <= MAX_SOURCE;
}

export function isEnvelope(value: unknown): value is Envelope {
  return (
    isObject(value) && value.version === 1 && isMailId(value.id) &&
    typeof value.linkId === "string" && Boolean(value.linkId) &&
    (value.from === "chief-of-staff" || value.from === "session") &&
    typeof value.text === "string" && Boolean(value.text.trim()) && value.text.length <= MAX_MAIL_TEXT &&
    Array.isArray(value.quotes) && value.quotes.length <= MAX_QUOTES && value.quotes.every(isQuote) &&
    (value.replyTo === undefined || isMailId(value.replyTo)) &&
    typeof value.expectsReply === "boolean" && Number.isSafeInteger(value.createdAt) &&
    (value.assignment === undefined || isAssignmentId(value.assignment)) &&
    (value.report === undefined || (REPORT_KINDS as readonly unknown[]).includes(value.report)) &&
    (value.director === undefined || ((value.director === "user" || value.director === "chief-of-staff") &&
      value.from === "session" && isAssignmentId(value.assignment)))
  );
}

function isSessionLink(value: unknown): value is SessionLink {
  return isObject(value) && value.version === 1 && typeof value.linkId === "string" && Boolean(value.linkId) &&
    (value.state === "linked" || value.state === "unlinked") && Number.isSafeInteger(value.since);
}

// What a sender writes; the rest of the envelope is filled in here.
export type MailInput = {
  text: string;
  quotes?: Quote[];
  replyTo?: string;
  expectsReply?: boolean;
  assignment?: string;
  report?: ReportKind;
  director?: Director;
};

// Checks a message before it is queued, with errors a model can act on.
export function envelopeFor(input: MailInput, from: Envelope["from"], linkId: string, now = Date.now()): Envelope {
  const text = input.text.trim();
  if (!text) throw new Error("The message is empty");
  if (text.length > MAX_MAIL_TEXT) throw new Error(`The message is ${text.length} characters; the limit is ${MAX_MAIL_TEXT}`);
  const quotes = (input.quotes ?? []).map((quote) => ({ text: quote.text.trim(), source: quote.source.trim() }));
  if (quotes.length > MAX_QUOTES) throw new Error(`At most ${MAX_QUOTES} quoted decisions fit in one message`);
  for (const quote of quotes) {
    if (!quote.text || !quote.source) throw new Error("Each quoted decision needs its words and its source");
    if (quote.text.length > MAX_QUOTE || quote.source.length > MAX_SOURCE) {
      throw new Error(`A quoted decision is at most ${MAX_QUOTE} characters, its source ${MAX_SOURCE}`);
    }
  }
  if (input.replyTo !== undefined && !isMailId(input.replyTo)) throw new Error(`${input.replyTo} is not a message ID`);
  if (input.assignment !== undefined && !isAssignmentId(input.assignment)) throw new Error(`${input.assignment} is not an assignment ID`);
  if (input.report !== undefined && (from !== "session" || !REPORT_KINDS.includes(input.report))) throw new Error("Only a session's own Pi writes reports");
  if (input.director !== undefined && (from !== "session" || !input.assignment)) throw new Error("Only a session says who directs one of its assignments");
  return {
    version: 1,
    id: newMailId(),
    linkId,
    from,
    text,
    quotes,
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    expectsReply: input.expectsReply ?? false,
    createdAt: now,
    ...(input.assignment ? { assignment: input.assignment } : {}),
    ...(input.report ? { report: input.report } : {}),
    ...(input.director ? { director: input.director } : {}),
  };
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
  const directory = join(path, "..");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

// Writes path unless it exists; true when this call wrote it.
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

async function jsonIds(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5))
      .filter(isMailId).sort();
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

// ---------------------------------------------------------------------------
// A session's side, on its own machine.

export function sessionMailDirectory(root: string, sessionId: string): string {
  return join(mailRoot(root), "sessions", encodeURIComponent(sessionId));
}

export function sessionHolderPath(root: string, sessionId: string): string {
  return join(sessionMailDirectory(root, sessionId), "holder.json");
}

export async function readSessionLink(root: string, sessionId: string): Promise<SessionLink | undefined> {
  const value = await readJson(join(sessionMailDirectory(root, sessionId), "link.json"));
  return isSessionLink(value) ? value : undefined;
}

// The open assignments this session owns, as the Chief last sent them.
export async function readSessionAssignments(root: string, sessionId: string): Promise<AssignmentBrief[]> {
  const value = await readJson(join(sessionMailDirectory(root, sessionId), "assignments.json"));
  if (!isObject(value) || !Array.isArray(value.assignments)) return [];
  return value.assignments.filter(isAssignmentBrief);
}

// The first failure of a run of failures on an assignment: true once, until
// clearFailures, when a run works again.
export async function claimFailure(root: string, sessionId: string, assignmentId: string, at = Date.now()): Promise<boolean> {
  return createOnce(join(sessionMailDirectory(root, sessionId), "failing", `${encodeURIComponent(assignmentId)}.json`), { assignmentId, at });
}

export async function clearFailures(root: string, sessionId: string): Promise<void> {
  await rm(join(sessionMailDirectory(root, sessionId), "failing"), { recursive: true, force: true });
}

// Claims one run's report: true for the first caller, so a reload, a
// resumed copy or a repeated settle never reports the same run twice.
export async function claimReport(root: string, sessionId: string, entryId: string, at = Date.now()): Promise<boolean> {
  return createOnce(join(sessionMailDirectory(root, sessionId), "reported", `${encodeURIComponent(entryId)}.json`), { entryId, at });
}

// The session writes a message to the Chief. It stays in the outbox until
// the Chief has stored it. A reply answers a message that reached this
// session: delivered, or readHere (its transcript has it, as in the turn it
// arrived in, before the delivery is recorded).
export async function queueToChief(
  root: string,
  sessionId: string,
  input: MailInput,
  readHere: (id: string) => boolean = () => false,
): Promise<Envelope> {
  const current = await readSessionLink(root, sessionId);
  if (current?.state !== "linked") throw new Error("This session is not linked to the Chief of Staff");
  const envelope = envelopeFor(input, "session", current.linkId);
  if (envelope.replyTo) {
    const directory = sessionMailDirectory(root, sessionId);
    const original = await readJson(join(directory, "inbox", `${envelope.replyTo}.json`));
    if (!isEnvelope(original)) throw new Error(`No message ${envelope.replyTo} from the Chief of Staff reached this session`);
    if (await readJson(join(directory, "closed", `${envelope.replyTo}.json`)) !== undefined) {
      throw new Error(`Message ${envelope.replyTo} was cancelled: its link ended before it reached this session, so it needs no reply`);
    }
    if (!original.expectsReply) {
      throw new Error(`Message ${envelope.replyTo} asked for no reply. Send something new without reply_to, or nothing.`);
    }
    const delivered = await readJson(join(directory, "delivered", `${envelope.replyTo}.json`)) !== undefined;
    if (!delivered && !readHere(envelope.replyTo)) {
      throw new Error(`Message ${envelope.replyTo} has not reached this conversation yet; reply once it arrives`);
    }
  }
  await createOnce(join(sessionMailDirectory(root, sessionId), "outbox", `${envelope.id}.json`), envelope);
  return envelope;
}

// Messages from the Chief under the current link that the session has not
// had delivered yet, oldest first.
export async function pendingFromChief(root: string, sessionId: string, linkId: string): Promise<Envelope[]> {
  return (await unsettledFromChief(root, sessionId)).filter((envelope) => envelope.linkId === linkId);
}

// Messages from the Chief neither delivered nor closed, oldest first.
async function unsettledFromChief(root: string, sessionId: string): Promise<Envelope[]> {
  const directory = sessionMailDirectory(root, sessionId);
  const [ids, delivered, closed] = await Promise.all([
    jsonIds(join(directory, "inbox")), jsonIds(join(directory, "delivered")), jsonIds(join(directory, "closed")),
  ]);
  const done = new Set([...delivered, ...closed]);
  const pending: Envelope[] = [];
  for (const id of ids) {
    if (done.has(id)) continue;
    const value = await readJson(join(directory, "inbox", `${id}.json`));
    if (isEnvelope(value) && value.id === id && value.from === "chief-of-staff") pending.push(value);
  }
  return pending;
}

// Messages from links that ended (any but currentLinkId, the session's
// link while it is linked) that the session has not yet settled.
export async function endedFromChief(root: string, sessionId: string, currentLinkId: string | undefined): Promise<Envelope[]> {
  return (await unsettledFromChief(root, sessionId)).filter((envelope) => envelope.linkId !== currentLinkId);
}

// The session will never read this message: its link ended first.
export async function closeFromChief(root: string, sessionId: string, id: string, at = Date.now()): Promise<void> {
  await createOnce(join(sessionMailDirectory(root, sessionId), "closed", `${id}.json`), { id, closed_ms: at });
}

export async function markDeliveredFromChief(root: string, sessionId: string, id: string, at = Date.now()): Promise<void> {
  await createOnce(join(sessionMailDirectory(root, sessionId), "delivered", `${id}.json`), { id, delivered_ms: at });
}

export type SessionMailItem = Envelope & {
  direction: "from-chief" | "to-chief";
  status: MailStatus;
  deliveredAt?: number;
  answeredBy?: string;
};

// The session's mail in both directions, oldest first.
export async function sessionMailHistory(root: string, sessionId: string): Promise<SessionMailItem[]> {
  const directory = sessionMailDirectory(root, sessionId);
  const items: SessionMailItem[] = [];
  const delivered = new Map<string, number>();
  for (const id of await jsonIds(join(directory, "delivered"))) {
    const value = await readJson(join(directory, "delivered", `${id}.json`));
    if (isObject(value) && Number.isSafeInteger(value.delivered_ms)) delivered.set(id, value.delivered_ms as number);
  }
  const closed = new Set(await jsonIds(join(directory, "closed")));
  for (const id of await jsonIds(join(directory, "inbox"))) {
    const value = await readJson(join(directory, "inbox", `${id}.json`));
    if (!isEnvelope(value)) continue;
    const at = delivered.get(id);
    const status = at ? "delivered" : closed.has(id) ? "cancelled" : "on-its-machine";
    items.push({ ...value, direction: "from-chief", status, ...(at ? { deliveredAt: at } : {}) });
  }
  for (const folder of ["outbox", "sent"] as const) {
    for (const id of await jsonIds(join(directory, folder))) {
      const value = await readJson(join(directory, folder, `${id}.json`));
      if (!isEnvelope(value)) continue;
      const at = isObject(value) && Number.isSafeInteger((value as Record<string, unknown>).deliveredAt)
        ? (value as Record<string, unknown>).deliveredAt as number
        : undefined;
      items.push({ ...value, direction: "to-chief", status: at ? "delivered" : "queued", ...(at ? { deliveredAt: at } : {}) });
    }
  }
  items.sort((a, b) => a.id.localeCompare(b.id));
  return withAnswers(items);
}

function withAnswers<T extends Envelope & { status: MailStatus; answeredBy?: string; direction: string }>(items: T[]): T[] {
  const replies = new Map<string, T>();
  for (const item of items) {
    if (item.replyTo && item.status !== "cancelled" && !replies.has(item.replyTo)) replies.set(item.replyTo, item);
  }
  for (const item of items) {
    const reply = replies.get(item.id);
    if (reply && reply.direction !== item.direction && item.expectsReply && item.status !== "cancelled") {
      item.status = "answered";
      item.answeredBy = reply.id;
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// exchange(): one round with one machine, run there.

export type LinkUpdate = {
  sessionId: string;
  linkId: string;
  state: "linked" | "unlinked";
  since: number;
  // The open assignments the session owns; left out by a Chief before them.
  assignments?: AssignmentBrief[];
};

export type ExchangeRequest = {
  version: 1;
  // The links the Chief has with sessions on this machine. Each one's
  // outbox is read; a link it just ended is read one last time.
  links: LinkUpdate[];
  deliver: Array<Envelope & { sessionId: string }>;
  awaiting: SessionRef[];
  acknowledge: SessionRef[];
  receipts: Array<SessionRef & { deliveredAt: number }>;
};

export type ExchangeResponse = {
  version: 1;
  linked: LinkUpdate[];
  accepted: string[];
  rejected: Array<{ id: string; reason: string }>;
  delivered: Array<{ id: string; deliveredAt: number }>;
  // Awaited messages the session will never read: their link ended first.
  closed: string[];
  acknowledged: string[];
  receipted: string[];
  outgoing: Array<Envelope & { sessionId: string }>;
  invalid: Array<{ sessionId: string; file: string; reason: string }>;
};

export function isExchangeRequest(value: unknown): value is ExchangeRequest {
  return isObject(value) && value.version === 1 && Array.isArray(value.links) && Array.isArray(value.deliver) &&
    Array.isArray(value.awaiting) && Array.isArray(value.acknowledge) && Array.isArray(value.receipts);
}

export function isExchangeResponse(value: unknown): value is ExchangeResponse {
  return isObject(value) && value.version === 1 && ["linked", "accepted", "rejected", "delivered", "closed", "acknowledged", "receipted", "outgoing", "invalid"]
    .every((field) => Array.isArray(value[field]));
}

function validSessionId(value: unknown): value is string {
  return typeof value === "string" && Boolean(value) && !value.includes("/") && value !== "." && value !== "..";
}

export async function exchange(root: string, request: ExchangeRequest): Promise<ExchangeResponse> {
  const response: ExchangeResponse = {
    version: 1, linked: [], accepted: [], rejected: [], delivered: [], closed: [], acknowledged: [], receipted: [], outgoing: [], invalid: [],
  };
  const links = new Map<string, LinkUpdate>();
  for (const update of request.links) {
    if (!validSessionId(update.sessionId) || typeof update.linkId !== "string" || !update.linkId ||
      (update.state !== "linked" && update.state !== "unlinked") || !Number.isSafeInteger(update.since)) continue;
    const current = await readSessionLink(root, update.sessionId);
    if (current?.linkId !== update.linkId || current.state !== update.state) {
      await writeAtomic(join(sessionMailDirectory(root, update.sessionId), "link.json"), {
        version: 1, linkId: update.linkId, state: update.state, since: update.since,
      } satisfies SessionLink);
    }
    if (Array.isArray(update.assignments)) {
      // An ended link owns nothing.
      const assignments = update.state === "linked" ? update.assignments.filter(isAssignmentBrief) : [];
      const path = join(sessionMailDirectory(root, update.sessionId), "assignments.json");
      const before = await readJson(path);
      if (JSON.stringify(isObject(before) ? before.assignments : undefined) !== JSON.stringify(assignments)) {
        await writeAtomic(path, { version: 1, assignments });
      }
    }
    const { assignments: _assignments, ...linked } = update;
    links.set(update.sessionId, linked);
    response.linked.push(linked);
  }

  for (const message of request.deliver) {
    const { sessionId, ...envelope } = message;
    if (!validSessionId(sessionId) || !isEnvelope(envelope) || envelope.from !== "chief-of-staff") {
      response.rejected.push({ id: String(message.id), reason: "not a message from the Chief of Staff" });
      continue;
    }
    const inbox = join(sessionMailDirectory(root, sessionId), "inbox", `${envelope.id}.json`);
    const current = links.get(sessionId) ?? await readSessionLink(root, sessionId);
    if (current?.state !== "linked" || current.linkId !== envelope.linkId) {
      // An earlier exchange whose answer was lost may have delivered it:
      // then it is here, and the session settles it.
      const already = await readJson(inbox);
      if (isEnvelope(already) && already.id === envelope.id && already.from === "chief-of-staff") response.accepted.push(envelope.id);
      else response.rejected.push({ id: envelope.id, reason: "unlinked before it reached the session's machine" });
      continue;
    }
    await createOnce(inbox, envelope);
    response.accepted.push(envelope.id);
  }

  for (const { sessionId, id } of request.awaiting) {
    if (!validSessionId(sessionId) || !isMailId(id)) continue;
    const directory = sessionMailDirectory(root, sessionId);
    const value = await readJson(join(directory, "delivered", `${id}.json`));
    if (isObject(value) && Number.isSafeInteger(value.delivered_ms)) {
      response.delivered.push({ id, deliveredAt: value.delivered_ms as number });
    } else if (await readJson(join(directory, "closed", `${id}.json`)) !== undefined) {
      response.closed.push(id);
    }
  }

  // The Chief has these stored: they move from the outbox to sent.
  for (const { sessionId, id } of request.acknowledge) {
    if (!validSessionId(sessionId) || !isMailId(id)) continue;
    const directory = sessionMailDirectory(root, sessionId);
    const value = await readJson(join(directory, "outbox", `${id}.json`));
    if (value !== undefined) {
      await writeAtomic(join(directory, "sent", `${id}.json`), { ...(isObject(value) ? value : {}), collectedAt: Date.now() });
      await rm(join(directory, "outbox", `${id}.json`), { force: true });
    }
    response.acknowledged.push(id);
  }

  for (const { sessionId, id, deliveredAt } of request.receipts) {
    if (!validSessionId(sessionId) || !isMailId(id) || !Number.isSafeInteger(deliveredAt)) continue;
    const path = join(sessionMailDirectory(root, sessionId), "sent", `${id}.json`);
    const value = await readJson(path);
    if (isObject(value) && value.deliveredAt === undefined) await writeAtomic(path, { ...value, deliveredAt });
    response.receipted.push(id);
  }

  for (const sessionId of links.keys()) {
    const directory = join(sessionMailDirectory(root, sessionId), "outbox");
    let names: string[];
    try {
      names = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    for (const name of names) {
      const value = await readJson(join(directory, name));
      if (!isEnvelope(value) || value.from !== "session" || `${value.id}.json` !== name) {
        response.invalid.push({ sessionId, file: name, reason: "not a message from this session" });
        await rename(join(directory, name), join(directory, `${name}.invalid`)).catch(() => undefined);
        continue;
      }
      response.outgoing.push({ ...value, sessionId });
    }
  }
  return response;
}

// ---------------------------------------------------------------------------
// The Chief's side, on the Chief's machine.

export function chiefMailDirectory(root: string): string {
  return join(mailRoot(root), "chief");
}

function messagePath(root: string, id: string): string {
  return join(chiefMailDirectory(root), "messages", `${id}.json`);
}

export function emptyChiefMailState(): ChiefMailState {
  return { version: 1, links: {}, outgoing: [], awaiting: [], inbound: [], acks: {}, receipts: {}, machines: {} };
}

function isChiefMailState(value: unknown): value is ChiefMailState {
  return isObject(value) && value.version === 1 && isObject(value.links) &&
    ["outgoing", "awaiting", "inbound"].every((field) => Array.isArray(value[field])) &&
    isObject(value.acks) && isObject(value.receipts) && isObject(value.machines);
}

// An unreadable state throws rather than reading as empty, so no write can
// lose the links and queues it holds.
export async function readChiefMailState(root: string): Promise<ChiefMailState> {
  const value = await readJson(join(chiefMailDirectory(root), "state.json"));
  if (value === undefined) return emptyChiefMailState();
  if (!isChiefMailState(value)) throw new Error(`The Chief of Staff mail state in ${chiefMailDirectory(root)} is not readable`);
  return value;
}

export async function writeChiefMailState(root: string, state: ChiefMailState): Promise<void> {
  await writeAtomic(join(chiefMailDirectory(root), "state.json"), state);
}

function isMailRecord(value: unknown): value is MailRecord {
  return isEnvelope(value) && isObject(value) &&
    ((value as Record<string, unknown>).direction === "to-session" || (value as Record<string, unknown>).direction === "from-session") &&
    typeof (value as Record<string, unknown>).peer === "string";
}

export async function readMailRecord(root: string, id: string): Promise<MailRecord | undefined> {
  const value = await readJson(messagePath(root, id));
  return isMailRecord(value) ? value : undefined;
}

async function writeMailRecord(root: string, record: MailRecord): Promise<void> {
  await writeAtomic(messagePath(root, record.id), record);
}

export async function mailRecords(root: string): Promise<MailRecord[]> {
  const records: MailRecord[] = [];
  for (const id of await jsonIds(join(chiefMailDirectory(root), "messages"))) {
    const record = await readMailRecord(root, id);
    if (record) records.push(record);
  }
  return records;
}

function statusOf(record: MailRecord): MailStatus {
  if (record.cancelledAt) return "cancelled";
  if (record.deliveredAt) return "delivered";
  if (record.direction === "to-session" && record.acceptedAt) return "on-its-machine";
  return "queued";
}

// The Chief's mail, oldest first, with one session's alone when peer is given.
export async function mailHistory(root: string, peer?: string): Promise<MailHistoryItem[]> {
  const items = (await mailRecords(root)).filter((record) => !peer || record.peer === peer)
    .map((record) => ({ ...record, status: statusOf(record) }));
  return withAnswers(items);
}

export function peerKey(machineId: string, sessionId: string): string {
  return `${machineId}/${sessionId}`;
}

export type LinkTarget = { machineId: string; sessionId: string; local: boolean; label: PeerLabel };

// Links a session, or refreshes its label when it is linked already.
export function linkPeer(state: ChiefMailState, target: LinkTarget, now = Date.now()): { link: PeerLink; created: boolean } {
  const key = peerKey(target.machineId, target.sessionId);
  const existing = state.links[key];
  if (existing?.state === "linked") {
    existing.label = target.label;
    return { link: existing, created: false };
  }
  const link: PeerLink = {
    key,
    machineId: target.machineId,
    sessionId: target.sessionId,
    local: target.local,
    linkId: randomUUID(),
    state: "linked",
    since: now,
    synced: false,
    pastLinkIds: existing ? [existing.linkId, ...existing.pastLinkIds].slice(0, 20) : [],
    label: target.label,
  };
  state.links[key] = link;
  return { link, created: true };
}

// Ends a link. Only the session's machine knows which of the messages still
// queued here reached it (an exchange can deliver one and lose its answer),
// so the next exchange decides: one there waits for the session's Pi to
// settle it, delivered if it read it, cancelled if not; one not there is
// cancelled.
export async function unlinkPeer(root: string, state: ChiefMailState, key: string, now = Date.now()): Promise<PeerLink> {
  const link = state.links[key];
  if (!link || link.state !== "linked") throw new Error(`Session ${key} is not linked`);
  link.state = "unlinked";
  link.since = now;
  link.synced = false;
  return link;
}

// The Chief writes a message to a linked session. A reply answers a message
// that reached the Chief's conversation: delivered, or readHere (in its
// transcript, before the delivery is recorded).
export async function queueToSession(
  root: string,
  state: ChiefMailState,
  key: string,
  input: MailInput,
  now = Date.now(),
  readHere: (id: string) => boolean = () => false,
): Promise<{ record: MailRecord; duplicateOf?: MailRecord }> {
  const link = state.links[key];
  if (link?.state !== "linked") throw new Error(`Session ${key} is not linked; link it first`);
  const envelope = envelopeFor(input, "chief-of-staff", link.linkId, now);
  const records = await mailRecords(root);
  if (envelope.replyTo) {
    const original = records.find((record) => record.id === envelope.replyTo);
    if (!original || original.direction !== "from-session" || original.peer !== key) {
      throw new Error(`No message ${envelope.replyTo} came from session ${key}`);
    }
    if (!original.expectsReply) {
      throw new Error(`Message ${envelope.replyTo} asked for no reply. Send something new without reply_to, or nothing.`);
    }
    if (!original.deliveredAt && !readHere(original.id)) {
      throw new Error(`Message ${envelope.replyTo} has not reached your conversation yet; reply once it arrives`);
    }
  }
  // A retry: the same words to the same session while the first copy has
  // not reached its transcript yet. Once that one is delivered, the same
  // words are a new request ("what changed?" asked again) and are sent.
  const duplicateOf = records.find((record) =>
    record.direction === "to-session" && record.peer === key && record.linkId === link.linkId &&
    !record.cancelledAt && !record.deliveredAt &&
    record.text === envelope.text && record.replyTo === envelope.replyTo &&
    record.expectsReply === envelope.expectsReply &&
    JSON.stringify(record.quotes) === JSON.stringify(envelope.quotes));
  if (duplicateOf) return { record: duplicateOf, duplicateOf };
  const record: MailRecord = { ...envelope, direction: "to-session", peer: key };
  await writeMailRecord(root, record);
  state.outgoing.push(record.id);
  return { record };
}

function machineLinks(state: ChiefMailState, machineId: string): PeerLink[] {
  return Object.values(state.links).filter((link) => link.machineId === machineId && (link.state === "linked" || !link.synced));
}

// The machines the Chief has something to exchange with: linked sessions,
// links their machines do not have yet, messages still on their way or
// waiting to be settled, and acknowledgments and receipts to pass on.
export async function exchangeMachines(root: string, state: ChiefMailState): Promise<string[]> {
  const machines = new Set<string>();
  for (const link of Object.values(state.links)) {
    if (link.state === "linked" || !link.synced) machines.add(link.machineId);
  }
  for (const id of [...state.outgoing, ...state.awaiting]) {
    const record = await readMailRecord(root, id);
    const link = record && state.links[record.peer];
    if (link) machines.add(link.machineId);
  }
  for (const [machine, refs] of [...Object.entries(state.acks), ...Object.entries(state.receipts)]) {
    if (refs.length > 0) machines.add(machine);
  }
  return [...machines].sort();
}

export async function exchangeRequestFor(root: string, state: ChiefMailState, machineId: string): Promise<ExchangeRequest> {
  const links = machineLinks(state, machineId);
  const byKey = new Map(Object.values(state.links).map((link) => [link.key, link]));
  const deliver: ExchangeRequest["deliver"] = [];
  const awaiting: SessionRef[] = [];
  for (const id of [...state.outgoing, ...state.awaiting]) {
    const record = await readMailRecord(root, id);
    const link = record && byKey.get(record.peer);
    if (!record || !link || link.machineId !== machineId) continue;
    if (state.outgoing.includes(id)) {
      const { direction: _direction, peer: _peer, acceptedAt: _a, deliveredAt: _d, cancelledAt: _c, cancelReason: _r, ...envelope } = record;
      deliver.push({ ...envelope, sessionId: link.sessionId });
    } else awaiting.push({ sessionId: link.sessionId, id });
  }
  return {
    version: 1,
    links: links.map((link) => ({
      sessionId: link.sessionId, linkId: link.linkId, state: link.state, since: link.since,
      assignments: link.state === "linked" ? link.assignments ?? [] : [],
    })),
    deliver,
    awaiting,
    acknowledge: [...(state.acks[machineId] ?? [])],
    receipts: [...(state.receipts[machineId] ?? [])],
  };
}

// Records one exchange's result in the state and the message records.
export async function applyExchange(
  root: string,
  state: ChiefMailState,
  machineId: string,
  response: ExchangeResponse,
  now = Date.now(),
): Promise<{ received: MailRecord[]; problems: string[] }> {
  const problems: string[] = [];
  const bySession = new Map(Object.values(state.links).filter((link) => link.machineId === machineId)
    .map((link) => [link.sessionId, link]));

  for (const update of response.linked) {
    const link = bySession.get(update.sessionId);
    if (link && link.linkId === update.linkId && link.state === update.state) link.synced = true;
  }

  // Accepted on the machine: waiting for the session.
  for (const id of response.accepted) {
    if (!state.outgoing.includes(id)) continue;
    const record = await readMailRecord(root, id);
    if (record) await writeMailRecord(root, { ...record, acceptedAt: now });
    state.outgoing = state.outgoing.filter((other) => other !== id);
    if (!state.awaiting.includes(id)) state.awaiting.push(id);
  }
  for (const { id, reason } of response.rejected) {
    if (!state.outgoing.includes(id)) continue;
    const record = await readMailRecord(root, id);
    if (record) await writeMailRecord(root, { ...record, cancelledAt: now, cancelReason: reason });
    state.outgoing = state.outgoing.filter((other) => other !== id);
  }

  for (const { id, deliveredAt } of response.delivered) {
    if (!state.awaiting.includes(id)) continue;
    const record = await readMailRecord(root, id);
    if (record) await writeMailRecord(root, { ...record, deliveredAt });
    state.awaiting = state.awaiting.filter((other) => other !== id);
  }
  for (const id of response.closed) {
    if (!state.awaiting.includes(id)) continue;
    const record = await readMailRecord(root, id);
    if (record && !record.deliveredAt) {
      await writeMailRecord(root, { ...record, cancelledAt: now, cancelReason: "its link ended before the session read it" });
    }
    state.awaiting = state.awaiting.filter((other) => other !== id);
  }

  const acknowledged = new Set(response.acknowledged);
  state.acks[machineId] = (state.acks[machineId] ?? []).filter((ref) => !acknowledged.has(ref.id));
  const receipted = new Set(response.receipted);
  state.receipts[machineId] = (state.receipts[machineId] ?? []).filter((ref) => !receipted.has(ref.id));

  const received: MailRecord[] = [];
  const acks = state.acks[machineId];
  for (const message of response.outgoing) {
    const { sessionId, ...envelope } = message;
    const link = bySession.get(sessionId);
    const ack = () => {
      if (!acks.some((ref) => ref.id === envelope.id)) acks.push({ sessionId, id: envelope.id });
    };
    if (!link || !isEnvelope(envelope) || envelope.from !== "session" ||
      (envelope.linkId !== link.linkId && !link.pastLinkIds.includes(envelope.linkId))) {
      problems.push(`dropped message ${String(envelope.id)} from session ${sessionId}: not from a session linked here`);
      ack();
      continue;
    }
    const existing = await readMailRecord(root, envelope.id);
    if (existing) {
      if (existing.direction !== "from-session" || existing.peer !== link.key) {
        problems.push(`dropped message ${envelope.id} from session ${sessionId}: its ID belongs to another message`);
      } else if (!existing.deliveredAt && !state.inbound.includes(existing.id)) {
        state.inbound.push(existing.id);
      }
      ack();
      continue;
    }
    const record: MailRecord = { ...envelope, direction: "from-session", peer: link.key };
    await writeMailRecord(root, record);
    state.inbound.push(record.id);
    received.push(record);
    ack();
  }
  for (const problem of response.invalid) problems.push(`session ${problem.sessionId} wrote an unreadable message (${problem.file})`);

  state.machines[machineId] = { state: "reachable", since: state.machines[machineId]?.state === "reachable" ? state.machines[machineId].since : now, checkedAt: now };
  return { received, problems };
}

export function recordUnreachable(state: ChiefMailState, machineId: string, error: string, now = Date.now()): void {
  const previous = state.machines[machineId];
  state.machines[machineId] = {
    state: "unreachable",
    since: previous?.state === "unreachable" ? previous.since : now,
    checkedAt: now,
    error,
  };
}

// The Chief's Pi has the message in its transcript on disk: the sender
// hears so with the next exchange.
export async function markDeliveredToChief(root: string, state: ChiefMailState, id: string, now = Date.now()): Promise<void> {
  const record = await readMailRecord(root, id);
  state.inbound = state.inbound.filter((other) => other !== id);
  if (!record || record.deliveredAt) return;
  await writeMailRecord(root, { ...record, deliveredAt: now });
  const link = state.links[record.peer];
  if (link) (state.receipts[link.machineId] ??= []).push({ sessionId: link.sessionId, id, deliveredAt: now });
}
