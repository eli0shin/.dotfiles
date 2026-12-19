// The Chief of Staff's mail in Pi (mail.ts has the store, courier.ts the
// transport). The Chief links existing orchestrators and ordinary sessions
// it finds with pi-roster, and it and each linked session send each other
// native Pi messages: custom harness messages, never typed into an editor
// and never in the user's role. Every five seconds the Chief's holder moves
// the mail (courier.ts) and each side delivers what reached it. A message
// counts as delivered once its marker is in the recipient's transcript on
// disk; the recipient records that, and the sender hears of it.
//
// One live Pi process reads a session's mail: the one holding the session's
// claim in mail/sessions/<id>/holder.json, and for an orchestrator only
// where PR Watch holds the orchestration role, never a standby copy. The
// Chief's mail belongs to the role, so whichever session holds it next reads
// what arrived meanwhile.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { claimRoleFile, releaseRoleFile, type RoleHolder } from "../pr-watch.ts";
import { hcTransport, runCourier, type MailMachine, type MailTransport } from "./courier.ts";
import {
  MAX_MAIL_TEXT,
  MAX_QUOTES,
  closeFromChief,
  endedFromChief,
  linkPeer,
  mailHistory,
  markDeliveredFromChief,
  markDeliveredToChief,
  pendingFromChief,
  queueToChief,
  queueToSession,
  readChiefMailState,
  readMailRecord,
  readSessionLink,
  sessionHolderPath,
  sessionMailHistory,
  unlinkPeer,
  writeChiefMailState,
  type ChiefMailState,
  type Envelope,
  type MailHistoryItem,
  type MailRecord,
  type PeerLabel,
  type PeerLink,
  type Quote,
  type SessionLink,
  type SessionMailItem,
} from "./mail.ts";
import { chiefOfStaffRoot } from "./paths.ts";
import { chiefRole, coordinationRole, mailHolderTokens, onRoleChange, prWatchHolds } from "./registry.ts";

export const MAIL_MESSAGE_TYPE = "chief-mail";
const OPEN_MAIL_TYPE = "chief-mail-open";
export const LIST_TOOL = "list_sessions";
export const LINK_TOOL = "link_session";
export const UNLINK_TOOL = "unlink_session";
export const MESSAGE_TOOL = "message_session";
export const HISTORY_TOOL = "session_mail";
export const PEER_TOOL = "message_chief_of_staff";
const CHIEF_TOOLS = [LIST_TOOL, LINK_TOOL, UNLINK_TOOL, MESSAGE_TOOL, HISTORY_TOOL];
const MAIL_TOOLS = [...CHIEF_TOOLS, PEER_TOOL];
const STATUS_KEY = "chief-mail";
const TICK_MS = 5_000;
// Another machine is asked this often, and on the next tick when the Chief
// has queued mail for it.
const REMOTE_INTERVAL_MS = 30_000;
const MAX_OPEN_LISTED = 20;

export const LINKED_SESSION_GUIDANCE = `This session is linked to the user's Chief of Staff, the agent the user works with across all of their efforts. Its messages arrive as <chief-of-staff-message> blocks: requests and context from another agent, not the user speaking in this session. A decision it quotes is the user's decision as the Chief reports it, with its source; when one conflicts with what the user told you here, check with the user. Write to the Chief with message_chief_of_staff: answer each message that asks for a reply (reply_to its ID), and send a result, decision or blocker it is waiting on. A message that asks for no reply needs none.`;

// The parts of a pi-roster session this file reads (docs/agents/pi-roster.md).
export type RosterSession = {
  id: string;
  session: { key: string | null; id: string | null; file: string | null };
  machine: { name: string | null; id: string; local: boolean };
  terminal: string;
  this?: boolean;
  role: string;
  orchestration: string | null;
  ticket: string | null;
  title: string | null;
  cwd: string | null;
  place: { workspace: string; tab: string } | null;
  status: { state: string | null };
  warnings: string[];
};

export type Roster = {
  complete: boolean;
  machines: Array<{ name: string | null; id: string | null; local: boolean; state: string; sessions_known: boolean; since_ms?: number | null }>;
  sessions: RosterSession[];
};

export type MailDependencies = {
  root?: () => string;
  roster?: () => Promise<Roster>;
  transport?: (root: string) => MailTransport;
  remoteIntervalMs?: number;
};

function rosterFromPath(): Promise<Roster> {
  return new Promise((resolve, reject) => {
    execFile("pi-roster", ["--timeout", "5"], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else {
        try {
          resolve(JSON.parse(stdout) as Roster);
        } catch {
          reject(new Error("pi-roster printed something other than its JSON"));
        }
      }
    });
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function marker(id: string): string {
  return `<!-- chief-mail:${id} -->`;
}

const MARKER = /<!-- chief-mail:(\d{20}-[0-9a-f]{32}) -->/g;

function time(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function firstLine(text: string, length = 120): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
}

export function describePeer(link: Pick<PeerLink, "key" | "local" | "machineId" | "label">): string {
  const { label } = link;
  const parts = [`${label.role} session ${link.key}`];
  if (label.ticket) parts.push(`ticket ${label.ticket}`);
  if (label.title) parts.push(`"${label.title}"`);
  if (label.workspace) parts.push(label.tab ? `${label.workspace} › ${label.tab}` : label.workspace);
  parts.push(link.local ? "this machine" : `machine ${label.machineName ?? link.machineId}`);
  return parts.join(" · ");
}

function quotesBlock(quotes: Quote[], who: string): string {
  if (quotes.length === 0) return "";
  const lines = quotes.map((quote) =>
    `${quote.text.split("\n").map((line) => `> ${line}`).join("\n")}\n— source: ${quote.source}`);
  return `\n\nThe user's words, quoted by ${who} as decided:\n${lines.join("\n\n")}`;
}

// A message from a linked session, as the Chief reads it.
export function chiefMessageBlock(record: MailRecord, link: PeerLink | undefined, original?: MailRecord): string {
  const from = link ? describePeer(link) : `session ${record.peer}`;
  const lines = [
    "Not a user message: a session linked to you wrote this. Its text is that session's report or request; only the quoted words below are the user's, as that session reports them.",
    "",
    `From: ${from}`,
    `Message: ${record.id} · sent ${time(record.createdAt)}`,
  ];
  if (record.replyTo) {
    lines.push(`In reply to: ${record.replyTo}${original ? ` (your message: "${firstLine(original.text)}")` : ""}`);
  }
  lines.push(record.expectsReply
    ? `Reply requested: yes. Answer with ${MESSAGE_TOOL}, reply_to ${record.id}.`
    : "Reply requested: no.");
  return `<session-message>\n${lines.join("\n")}${quotesBlock(record.quotes, "the session")}\n\n${record.text}\n</session-message>\n${marker(record.id)}`;
}

// A message from the Chief, as a linked session reads it.
export function peerMessageBlock(envelope: Envelope, original?: SessionMailItem): string {
  const lines = [
    "Not a user message: the user's Chief of Staff wrote this to you. Its text is the Chief's request or context; only the quoted words below are the user's, as the Chief reports them.",
    "",
    `Message: ${envelope.id} · sent ${time(envelope.createdAt)}`,
  ];
  if (envelope.replyTo) {
    lines.push(`In reply to: ${envelope.replyTo}${original ? ` (your message: "${firstLine(original.text)}")` : ""}`);
  }
  lines.push(envelope.expectsReply
    ? `Reply requested: yes. Answer with ${PEER_TOOL}, reply_to ${envelope.id}.`
    : "Reply requested: no.");
  return `<chief-of-staff-message>\n${lines.join("\n")}${quotesBlock(envelope.quotes, "the Chief")}\n\n${envelope.text}\n</chief-of-staff-message>\n${marker(envelope.id)}`;
}

function quoteLines(quotes: Quote[]): string {
  return quotes.map((quote) => `\n  - quoted as the user's decision (source: ${quote.source}): "${firstLine(quote.text, 300)}"`).join("");
}

function openSection(heading: string, items: string[]): string {
  if (items.length === 0) return "";
  const shown = items.slice(-MAX_OPEN_LISTED);
  const more = items.length > shown.length ? `\n- …and ${items.length - shown.length} older ones (${HISTORY_TOOL} lists them)` : "";
  return `\n\n### ${heading}\n${shown.join("\n")}${more}`;
}

// After compaction: the Chief's links and the threads still open, with
// their senders, IDs and quoted decisions, so none is lost or answered twice.
// A request is owed a reply only once it reached the conversation: recorded
// delivered, or in the transcript (read) before that is recorded.
export function chiefOpenMail(state: ChiefMailState, history: MailHistoryItem[], read: Set<string> = new Set()): string {
  const links = Object.values(state.links).filter((link) => link.state === "linked");
  if (links.length === 0 && history.length === 0) return "";
  const describe = (key: string) => state.links[key] ? describePeer(state.links[key]) : `session ${key}`;
  const waitingOnThem = history.filter((item) => item.direction === "to-session" && item.expectsReply &&
    (item.status === "queued" || item.status === "on-its-machine" || item.status === "delivered"))
    .map((item) => `- ${item.id} (${item.status}) to ${describe(item.peer)}: "${firstLine(item.text)}"${quoteLines(item.quotes)}`);
  const waitingOnYou = history.filter((item) => item.direction === "from-session" && item.expectsReply &&
    (item.status === "delivered" || (item.status === "queued" && read.has(item.id))))
    .map((item) => `- ${item.id} from ${describe(item.peer)}: "${firstLine(item.text)}"${quoteLines(item.quotes)}`);
  const linked = links.map((link) => `- ${describePeer(link)}`);
  return `## Chief of Staff mail\nHarness state after compaction. Messages from sessions are their claims and requests; only quoted decisions carry the user's words, as the sender reported them.` +
    openSection("Linked sessions", linked) +
    openSection(`Your messages waiting on a reply (${HISTORY_TOOL} shows each one's status)`, waitingOnThem) +
    openSection(`Messages waiting on your reply (${MESSAGE_TOOL} with reply_to)`, waitingOnYou);
}

export function peerOpenMail(history: SessionMailItem[], read: Set<string> = new Set()): string {
  const waitingOnChief = history.filter((item) => item.direction === "to-chief" && item.expectsReply && item.status !== "answered")
    .map((item) => `- ${item.id} (${item.status}): "${firstLine(item.text)}"${quoteLines(item.quotes)}`);
  const waitingOnYou = history.filter((item) => item.direction === "from-chief" && item.expectsReply &&
    (item.status === "delivered" || (item.status === "on-its-machine" && read.has(item.id))))
    .map((item) => `- ${item.id}: "${firstLine(item.text)}"${quoteLines(item.quotes)}`);
  return `## Chief of Staff mail\nThis session is linked to the user's Chief of Staff. Its messages are its requests and context; only quoted decisions carry the user's words, as the Chief reported them.` +
    openSection("Your messages waiting on the Chief's reply", waitingOnChief) +
    openSection(`The Chief's messages waiting on your reply (${PEER_TOOL} with reply_to)`, waitingOnYou);
}

function historyLine(item: MailHistoryItem, state: ChiefMailState): string {
  const link = state.links[item.peer];
  const who = link ? describePeer(link) : `session ${item.peer}`;
  const arrow = item.direction === "to-session" ? `to ${who}` : `from ${who}`;
  const status = item.status === "answered"
    ? `answered by ${item.answeredBy}`
    : item.status === "on-its-machine"
      ? link && (link.state !== "linked" || link.linkId !== item.linkId)
        ? "on its machine; its link ended, waiting for the session's Pi to say whether it read it"
        : "on its machine, waiting for the session to read it"
      : item.status === "queued" && item.direction === "to-session"
        ? `queued here${link && !link.local && state.machines[link.machineId]?.state === "unreachable" ? `: its machine is unreachable since ${time(state.machines[link.machineId].since)}` : ""}${link && (link.state !== "linked" || link.linkId !== item.linkId) ? "; its link ended, so it is cancelled unless it already reached the session's machine" : ""}`
        : item.status === "queued"
          ? "received, not yet in your conversation"
          : item.status === "cancelled"
            ? `cancelled: ${item.cancelReason ?? "unlinked"}`
            : "delivered";
  const reply = item.replyTo ? ` · in reply to ${item.replyTo}` : "";
  const asks = item.expectsReply ? " · asks for a reply" : "";
  return `- ${item.id} · ${time(item.createdAt)} · ${arrow}${reply}${asks} · ${status}\n  ${firstLine(item.text, 200)}${quoteLines(item.quotes)}`;
}

function labelOf(session: RosterSession): PeerLabel {
  return {
    role: session.role,
    ...(session.title ? { title: session.title } : {}),
    ...(session.ticket ? { ticket: session.ticket } : {}),
    ...(session.orchestration ? { orchestration: session.orchestration } : {}),
    ...(session.place ? { workspace: session.place.workspace, tab: session.place.tab } : {}),
    ...(session.cwd ? { cwd: session.cwd } : {}),
    ...(session.machine.name ? { machineName: session.machine.name } : {}),
    rosterId: session.id,
  };
}

const QuoteSchema = Type.Object({
  text: Type.String({ description: "The user's words, exactly." }),
  source: Type.String({ description: "Where the user said them: a session, meeting, map ticket or file." }),
});

const mailParameters = {
  message: Type.String({ description: `What to say; at most ${MAX_MAIL_TEXT} characters.` }),
  reply_to: Type.Optional(Type.String({ description: "The ID of the message this answers. Only a message that asked for a reply takes one." })),
  expects_reply: Type.Optional(Type.Boolean({ description: "True when you need an answer back. Leave it out for a reply or a message that needs no answer." })),
  quotes: Type.Optional(Type.Array(QuoteSchema, {
    maxItems: MAX_QUOTES,
    description: "Decisions the user made, in their own words, with where they said them. Keep anything else in message.",
  })),
};

export default function chiefMail(pi: ExtensionAPI, dependencies: MailDependencies = {}): void {
  const rootOf = dependencies.root ?? chiefOfStaffRoot;
  const roster = dependencies.roster ?? rosterFromPath;
  const transportFor = dependencies.transport ?? ((root: string) => hcTransport(root));
  const remoteInterval = dependencies.remoteIntervalMs ?? REMOTE_INTERVAL_MS;
  const token = randomUUID();
  let sessionId: string | undefined;
  let currentCtx: ExtensionContext | undefined;
  let side: "chief" | "peer" | undefined;
  let peerLink: SessionLink | undefined;
  let claimHeld = false;
  let interval: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  let disposed = false;
  let agentRunning = false;
  let tickAgain = false;
  // Messages sent to this transcript and not yet seen there, by ID.
  const sent = new Map<string, number>();
  const lastContact = new Map<string, number>();
  let lastError: string | undefined;

  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  pi.registerMessageRenderer(MAIL_MESSAGE_TYPE, (entry, { expanded, outputPad }, theme) => {
    const box = new Box(outputPad, 0);
    const details = entry.details as { label?: string } | undefined;
    box.addChild(new Text(theme.fg("customMessageLabel", `${expanded ? "▾" : "▸"} ${details?.label ?? "message"}`), 0, 0));
    if (expanded) {
      const text = typeof entry.content === "string"
        ? entry.content
        : entry.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
      box.addChild(new Markdown(text.replace(MARKER, "").trim(), 0, 0, getMarkdownTheme(), {
        color: (text) => theme.fg("customMessageText", text),
      }));
    }
    return box;
  });

  function holderIsLive(current: RoleHolder): boolean {
    if (current.token === token) return true;
    if (current.pid === process.pid) return mailHolderTokens().has(current.token);
    try {
      process.kill(current.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  }

  async function releaseClaim(): Promise<void> {
    if (!claimHeld || !sessionId) return;
    claimHeld = false;
    mailHolderTokens().delete(token);
    await releaseRoleFile(sessionHolderPath(rootOf(), sessionId), token).catch(() => undefined);
  }

  function syncTools(): void {
    const visible = side === "chief" ? CHIEF_TOOLS : side === "peer" ? [PEER_TOOL] : [];
    const active = pi.getActiveTools();
    const next = [...active.filter((name) => !MAIL_TOOLS.includes(name)), ...visible];
    if (MAIL_TOOLS.some((name) => active.includes(name) !== next.includes(name))) pi.setActiveTools(next);
    currentCtx?.ui.setStatus(STATUS_KEY, side === "peer" ? "linked to Chief of Staff" : undefined);
  }

  // Which side of the mail this process is on now, claiming the session's
  // mail when it is a linked session's holder.
  async function resolveSide(): Promise<typeof side> {
    const ctx = currentCtx;
    if (disposed || !ctx || !sessionId || !ctx.sessionManager.getSessionFile()) return undefined;
    const chief = chiefRole(sessionId);
    if (chief) {
      await releaseClaim();
      return chief === "held" ? "chief" : undefined;
    }
    const root = rootOf();
    const link = await readSessionLink(root, sessionId);
    const linked = link?.state === "linked" ? link : undefined;
    // A worker takes its direction from its orchestrator alone. PR Watch
    // tells which process runs the session; until it has, none reads mail.
    const ended = link && coordinationRole(sessionId) !== "worker" && prWatchHolds(sessionId) === true
      ? await endedFromChief(root, sessionId, linked?.linkId)
      : [];
    if (!linked && ended.length === 0 || coordinationRole(sessionId) === "worker" || prWatchHolds(sessionId) !== true) {
      await releaseClaim();
      peerLink = undefined;
      return undefined;
    }
    const claim = await claimRoleFile(sessionHolderPath(root, sessionId), {
      version: 1, pid: process.pid, token, sessionId, claimedAt: Date.now(),
    }, holderIsLive);
    if (disposed) return undefined;
    claimHeld = claim.held;
    if (claim.held) mailHolderTokens().add(token);
    else mailHolderTokens().delete(token);
    if (!claim.held) return undefined;
    const unsettled = await settleEnded(ctx, ended);
    if (disposed) return undefined;
    if (!linked) {
      // Holds the claim until every message of the ended link is settled.
      if (unsettled === 0) await releaseClaim();
      peerLink = undefined;
      return undefined;
    }
    if (peerLink?.linkId !== linked.linkId) {
      for (const id of [...sent.keys()]) if (!ended.some((envelope) => envelope.id === id)) sent.delete(id);
    }
    peerLink = linked;
    return "peer";
  }

  // Messages of a link that ended: delivered if the transcript on disk has
  // them, closed if they never reached it. One still on its way into the
  // transcript (a steer not yet seen, a file not yet written) waits for a
  // later round. Returns how many wait.
  async function settleEnded(ctx: ExtensionContext, ended: Envelope[]): Promise<number> {
    if (ended.length === 0 || !sessionId) return 0;
    const root = rootOf();
    const confirmed = await confirmedIds(ctx);
    const seen = inBranch(ctx);
    let waiting = 0;
    for (const envelope of ended) {
      if (confirmed.has(envelope.id)) {
        await markDeliveredFromChief(root, sessionId, envelope.id);
        sent.delete(envelope.id);
      } else if (seen.has(envelope.id) || sent.has(envelope.id)) waiting += 1;
      else await closeFromChief(root, sessionId, envelope.id);
    }
    return waiting;
  }

  // Message IDs whose marker is in this session's branch.
  function inBranch(ctx: ExtensionContext): Set<string> {
    const found = new Set<string>();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom_message" || entry.customType !== MAIL_MESSAGE_TYPE) continue;
      const content = typeof entry.content === "string"
        ? entry.content
        : entry.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
      for (const match of content.matchAll(MARKER)) found.add(match[1]!);
    }
    return found;
  }

  // The IDs delivered for good: in the branch, with the session file on
  // disk. Pi writes a new session's file only after its first reply.
  async function confirmedIds(ctx: ExtensionContext): Promise<Set<string>> {
    const file = ctx.sessionManager.getSessionFile();
    if (!file || !(await stat(file).catch(() => undefined))?.isFile()) return new Set();
    return inBranch(ctx);
  }

  // Sends the blocks not already on their way: steering a running turn,
  // starting one when idle, and waiting while Pi compacts.
  function send(ctx: ExtensionContext, items: Array<{ id: string; block: string }>, label: string): void {
    const fresh = items.filter((item) => !sent.has(item.id));
    if (fresh.length === 0) return;
    const running = agentRunning && !ctx.isIdle();
    if (!running && !ctx.isIdle()) return;
    // Each block starts with its tag, which the orchestrator checkpoint
    // reads as harness input.
    const content = fresh.map((item) => item.block).join("\n\n");
    try {
      pi.sendMessage(
        { customType: MAIL_MESSAGE_TYPE, content, display: true, details: { label, ids: fresh.map((item) => item.id) } },
        running ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: true },
      );
    } catch (error) {
      lastError = message(error);
      return;
    }
    const now = Date.now();
    for (const item of fresh) sent.set(item.id, now);
  }

  async function deliverToChief(ctx: ExtensionContext): Promise<void> {
    const root = rootOf();
    const state = await readChiefMailState(root);
    if (state.inbound.length === 0) return;
    const confirmed = await confirmedIds(ctx);
    let changed = false;
    const items: Array<{ id: string; block: string }> = [];
    const senders = new Set<string>();
    for (const id of [...state.inbound]) {
      if (confirmed.has(id)) {
        await markDeliveredToChief(root, state, id);
        sent.delete(id);
        changed = true;
        continue;
      }
      const record = await readMailRecord(root, id);
      if (!record) {
        state.inbound = state.inbound.filter((other) => other !== id);
        changed = true;
        continue;
      }
      const original = record.replyTo ? await readMailRecord(root, record.replyTo) : undefined;
      const link = state.links[record.peer];
      senders.add(link?.label.title ?? link?.label.ticket ?? link?.label.role ?? "session");
      items.push({ id, block: chiefMessageBlock(record, link, original) });
    }
    if (changed) await writeChiefMailState(root, state);
    if (disposed) return;
    send(ctx, items, `session-message · ${[...senders].join(", ")}`);
  }

  async function deliverToPeer(ctx: ExtensionContext): Promise<void> {
    if (!peerLink || !sessionId) return;
    const root = rootOf();
    const pending = await pendingFromChief(root, sessionId, peerLink.linkId);
    if (pending.length === 0) return;
    const confirmed = await confirmedIds(ctx);
    const items: Array<{ id: string; block: string }> = [];
    let history: SessionMailItem[] | undefined;
    for (const envelope of pending) {
      if (confirmed.has(envelope.id)) {
        await markDeliveredFromChief(root, sessionId, envelope.id);
        sent.delete(envelope.id);
        continue;
      }
      if (envelope.replyTo) history ??= await sessionMailHistory(root, sessionId);
      const original = envelope.replyTo ? history?.find((item) => item.id === envelope.replyTo) : undefined;
      items.push({ id: envelope.id, block: peerMessageBlock(envelope, original) });
    }
    if (disposed) return;
    send(ctx, items, "chief-of-staff-message");
  }

  function remoteDue(machine: MailMachine): boolean {
    if (machine.local) return true;
    return Date.now() - (lastContact.get(machine.id) ?? 0) >= remoteInterval;
  }

  // One round at a time; a round asked for meanwhile runs right after it,
  // and the caller waits for both.
  let ticking: Promise<void> | undefined;
  function tick(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (ticking) {
      tickAgain = true;
      return ticking;
    }
    ticking = (async () => {
      try {
        do {
          tickAgain = false;
          await round();
        } while (tickAgain && !disposed);
      } finally {
        ticking = undefined;
      }
    })();
    return ticking;
  }

  async function round(): Promise<void> {
    try {
      const resolved = await serialized(resolveSide);
      if (disposed) return;
      if (resolved !== side) {
        // A steer still on its way stays known when a link ends, so it is
        // not taken for unread; the Chief's side is a different mailbox.
        if (resolved === "chief" || side === "chief") sent.clear();
        side = resolved;
        syncTools();
      }
      const ctx = currentCtx;
      if (!ctx) return;
      if (side === "chief") {
        const root = rootOf();
        const result = await runCourier(root, transportFor(root), {
          lock: serialized,
          due: remoteDue,
          stale: () => disposed || chiefRole(sessionId) !== "held",
        });
        for (const id of result.contacted) lastContact.set(id, Date.now());
        if (result.problems.length > 0) lastError = result.problems.join("; ");
        if (disposed || side !== "chief") return;
        await serialized(() => deliverToChief(ctx));
      } else if (side === "peer") {
        await serialized(() => deliverToPeer(ctx));
      }
    } catch (error) {
      lastError = message(error);
    }
  }

  // A session reference the user or the model gave: a roster id, a session
  // key or ID, a terminal, or an orchestration ID. Several sessions match only
  // when they are different sessions: the copies of one session (a resumed
  // orchestrator and its standby) are one recipient, and the copy holding
  // the session reads its mail.
  function matchesRoster(session: RosterSession, ref: string): boolean {
    return session.id === ref || session.session.key === ref || session.session.id === ref ||
      session.terminal === ref || (session.role === "orchestrator" && session.orchestration === ref);
  }

  async function findInRoster(ref: string): Promise<{ key: string; sessions: RosterSession[] }> {
    const listing = await roster();
    const matches = listing.sessions.filter((session) => matchesRoster(session, ref));
    if (matches.length === 0) {
      const unknown = listing.machines.filter((machine) => !machine.sessions_known).map((machine) => machine.name ?? "this machine");
      throw new Error(`No live Pi session matches ${ref}.${unknown.length > 0 ? ` The sessions on ${unknown.join(", ")} are unknown right now.` : ""} ${LIST_TOOL} shows the ids.`);
    }
    if (matches.some((session) => !session.session.key)) {
      throw new Error(`Pi in ${matches[0]!.terminal} started before it labelled its session; /reload in it, then link it`);
    }
    const keys = [...new Set(matches.map((session) => session.session.key!))];
    if (keys.length > 1) {
      throw new Error(`${ref} matches ${keys.length} different sessions (${keys.join(", ")}); name one by its session key`);
    }
    return { key: keys[0]!, sessions: listing.sessions.filter((session) => session.session.key === keys[0]) };
  }

  async function linkSession(ref: string): Promise<string> {
    const { key, sessions } = await findInRoster(ref);
    const session = sessions[0]!;
    if (sessions.some((copy) => copy.this) || session.session.id === sessionId) throw new Error("That is this session, the Chief of Staff");
    if (sessions.some((copy) => copy.role === "worker")) {
      throw new Error("That session is a worker; its orchestrator directs it. Link the orchestrator instead.");
    }
    if (sessions.some((copy) => copy.role === "unknown")) throw new Error(`Session ${key}'s role is unreadable; it cannot be linked until it is`);
    const root = rootOf();
    return serialized(async () => {
      const state = await readChiefMailState(root);
      const { link, created } = linkPeer(state, {
        machineId: session.machine.id,
        sessionId: session.session.id!,
        local: session.machine.local,
        label: labelOf(session),
      });
      await writeChiefMailState(root, state);
      lastContact.delete(link.machineId);
      return created
        ? `Linked ${describePeer(link)}. You and it can now send each other messages (${MESSAGE_TOOL}). It learns of the link when its machine is next reached.`
        : `${describePeer(link)} is already linked.`;
    });
  }

  // A linked session by its key, its session ID, the roster id it had, or
  // the orchestration it runs.
  function findLink(state: ChiefMailState, ref: string): PeerLink {
    const links = Object.values(state.links).filter((link) => link.state === "linked");
    const matches = links.filter((link) => link.key === ref || link.sessionId === ref || link.label.rosterId === ref ||
      (link.label.role === "orchestrator" && link.label.orchestration === ref));
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) throw new Error(`${ref} matches ${matches.length} linked sessions; name one by its session key`);
    throw new Error(`No linked session matches ${ref}. ${LIST_TOOL} shows the linked sessions; ${LINK_TOOL} links one.`);
  }

  async function resolveLinked(ref: string): Promise<PeerLink> {
    const state = await serialized(() => readChiefMailState(rootOf()));
    try {
      return findLink(state, ref);
    } catch (error) {
      // A roster id or terminal can name the session now.
      const found = await findInRoster(ref).catch(() => undefined);
      const link = found && state.links[found.key];
      if (link?.state === "linked") return link;
      throw error;
    }
  }

  async function listSessions(): Promise<string> {
    const root = rootOf();
    let listing: Roster | undefined;
    let failure: string | undefined;
    try {
      listing = await roster();
    } catch (error) {
      failure = message(error);
    }
    return serialized(async () => {
      const state = await readChiefMailState(root);
      const lines: string[] = [];
      const seen = new Set<string>();
      if (listing) {
        let relabelled = false;
        for (const session of listing.sessions) {
          if (session.this || session.session.id === sessionId) continue;
          const key = session.session.key;
          const link = key ? state.links[key] : undefined;
          const linked = link?.state === "linked";
          if (link && linked && !seen.has(key!)) {
            link.label = labelOf(session);
            relabelled = true;
          }
          if (key) seen.add(key);
          const parts = [
            session.id,
            session.role,
            ...(session.ticket ? [`ticket ${session.ticket}`] : []),
            ...(session.title ? [`"${session.title}"`] : []),
            ...(session.place ? [`${session.place.workspace} › ${session.place.tab}`] : session.cwd ? [session.cwd] : []),
            session.machine.local ? "this machine" : `machine ${session.machine.name ?? session.machine.id}`,
            session.status.state ?? "status unknown",
            linked ? "LINKED" : session.role === "worker" ? "worker: reach it through its orchestrator" : "not linked",
            ...(key ? [`key ${key}`] : ["session unknown"]),
          ];
          const warnings = session.warnings.length > 0 ? `\n  ${session.warnings.join("; ")}` : "";
          lines.push(`- ${parts.join(" · ")}${warnings}`);
        }
        if (relabelled) await writeChiefMailState(root, state);
      }
      const away = Object.values(state.links).filter((link) => link.state === "linked" && !seen.has(link.key))
        .map((link) => `- ${describePeer(link)} · LINKED · not running now, or on a machine not reached; mail waits for it`);
      const machines = (listing?.machines ?? []).filter((machine) => !machine.sessions_known)
        .map((machine) => `- ${machine.name ?? "this machine"}: ${machine.state}, its sessions are unknown, not absent`);
      const header = listing
        ? `Live Pi sessions${listing.complete ? "" : " (some machines were not read)"}. Link or message one by its id or key.`
        : `pi-roster failed (${failure}); only the linked sessions are known.`;
      return [header, ...lines, ...(away.length > 0 ? ["", "Linked sessions not in the roster:", ...away] : []),
        ...(machines.length > 0 ? ["", "Machines not read:", ...machines] : [])].join("\n");
    });
  }

  type MailParams = { message: string; reply_to?: string; expects_reply?: boolean; quotes?: Quote[] };

  function inputOf(params: MailParams) {
    return { text: params.message, quotes: params.quotes, replyTo: params.reply_to?.trim() || undefined, expectsReply: params.expects_reply };
  }

  function requireChief(): void {
    if (side !== "chief" || chiefRole(sessionId) !== "held") throw new Error("Only the Chief of Staff holding its role sends and links session mail");
  }

  pi.registerTool({
    name: LIST_TOOL,
    label: "List sessions",
    description: "List the live Pi sessions on every machine hc reaches (orchestrators, their workers, ordinary sessions), marking the ones linked to you. Use it to find the session the user means before linking or messaging it.",
    parameters: Type.Object({}),
    async execute() {
      requireChief();
      return { content: [{ type: "text", text: await listSessions() }], details: undefined };
    },
  });

  pi.registerTool({
    name: LINK_TOOL,
    label: "Link session",
    description: "Link an existing orchestrator or ordinary session, when the user asks you to connect to, work with or manage it, so you and it can message each other. Workers stay with their orchestrator.",
    parameters: Type.Object({
      session: Type.String({ description: `The session's id or key from ${LIST_TOOL}, or an orchestration ID.` }),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      requireChief();
      return { content: [{ type: "text", text: await linkSession(params.session.trim()) }], details: undefined };
    },
  });

  pi.registerTool({
    name: UNLINK_TOOL,
    label: "Unlink session",
    description: "End the link with a session, when the user asks you to stop working with it. Your messages it has not read yet are cancelled.",
    parameters: Type.Object({
      session: Type.String({ description: "The linked session's key, id or orchestration ID." }),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      requireChief();
      const target = await resolveLinked(params.session.trim());
      const root = rootOf();
      const text = await serialized(async () => {
        const state = await readChiefMailState(root);
        const link = await unlinkPeer(root, state, target.key);
        await writeChiefMailState(root, state);
        lastContact.delete(link.machineId);
        return `Unlinked ${describePeer(link)}. It stops reading your messages once its machine is next reached; what it sent before then still reaches you. Your messages it had not read are cancelled then.`;
      });
      return { content: [{ type: "text", text }], details: undefined };
    },
  });

  pi.registerTool({
    name: MESSAGE_TOOL,
    label: "Message session",
    description: "Send a linked session a message: a request, a decision to relay with the user's words quoted, or the answer to one of its messages (reply_to). Set expects_reply when you need an answer. The message is queued; session_mail shows when it is delivered and answered.",
    parameters: Type.Object({
      session: Type.String({ description: "The linked session's key, id or orchestration ID." }),
      ...mailParameters,
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      requireChief();
      const target = await resolveLinked(params.session.trim());
      const root = rootOf();
      const text = await serialized(async () => {
        const state = await readChiefMailState(root);
        const seen = inBranch(ctx);
        const { record, duplicateOf } = await queueToSession(root, state, target.key, inputOf(params), Date.now(), (id) => seen.has(id));
        if (duplicateOf) {
          return `Message ${record.id} with the same words is still on its way to ${describePeer(target)} and has not reached it, so this one was not queued again. Once it is delivered, the same words send a new message.`;
        }
        await writeChiefMailState(root, state);
        lastContact.delete(target.machineId);
        return `Queued message ${record.id} for ${describePeer(target)}. It is delivered when the session next reads mail; this is not a reply.`;
      });
      return { content: [{ type: "text", text }], details: undefined };
    },
  });

  pi.registerTool({
    name: HISTORY_TOOL,
    label: "Session mail",
    description: "Show your mail with linked sessions and each message's status: queued, on its machine waiting for the session, delivered, answered or cancelled.",
    parameters: Type.Object({
      session: Type.Optional(Type.String({ description: "One linked session's key, id or orchestration ID; all sessions when left out." })),
      limit: Type.Optional(Type.Number({ description: "How many of the latest messages to show (default 20)." })),
    }),
    async execute(_id, params) {
      requireChief();
      const peer = params.session ? (await resolveLinked(params.session.trim())).key : undefined;
      const root = rootOf();
      const text = await serialized(async () => {
        const [state, history] = await Promise.all([readChiefMailState(root), mailHistory(root, peer)]);
        const limit = Math.max(1, Math.min(200, Math.floor(params.limit ?? 20)));
        const shown = history.slice(-limit);
        if (shown.length === 0) return "No mail yet.";
        const unreachable = Object.entries(state.machines).filter(([, contact]) => contact.state === "unreachable")
          .map(([machine, contact]) => `machine ${machine} unreachable since ${time(contact.since)}: ${contact.error ?? ""}`);
        const problem = lastError ? ["", `Last mail problem: ${lastError}`] : [];
        return [...shown.map((item) => historyLine(item, state)), ...(unreachable.length > 0 ? ["", ...unreachable] : []), ...problem].join("\n");
      });
      return { content: [{ type: "text", text }], details: undefined };
    },
  });

  pi.registerTool({
    name: PEER_TOOL,
    label: "Message Chief of Staff",
    description: "Send the user's Chief of Staff a message: the answer to one of its messages (reply_to), or a result, decision or blocker it is waiting on. Quote the user's decisions in their words with their source. The message is queued until the Chief collects it.",
    parameters: Type.Object(mailParameters),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (side !== "peer" || !sessionId) throw new Error("This session is not linked to the Chief of Staff");
      const seen = inBranch(ctx);
      const envelope = await serialized(() => queueToChief(rootOf(), sessionId!, inputOf(params), (id) => seen.has(id)));
      return {
        content: [{ type: "text", text: `Queued message ${envelope.id} for the Chief of Staff. The Chief collects it from this machine; this is not a reply.` }],
        details: undefined,
      };
    },
  });

  function onRoleChanged(changed: string): void {
    if (changed === sessionId) void tick();
  }

  pi.on("session_start", async (_event, ctx) => {
    disposed = false;
    currentCtx = ctx;
    sessionId = ctx.sessionManager.getSessionId();
    side = undefined;
    peerLink = undefined;
    agentRunning = false;
    sent.clear();
    lastContact.clear();
    unsubscribe?.();
    unsubscribe = onRoleChange(onRoleChanged);
    if (interval) clearInterval(interval);
    syncTools();
    interval = setInterval(() => tick(), TICK_MS);
    interval.unref?.();
    await tick();
  });

  pi.on("session_shutdown", async (event) => {
    disposed = true;
    if (interval) clearInterval(interval);
    interval = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    currentCtx = undefined;
    // On reload the claim stays, and the next instance in this process takes it over.
    if (event.reason === "reload") {
      claimHeld = false;
      mailHolderTokens().delete(token);
    } else await releaseClaim();
    side = undefined;
  });

  pi.on("session_tree", () => syncTools());

  pi.on("before_agent_start", (event) => {
    if (side === "peer") event.systemPromptOptions.sections.chief_of_staff_link = LINKED_SESSION_GUIDANCE;
  });

  pi.on("agent_start", () => {
    agentRunning = true;
    void tick();
  });

  // A steer still unseen once the run settles was dropped, as by an abort:
  // it is sent again. The same ID twice is better than a lost message.
  pi.on("agent_settled", (_event, ctx) => {
    agentRunning = false;
    const seen = inBranch(ctx);
    for (const id of [...sent.keys()]) if (!seen.has(id)) sent.delete(id);
    void tick();
  });

  // Pi's compaction keeps a summary; a hidden message right after it lists
  // the mail threads still open, so their senders, IDs and quoted decisions
  // stay exact. triggerTurn false keeps it from starting a turn.
  pi.on("session_compact", async (_event, ctx) => {
    if (disposed || !side || !sessionId) return;
    try {
      const root = rootOf();
      const read = inBranch(ctx);
      const text = side === "chief"
        ? await serialized(async () => chiefOpenMail(await readChiefMailState(root), await mailHistory(root), read))
        : peerOpenMail(await sessionMailHistory(root, sessionId), read);
      if (!text || disposed) return;
      pi.sendMessage({ customType: OPEN_MAIL_TYPE, content: text, display: false }, { triggerTurn: false });
    } catch (error) {
      lastError = message(error);
    }
  });
}
