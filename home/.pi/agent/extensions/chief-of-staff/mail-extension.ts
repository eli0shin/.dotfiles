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
import { homedir } from "node:os";
import { basename } from "node:path";
import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Box, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { claimRoleFile, releaseRoleFile, type RoleHolder } from "../pr-watch.ts";
import { pendingQuotaWait, type QuotaWait } from "../usage-limit-resume/state.ts";
import { handsOnLabelPublisher, type HandsOnLabel } from "../hands-on/label.ts";
import {
  addEvent,
  allAssignments,
  applyAbsence,
  applyDelivery,
  applyDirectionMessage,
  applyOwnerMessage,
  assignmentText,
  brief,
  createAssignment,
  describeAssignment,
  discardAssignment,
  HANDS_ON,
  isOpen,
  kindWords,
  noticeKey,
  openAssignments,
  pendingNotices,
  readAssignment,
  sameEvidence,
  resolveAssignment,
  statusWords,
  writeAssignment,
  type Assignment,
  type AssignmentBrief,
  type AssignmentDraft,
  type AssignmentEvent,
} from "./assignments.ts";
import { hcTransport, runCourier, type MailMachine, type MailTransport } from "./courier.ts";
import {
  heldByUser,
  newer,
  nextSince,
  readDirections,
  time as directionTime,
  writeDirections,
  type AssignmentDirection,
} from "./direction.ts";
import { hcLauncher, hordeFocus, type Focus, type LaunchMachine, type Launcher } from "./launch.ts";
import {
  MAX_MAIL_TEXT,
  MAX_QUOTES,
  claimFailure,
  claimReport,
  clearFailures,
  closeFromChief,
  endedFromChief,
  envelopeFor,
  linkPeer,
  mailHistory,
  markDeliveredFromChief,
  markDeliveredToChief,
  peerKey,
  pendingFromChief,
  queueToChief,
  queueToSession,
  readChiefMailState,
  readMailRecord,
  readSessionAssignments,
  readSessionLink,
  sessionHolderPath,
  sessionMailDirectory,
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
import { callsYield, YIELD_TOOL } from "./quiet.ts";
import { chiefRole, coordinationRole, mailHolderTokens, onRoleChange, prWatchHolds, setErrandOwner } from "./registry.ts";

export const MAIL_MESSAGE_TYPE = "chief-mail";
const OPEN_MAIL_TYPE = "chief-mail-open";
export const LIST_TOOL = "list_sessions";
export const LINK_TOOL = "link_session";
export const UNLINK_TOOL = "unlink_session";
export const MESSAGE_TOOL = "message_session";
export const HISTORY_TOOL = "session_mail";
export const PEER_TOOL = "message_chief_of_staff";
export const ERRAND_TOOL = "start_errand";
export const ORCHESTRATOR_TOOL = "start_orchestrator";
export const ASSIGN_TOOL = "assign_session";
export const ASSIGNMENTS_TOOL = "list_assignments";
export const RESOLVE_TOOL = "resolve_assignment";
export const RESUME_TOOL = "resume_assignment";
export const GO_TOOL = "go_to_assignment";
// Who directs an assignment: the Chief records what the user says in its
// conversation, the owner what the user says in its own (D5).
export const SET_DIRECTION_TOOL = "set_assignment_direction";
export const DIRECTION_TOOL = "assignment_direction";
export const ASSIGNMENT_TOOLS = [ERRAND_TOOL, ORCHESTRATOR_TOOL, ASSIGN_TOOL, ASSIGNMENTS_TOOL, RESOLVE_TOOL, RESUME_TOOL, GO_TOOL, SET_DIRECTION_TOOL];
const CHIEF_TOOLS = [LIST_TOOL, LINK_TOOL, UNLINK_TOOL, MESSAGE_TOOL, HISTORY_TOOL, ...ASSIGNMENT_TOOLS];
const PEER_TOOLS = [PEER_TOOL, DIRECTION_TOOL];
const MAIL_TOOLS = [...CHIEF_TOOLS, ...PEER_TOOLS];
const STATUS_KEY = "chief-mail";
const TICK_MS = 5_000;
// Another machine is asked this often, and on the next tick when the Chief
// has queued mail for it.
const REMOTE_INTERVAL_MS = 30_000;
const MAX_OPEN_LISTED = 20;
// How often the Chief checks that the owners of unfinished assignments still
// run, and how long a new session has to show up in the roster.
const LIVENESS_INTERVAL_MS = 30_000;
const LAUNCH_GRACE_MS = 90_000;
const ERRAND_SPACE = "Chief of Staff errands";
const MAX_REPORT_TEXT = MAX_MAIL_TEXT - 500;

export const LINKED_SESSION_GUIDANCE = `This session is linked to the user's Chief of Staff, the agent the user works with across all of their efforts. Its messages arrive as <chief-of-staff-message> blocks: requests and context from another agent, not the user speaking in this session. A decision it quotes is the user's decision as the Chief reports it, with its source; when one conflicts with what the user told you here, check with the user. Write to the Chief with message_chief_of_staff: answer each message that asks for a reply (reply_to its ID), and send a result, decision or blocker it is waiting on. A message that asks for no reply needs none.`;

// An errand follows the orchestrator skill's "Talk to the user" contract
// (home/.agents/skills/orchestrator/SKILL.md; map 024, D1), in an errand's
// terms. PR Watch gives an errand's session yield_turn, and a run it ends
// that way sends the Chief nothing.
export const ERRAND_TALK_CONTRACT = `## Talk to the user

This session runs an errand. Chief of Staff messages, PR Watch notifications, answers to your questions and other harness input are your inputs, not the user's feed. Act on each one in full.

A turn that starts from harness input is **silent** unless it produces one of the messages below. Write no text anywhere in a silent turn. End it by calling ${YIELD_TOOL}, alone, as its last call; nothing of it reaches the Chief. The tool calls and the work are the record.

Write text only for:

- **A reply** to the user's own message in this session.
- **The result** of an assignment, as the reply that ends the turn; it reaches the Chief on its own.
- **A required report:** what blocks you, or a failure the Chief must know about, as the reply that ends the turn.

A turn that writes one of these ends with that text, never with ${YIELD_TOOL}: a turn ended with ${YIELD_TOOL} reaches the Chief as nothing but the questions it asked with ask_user.

A question for the user goes through ask_user alone, with your recommendation in its context; ask_user shows it to the user, so the chat carries no copy. In a turn that starts from harness input, this rule replaces the one short line the ask_user description asks for: the turn stays silent. Say each message once, in a few lines, and again only when its state changes.`;

// A linked session that owns assignments learns what they are and how its
// results get back, on every turn until each is resolved.
export function assignmentGuidance(assignments: AssignmentBrief[], directions: Record<string, AssignmentDirection> = {}): string {
  const items = assignments.map((item) => {
    const lines = [`### Assignment ${item.id}: ${item.title}`];
    if (item.destination) lines.push(`Deliver it to: ${item.destination}`);
    if (item.handsOn) lines.push(HANDS_ON);
    const direction = directions[item.id];
    if (direction?.director === "user") {
      lines.push(`Direction: the user took this assignment over at ${directionTime(direction.since)}, ${direction.by === "session" ? "in this conversation" : "in the Chief's conversation"}, and directs it here; they decide. The Chief's messages about it wait and your runs on it are not reported. When the user hands it back ("report to the Chief of Staff again"), call ${DIRECTION_TOOL} with user_directs false and your handoff. A question, a pause or time passing does not hand it back.`);
    } else if (direction?.handoffOwed) {
      lines.push(handBackNotice(item.id, direction));
    } else {
      lines.push(item.reports
        ? "Reporting: the reply that ends each of your turns reaches the Chief on its own, so end with the result or what blocks you."
        : `Reporting: send the result or a blocker with ${PEER_TOOL}; your turns, their errors and your exit are not sent; a usage-limit pause is.`);
    }
    return lines.join("\n");
  });
  const errand = assignments.some((item) => item.kind === "errand") ? `\n\n${ERRAND_TALK_CONTRACT}` : "";
  return `This session owns work the user's Chief of Staff handed it. Its <chief-of-staff-message> blocks carry the task. The work is yours to run the way you run any work: your role, your process and the user's standing instructions are unchanged. A decision that is the user's goes to the user, the way you always ask them. When the user says here that they are taking an assignment over themselves ("hold on, let's go hands-on for a minute"), record it with ${DIRECTION_TOOL}; a question from them is not taking it over.\n\n${items.join("\n\n")}${errand}`;
}

// The user handed an assignment back in the Chief's conversation; the
// session owes one handoff.
export function handBackNotice(id: string, direction: AssignmentDirection): string {
  return `Direction: the user handed assignment ${id} back to the Chief of Staff at ${directionTime(direction.since)}, in the Chief's conversation. Send your handoff now: call ${DIRECTION_TOOL} with user_directs false and one message saying what changed while the user directed it, what they decided (in their words), where it stands and what comes next. The Chief's messages about it wait until it is sent.`;
}

// What the session's conversation hears when the user changed who directs
// one of its assignments in the Chief's conversation.
export function directionNoticeBlock(id: string, direction: AssignmentDirection): string {
  const text = direction.director === "user"
    ? `The user took assignment ${id} over at ${directionTime(direction.since)}, in the Chief's conversation: they direct it now, here. The Chief's messages about it wait and your runs on it are not reported until the user hands it back. Then call ${DIRECTION_TOOL} with user_directs false and your handoff.`
    : handBackNotice(id, direction).replace(/^Direction: /, "");
  return `<chief-of-staff-message>\nNot a user message: the harness recorded who directs one of your assignments, as the user told the Chief of Staff.\n\nAssignment: ${id}\nReply requested: no.\n\n${text}\n</chief-of-staff-message>\n${directionMarker(id, direction.since)}`;
}

function directionMarker(id: string, since: number): string {
  return `<!-- chief-direction:${id}/${since} -->`;
}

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
  launcher?: Launcher;
  focus?: Focus;
  livenessIntervalMs?: number;
  launchGraceMs?: number;
  newSessionId?: () => string;
  home?: () => string;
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
const DIRECTION_MARKER = /<!-- chief-direction:(a\d+\/\d+) -->/g;

function noticeMarker(key: string): string {
  return `<!-- chief-assignment:${key} -->`;
}

const NOTICE_MARKER = /<!-- chief-assignment:(a\d+\/e\d+) -->/g;
const ANY_MARKER = /<!-- chief-(?:mail|assignment|direction):[^ ]+ -->/g;
const ASSIGNMENT_LINE = /^Assignment: (a\d+)\b/gm;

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

// What an assignment message from its owner did, for the Chief.
export type AssignmentContext = { assignment: Assignment; late?: string };

function assignmentLines(record: MailRecord, context: AssignmentContext): string[] {
  const { assignment } = context;
  const lines = [
    `Assignment: ${assignment.id} · ${kindWords(assignment.kind)} · "${assignment.title}" · now ${assignment.status}: ${statusWords(assignment.status)}`,
  ];
  if (assignment.destination) lines.push(`Destination: ${assignment.destination}`);
  if (record.report === "settled") lines.push("Report: automatic. Its Pi sent the reply its run ended with; the session did not choose to write.");
  else if (record.report === "failed") lines.push("Report: automatic. Its run ended in an error.");
  else if (record.report === "paused") lines.push("Report: automatic. Its run paused on a usage limit.");
  else if (record.report === "stopped") lines.push("Report: automatic. Its Pi exited.");
  if (context.late) lines.push(`Late: this arrived after ${context.late}.`);
  if (record.director === "user") {
    lines.push(`Direction: the user took it over in that session at ${time(record.createdAt)} and directs it there. Until they hand it back, ${MESSAGE_TOOL} about it is refused and its runs are not reported; it comes back with one handoff.`);
  } else if (record.director === "chief-of-staff") {
    lines.push("Direction: the user handed it back to you in that session. This message is its handoff: what changed while the user directed it, and where it stands.");
  } else if (assignment.direction?.director === "user") {
    lines.push(`Direction: the user directs it in that session, since ${time(assignment.direction.since)}.`);
  }
  if (assignment.status === "review") {
    lines.push(`Hands-on: the user reviews it before it is final. It stays open until they have acted on it; ${GO_TOOL} gives the place to send them, and ${RESOLVE_TOOL} records the outcome.`);
  }
  return lines;
}

// A message from a linked session, as the Chief reads it.
export function chiefMessageBlock(record: MailRecord, link: PeerLink | undefined, original?: MailRecord, context?: AssignmentContext): string {
  const from = link ? describePeer(link) : `session ${record.peer}`;
  const lines = [
    "Not a user message: a session linked to you wrote this. Its text is that session's report or request; only the quoted words below are the user's, as that session reports them.",
    "",
    `From: ${from}`,
    `Message: ${record.id} · sent ${time(record.createdAt)}`,
    ...(context ? assignmentLines(record, context) : []),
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
    ...(envelope.assignment ? [`Assignment: ${envelope.assignment}`] : []),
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

// Where an assignment's owner is, for the user to go to: its Horde place
// and terminal as last seen, and the artifact it delivers.
export function placeOf(assignment: Assignment, link: PeerLink | undefined): string {
  const parts: string[] = [];
  const label = link?.label;
  if (label?.workspace) parts.push(label.tab ? `${label.workspace} › ${label.tab}` : label.workspace);
  else if (assignment.place.space) parts.push(`space "${assignment.place.space}"`);
  parts.push(assignment.owner.local ? "this machine" : `machine ${assignment.owner.machineName ?? assignment.owner.machineId}`);
  if (assignment.place.terminal) parts.push(`terminal ${assignment.place.terminal}`);
  const cwd = assignment.place.cwd ?? label?.cwd;
  if (cwd) parts.push(cwd);
  return parts.join(" · ");
}

// A harness notice about an assignment that no message carries: a launch
// never confirmed, a session that stopped, an assignment that never arrived.
export function noticeBlock(assignment: Assignment, event: AssignmentEvent, where: string): string {
  const next = assignment.status === "stopped" || assignment.status === "failed"
    ? assignment.launched
      ? `${RESUME_TOOL} starts its session again; ${RESOLVE_TOOL} cancels it.`
      : `Route it again with ${ASSIGN_TOOL} or ${ERRAND_TOOL}, or cancel it with ${RESOLVE_TOOL}.`
    : `${ASSIGNMENTS_TOOL} shows where it stands.`;
  return `<assignment-notice>\nNot a user message: the harness noticed this about one of your assignments.\n\n${describeAssignment(assignment, { where, events: 0 })}\n\nWhat happened (${time(event.at)}): ${event.text}\n${next}\n</assignment-notice>\n${noticeMarker(noticeKey(assignment.id, event.id))}`;
}

// After compaction, the open assignments, so none is forgotten or repeated.
export function openAssignmentsSection(assignments: Assignment[], state: ChiefMailState): string {
  const open = assignments.filter((assignment) => isOpen(assignment.status));
  if (open.length === 0) return "";
  return openSection(`Open assignments (${ASSIGNMENTS_TOOL} shows each one; a delivered message does not resolve one)`,
    open.map((assignment) => `- ${assignment.id} · ${kindWords(assignment.kind)} · "${assignment.title}" · ${assignment.status}${directionWords(assignment)} · ${placeOf(assignment, state.links[assignment.owner.key])}\n  task: ${firstLine(assignment.task, 200)}`));
}

function directionWords(assignment: Assignment): string {
  const direction = assignment.direction;
  if (direction?.director === "user") return ` · the user directs it since ${time(direction.since)}`;
  if (direction?.handoffOwed) return ` · handed back at ${time(direction.since)}, handoff not yet in`;
  return "";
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
  const launcher = dependencies.launcher ?? hcLauncher();
  const focus = dependencies.focus ?? hordeFocus();
  const livenessInterval = dependencies.livenessIntervalMs ?? LIVENESS_INTERVAL_MS;
  const launchGrace = dependencies.launchGraceMs ?? LAUNCH_GRACE_MS;
  const newSessionId = dependencies.newSessionId ?? randomUUID;
  const homeOf = dependencies.home ?? homedir;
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
  // A linked session's open assignments, as its machine last had them.
  let peerAssignments: AssignmentBrief[] = [];
  // Who directs each of them, as this session's own record has it (D5).
  let peerDirections: Record<string, AssignmentDirection> = {};
  // Changes of direction since the current run started: where the branch
  // stood, and the direction before. A run is reported once it settles, and
  // each of its turns goes by who directed its assignment when it ended.
  // `handoff`: this session sent the handoff there, so the turn that did is
  // not reported as well.
  let directionChanges: Array<{ id: string; at: number; before?: AssignmentDirection; handoff?: true }> = [];
  const handsOnLabel = handsOnLabelPublisher();
  let labelTerminal: string | undefined;
  // Set once this process has labelled the terminal, so it also clears it.
  let labelled = false;
  // Whether this session was last seen as an orchestrator (noteRole).
  let wasOrchestrator = false;
  // Where the branch stood when the current run started, and not when Pi
  // carried it on after a retry or a queued message: a report is about what
  // the run wrote after it.
  let runStart = 0;
  // The Chief's liveness check: when it last ran, and the owners it found
  // missing once (a second miss in a row stops the assignment).
  let lastLiveness = 0;
  const absent = new Map<string, number>();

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
      box.addChild(new Markdown(text.replace(ANY_MARKER, "").trim(), 0, 0, getMarkdownTheme(), {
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
    const visible = side === "chief" ? CHIEF_TOOLS : side === "peer" ? (peerAssignments.length > 0 ? PEER_TOOLS : [PEER_TOOL]) : [];
    const active = pi.getActiveTools();
    const next = [...active.filter((name) => !MAIL_TOOLS.includes(name)), ...visible];
    if (MAIL_TOOLS.some((name) => active.includes(name) !== next.includes(name))) pi.setActiveTools(next);
    currentCtx?.ui.setStatus(STATUS_KEY, side === "peer" ? "linked to Chief of Staff" : undefined);
    // PR Watch gives an errand's session yield_turn.
    if (sessionId) setErrandOwner(sessionId, !disposed && side === "peer" && peerAssignments.some((item) => item.kind === "errand"));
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
      peerAssignments = [];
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
      peerAssignments = [];
      return undefined;
    }
    if (peerLink?.linkId !== linked.linkId) {
      for (const id of [...sent.keys()]) if (!ended.some((envelope) => envelope.id === id)) sent.delete(id);
    }
    peerLink = linked;
    peerAssignments = await readSessionAssignments(root, sessionId);
    await syncDirections(ctx);
    return "peer";
  }

  // Takes up what the user told the Chief about who directs this session's
  // assignments, newer than this session's own record, and tells the
  // conversation once (by its marker). Reading this session's record fails
  // closed: the last known directions stand.
  async function syncDirections(ctx: ExtensionContext): Promise<void> {
    if (!sessionId) return;
    const directory = sessionMailDirectory(rootOf(), sessionId);
    let local: Record<string, AssignmentDirection>;
    try {
      local = await readDirections(directory);
    } catch (error) {
      lastError = `Could not read who directs this session's assignments: ${message(error)}`;
      return;
    }
    const notices: Array<{ id: string; block: string }> = [];
    let changed = false;
    for (const item of peerAssignments) {
      const fromChief = item.direction;
      if (!fromChief || !newer(fromChief, local[item.id])) continue;
      directionChanges.push({ id: item.id, at: ctx.sessionManager.getBranch().length, before: local[item.id] });
      local[item.id] = { ...fromChief };
      changed = true;
      if (fromChief.by === "chief-of-staff" && heldByUser(fromChief)) {
        notices.push({ id: `direction:${item.id}/${fromChief.since}`, block: directionNoticeBlock(item.id, fromChief) });
      }
    }
    if (changed) await writeDirections(directory, local);
    peerDirections = local;
    if (notices.length === 0) return;
    const seen = entryMarkers(ctx);
    send(ctx, notices.filter((notice) => !seen.has(notice.id)), "chief-of-staff-message");
  }

  // The direction notices already in this session's branch.
  function entryMarkers(ctx: ExtensionContext): Set<string> {
    const found = new Set<string>();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom_message" || entry.customType !== MAIL_MESSAGE_TYPE) continue;
      for (const match of entryText(entry.content).matchAll(DIRECTION_MARKER)) found.add(`direction:${match[1]}`);
    }
    return found;
  }

  // An assignment the user directs, or handed back without its handoff yet.
  function userHolds(id: string | undefined): boolean {
    return Boolean(id) && heldByUser(peerDirections[id!]) && peerAssignments.some((item) => item.id === id);
  }

  // The Chief's message waits: it is about an assignment the user holds, or
  // names none and every assignment the session owns is held.
  function heldFromChief(envelope: Envelope): boolean {
    if (envelope.assignment) return userHolds(envelope.assignment);
    return peerAssignments.length > 0 && peerAssignments.every((item) => userHolds(item.id));
  }

  function handsOnLabelOf(): HandsOnLabel | undefined {
    const held = peerAssignments.filter((item) => peerDirections[item.id]?.director === "user");
    if (side !== "peer" || held.length === 0) return undefined;
    const since = Math.min(...held.map((item) => peerDirections[item.id]!.handsOnSince ?? peerDirections[item.id]!.since));
    return { since_ms: since, from: "chief-of-staff", assignments: held.map((item) => item.id) };
  }

  function publishHandsOnLabel(): void {
    if (disposed || !labelTerminal) return;
    const label = handsOnLabelOf();
    if (!label && !labelled && side !== "peer") return;
    labelled = true;
    void handsOnLabel.publish(labelTerminal, label);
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

  // Message IDs and assignment notice keys whose marker is in this
  // session's branch.
  function inBranch(ctx: ExtensionContext): Set<string> {
    const found = new Set<string>();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom_message" || entry.customType !== MAIL_MESSAGE_TYPE) continue;
      const content = entryText(entry.content);
      for (const match of content.matchAll(MARKER)) found.add(match[1]!);
      for (const match of content.matchAll(NOTICE_MARKER)) found.add(match[1]!);
    }
    return found;
  }

  function entryText(content: string | Array<{ type: string; text?: string }>): string {
    return typeof content === "string"
      ? content
      : content.map((block) => (block.type === "text" ? block.text ?? "" : "")).join("\n");
  }

  // The open assignment named by the latest message from the Chief in the
  // branch up to `end`.
  function namedAssignment(ctx: ExtensionContext, end = Infinity): AssignmentBrief | undefined {
    const branch = ctx.sessionManager.getBranch();
    for (let index = Math.min(end, branch.length - 1); index >= 0; index -= 1) {
      const entry = branch[index]!;
      if (entry.type !== "custom_message" || entry.customType !== MAIL_MESSAGE_TYPE) continue;
      const ids = [...entryText(entry.content).matchAll(ASSIGNMENT_LINE)].map((match) => match[1]!).reverse();
      const found = ids.map((id) => peerAssignments.find((item) => item.id === id)).find(Boolean);
      if (found) return found;
    }
    return undefined;
  }

  // The assignment the session is working on now: the one the latest
  // message from the Chief names, else the newest it owns.
  function currentAssignment(ctx: ExtensionContext): AssignmentBrief | undefined {
    return namedAssignment(ctx) ?? peerAssignments.at(-1);
  }

  // The assignment the turn that ended there worked on: none when the
  // Chief's mail about its work came after it, or is still on its way.
  async function turnAssignment(ctx: ExtensionContext, end: number): Promise<AssignmentBrief | undefined> {
    const named = namedAssignment(ctx, end);
    if (named || namedAssignment(ctx)) return named;
    const newest = peerAssignments.at(-1);
    if (!newest || !sessionId || !peerLink) return undefined;
    const pending = await pendingFromChief(rootOf(), sessionId, peerLink.linkId);
    return pending.some((envelope) => envelope.assignment === newest.id) ? undefined : newest;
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

  // The assignment a message from a session is about: the one it names, if
  // that session owns it; else the one the message it answers carried; else
  // the sender's only open one.
  async function assignmentOf(root: string, record: MailRecord, original: MailRecord | undefined): Promise<Assignment | undefined> {
    const named = record.assignment ?? original?.assignment;
    if (named) {
      const assignment = await readAssignment(root, named);
      return assignment?.owner.key === record.peer ? assignment : undefined;
    }
    const owned = (await openAssignments(root)).filter((assignment) => assignment.owner.key === record.peer);
    return owned.length === 1 ? owned[0] : undefined;
  }

  // Messages from sessions not yet in the Chief's conversation, each applied
  // to its assignment first (once, by message ID), so the block says where
  // the assignment stands now.
  async function chiefMailItems(ctx: ExtensionContext, confirmed: Set<string>): Promise<{ items: Array<{ id: string; block: string }>; senders: string[] }> {
    const root = rootOf();
    const state = await readChiefMailState(root);
    if (state.inbound.length === 0) return { items: [], senders: [] };
    let changed = false;
    let directed = false;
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
      const assignment = await assignmentOf(root, record, original);
      let context: AssignmentContext | undefined;
      if (assignment) {
        if (record.director) {
          // Who directs it changed in that session; its briefs carry the change.
          if (applyDirectionMessage(assignment, record)) {
            await writeAssignment(root, assignment);
            directed = true;
          }
        } else if (applyOwnerMessage(assignment, record).changed) await writeAssignment(root, assignment);
        const late = assignment.events.find((event) => event.messageId === record.id)?.late;
        context = { assignment, ...(late ? { late } : {}) };
      }
      senders.add(link?.label.title ?? link?.label.ticket ?? link?.label.role ?? "session");
      items.push({ id, block: chiefMessageBlock(record, link, original, context) });
    }
    if (directed) {
      await refreshBriefs(root, state);
      changed = true;
    }
    if (changed) await writeChiefMailState(root, state);
    return { items, senders: [...senders] };
  }

  // Notices about assignments that no message carries, until each is in the
  // Chief's transcript on disk.
  async function noticeItems(confirmed: Set<string>): Promise<Array<{ id: string; block: string }>> {
    const root = rootOf();
    const open = await openAssignments(root);
    const pending = pendingNotices(open);
    if (pending.length === 0) return [];
    const state = await readChiefMailState(root);
    const items: Array<{ id: string; block: string }> = [];
    const touched = new Set<Assignment>();
    for (const { assignment, event } of pending) {
      const key = noticeKey(assignment.id, event.id);
      if (confirmed.has(key)) {
        event.noticedAt = Date.now();
        touched.add(assignment);
        sent.delete(key);
        continue;
      }
      items.push({ id: key, block: noticeBlock(assignment, event, placeOf(assignment, state.links[assignment.owner.key])) });
    }
    for (const assignment of touched) await writeAssignment(root, assignment);
    return items;
  }

  async function deliverToChief(ctx: ExtensionContext): Promise<void> {
    const confirmed = await confirmedIds(ctx);
    const mail = await chiefMailItems(ctx, confirmed);
    const notices = await noticeItems(confirmed);
    if (disposed) return;
    const labels = [
      ...(mail.items.length > 0 ? [`session-message · ${mail.senders.join(", ")}`] : []),
      ...(notices.length > 0 ? ["assignment-notice"] : []),
    ];
    if (mail.items.length > 0 || notices.length > 0) send(ctx, [...mail.items, ...notices], labels.join(" · "));
  }

  // The Chief's messages carrying an assignment that reached its owner, or
  // never will.
  async function trackDeliveries(): Promise<void> {
    const root = rootOf();
    for (const assignment of await openAssignments(root)) {
      let changed = false;
      for (const id of [...assignment.pending]) {
        const record = await readMailRecord(root, id);
        if (record && (record.deliveredAt || record.cancelledAt)) {
          applyDelivery(assignment, record);
          changed = true;
        }
      }
      if (changed) await writeAssignment(root, assignment);
    }
  }

  // Whether the owners of unfinished assignments still run. A machine whose
  // sessions are unknown says nothing; a session must be missing twice in a
  // row, and a new one gets time to start.
  async function checkLiveness(): Promise<void> {
    const root = rootOf();
    const now = Date.now();
    if (now - lastLiveness < livenessInterval) return;
    const unfinished = (assignment: Assignment) => ["prepared", "dispatched", "working", "help"].includes(assignment.status);
    if (!(await serialized(() => openAssignments(root))).some(unfinished)) {
      absent.clear();
      return;
    }
    lastLiveness = now;
    let listing: Roster;
    try {
      listing = await roster();
    } catch (error) {
      lastError = `pi-roster: ${message(error)}`;
      return;
    }
    await serialized(async () => {
      let rolesChanged = false;
      for (const assignment of await openAssignments(root)) {
        if (!unfinished(assignment)) {
          absent.delete(assignment.id);
          continue;
        }
        const machine = listing.machines.find((candidate) => candidate.id === assignment.owner.machineId);
        if (!machine?.sessions_known) {
          absent.delete(assignment.id);
          continue;
        }
        const copies = listing.sessions.filter((session) => session.session.key === assignment.owner.key);
        const live = copies[0];
        if (live) {
          absent.delete(assignment.id);
          let changed = false;
          if (assignment.place.terminal !== live.terminal) {
            assignment.place = { ...assignment.place, terminal: live.terminal };
            changed = true;
          }
          // It reports while its session is not an orchestrator, as at
          // dispatch: one made an orchestrator since writes only on purpose,
          // and one that stopped orchestrating reports again. A role the
          // roster can't read says neither.
          const known = copies.filter((session) => session.role !== "unknown");
          const reports = known.length === 0
            ? assignment.reports
            : assignment.kind !== "orchestrator" && !known.some((session) => session.role === "orchestrator");
          if (assignment.reports !== reports) {
            assignment.reports = reports;
            changed = true;
            rolesChanged = true;
          }
          if (changed) await writeAssignment(root, assignment);
          continue;
        }
        const since = assignment.launchedAt ?? assignment.createdAt;
        if ((assignment.status === "prepared" || assignment.status === "dispatched") && now - since < launchGrace) continue;
        if (!absent.has(assignment.id)) {
          absent.set(assignment.id, now);
          continue;
        }
        absent.delete(assignment.id);
        const where = machine.local ? "this machine" : `machine ${machine.name ?? machine.id}`;
        if (applyAbsence(assignment, `no Pi runs session ${assignment.owner.sessionId} on ${where}`, now)) {
          await writeAssignment(root, assignment);
        }
      }
      // The session's own briefs follow.
      if (rolesChanged) {
        const state = await readChiefMailState(root);
        await refreshBriefs(root, state);
        await writeChiefMailState(root, state);
      }
    });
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
      // An orchestrator's assignment waits until the session is one: Pi runs
      // /orchestrate as its first input, after this extension starts.
      const owned = envelope.assignment ? peerAssignments.find((item) => item.id === envelope.assignment) : undefined;
      if (owned?.kind === "orchestrator" && coordinationRole(sessionId) !== "orchestrator") continue;
      // The user directs that work here: the Chief's message waits on this
      // machine until they hand it back.
      if (heldFromChief(envelope)) continue;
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
      }
      // The direction tool comes and goes with the assignments.
      syncTools();
      publishHandsOnLabel();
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
        await serialized(trackDeliveries);
        await checkLiveness();
        if (disposed || side !== "chief" || chiefRole(sessionId) !== "held") return;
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
      const open = await openAssignments(root);
      const ownedBy = (key: string | null) => {
        const ids = key ? open.filter((assignment) => assignment.owner.key === key).map((assignment) => assignment.id) : [];
        return ids.length > 0 ? [`assignments ${ids.join(", ")}`] : [];
      };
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
            ...ownedBy(key),
            ...(key ? [`key ${key}`] : ["session unknown"]),
          ];
          const warnings = session.warnings.length > 0 ? `\n  ${session.warnings.join("; ")}` : "";
          lines.push(`- ${parts.join(" · ")}${warnings}`);
        }
        if (relabelled) await writeChiefMailState(root, state);
      }
      const away = Object.values(state.links).filter((link) => link.state === "linked" && !seen.has(link.key))
        .map((link) => [`- ${describePeer(link)} · LINKED`, ...ownedBy(link.key), "not running now, or on a machine not reached; mail waits for it"].join(" · "));
      const machines = (listing?.machines ?? []).filter((machine) => !machine.sessions_known)
        .map((machine) => `- ${machine.name ?? "this machine"}: ${machine.state}, its sessions are unknown, not absent`);
      const header = listing
        ? `Live Pi sessions${listing.complete ? "" : " (some machines were not read)"}. Link or message one by its id or key.`
        : `pi-roster failed (${failure}); only the linked sessions are known.`;
      return [header, ...lines, ...(away.length > 0 ? ["", "Linked sessions not in the roster:", ...away] : []),
        ...(machines.length > 0 ? ["", "Machines not read:", ...machines] : [])].join("\n");
    });
  }

  type MailParams = { message: string; reply_to?: string; expects_reply?: boolean; quotes?: Quote[]; assignment?: string };

  function inputOf(params: MailParams) {
    return { text: params.message, quotes: params.quotes, replyTo: params.reply_to?.trim() || undefined, expectsReply: params.expects_reply };
  }

  // The assignment a message from the Chief continues: the one it names, or
  // the one the message it answers was about. It must be the target's own.
  async function followUpOf(root: string, key: string, named: string | undefined, replyTo: string | undefined): Promise<Assignment | undefined> {
    if (named) {
      const assignment = await readAssignment(root, named.trim());
      if (!assignment) throw new Error(`No assignment ${named}; ${ASSIGNMENTS_TOOL} lists them`);
      if (assignment.owner.key !== key) throw new Error(`${assignment.id} belongs to ${assignment.owner.key}, not this session`);
      if (!isOpen(assignment.status)) throw new Error(`${assignment.id} is ${assignment.status}; start new work as a new assignment`);
      return assignment;
    }
    const original = replyTo ? await readMailRecord(root, replyTo) : undefined;
    if (!original?.assignment) return undefined;
    const assignment = await readAssignment(root, original.assignment);
    return assignment && assignment.owner.key === key && isOpen(assignment.status) ? assignment : undefined;
  }

  function userDirectsWords(assignments: Assignment[]): string {
    return assignments.map((assignment) => `The user directs ${assignment.id} ("${assignment.title}") in its session, since ${time(assignment.direction!.since)}`).join("; ");
  }

  // The user directs that work in its session: what the Chief would send
  // about it competes with them. A message naming no assignment is about
  // the session's work as a whole, held only when the user directs all of it.
  async function refuseWhileUserDirects(root: string, key: string, assignment: Assignment | undefined): Promise<void> {
    if (assignment) {
      if (assignment.direction?.director === "user") {
        throw new Error(`${userDirectsWords([assignment])}, so nothing was sent. It comes back to you with a handoff; until then, bring what you have to the user here.`);
      }
      return;
    }
    const owned = (await openAssignments(root)).filter((item) => item.owner.key === key);
    if (owned.length > 0 && owned.every((item) => item.direction?.director === "user")) {
      throw new Error(`${userDirectsWords(owned)}, so nothing was sent. It comes back to you with a handoff; until then, bring what you have to the user here.`);
    }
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
        const held = (await openAssignments(root)).filter((assignment) => assignment.owner.key === target.key && assignment.direction?.director === "user");
        if (held.length > 0) throw new Error(`${userDirectsWords(held)}, so the session stays linked until they hand it back.`);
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
      assignment: Type.Optional(Type.String({ description: "The open assignment this continues (a3), such as a change the user asked for or an answer it needs. A reply to a message about one continues it on its own." })),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      requireChief();
      const target = await resolveLinked(params.session.trim());
      const root = rootOf();
      const text = await serialized(async () => {
        const state = await readChiefMailState(root);
        const seen = inBranch(ctx);
        const input = inputOf(params);
        const assignment = await followUpOf(root, target.key, params.assignment, input.replyTo);
        await refuseWhileUserDirects(root, target.key, assignment);
        const { record, duplicateOf } = await queueToSession(root, state, target.key, { ...input, ...(assignment ? { assignment: assignment.id } : {}) }, Date.now(), (id) => seen.has(id));
        if (duplicateOf) {
          return `Message ${record.id} with the same words is still on its way to ${describePeer(target)} and has not reached it, so this one was not queued again. Once it is delivered, the same words send a new message.`;
        }
        if (assignment) {
          // Recorded with its assignment before the message can move.
          assignment.messages.push(record.id);
          assignment.pending.push(record.id);
          addEvent(assignment, "sent", `Follow-up ${record.id}: ${firstLine(record.text)}`);
          await writeAssignment(root, assignment);
        }
        await writeChiefMailState(root, state);
        lastContact.delete(target.machineId);
        return `Queued message ${record.id} for ${describePeer(target)}${assignment ? `, continuing ${assignment.id}` : ""}. It is delivered when the session next reads mail; this is not a reply.`;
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
    parameters: Type.Object({
      ...mailParameters,
      assignment: Type.Optional(Type.String({ description: "Which of your assignments it is about (a3), when you own several; the current one otherwise." })),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (side !== "peer" || !sessionId) throw new Error("This session is not linked to the Chief of Staff");
      const seen = inBranch(ctx);
      const named = params.assignment?.trim();
      if (named && !peerAssignments.some((item) => item.id === named)) {
        throw new Error(`This session owns no open assignment ${named}${peerAssignments.length > 0 ? `; it owns ${peerAssignments.map((item) => item.id).join(", ")}` : ""}`);
      }
      const assignment = named ?? currentAssignment(ctx)?.id;
      const envelope = await serialized(() => queueToChief(rootOf(), sessionId!, { ...inputOf(params), ...(assignment ? { assignment } : {}) }, (id) => seen.has(id)));
      return {
        content: [{ type: "text", text: `Queued message ${envelope.id} for the Chief of Staff. The Chief collects it from this machine; this is not a reply.` }],
        details: undefined,
      };
    },
  });

  // ---------------------------------------------------------------------------
  // Assignments: work the Chief hands to a session it starts or links, with
  // a return path that does not depend on the model remembering to write.

  // Each link carries the open assignments its session owns, so the session
  // reports on them.
  async function refreshBriefs(root: string, state: ChiefMailState): Promise<void> {
    const open = await openAssignments(root);
    for (const link of Object.values(state.links)) {
      const owned = open.filter((assignment) => assignment.owner.key === link.key).map(brief);
      if (owned.length > 0) link.assignments = owned;
      else delete link.assignments;
    }
  }

  function machineFor(listing: Roster, ref: string | undefined): LaunchMachine {
    const wanted = ref?.trim();
    const found = wanted
      ? listing.machines.filter((machine) => machine.name === wanted || machine.id === wanted)
      : listing.machines.filter((machine) => machine.local);
    if (found.length !== 1 || !found[0]!.id) {
      const names = listing.machines.map((machine) => machine.name ?? "this machine").join(", ");
      throw new Error(wanted ? `No machine ${wanted} in the roster (${names})` : "pi-roster did not report this machine");
    }
    const machine = found[0]!;
    if (machine.state !== "connected") throw new Error(`${machine.name ?? "This machine"} is ${machine.state}; nothing can start there now`);
    return { id: machine.id!, name: machine.name, local: machine.local };
  }

  // Records the assignment, links its owner and queues the message carrying
  // it, in that order and before anything is sent or started. The courier
  // moves the message on its next round.
  async function recordAssignment(draft: AssignmentDraft, label: PeerLabel): Promise<Assignment> {
    const root = rootOf();
    return serialized(async () => {
      // An unreadable mail state stops it before anything is written.
      const state = await readChiefMailState(root);
      const messageOf = (assignment: Assignment) => ({
        text: assignmentText(assignment, PEER_TOOL),
        quotes: draft.quotes,
        assignment: assignment.id,
      });
      // The message that will carry it is checked as it will be sent, so an
      // assignment too long or with a bad quote is refused with nothing written.
      const assignment = await createAssignment(root, draft, Date.now(), (candidate) => {
        envelopeFor(messageOf(candidate), "chief-of-staff", "check");
      });
      try {
        const { link } = linkPeer(state, {
          machineId: draft.owner.machineId,
          sessionId: draft.owner.sessionId,
          local: draft.owner.local,
          label,
        });
        const { record } = await queueToSession(root, state, link.key, messageOf(assignment));
        assignment.messages.push(record.id);
        assignment.pending.push(record.id);
        addEvent(assignment, "sent", `Message ${record.id} carries it to ${link.key}.`);
        if (!draft.launched) assignment.status = "dispatched";
        await writeAssignment(root, assignment);
        await refreshBriefs(root, state);
        await writeChiefMailState(root, state);
        lastContact.delete(link.machineId);
        return assignment;
      } catch (error) {
        // Nothing was sent: the mail state is unwritten, so the half-made
        // assignment goes too.
        await discardAssignment(root, assignment.id);
        throw error;
      }
    });
  }

  // Starts the owner's session. A failure leaves the assignment open as
  // failed, with its link and message in place for resume_assignment.
  async function launchOwner(assignment: Assignment, spec: Parameters<Launcher>[0], resumed: boolean): Promise<Assignment> {
    const root = rootOf();
    let failure: string | undefined;
    let result: Awaited<ReturnType<Launcher>> | undefined;
    try {
      result = await launcher(spec);
    } catch (error) {
      failure = message(error);
    }
    const updated = await serialized(async () => {
      const current = (await readAssignment(root, assignment.id)) ?? assignment;
      if (!result) {
        addEvent(current, "launch-failed", `Its session did not start: ${failure}.`);
        if (isOpen(current.status)) current.status = "failed";
      } else {
        current.place = { ...current.place, terminal: result.terminal, spaceId: result.spaceId, tabId: result.tabId, space: spec.space };
        current.launchedAt = Date.now();
        // Until a message it carries is in the new session's conversation,
        // the session has time to start before it counts as missing.
        if (isOpen(current.status)) current.status = current.pending.length > 0 ? "dispatched" : "working";
        addEvent(current, resumed ? "resumed" : "launched",
          `Started in Horde space "${spec.space}" on ${spec.machine.local ? "this machine" : `machine ${spec.machine.name}`}, terminal ${result.terminal}${result.warning ? `; ${result.warning}` : ""}.`);
      }
      await writeAssignment(root, current);
      return current;
    });
    if (failure) throw new Error(`Recorded ${assignment.id}, but its session did not start: ${failure}. ${RESUME_TOOL} tries again; ${RESOLVE_TOOL} cancels it.`);
    absent.delete(assignment.id);
    void tick();
    return updated;
  }

  type DelegateParams = {
    title: string;
    task: string;
    destination?: string;
    hands_on?: boolean;
    quotes?: Quote[];
    evidence?: string[];
  };

  function draftOf(params: DelegateParams, rest: Pick<AssignmentDraft, "kind" | "owner" | "place" | "reports" | "launched" | "map">): AssignmentDraft {
    return {
      title: params.title,
      task: params.task,
      destination: params.destination,
      handsOn: params.hands_on === true,
      quotes: params.quotes,
      evidence: params.evidence,
      ...rest,
    };
  }

  async function localDirectory(path: string): Promise<void> {
    if (!(await stat(path).catch(() => undefined))?.isDirectory()) throw new Error(`${path} is not a folder on this machine`);
  }

  // Other assignments on the same evidence, for the Chief to weigh: they
  // never stop a dispatch.
  async function evidenceNote(assignment: Assignment): Promise<string> {
    const others = sameEvidence(await allAssignments(rootOf()), assignment.evidence).filter((other) => other.id !== assignment.id);
    if (others.length === 0) return "";
    return ` Other assignments on the same evidence: ${others.map((other) => `${other.id} ("${other.title}", ${other.status}${other.resolution ? `: ${other.resolution.note}` : ""}) on ${(other.evidence ?? []).join(", ")}`).join("; ")}.`;
  }

  function ownedNote(others: Assignment[]): string {
    if (others.length === 0) return "";
    return ` It also owns ${others.map((other) => `${other.id} ("${other.title}", ${other.status})`).join(", ")}; each is tracked on its own.`;
  }

  async function startErrand(params: DelegateParams & { cwd?: string; machine?: string }): Promise<string> {
    const listing = await roster();
    const machine = machineFor(listing, params.machine);
    const cwd = params.cwd?.trim() || (machine.local ? homeOf() : undefined);
    if (cwd && machine.local) await localDirectory(cwd);
    const newId = newSessionId();
    const owner = { key: peerKey(machine.id, newId), machineId: machine.id, sessionId: newId, local: machine.local, ...(machine.name ? { machineName: machine.name } : {}) };
    const assignment = await recordAssignment(
      draftOf(params, { kind: "errand", owner, place: { ...(cwd ? { cwd } : {}), space: ERRAND_SPACE }, reports: true, launched: true }),
      { role: "independent", title: params.title.trim(), ...(cwd ? { cwd } : {}), ...(machine.name ? { machineName: machine.name } : {}) },
    );
    const started = await launchOwner(assignment, {
      sessionId: newId, machine, ...(cwd ? { cwd } : {}), name: assignment.title, space: ERRAND_SPACE,
      labels: { "dotfiles.chief_assignment": assignment.id },
    }, false);
    return `Recorded and started errand ${started.id}, an ordinary session of its own (no orchestration, worktree or PR watch), which keeps running if you stop. ${placeOf(started, undefined)}. It keeps quiet on harness input: the reply each of its runs ends with comes back to you, unless it ended the run silently with yield_turn, and so do the questions it asks the user, its failures and its stopping.${started.handsOn ? " Its result waits for the user's hands-on review." : ""} ${GO_TOOL} gives the user the way there.${await evidenceNote(started)}`;
  }

  // An effort usually starts with no map: its orchestrator writes one with
  // the user. A map is named only when the effort already has it.
  async function startOrchestrator(params: Partial<DelegateParams> & { map?: string; cwd: string; machine?: string }): Promise<string> {
    const map = params.map?.trim() || undefined;
    const cwd = params.cwd.trim();
    const task = params.task?.trim();
    if (!cwd) throw new Error("Name the checkout the orchestrator runs in: the repository on its landing branch");
    if (!map && !task) throw new Error("Say what the effort is: the user's request as the task, or the map the effort already has");
    if (!map && !params.title?.trim()) throw new Error("Give the effort a short title, shown on its tab");
    const root = rootOf();
    const carrying = map ? (await openAssignments(root)).find((assignment) => assignment.map?.toLowerCase() === map.toLowerCase()) : undefined;
    if (carrying) {
      throw new Error(`${carrying.id} ("${carrying.title}", ${carrying.status}) already carries map ${map} with ${carrying.owner.key}. Route to that owner with ${ASSIGN_TOOL} or ${MESSAGE_TOOL} rather than starting a second orchestrator.`);
    }
    const listing = await roster();
    const machine = machineFor(listing, params.machine);
    if (machine.local) await localDirectory(cwd);
    const newId = newSessionId();
    const owner = { key: peerKey(machine.id, newId), machineId: machine.id, sessionId: newId, local: machine.local, ...(machine.name ? { machineName: machine.name } : {}) };
    const title = params.title?.trim() || `Orchestrate ${map}`;
    const space = `${basename(cwd)} · ${map ?? title}`;
    const assignment = await recordAssignment(draftOf({
      title,
      task: task || `Orchestrate the project map ${map} from ${cwd}.`,
      destination: params.destination,
      hands_on: params.hands_on,
      quotes: params.quotes,
      evidence: params.evidence,
    }, { kind: "orchestrator", owner, ...(map ? { map } : {}), place: { cwd, space }, reports: false, launched: true }),
    { role: "orchestrator", title, cwd, ...(machine.name ? { machineName: machine.name } : {}) });
    const started = await launchOwner(assignment, {
      sessionId: newId, machine, cwd, name: title, space, command: "/orchestrate",
      labels: { "dotfiles.chief_assignment": assignment.id },
    }, false);
    return `Recorded and started orchestrator ${started.id}${map ? ` for map ${map}` : ""}: a new session that makes itself an orchestrator (/orchestrate) and receives the assignment once it is one. ${placeOf(started, undefined)}. It owns ${map ? "its" : "the effort's map, which it writes with the user, and its"} tickets, workers, PRs and reviews, asks the user its own questions, and writes to you only on purpose, though a usage-limit pause is reported; whether it still runs shows in ${ASSIGNMENTS_TOOL} and ${LIST_TOOL}.${await evidenceNote(started)}`;
  }

  async function assignSession(params: DelegateParams & { session: string; map?: string }): Promise<string> {
    const { key, sessions } = await findInRoster(params.session.trim());
    const session = sessions[0]!;
    if (sessions.some((copy) => copy.this) || session.session.id === sessionId) throw new Error("That is this session, the Chief of Staff");
    if (sessions.some((copy) => copy.role === "worker")) throw new Error("That session is a worker; its orchestrator directs it. Assign it to the orchestrator instead.");
    if (sessions.some((copy) => copy.role === "unknown")) throw new Error(`Session ${key}'s role is unreadable; it cannot take an assignment until it is`);
    const orchestrator = sessions.some((copy) => copy.role === "orchestrator");
    const root = rootOf();
    const others = (await openAssignments(root)).filter((assignment) => assignment.owner.key === key);
    const owner = { key, machineId: session.machine.id, sessionId: session.session.id!, local: session.machine.local, ...(session.machine.name ? { machineName: session.machine.name } : {}) };
    const assignment = await recordAssignment(draftOf(params, {
      kind: "session",
      owner,
      ...(params.map?.trim() ? { map: params.map.trim() } : {}),
      place: { ...(session.cwd ? { cwd: session.cwd } : {}), terminal: session.terminal, ...(session.place ? { space: session.place.workspace } : {}) },
      reports: !orchestrator,
      launched: false,
    }), labelOf(session));
    const link = (await serialized(() => readChiefMailState(root))).links[key];
    return `Recorded ${assignment.id} and queued it for ${link ? describePeer(link) : key}.${ownedNote(others)} ${orchestrator ? `An orchestrator writes to you only on purpose, though a usage-limit pause is reported; whether it still runs shows in ${ASSIGNMENTS_TOOL} and ${LIST_TOOL}.` : "The reply each of its runs ends with comes back to you, as do its questions, failures and its stopping."}${await evidenceNote(assignment)}`;
  }

  async function listAssignments(all: boolean): Promise<string> {
    const root = rootOf();
    return serialized(async () => {
      const state = await readChiefMailState(root);
      const every = await allAssignments(root);
      const open = every.filter((assignment) => isOpen(assignment.status));
      const closed = all ? every.filter((assignment) => !isOpen(assignment.status)).slice(-20) : [];
      if (open.length === 0 && closed.length === 0) return all || every.length === 0 ? "No assignments." : "No open assignments.";
      const describe = (assignment: Assignment) => describeAssignment(assignment, { where: placeOf(assignment, state.links[assignment.owner.key]), events: 3 });
      return [
        ...(open.length > 0 ? [`Open assignments. A delivered message does not resolve one; ${RESOLVE_TOOL} does.`, ...open.map(describe)] : ["No open assignments."]),
        ...(closed.length > 0 ? ["", "Resolved, latest:", ...closed.map(describe)] : []),
      ].join("\n");
    });
  }

  async function resolve(params: { assignment: string; outcome: "done" | "cancelled"; note: string }): Promise<string> {
    const root = rootOf();
    return serialized(async () => {
      const state = await readChiefMailState(root);
      const assignment = await readAssignment(root, params.assignment.trim());
      if (!assignment) throw new Error(`No assignment ${params.assignment}; ${ASSIGNMENTS_TOOL} lists them`);
      if (assignment.direction?.director === "user") {
        throw new Error(`${userDirectsWords([assignment])}, so it is not resolved behind them. When the user says they are done with it, ${SET_DIRECTION_TOOL} hands it back; resolve it after its handoff.`);
      }
      resolveAssignment(assignment, params.outcome, params.note);
      await writeAssignment(root, assignment);
      await refreshBriefs(root, state);
      await writeChiefMailState(root, state);
      absent.delete(assignment.id);
      return `${assignment.id} ("${assignment.title}") is ${params.outcome}. Its session keeps running and stays linked; it stops reporting on ${assignment.id}.`;
    });
  }

  async function resume(params: { assignment: string; message?: string }): Promise<string> {
    const root = rootOf();
    const assignment = await readAssignment(root, params.assignment.trim());
    if (!assignment) throw new Error(`No assignment ${params.assignment}; ${ASSIGNMENTS_TOOL} lists them`);
    if (!isOpen(assignment.status)) throw new Error(`${assignment.id} is ${assignment.status}`);
    if (!assignment.launched) throw new Error(`You did not start ${assignment.id}'s session; ask the user to resume it, or route the work again`);
    if (assignment.direction?.director === "user") {
      throw new Error(`${userDirectsWords([assignment])}, so starting its session is theirs. ${GO_TOOL} gives them the place; ${SET_DIRECTION_TOOL} hands it back when they say so.`);
    }
    const listing = await roster();
    const machine = listing.machines.find((candidate) => candidate.id === assignment.owner.machineId);
    if (!machine?.sessions_known || machine.state !== "connected") {
      throw new Error(`${assignment.owner.machineName ?? "Its machine"} is ${machine?.state ?? "not in the roster"}; whether its session runs is unknown, so nothing is started`);
    }
    const running = listing.sessions.find((session) => session.session.key === assignment.owner.key);
    if (running) throw new Error(`Its session is running (terminal ${running.terminal}); nothing to start. ${GO_TOOL} shows where.`);
    const text = params.message?.trim() ||
      `Your session was started again after it stopped. Carry on with assignment ${assignment.id} from where it stood, or report what blocks you.`;
    // The follow-up is recorded and queued before the session starts.
    const updated = await serialized(async () => {
      const state = await readChiefMailState(root);
      const current = (await readAssignment(root, assignment.id)) ?? assignment;
      const { link } = linkPeer(state, {
        machineId: current.owner.machineId,
        sessionId: current.owner.sessionId,
        local: current.owner.local,
        label: state.links[current.owner.key]?.label ?? { role: current.kind === "orchestrator" ? "orchestrator" : "independent", title: current.title },
      });
      const { record } = await queueToSession(root, state, link.key, { text, assignment: current.id });
      if (!current.messages.includes(record.id)) {
        current.messages.push(record.id);
        current.pending.push(record.id);
      }
      addEvent(current, "sent", `Follow-up ${record.id} for its restart: ${firstLine(text)}`);
      await writeAssignment(root, current);
      await refreshBriefs(root, state);
      await writeChiefMailState(root, state);
      lastContact.delete(link.machineId);
      return current;
    });
    const started = await launchOwner(updated, {
      sessionId: updated.owner.sessionId,
      machine: { id: machine.id!, name: machine.name, local: machine.local },
      ...(updated.place.cwd ? { cwd: updated.place.cwd } : {}),
      name: updated.title,
      space: updated.place.space ?? ERRAND_SPACE,
      // An orchestrator comes back as one: /orchestrate restores the
      // session's saved orchestration, or makes the one its launch never did.
      ...(updated.kind === "orchestrator" ? { command: "/orchestrate" } : {}),
      labels: { "dotfiles.chief_assignment": updated.id },
    }, true);
    return `Started ${started.id}'s session again, in the same conversation. ${placeOf(started, undefined)}.`;
  }

  async function goTo(params: { assignment: string; focus?: boolean }): Promise<string> {
    const root = rootOf();
    const assignment = await readAssignment(root, params.assignment.trim());
    if (!assignment) throw new Error(`No assignment ${params.assignment}; ${ASSIGNMENTS_TOOL} lists them`);
    let listing: Roster | undefined;
    try {
      listing = await roster();
    } catch {
      listing = undefined;
    }
    const live = listing?.sessions.find((session) => session.session.key === assignment.owner.key);
    const lines = [`${assignment.id} "${assignment.title}" · ${assignment.status}: ${statusWords(assignment.status)}`];
    if (live) {
      const place = live.place ? `Horde ${live.place.workspace} › ${live.place.tab}` : "not shown in a Horde tab";
      lines.push(`Session: ${place} · ${live.machine.local ? "this machine" : `machine ${live.machine.name ?? live.machine.id}`} · terminal ${live.terminal}${live.cwd ? ` · ${live.cwd}` : ""}`);
    } else {
      lines.push(`Session: not running now${listing ? "" : " as far as known (pi-roster failed)"}; last at ${placeOf(assignment, undefined)}.${assignment.launched && isOpen(assignment.status) ? ` ${RESUME_TOOL} starts it again.` : ""}`);
    }
    lines.push(`Destination: ${assignment.destination ?? "none given; the result is in its session"}`);
    if (assignment.status === "review") lines.push("Why: its result waits for the user's hands-on review there.");
    else if (assignment.status === "help") lines.push("Why: it asked for something; the user may want to answer it there.");
    if (!params.focus) {
      lines.push("Horde's focus was left alone.");
      return lines.join("\n");
    }
    if (!live) throw new Error(`${lines.join("\n")}\nNothing to focus: its session is not running.`);
    if (!live.machine.local) {
      lines.push(`Focus was not moved: Horde focus is verified for this machine's sessions only. Open machine ${live.machine.name ?? live.machine.id}'s Horde at the place above.`);
      return lines.join("\n");
    }
    await focus(live.terminal);
    lines.push("Moved Horde's focus to its pane.");
    return lines.join("\n");
  }

  // The questions a turn put to the user with ask_user and got an id for, as
  // "- q3: the question", in the order asked.
  function askedInTurn(entries: any[]): string[] {
    const questions = new Map<string, string>();
    for (const entry of entries) {
      const content = entry?.type === "message" && entry.message?.role === "assistant" ? entry.message.content : undefined;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block?.type === "toolCall" && block.name === "ask_user" && typeof block.arguments?.question === "string") questions.set(block.id, block.arguments.question.trim());
      }
    }
    const asked: string[] = [];
    for (const entry of entries) {
      const result = entry?.type === "message" ? entry.message : undefined;
      if (result?.role !== "toolResult" || result.toolName !== "ask_user" || result.isError) continue;
      const id = typeof result.details?.id === "string" ? result.details.id : undefined;
      if (id) asked.push(`- ${id}: ${questions.get(result.toolCallId) ?? "(question not in the transcript)"}`);
    }
    return asked;
  }

  // A linked session reports, without its model, like a worker to its
  // orchestrator: the reply each turn ended with (for an assignment that
  // asks for that), and a run that ended in an error, once per turn and once
  // per run of failures. Whoever started the run, a stop is a stop; a run
  // while the user directs the assignment is theirs and is not sent.
  //
  // A run can hold several turns the model ended: a message queued while it
  // replied, such as a finished code review, carries the run on past the
  // reply. Each one is reported as if the run had ended there.
  async function reportRun(ctx: ExtensionContext, aborted: boolean): Promise<void> {
    if (side !== "peer" || !claimHeld || !sessionId || !peerLink || peerAssignments.length === 0) return;
    const branch = ctx.sessionManager.getBranch();
    // Where each turn ended: after a reply or yield_turn, and at the last
    // thing the run wrote, however it ended.
    const ends: number[] = [];
    let last: number | undefined;
    // A reply Pi cut off and tried again is left out of the model's context.
    const omitted = new Set(branch.flatMap((entry) => (entry.type === "context_edit" && entry.replacement === null ? [entry.targetId] : [])));
    for (let index = Math.min(runStart, branch.length); index < branch.length; index += 1) {
      const entry = branch[index]!;
      if (entry.type !== "message" || entry.message.role !== "assistant") continue;
      last = index;
      if (endsTurn(entry.message) && !omitted.has(entry.id)) ends.push(index);
    }
    if (last === undefined) return;
    if (ends.at(-1) !== last) ends.push(last);
    // The user interrupting is not a result, and a quota pause is reported
    // as one below; the turns that ended before them are results.
    const pause = aborted ? undefined : pendingQuotaWait(ctx);
    if (aborted || pause) ends.pop();
    let start = Math.min(runStart, branch.length);
    for (const end of ends) {
      // The turn that sent a handoff has told the Chief already.
      if (!directionChanges.some((change) => change.handoff && change.at >= start && change.at <= end)) await reportTurn(ctx, start, end);
      start = end + 1;
    }
    if (pause) await reportPause(pause);
  }

  // A usage limit stops the whole session, so like its exit it is told for
  // every assignment it owns, whoever directs it. An orchestrator's is told
  // too: it can't write while it is paused, and the roster doesn't show it.
  async function reportPause(pause: QuotaWait): Promise<void> {
    if (!sessionId) return;
    const root = rootOf();
    if (!(await claimReport(root, sessionId, pause.failureId))) return;
    for (const item of peerAssignments) {
      await queueToChief(root, sessionId, {
        text: `This session is paused at its Claude usage limit and resumes on its own at ${time(pause.dueAt)}, while its Pi keeps running.`,
        assignment: item.id,
        report: "paused",
      });
    }
  }

  // Whether the model ended its turn with this message: a reply that calls no
  // tool, or yield_turn alone, since Pi goes on after a yield beside another
  // tool. An error or an interruption ends nothing by itself.
  function endsTurn(reply: { content: any; stopReason?: string }): boolean {
    if (reply.stopReason === "error" || reply.stopReason === "aborted") return false;
    return !Array.isArray(reply.content) || reply.content.every((block: any) => block?.type !== "toolCall" || block.name === YIELD_TOOL);
  }

  // Who directed an assignment when the turn that ended there did.
  function directionAt(id: string, end: number): AssignmentDirection | undefined {
    const change = directionChanges.find((item) => item.id === id && item.at > end);
    return change ? change.before : peerDirections[id];
  }

  // Reports the turn in the branch from `start` to `end`, an assistant message.
  async function reportTurn(ctx: ExtensionContext, start: number, end: number): Promise<void> {
    if (!sessionId) return;
    const branch = ctx.sessionManager.getBranch();
    const entry: any = branch[end];
    const root = rootOf();
    const failed = entry.message.stopReason === "error";
    // A turn that worked ends a run of failures, so the next one is reported.
    if (!failed) await clearFailures(root, sessionId);
    // A turn ended with yield_turn had nothing for anyone: whatever it wrote
    // on the way is narration, and the Chief gets none of it. A question it
    // put to the user still reaches the Chief, which hears of questions asked
    // on other machines only this way.
    const asked = !failed && callsYield(entry.message) ? askedInTurn(branch.slice(start, end + 1)) : undefined;
    if (asked?.length === 0) return;
    const visible = Array.isArray(entry.message.content)
      ? entry.message.content.filter((block: any) => block?.type === "text").map((block: any) => block.text).join("\n").trim()
      : "";
    const text = failed
      ? (entry.message.errorMessage?.trim() || "Its run ended in an error.")
      : asked
        ? `It asked the user with ask_user and ended its run silently; the answer comes back to it:\n${asked.join("\n")}`
        : visible;
    if (!text) return;
    const current = await turnAssignment(ctx, end);
    const direction = current && directionAt(current.id, end);
    // Handed back in the Chief's conversation, a turn about that assignment
    // that ends without sending the handoff sends its reply as the handoff.
    // A turn about another assignment reports as usual.
    const owing = direction?.handoffOwed ? current : undefined;
    if (owing && !failed && !asked && visible) {
      if (await claimReport(root, sessionId, entry.id)) await handBack(owing, visible);
      return;
    }
    // While the user directs it, its runs are their conversation. An
    // orchestrator writes to the Chief only on purpose.
    if (!current || heldByUser(direction) || !reportsNow(current)) return;
    if (!(await claimReport(root, sessionId, entry.id))) return;
    // One report for a run of failures, such as a provider retrying.
    if (failed && !(await claimFailure(root, sessionId, current.id))) return;
    const clipped = text.length > MAX_REPORT_TEXT ? `${text.slice(0, MAX_REPORT_TEXT)}\n…(cut; the rest is in the session)` : text;
    await queueToChief(root, sessionId, { text: clipped, assignment: current.id, report: failed ? "failed" : "settled" });
  }

  // Whether this session reports an assignment on its own now: one recorded
  // as reporting, while this session is not an orchestrator. A session made
  // an orchestrator after the work reached it writes only on purpose too.
  // PR Watch may shut down first and clear the role; its last value stands.
  function reportsNow(item: AssignmentBrief): boolean {
    const orchestrator = prWatchHolds(sessionId) === undefined ? wasOrchestrator : coordinationRole(sessionId) === "orchestrator";
    return item.reports && !orchestrator;
  }

  // The role PR Watch last showed while it held this session, kept as it
  // changes. PR Watch lets go of the session before clearing its role on
  // shutdown, so that clearing is not taken for the session ceasing to
  // orchestrate.
  function noteRole(): void {
    if (prWatchHolds(sessionId) !== undefined) wasOrchestrator = coordinationRole(sessionId) === "orchestrator";
  }

  // Its Pi is exiting while it owns assignments that report: the Chief hears
  // so, rather than finding out from the roster later. An orchestrator's
  // exit is left to the roster and the assignment's state.
  async function reportStop(reason: string): Promise<void> {
    if (side !== "peer" || !claimHeld || !sessionId || !peerLink) return;
    const root = rootOf();
    for (const item of peerAssignments.filter(reportsNow)) {
      const direction = peerDirections[item.id];
      const held = direction?.director === "user"
        ? ` The user had been directing it here since ${directionTime(direction.since)} and had not handed it back.`
        : direction?.handoffOwed ? " Its handoff to you was still owed." : "";
      await queueToChief(root, sessionId, {
        text: `This session's Pi exited (${reason}) while it owned assignment ${item.id}.${held}`,
        assignment: item.id,
        report: "stopped",
      }).catch(() => undefined);
    }
  }

  const delegateParameters = {
    title: Type.String({ description: "A few words naming the work, shown on its tab." }),
    task: Type.String({ description: "The work as the user asked for it, and the sources it rests on. How it gets done is the owner's: an orchestrator already has its process, and its reviews, PRs and merges follow it." }),
    destination: Type.Optional(Type.String({ description: "Where the result lands: a file, form, ticket, document or URL." })),
    hands_on: Type.Optional(Type.Boolean({ description: "True when the user reviews the result in person before it is final, such as a form to check before it is submitted. It then stays open after its result arrives until you resolve it with the user." })),
    quotes: Type.Optional(Type.Array(QuoteSchema, { maxItems: MAX_QUOTES, description: "The user's decisions for this work, in their words, with where they said them." })),
    evidence: Type.Optional(Type.Array(Type.String(), { description: "The evidence keys this acts on, as an <intel-notice> or read_briefing gives them: meeting:<recording>@r<revision> (with #<item id> for an item in that meeting's file), material:<collector>:<artifact>, collector:<name> or question:<store>/<id>. They are recorded with the assignment, and list_assignments and this tool's result name other assignments on the same evidence." })),
  };

  function textResult(text: string) {
    return { content: [{ type: "text" as const, text }], details: undefined };
  }

  pi.registerTool({
    name: ERRAND_TOOL,
    label: "Start errand",
    description: "Start a bounded one-off the user asked for, such as research, a draft or a form to prepare, in a new ordinary Pi session of its own: no orchestration, worktree or PR watch, and it keeps running if you stop. The assignment is recorded before it starts. Its final replies, questions, failures and stopping come back to you. Route to an existing owner first; project work goes to an orchestrator.",
    parameters: Type.Object({
      ...delegateParameters,
      cwd: Type.Optional(Type.String({ description: "The folder it works in, on its machine; the machine's home when left out." })),
      machine: Type.Optional(Type.String({ description: "The machine to run it on, by its name in list_sessions; this machine when left out." })),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      requireChief();
      return textResult(await startErrand(params));
    },
  });

  pi.registerTool({
    name: ORCHESTRATOR_TOOL,
    label: "Start orchestrator",
    description: "Start a new orchestrator for an effort no session owns, when the user asks for one: a new Pi session in the repository's landing checkout that makes itself an orchestrator and receives the user's request as its assignment. It works the design out with the user, asks them its own questions, writes the effort's map, and owns its tickets, workers, PRs and reviews. If an orchestrator already owns the effort, route to it with assign_session or message_session instead.",
    parameters: Type.Object({
      cwd: Type.String({ description: "The repository checkout on its landing branch, where the orchestrator runs." }),
      title: Type.Optional(delegateParameters.title),
      task: Type.Optional(delegateParameters.task),
      map: Type.Optional(Type.String({ description: "The effort's map ticket, as the repository's Tickets project names it, only when the effort already has one. A new effort has none: its orchestrator writes it." })),
      destination: delegateParameters.destination,
      hands_on: delegateParameters.hands_on,
      quotes: delegateParameters.quotes,
      evidence: delegateParameters.evidence,
      machine: Type.Optional(Type.String({ description: "The machine to run it on, by its name in list_sessions; this machine when left out." })),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      requireChief();
      return textResult(await startOrchestrator(params));
    },
  });

  pi.registerTool({
    name: ASSIGN_TOOL,
    label: "Assign to session",
    description: "Hand work to an existing orchestrator or ordinary session that owns it or should: a new effort, a task, a question to research. It links the session if needed, records the assignment, then sends it. An ordinary session's final replies come back to you; an orchestrator writes deliberately. Workers stay with their orchestrator.",
    parameters: Type.Object({
      session: Type.String({ description: `The session's id or key from ${LIST_TOOL}, or an orchestration ID.` }),
      ...delegateParameters,
      map: Type.Optional(Type.String({ description: "The project map ticket it carries, if any." })),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      requireChief();
      return textResult(await assignSession(params));
    },
  });

  pi.registerTool({
    name: ASSIGNMENTS_TOOL,
    label: "Assignments",
    description: "List the work you handed out that is not resolved: each assignment's owner and where it runs, where it stands and its latest events.",
    parameters: Type.Object({
      all: Type.Optional(Type.Boolean({ description: "Also list the latest resolved assignments." })),
    }),
    async execute(_id, params) {
      requireChief();
      return textResult(await listAssignments(params.all === true));
    },
  });

  pi.registerTool({
    name: RESOLVE_TOOL,
    label: "Resolve assignment",
    description: "Record that an assignment is done (its result accepted) or cancelled (called off). A delivered or answered message never resolves one. One waiting on the user's hands-on review is resolved only once the user has acted on it.",
    parameters: Type.Object({
      assignment: Type.String({ description: "The assignment's id, such as a3." }),
      outcome: Type.Unsafe<"done" | "cancelled">(StringEnum(["done", "cancelled"] as const, { description: "done: the result is accepted. cancelled: the work is called off." })),
      note: Type.String({ description: "What settled it, such as the user approving the form, or why it was called off." }),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      requireChief();
      return textResult(await resolve(params));
    },
  });

  pi.registerTool({
    name: RESUME_TOOL,
    label: "Resume assignment",
    description: "Start the session of an assignment you started again, in the same conversation, after it stopped or failed to start. It refuses while the session runs. The session gets a follow-up to carry on.",
    parameters: Type.Object({
      assignment: Type.String({ description: "The assignment's id, such as a3." }),
      message: Type.Optional(Type.String({ description: "What the session should do now; by default, carry on from where it stood." })),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      requireChief();
      return textResult(await resume(params));
    },
  });

  pi.registerTool({
    name: GO_TOOL,
    label: "Go to assignment",
    description: "Say exactly where an assignment's session and result are, for the user to go hands-on: the Horde tab and terminal, the machine, and the destination. With focus, it moves Horde's focus to that session's pane; use focus only when the user asks to be taken there.",
    parameters: Type.Object({
      assignment: Type.String({ description: "The assignment's id, such as a3." }),
      focus: Type.Optional(Type.Boolean({ description: "Move Horde's focus there. Only when the user asks." })),
    }),
    async execute(_id, params) {
      requireChief();
      return textResult(await goTo(params));
    },
  });

  // ---------------------------------------------------------------------------
  // Direction (D5): the user takes an assignment over in its session, and
  // hands it back with one handoff.

  async function setChiefDirection(params: { assignment: string; user_directs: boolean }): Promise<string> {
    const root = rootOf();
    return serialized(async () => {
      const state = await readChiefMailState(root);
      const assignment = await readAssignment(root, params.assignment.trim());
      if (!assignment) throw new Error(`No assignment ${params.assignment}; ${ASSIGNMENTS_TOOL} lists them`);
      if (!isOpen(assignment.status)) throw new Error(`${assignment.id} is ${assignment.status}`);
      const current = assignment.direction;
      const now = Date.now();
      const since = nextSince(current, now);
      let text: string;
      if (params.user_directs) {
        if (current?.director === "user") return `The user already directs ${assignment.id}, since ${time(current.since)}.`;
        assignment.direction = { director: "user", since, by: "chief-of-staff", handsOnSince: since };
        addEvent(assignment, "hands-on", `The user took it over, in your conversation, at ${time(since)}.`, { at: now });
        text = `The user directs ${assignment.id} ("${assignment.title}") now. Its session hears so once its machine is next reached: from then your messages about it wait there, and its runs on it are not reported. ${MESSAGE_TOOL} about it is refused until it comes back with one handoff. ${GO_TOOL} gives the user the place.`;
      } else {
        if (current?.director !== "user") throw new Error(`The user is not directing ${assignment.id}; you are. Nothing to hand back.`);
        assignment.direction = { director: "chief-of-staff", since, by: "chief-of-staff", handsOnSince: current.handsOnSince ?? current.since, handoffOwed: true };
        addEvent(assignment, "handed-back", `The user handed it back, in your conversation, at ${time(since)}; its session owes the handoff.`, { at: now });
        text = `Handed ${assignment.id} back to you. Its session is asked for one handoff, which arrives as a <session-message>; your messages reach it again after that.`;
      }
      await writeAssignment(root, assignment);
      await refreshBriefs(root, state);
      await writeChiefMailState(root, state);
      lastContact.delete(assignment.owner.machineId);
      return text;
    });
  }

  // Sends the handoff for an assignment handed back, then records it, so
  // the Chief never goes back to the work before it has the handoff.
  async function handBack(item: AssignmentBrief, handoff: string): Promise<string> {
    const root = rootOf();
    const directory = sessionMailDirectory(root, sessionId!);
    const local = await readDirections(directory);
    const current = local[item.id];
    const handsOnSince = current?.handsOnSince ?? (current?.director === "user" ? current.since : undefined);
    const heading = `The user handed assignment ${item.id} back to you${handsOnSince ? `; they had directed it here since ${directionTime(handsOnSince)}` : ""}.\n\nHandoff:\n`;
    const body = handoff.trim();
    const room = MAX_REPORT_TEXT - heading.length;
    const text = heading + (body.length > room ? `${body.slice(0, room)}\n…(cut; the rest is in the session)` : body);
    const envelope = await queueToChief(root, sessionId!, { text, assignment: item.id, director: "chief-of-staff" });
    local[item.id] = {
      director: "chief-of-staff",
      // A hand-back the Chief recorded keeps its time and side.
      since: current?.handoffOwed ? current.since : nextSince(current),
      by: current?.handoffOwed ? current.by : "session",
      ...(handsOnSince ? { handsOnSince } : {}),
    };
    await writeDirections(directory, local);
    peerDirections = local;
    return envelope.id;
  }

  async function setOwnDirection(ctx: ExtensionContext, params: { user_directs: boolean; assignment?: string; handoff?: string }): Promise<string> {
    if (side !== "peer" || !sessionId) throw new Error("This session is not linked to the Chief of Staff");
    const named = params.assignment?.trim();
    if (named && !peerAssignments.some((item) => item.id === named)) {
      throw new Error(`This session owns no open assignment ${named}${peerAssignments.length > 0 ? `; it owns ${peerAssignments.map((item) => item.id).join(", ")}` : ""}`);
    }
    const item = named ? peerAssignments.find((candidate) => candidate.id === named) : currentAssignment(ctx);
    if (!item) throw new Error("This session owns no open assignment from the Chief of Staff; nothing to take over or hand back");
    const root = rootOf();
    const text = await serialized(async () => {
      const directory = sessionMailDirectory(root, sessionId!);
      const local = await readDirections(directory);
      const current = local[item.id];
      if (params.user_directs) {
        if (current?.director === "user") return `The user already directs ${item.id}, since ${directionTime(current.since)}.`;
        const since = nextSince(current);
        // The Chief hears of it before it holds, so it never waits on a
        // direction it was not told of.
        await queueToChief(root, sessionId!, {
          text: `The user took assignment ${item.id} over in this session at ${directionTime(since)}; they direct it here until they hand it back.`,
          assignment: item.id,
          director: "user",
        });
        local[item.id] = { director: "user", since, by: "session", handsOnSince: since };
        await writeDirections(directory, local);
        peerDirections = local;
        directionChanges.push({ id: item.id, at: ctx.sessionManager.getBranch().length, before: current });
        return `The user directs ${item.id} now. The Chief's messages about it wait and your runs on it are not reported; your other assignments go on as before. When the user hands it back, call ${DIRECTION_TOOL} with user_directs false and your handoff.`;
      }
      if (!heldByUser(current)) throw new Error(`The user is not directing ${item.id}; the Chief of Staff does. Nothing to hand back.`);
      if (!params.handoff?.trim()) throw new Error("Handing back needs the handoff: what changed while the user directed it, what they decided, where it stands and what comes next");
      const id = await handBack(item, params.handoff);
      directionChanges.push({ id: item.id, at: ctx.sessionManager.getBranch().length, before: current, handoff: true });
      return `Handed ${item.id} back to the Chief of Staff with handoff ${id}. Its messages about it reach you again.`;
    });
    publishHandsOnLabel();
    void tick();
    return text;
  }

  pi.registerTool({
    name: SET_DIRECTION_TOOL,
    label: "Assignment direction",
    description: `Record who directs an assignment, when the user says so to you. user_directs true when the user takes it over themselves in its session ("I'll go hands-on with the form"): from then your messages about it wait, its runs are not reported, and you neither resolve nor unlink it. user_directs false when they hand it back to you ("take it back"): its session sends one handoff. A question about it is not taking it over; time passing never hands it back. Apart from hands_on, which holds a result for the user's review.`,
    parameters: Type.Object({
      assignment: Type.String({ description: "The assignment's id, such as a3." }),
      user_directs: Type.Boolean({ description: "true: the user directs it from now. false: they hand it back to you." }),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      requireChief();
      return textResult(await setChiefDirection(params));
    },
  });

  pi.registerTool({
    name: DIRECTION_TOOL,
    label: "Assignment direction",
    description: "Record who directs one of this session's Chief of Staff assignments, when the user says so in this conversation. user_directs true when the user takes it over here (\"hold on, let's go hands-on for a minute\"): until they hand it back, the Chief's messages about it wait and your runs on it are not reported; your other assignments go on. user_directs false, with handoff, when they hand it back (\"now go, report to the chief of staff again\"): the handoff is the one message the Chief gets about the hands-on stretch. A question or a quick instruction from the user is not taking it over, and the user going quiet never hands it back.",
    parameters: Type.Object({
      user_directs: Type.Boolean({ description: "true: the user directs the assignment from now. false: they hand it back to the Chief." }),
      assignment: Type.Optional(Type.String({ description: "Which of your assignments (a3), when you own several; the current one otherwise." })),
      handoff: Type.Optional(Type.String({ maxLength: MAX_REPORT_TEXT, description: "With user_directs false: what changed while the user directed it, what they decided (in their words), where it stands and what comes next." })),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      return textResult(await setOwnDirection(ctx, params));
    },
  });

  function onRoleChanged(changed: string): void {
    if (changed !== sessionId) return;
    noteRole();
    void tick();
  }

  pi.on("session_start", async (_event, ctx) => {
    disposed = false;
    currentCtx = ctx;
    sessionId = ctx.sessionManager.getSessionId();
    side = undefined;
    peerLink = undefined;
    peerDirections = {};
    directionChanges = [];
    labelled = false;
    handsOnLabel.reset();
    labelTerminal = ctx.mode === "tui" ? process.env.HC_TERMINAL_ID || undefined : undefined;
    agentRunning = false;
    sent.clear();
    lastContact.clear();
    unsubscribe?.();
    unsubscribe = onRoleChange(onRoleChanged);
    if (interval) clearInterval(interval);
    syncTools();
    wasOrchestrator = false;
    noteRole();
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
    } else {
      await serialized(() => reportStop(event.reason)).catch(() => undefined);
      await releaseClaim();
    }
    side = undefined;
    peerAssignments = [];
    peerDirections = {};
    if (sessionId) setErrandOwner(sessionId, false);
  });

  pi.on("session_tree", () => syncTools());

  pi.on("before_agent_start", (event) => {
    if (side !== "peer") return;
    event.systemPromptOptions.sections.chief_of_staff_link = LINKED_SESSION_GUIDANCE;
    if (peerAssignments.length > 0) event.systemPromptOptions.sections.chief_of_staff_assignment = assignmentGuidance(peerAssignments.map((item) => ({ ...item, reports: reportsNow(item) })), peerDirections);
  });

  pi.on("agent_start", (_event, ctx) => {
    if (!agentRunning) {
      runStart = ctx.sessionManager.getBranch().length;
      directionChanges = [];
    }
    agentRunning = true;
    void tick();
  });

  // A steer still unseen once the run settles was dropped, as by an abort:
  // it is sent again. The same ID twice is better than a lost message.
  // A linked session that owns assignments reports the run.
  pi.on("agent_settled", async (event, ctx) => {
    agentRunning = false;
    const seen = inBranch(ctx);
    for (const id of [...sent.keys()]) if (!seen.has(id)) sent.delete(id);
    try {
      // Deliveries now on disk are recorded before the report, so the Chief
      // learns the assignment arrived no later than its result.
      if (side === "peer") await serialized(() => deliverToPeer(ctx));
      await serialized(() => reportRun(ctx, event?.aborted === true));
    } catch (error) {
      lastError = message(error);
    }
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
        ? await serialized(async () => {
          const state = await readChiefMailState(root);
          const mail = chiefOpenMail(state, await mailHistory(root), read);
          const assignments = openAssignmentsSection(await openAssignments(root), state);
          if (!assignments) return mail;
          return mail ? `${mail}${assignments}` : `## Chief of Staff assignments\nHarness state after compaction.${assignments}`;
        })
        : peerOpenMail(await sessionMailHistory(root, sessionId), read);
      if (!text || disposed) return;
      pi.sendMessage({ customType: OPEN_MAIL_TYPE, content: text, display: false }, { triggerTurn: false });
    } catch (error) {
      lastError = message(error);
    }
  });
}
