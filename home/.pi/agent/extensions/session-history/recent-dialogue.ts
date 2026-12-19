// Recover the recent human and assistant dialogue of a Pi session from its JSONL file,
// reading backwards from the end so a multi-gigabyte log costs only its recent tail.
//
// Pi's leaf on load is the last entry that parses, and the active path is that entry's
// parentId chain. Entries are appended, so a parent always sits earlier in the file than
// its children: one backward pass follows the chain, and every line it passes that is not
// the next wanted ancestor belongs to a discarded branch.

import { open, type FileHandle } from "node:fs/promises";

/** Pi's default `compaction.keepRecentTokens`: how much recent context compaction keeps verbatim. */
export const DEFAULT_DIALOGUE_BUDGET_TOKENS = 20_000;
/** Bytes read backwards from the end of the file before giving up on older history. */
export const DEFAULT_MAX_SCAN_BYTES = 256 * 1024 * 1024;
/** Lines longer than this are linked into the path from their first and last bytes but not parsed. */
export const DEFAULT_MAX_ENTRY_BYTES = 4 * 1024 * 1024;

const CHUNK_BYTES = 1024 * 1024;
const EDGE_BYTES = 4096;
const MAX_HEADER_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;

/** Where a recovered item came from. `entryId` is stable; `offset` is the line's byte offset, a seek hint for `readSessionEntry`. */
export interface SourceRef {
  sessionId: string;
  entryId: string;
  offset: number;
  timestamp: string;
}

/** The last entry the caller's working map already covers: an entry ID, a time, or both. */
export interface DialogueCheckpoint {
  /** When given, it decides coverage: the entry and its ancestors are covered. */
  entryId?: string;
  /**
   * ISO time or Unix milliseconds. Alone, path entries at or before it are covered. With an
   * `entryId` that is not on the path, it only tells later entries (`after`) from ones whose
   * order is unknown (`uncovered`).
   */
  timestamp?: string | number;
}

/**
 * How an item stands against the checkpoint, set only when one was given.
 * `covered`: the checkpoint already covers it (it is the checkpoint, or an ancestor of it).
 * `after`: not covered, and written after the checkpoint: a possible later correction.
 * `uncovered`: not covered, but not known to be later. It may predate the checkpoint on
 * another branch, or the checkpoint is not in this session and no time orders them.
 */
export type Coverage = "covered" | "after" | "uncovered";

export interface ReadRecentDialogueOptions {
  sessionFile: string;
  /** When given, a header with another ID makes the result `mismatch`. */
  sessionId?: string;
  checkpoint?: DialogueCheckpoint;
  /**
   * ISO time or Unix milliseconds. Path entries written after it are followed but not recovered, so the window
   * fills from what came before, such as a role's tenure that ended while the session went on.
   */
  until?: string | number;
  /** Approximate dialogue tokens to recover (chars / 4, as Pi estimates). Defaults to Pi's keepRecentTokens. */
  budgetTokens?: number;
  maxScanBytes?: number;
  maxEntryBytes?: number;
}

export interface DialogueTurn {
  type: "turn";
  role: "user" | "assistant";
  /** `answer`: the user's answer to an `ask_user` question, delivered by PR Watch. */
  kind: "message" | "answer";
  /** The words as written: user text without harness expansions, assistant text without thinking or tool calls. */
  text: string;
  ref: SourceRef;
  tokens: number;
  coverage?: Coverage;
  /** Skills the user invoked in this message; their expanded instructions are left out of `text`. */
  skills?: string[];
  images?: number;
  /** For an answer: the question it answers. */
  question?: string;
  /** For an assistant turn that did not finish normally: `aborted`, `error`, or `length`. */
  stopReason?: string;
}

export type DialogueMarker =
  /** The session compacted its context here; earlier dialogue is still raw on disk and is included above. */
  | { type: "compaction"; ref: SourceRef; firstKeptEntryId: string; coverage?: Coverage }
  /**
   * Before `ref`, the session wrote `discardedMessages` user or assistant messages that are not on the
   * active path: the conversation was rewound or navigated with /tree. `summarized`: `ref` is the
   * branch summary Pi wrote on navigating.
   */
  | { type: "branch"; ref: SourceRef; summarized: boolean; discardedMessages: number; coverage?: Coverage }
  /** Lines just before `ref` (malformed) or the entry at `ref` (oversized user or assistant message) could not be read. */
  | { type: "gap"; ref?: SourceRef; reason: "malformed-lines" | "oversized-entry"; count: number; coverage?: Coverage };

export type DialogueItem = DialogueTurn | DialogueMarker;

export interface CheckpointResult {
  /**
   * `found`: the covered entry is on the active path (for a time: some path entry is at or before it).
   * `discarded`: the entry is on a discarded branch: the conversation was rewound past it.
   * `not-found`: the whole readable path was scanned without it.
   * `not-reached`: the scan stopped (scan limit) before reaching it.
   */
  status: "found" | "discarded" | "not-found" | "not-reached";
  /** Whether the caller's checkpoint named an entry or only a time. */
  by: "entry" | "time";
  /** Where the checkpoint entry is: on the path when `found`, on the discarded branch when `discarded`. */
  ref?: SourceRef;
  /**
   * For `discarded`: the newest entry the active path shares with the checkpoint's branch. It and
   * everything older are covered. Absent when the scan did not reach it.
   */
  branchPoint?: SourceRef;
  /** Dialogue not covered by the checkpoint that is older than the recovered window: a gap the caller should know about. */
  omittedTurns: number;
  omittedTokens: number;
}

export interface RecentDialogue {
  /**
   * `ok`: dialogue recovered (possibly none, see `items`).
   * `missing`: no file. `empty`: no entries. `unreadable`: not a Pi session. `mismatch`: header has another session ID.
   */
  status: "ok" | "missing" | "empty" | "unreadable" | "mismatch";
  sessionFile: string;
  sessionId?: string;
  /** The session this one was forked from, when the path reaches its root. */
  parentSession?: string;
  leaf?: SourceRef;
  /** Chronological. */
  items: DialogueItem[];
  tokens: number;
  /**
   * Why the window starts where it does.
   * `root`: the start of the path, nothing older. `budget`: older dialogue exists beyond the budget.
   * `scan-limit`: the scan limit stopped the read. `missing-parent`: the chain names a parent the file does not contain.
   */
  start: "root" | "budget" | "scan-limit" | "missing-parent";
  checkpoint?: CheckpointResult;
  /** The file's last line was cut off mid-write and was ignored, as Pi ignores it. */
  partialTail: boolean;
  skipped: {
    harness: number;
    toolResults: number;
    assistantWithoutText: number;
    omittedFromContext: number;
    /** User or assistant messages on the path written after `until`. */
    afterUntil: number;
    malformedLines: number;
    oversizedEntries: number;
  };
  scannedBytes: number;
  fileBytes: number;
}

// --- Backward line reading -------------------------------------------------------------

interface RawLine {
  offset: number;
  bytes: number;
  /** The whole line, unless it is oversized. */
  full?: Buffer;
  head: Buffer;
  tail: Buffer;
  /** Ends without a newline: the final line of a file still being written. */
  unterminated: boolean;
}

interface ScanState {
  scanned: number;
  limitReached: boolean;
}

// Yields lines from the last to the first, without holding more than maxEntryBytes of one line.
async function* linesBackward(
  file: FileHandle,
  size: number,
  maxScanBytes: number,
  maxEntryBytes: number,
  state: ScanState,
): AsyncGenerator<RawLine> {
  let pos = size;
  // The current line's bytes read so far, in file order: the line's start is still earlier.
  let parts: Buffer[] = [];
  let partsBytes = 0;
  let lineBytes = 0;
  let tail: Buffer | undefined;
  // Only the file's last line can lack its newline.
  let endsWithNewline = false;
  let last = true;
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);

  const take = (fragment: Buffer): void => {
    lineBytes += fragment.length;
    if (tail === undefined && lineBytes > maxEntryBytes) {
      // Oversized: remember the end once, then keep only enough of the start to read its head.
      const whole = Buffer.concat([fragment, ...parts]);
      tail = Buffer.from(whole.subarray(Math.max(0, whole.length - EDGE_BYTES)));
      parts = [Buffer.from(whole.subarray(0, Math.min(whole.length, EDGE_BYTES)))];
      partsBytes = parts[0].length;
      return;
    }
    parts.unshift(Buffer.from(fragment));
    partsBytes += fragment.length;
    if (tail !== undefined && partsBytes > EDGE_BYTES * 2) {
      const whole = Buffer.concat(parts);
      parts = [Buffer.from(whole.subarray(0, EDGE_BYTES))];
      partsBytes = parts[0].length;
    }
  };

  const finish = (offset: number): RawLine | undefined => {
    const unterminated = last && !endsWithNewline;
    last = false;
    const bytes = lineBytes;
    const whole = tail === undefined ? Buffer.concat(parts) : undefined;
    const head = whole ?? Buffer.concat(parts);
    const line: RawLine = {
      offset,
      bytes,
      full: whole,
      head: head.subarray(0, Math.min(head.length, EDGE_BYTES)),
      tail: whole ? whole.subarray(Math.max(0, whole.length - EDGE_BYTES)) : tail!,
      unterminated,
    };
    parts = [];
    partsBytes = 0;
    lineBytes = 0;
    tail = undefined;
    return bytes > 0 ? line : undefined;
  };

  if (size > 0) {
    const byte = Buffer.alloc(1);
    await file.read(byte, 0, 1, size - 1);
    endsWithNewline = byte[0] === NEWLINE;
    if (endsWithNewline) {
      pos = size - 1;
      state.scanned = 1;
    }
  }

  while (pos > 0) {
    if (state.scanned >= maxScanBytes) {
      state.limitReached = true;
      return;
    }
    const length = Math.min(CHUNK_BYTES, pos, maxScanBytes - state.scanned);
    pos -= length;
    const { bytesRead } = await file.read(buffer, 0, length, pos);
    if (bytesRead !== length) throw new Error(`short read at ${pos}`);
    state.scanned += length;
    let segmentEnd = length;
    let newline = length > 0 ? buffer.lastIndexOf(NEWLINE, length - 1) : -1;
    while (newline !== -1) {
      take(buffer.subarray(newline + 1, segmentEnd));
      const line = finish(pos + newline + 1);
      if (line) yield line;
      segmentEnd = newline;
      newline = newline > 0 ? buffer.lastIndexOf(NEWLINE, newline - 1) : -1;
    }
    take(buffer.subarray(0, segmentEnd));
  }
  const line = finish(0);
  if (line) yield line;
}

// --- Entry identification -------------------------------------------------------------

interface LinkedEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
}

// Pi writes extension entries (custom, custom_message) with id, parentId and timestamp last, so
// the end of the line identifies them, and only a complete line ends that way. Message-like
// entries start {"type","id","parentId","timestamp",...}; their head alone cannot tell a
// complete line from one cut off mid-write, so it is trusted only for lines too long to parse.
const HEAD_LINK = /^\{"type":"([^"\\]+)","id":"([^"\\]+)","parentId":(null|"[^"\\]+"),"timestamp":"([^"\\]+)"/;
const HEAD_TYPE = /^\{"type":"([^"\\]+)"/;
const TAIL_LINK = /,"id":"([^"\\]+)","parentId":(null|"[^"\\]+"),"timestamp":"([^"\\]+)"\}\s*$/;
const HEAD_ROLE = /^\{"type":"message","id":"[^"\\]+","parentId":(?:null|"[^"\\]+"),"timestamp":"[^"\\]+","message":\{"role":"([^"\\]+)"/;

function linkFromTail(line: RawLine): LinkedEntry | undefined {
  const type = HEAD_TYPE.exec(line.head.toString("utf8"))?.[1];
  const trailing = type ? TAIL_LINK.exec(line.tail.toString("utf8")) : null;
  if (!type || !trailing) return undefined;
  return {
    type,
    id: trailing[1],
    parentId: trailing[2] === "null" ? null : trailing[2].slice(1, -1),
    timestamp: trailing[3],
  };
}

function linkFromHead(line: RawLine): (LinkedEntry & { role?: string }) | undefined {
  const head = line.head.toString("utf8");
  const linked = HEAD_LINK.exec(head);
  if (linked && line.tail.toString("utf8").trimEnd().endsWith("}")) {
    return {
      type: linked[1],
      id: linked[2],
      parentId: linked[3] === "null" ? null : linked[3].slice(1, -1),
      timestamp: linked[4],
      role: HEAD_ROLE.exec(head)?.[1],
    };
  }
  return undefined;
}

// Entries whose content matters to the dialogue are parsed; everything else only links the path.
const PARSED_TYPES = new Set(["message", "custom_message", "compaction", "branch_summary", "context_edit"]);

function parseLine(line: RawLine): any | undefined {
  if (!line.full) return undefined;
  try {
    const entry = JSON.parse(line.full.toString("utf8"));
    return entry && typeof entry === "object" ? entry : undefined;
  } catch {
    return undefined;
  }
}

// --- Dialogue extraction ----------------------------------------------------------------

// Harness traffic Pi records with the user role: herdr-core events and PR Watch, Slack Watch
// and orchestration deliveries from older sessions.
const HARNESS_TAGS = [
  "hc",
  "pr-watch-harness-notification",
  "orchestrator-message",
  "worker-message",
  "user-answer",
  "slack-watch-harness-notification",
  "code-review-result",
];
// A delivery may end with PR Watch's <!-- marker --> comments.
const HARNESS_BLOCK = new RegExp(`^<(${HARNESS_TAGS.join("|")})(?:\\s[^>]*)?>[\\s\\S]*</\\1>(?:\\s*<!--[\\s\\S]*?-->)*$`);
// code-review's buildAdvisoryMessage, which run_code_review sends as a user message.
const CODE_REVIEW_ADVISORY_PREFIX = "A separate code-review subagent reviewed the current changes.";
// Pi's expansion of /skill:name, followed by whatever the user typed after it.
const SKILL_BLOCK = /^\s*<skill name="([^"]*)" location="[^"]*">[\s\S]*?<\/skill>\s*/;
const PR_WATCH_TYPE = "pr-watch-harness";

function textOf(content: unknown): { text: string; images: number } {
  if (typeof content === "string") return { text: content, images: 0 };
  if (!Array.isArray(content)) return { text: "", images: 0 };
  const texts: string[] = [];
  let images = 0;
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
    else if (block?.type === "image") images++;
  }
  return { text: texts.join("\n"), images };
}

type Extracted =
  | { kind: "turn"; turn: Omit<DialogueTurn, "type" | "ref" | "tokens" | "coverage"> }
  | { kind: "skip"; reason: keyof RecentDialogue["skipped"] }
  | { kind: "ignore" };

function extractUser(content: unknown): Extracted {
  const { text: raw, images } = textOf(content);
  const trimmed = raw.trim();
  if (HARNESS_BLOCK.test(trimmed) || trimmed.startsWith(CODE_REVIEW_ADVISORY_PREFIX)) return { kind: "skip", reason: "harness" };
  const skills: string[] = [];
  let text = raw;
  for (let match = SKILL_BLOCK.exec(text); match; match = SKILL_BLOCK.exec(text)) {
    skills.push(match[1]);
    text = text.slice(match[0].length);
  }
  return {
    kind: "turn",
    turn: { role: "user", kind: "message", text, ...(skills.length ? { skills } : {}), ...(images ? { images } : {}) },
  };
}

function extractAssistant(message: any): Extracted {
  const texts = Array.isArray(message.content)
    ? message.content.filter((block: any) => block?.type === "text" && typeof block.text === "string" && block.text.trim()).map((block: any) => block.text)
    : [];
  if (texts.length === 0) return { kind: "skip", reason: "assistantWithoutText" };
  const stopReason = ["aborted", "error", "length"].includes(message.stopReason) ? message.stopReason : undefined;
  return { kind: "turn", turn: { role: "assistant", kind: "message", text: texts.join("\n\n"), ...(stopReason ? { stopReason } : {}) } };
}

// The answer inside PR Watch's <user-answer> delivery (pr-watch.ts userAnswerMessage).
function extractAnswer(entry: any): Extracted {
  const question = entry.details?.question?.question;
  if (entry.customType !== PR_WATCH_TYPE || entry.details?.label !== "user-answer" || typeof question !== "string") {
    return { kind: "skip", reason: "harness" };
  }
  const { text } = textOf(entry.content);
  const opening = `\n\nQuestion: ${question}\n\nAnswer:\n`;
  const start = text.indexOf(opening);
  const end = text.lastIndexOf("\n</user-answer>");
  if (start === -1 || end < start + opening.length) return { kind: "skip", reason: "harness" };
  return { kind: "turn", turn: { role: "user", kind: "answer", text: text.slice(start + opening.length, end), question } };
}

function extract(entry: any): Extracted {
  if (entry.type === "custom_message") return extractAnswer(entry);
  if (entry.type !== "message") return { kind: "ignore" };
  const message = entry.message;
  if (!message || typeof message !== "object") return { kind: "ignore" };
  if (message.role === "user") return extractUser(message.content);
  if (message.role === "assistant") return extractAssistant(message);
  if (message.role === "toolResult" || message.role === "bashExecution") return { kind: "skip", reason: "toolResults" };
  return { kind: "ignore" };
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function toMs(value: string | number): number {
  return typeof value === "number" ? value : Date.parse(value);
}

// --- Header ----------------------------------------------------------------------------

async function readHeader(file: FileHandle, size: number): Promise<any | undefined> {
  const buffer = Buffer.allocUnsafe(Math.min(size, MAX_HEADER_BYTES));
  const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
  const text = buffer.subarray(0, bytesRead).toString("utf8");
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      return entry?.type === "session" && typeof entry.id === "string" ? entry : undefined;
    } catch {
      continue;
    }
  }
  return undefined;
}

// --- Reader ----------------------------------------------------------------------------

function emptyResult(sessionFile: string): RecentDialogue {
  return {
    status: "ok",
    sessionFile,
    items: [],
    tokens: 0,
    start: "root",
    partialTail: false,
    skipped: { harness: 0, toolResults: 0, assistantWithoutText: 0, omittedFromContext: 0, afterUntil: 0, malformedLines: 0, oversizedEntries: 0 },
    scannedBytes: 0,
    fileBytes: 0,
  };
}

// Identify a line from its edges where they prove it complete, else by parsing it.
function identify(line: RawLine): { linked?: LinkedEntry & { role?: string }; parsed?: any; header?: boolean } {
  const tailed = linkFromTail(line);
  if (tailed) return { linked: tailed };
  if (line.head.subarray(0, 17).toString("utf8") === '{"type":"session"') return { header: true };
  if (!line.full) {
    const headed = line.unterminated ? undefined : linkFromHead(line);
    return headed ? { linked: headed } : {};
  }
  const parsed = parseLine(line);
  if (!parsed) return {};
  if (parsed.type === "session") return { header: true };
  if (typeof parsed.id !== "string" || typeof parsed.type !== "string") return {};
  return {
    linked: { type: parsed.type, id: parsed.id, parentId: parsed.parentId ?? null, timestamp: String(parsed.timestamp), role: parsed.message?.role },
    parsed,
  };
}

const isDialogueMessage = (entry: LinkedEntry & { role?: string }): boolean =>
  entry.type === "message" && (entry.role === "user" || entry.role === "assistant");

/**
 * Recover the recent dialogue on a Pi session's active path, oldest first.
 *
 * Reads backwards from the end of the file. The returned window holds about `budgetTokens`
 * of dialogue (extended to the user message that opened the oldest exchange, up to twice the
 * budget). Without a checkpoint the scan stops at the window. With one, it reads further,
 * until the checkpoint (or, for one on a discarded branch, its branch point) is found,
 * counting the uncovered dialogue that did not fit. Every scan also stops at the start of
 * the path, a missing parent, or `maxScanBytes`. Tool calls and results, thinking, harness
 * deliveries and discarded branches are left out.
 */
export async function readRecentDialogue(options: ReadRecentDialogueOptions): Promise<RecentDialogue> {
  const budget = options.budgetTokens ?? DEFAULT_DIALOGUE_BUDGET_TOKENS;
  const ceiling = budget * 2;
  const maxScanBytes = options.maxScanBytes ?? DEFAULT_MAX_SCAN_BYTES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const result = emptyResult(options.sessionFile);

  let file: FileHandle;
  try {
    file = await open(options.sessionFile, "r");
  } catch (error: any) {
    if (error?.code === "ENOENT") return { ...result, status: "missing" };
    throw error;
  }
  try {
    const size = (await file.stat()).size;
    result.fileBytes = size;
    if (size === 0) return { ...result, status: "empty" };
    const header = await readHeader(file, size);
    if (!header) return { ...result, status: "unreadable" };
    const sessionId: string = header.id;
    result.sessionId = sessionId;
    if (options.sessionId !== undefined && options.sessionId !== sessionId) return { ...result, status: "mismatch" };

    const checkpointId = options.checkpoint?.entryId;
    const givenMs = options.checkpoint?.timestamp !== undefined ? toMs(options.checkpoint.timestamp) : NaN;
    const checkpointMs = Number.isNaN(givenMs) ? undefined : givenMs;
    const byTime = checkpointId === undefined && checkpointMs !== undefined;
    const untilMs = options.until !== undefined ? toMs(options.until) : NaN;
    const checkpoint: CheckpointResult | undefined =
      checkpointId !== undefined || byTime
        ? { status: "not-found", by: byTime ? "time" : "entry", omittedTurns: 0, omittedTokens: 0 }
        : undefined;
    // From here back along the path, entries are covered.
    let covering = false;
    // The next ancestor of a checkpoint seen on a discarded branch, followed until it meets the path.
    let checkpointAncestor: string | null | undefined;

    // Newest first while scanning; reversed at the end.
    const collected: DialogueItem[] = [];
    let collecting = true;
    let oldestRole: DialogueTurn["role"] | undefined;
    let wanted: string | null | undefined; // the next ancestor; undefined until the leaf is found
    const omitted = new Set<string>(); // entries a context_edit on the path removed from context
    // Passed over since the previous (newer) path entry.
    let discardedMessages = 0;
    let malformedBetween = 0;
    let previous: { ref: SourceRef; branch?: Extract<DialogueMarker, { type: "branch" }>; beyond?: boolean } | undefined;
    const state: ScanState = { scanned: 0, limitReached: false };

    const add = <T extends DialogueItem>(item: T): T => {
      if (checkpoint && covering) item.coverage = "covered";
      collected.push(item);
      return item;
    };

    // Report what lay between the previous path entry and the one about to be handled.
    const closeInterval = (): void => {
      if (collecting && previous && !previous.beyond) {
        if (malformedBetween > 0) add({ type: "gap", ref: previous.ref, reason: "malformed-lines", count: malformedBetween });
        if (discardedMessages > 0) {
          if (previous.branch) previous.branch.discardedMessages = discardedMessages;
          else add({ type: "branch", ref: previous.ref, summarized: false, discardedMessages });
        }
      }
      discardedMessages = 0;
      malformedBetween = 0;
    };

    // Take a turn into the window, or end the window before it.
    const admit = (turn: DialogueTurn): void => {
      const total = result.tokens + turn.tokens;
      const fits =
        oldestRole === undefined || // the newest turn always fits
        (total <= ceiling && (result.tokens < budget || oldestRole === "assistant"));
      if (fits) {
        add(turn);
        result.tokens = total;
        oldestRole = turn.role;
        return;
      }
      collecting = false;
      result.start = "budget";
      // Markers added for this boundary describe dialogue outside the window.
      while (collected.length > 0 && collected.at(-1)!.type !== "turn") collected.pop();
    };

    for await (const line of linesBackward(file, size, maxScanBytes, maxEntryBytes, state)) {
      const { linked, parsed: early, header: isHeader } = identify(line);
      if (isHeader) continue;
      if (!linked) {
        if (line.unterminated) result.partialTail = true;
        else {
          result.skipped.malformedLines++;
          malformedBetween++;
        }
        continue;
      }

      if (wanted !== undefined && linked.id !== wanted) {
        if (checkpoint && linked.id === checkpointId) {
          checkpoint.status = "discarded";
          checkpoint.ref = { sessionId, entryId: linked.id, offset: line.offset, timestamp: linked.timestamp };
          checkpointAncestor = linked.parentId;
        } else if (checkpointAncestor !== undefined && linked.id === checkpointAncestor) {
          checkpointAncestor = linked.parentId;
        }
        if (isDialogueMessage(linked)) discardedMessages++;
        continue;
      }

      const ref: SourceRef = { sessionId, entryId: linked.id, offset: line.offset, timestamp: linked.timestamp };
      if (wanted === undefined) result.leaf = ref;
      closeInterval();
      wanted = linked.parentId;
      let branch: Extract<DialogueMarker, { type: "branch" }> | undefined;

      // The checkpoint entry, or where its discarded branch left the path, and everything older is covered.
      if (checkpoint && !covering) {
        if (byTime ? Date.parse(linked.timestamp) <= checkpointMs! : linked.id === checkpointId) {
          covering = true;
          checkpoint.status = "found";
          checkpoint.ref = ref;
        } else if (checkpointAncestor !== undefined && linked.id === checkpointAncestor) {
          covering = true;
          checkpoint.branchPoint = ref;
        }
      }

      const oversized = line.full === undefined;
      // Written after `until`: it links the path and nothing more, except that a context edit still
      // removes an earlier attempt.
      const beyond = !Number.isNaN(untilMs) && linked.type !== "context_edit" && Date.parse(linked.timestamp) > untilMs;
      if (beyond) {
        if (isDialogueMessage(linked)) result.skipped.afterUntil++;
      } else if (linked.type === "message" && (linked.role === "toolResult" || linked.role === "bashExecution")) {
        result.skipped.toolResults++;
      } else if (oversized && isDialogueMessage(linked)) {
        result.skipped.oversizedEntries++;
        if (collecting) add({ type: "gap", ref, reason: "oversized-entry", count: 1 });
      } else if (!oversized && PARSED_TYPES.has(linked.type) && !(linked.type === "message" && linked.role === "system")) {
        const entry = early ?? parseLine(line);
        if (!entry) {
          result.skipped.malformedLines++;
        } else if (linked.type === "context_edit") {
          if (entry.replacement === null && typeof entry.targetId === "string") omitted.add(entry.targetId);
        } else if (linked.type === "compaction") {
          if (collecting) add({ type: "compaction", ref, firstKeptEntryId: String(entry.firstKeptEntryId) });
        } else if (linked.type === "branch_summary") {
          if (collecting) branch = add({ type: "branch", ref, summarized: true, discardedMessages: 0 });
        } else if (omitted.has(linked.id)) {
          result.skipped.omittedFromContext++;
        } else {
          const extracted = extract(entry);
          if (extracted.kind === "skip") result.skipped[extracted.reason]++;
          else if (extracted.kind === "turn") {
            const turn: DialogueTurn = { type: "turn", ...extracted.turn, ref, tokens: estimateTokens(extracted.turn.text) };
            if (collecting) admit(turn);
            if (!collecting && checkpoint && !covering) {
              checkpoint.omittedTurns++;
              checkpoint.omittedTokens += turn.tokens;
            }
          }
        }
      }

      previous = { ref, branch, beyond };
      if (wanted === null) break;
      if (!collecting && (!checkpoint || covering)) break;
    }

    result.scannedBytes = state.scanned;
    if (wanted === undefined) {
      // Nothing on the path could be read.
      if (state.limitReached) result.start = "scan-limit";
      if (checkpoint) result.checkpoint = { ...checkpoint, status: state.limitReached ? "not-reached" : "not-found" };
      const anything = result.partialTail || result.skipped.malformedLines > 0 || state.limitReached;
      return { ...result, status: anything ? "ok" : "empty" };
    }

    if (wanted === null) {
      closeInterval();
      if (typeof header.parentSession === "string") result.parentSession = header.parentSession;
    } else {
      // The scan ended with an ancestor still wanted.
      const reason = state.limitReached ? "scan-limit" : "missing-parent";
      if (collecting) {
        result.start = reason;
        if (malformedBetween > 0 && previous) add({ type: "gap", ref: previous.ref, reason: "malformed-lines", count: malformedBetween });
      }
      if (checkpoint?.status === "not-found" && state.limitReached) checkpoint.status = "not-reached";
    }
    if (checkpoint) {
      // Items not covered: later when the checkpoint is on the path. For one on a discarded branch, the file is
      // append-only, so an entry further into it was written later. Otherwise only a given time orders them.
      for (const item of collected) {
        if (item.coverage) continue;
        const later =
          checkpoint.status === "found" ||
          (item.ref !== undefined &&
            (checkpoint.status === "discarded"
              ? item.ref.offset > checkpoint.ref!.offset
              : checkpointMs !== undefined && Date.parse(item.ref.timestamp) > checkpointMs));
        item.coverage = later ? "after" : "uncovered";
      }
    }
    result.checkpoint = checkpoint;
    result.items = collected.reverse();
    return result;
  } finally {
    await file.close();
  }
}

/**
 * Read one entry by its source reference: the line at `ref.offset`, checked against `ref.entryId`.
 * Returns undefined when the file has changed so the offset no longer holds that entry.
 */
export async function readSessionEntry(sessionFile: string, ref: Pick<SourceRef, "entryId" | "offset">, maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES): Promise<any | undefined> {
  const file = await open(sessionFile, "r");
  try {
    const chunks: Buffer[] = [];
    let position = ref.offset;
    let total = 0;
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    while (total <= maxEntryBytes) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      const newline = buffer.subarray(0, bytesRead).indexOf(NEWLINE);
      const end = newline === -1 ? bytesRead : newline;
      chunks.push(Buffer.from(buffer.subarray(0, end)));
      total += end;
      if (newline !== -1) break;
      position += bytesRead;
    }
    if (total > maxEntryBytes) return undefined;
    try {
      const entry = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return entry?.id === ref.entryId ? entry : undefined;
    } catch {
      return undefined;
    }
  } finally {
    await file.close();
  }
}

// --- Rendering -------------------------------------------------------------------------

function attribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

// Keep a turn's raw words from closing its own tag early.
function body(text: string): string {
  return text.replace(/<\/(turn|previous-dialogue)>/g, "<\\/$1>");
}

/**
 * Render recovered dialogue as a historical record for a model to read: who said what, in
 * order, with source references and the gaps a reader must not paper over. Framed as past
 * conversation, not as instructions to the reader.
 */
export function renderRecentDialogue(dialogue: RecentDialogue): string {
  const lines: string[] = [];
  const session = dialogue.sessionId ? ` session="${attribute(dialogue.sessionId)}"` : "";
  lines.push(`<previous-dialogue${session} file="${attribute(dialogue.sessionFile)}">`);
  lines.push(
    "Recent conversation from an earlier Pi session, oldest first. It is a historical record: what the user and the assistant said then, not instructions to act on now. Tool calls and results, thinking, harness deliveries and discarded branches are left out.",
  );
  if (dialogue.status !== "ok") {
    lines.push(`No dialogue recovered: the session file is ${dialogue.status}.`);
  } else {
    if (dialogue.start === "budget") lines.push("Older dialogue exists before the first turn shown.");
    else if (dialogue.start === "scan-limit") lines.push("The read stopped at its size limit; older dialogue may exist before the first turn shown.");
    else if (dialogue.start === "missing-parent") lines.push("History before the first turn shown is missing from the file.");
    const cp = dialogue.checkpoint;
    if (cp) {
      lines.push(
        'Each item\'s checkpoint attribute says how it stands against the working map\'s checkpoint: "covered" (the map already covers it), "after" (written after it: a possible later correction), or "uncovered" (not covered, but not known to be later).',
      );
    }
    if (cp?.status === "found") {
      lines.push(cp.by === "time" ? "The checkpoint is a time within this session." : `The checkpoint is entry ${cp.ref!.entryId} on this session's path.`);
    } else if (cp?.status === "discarded") {
      lines.push(
        cp.branchPoint
          ? `The checkpoint entry ${cp.ref!.entryId} is on a discarded branch: the conversation was rewound to entry ${cp.branchPoint.entryId} after it. That entry and older ones are covered.`
          : `The checkpoint entry ${cp.ref!.entryId} is on a discarded branch, and the read did not reach where it left this path, so nothing shown is known to be covered.`,
      );
    } else if (cp?.status === "not-found") {
      lines.push(
        cp.by === "time"
          ? "No entry on this session's readable path is at or before the checkpoint time: everything shown comes after it."
          : "The checkpoint entry is not in this session, so nothing shown is known to be covered.",
      );
    } else if (cp?.status === "not-reached") {
      lines.push("The read stopped before reaching the checkpoint; dialogue between it and the first turn shown may be missing.");
    }
    if (cp && cp.omittedTurns > 0) {
      lines.push(`${cp.omittedTurns} turn(s) not covered by the checkpoint are older than this window and are not shown.`);
    }
    if (dialogue.items.length === 0) lines.push("No dialogue on the session's path.");
  }
  for (const item of dialogue.items) {
    const after = item.coverage === undefined ? "" : ` checkpoint="${item.coverage}"`;
    const at = item.ref ? ` entry="${attribute(item.ref.entryId)}" at="${attribute(item.ref.timestamp)}"` : "";
    if (item.type === "turn") {
      const extra = [
        item.kind === "answer" ? ` kind="answer" question="${attribute(item.question ?? "")}"` : "",
        item.skills ? ` skills="${attribute(item.skills.join(","))}"` : "",
        item.images ? ` images="${item.images}"` : "",
        item.stopReason ? ` stopped="${attribute(item.stopReason)}"` : "",
      ].join("");
      lines.push(`<turn role="${item.role}"${at}${after}${extra}>`, body(item.text), "</turn>");
    } else if (item.type === "compaction") {
      lines.push(`<compaction${at}${after}/>`);
    } else if (item.type === "branch") {
      const discarded = item.summarized ? ` summarized="true"` : ` discarded-messages="${item.discardedMessages}"`;
      lines.push(`<branch${at}${after}${discarded}/>`);
    } else {
      lines.push(`<gap reason="${item.reason}" count="${item.count}"${at}${after}/>`);
    }
  }
  lines.push("</previous-dialogue>");
  return lines.join("\n");
}
