import { CustomMessageComponent, parseSkillBlock, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { collapsibleLabel, countActivity, hcNotice, isFailure, isSpoken, isThought, messageRenderer, toolKind, type ActivityKind } from "../compact-activity/rules.ts";
import { pictureSize } from "./pictures.ts";
import { cut, head, plain, textOf } from "./text.ts";

// The conversation as the chat shows it: messages in full and everything else as groups, by the rules the terminal's
// own groups follow (compact-activity/rules.ts). What each kind and field means is in the chat protocol, sections 6
// and 8; the names are short because every one of them goes to a phone.

const USER_MAX = 20_000;
const LINE_MAX = 500;
const CALL_MAX = 600;
const ROW_MAX = 1500;
const FULL_MAX = 1_000_000;
const OPEN_ROWS = 40;
const OPEN_UNITS = 24_000;

export type Picture = { d: string; w: number; h: number };
export type Item = { d: string; k: "u" | "a" | "g" | "z" | "n"; x?: string; xa?: number; from?: number; n?: string; sk?: string;
  c?: number; r?: number; e?: number; m?: number; tk?: number; o?: 1; p?: Picture[] };
export type Row = { d: string; k: "t" | "h" | "m" | "f"; t?: string; x: string; xa?: number; o?: string; oa?: number;
  df?: 1; er?: 1; run?: 1; p?: Picture[] };
type Full = { x: string; xa?: number; o?: string; oa?: number };

type Block = { type: string; text?: string; thinking?: string; name?: string; id?: string; arguments?: Record<string, unknown>;
  data?: string; mimeType?: string };
type Result = { content?: string | Block[]; details?: { diff?: unknown }; isError?: boolean; toolName?: string; toolCallId?: string };
type Message = Result & { role: string; stopReason?: string; errorMessage?: string; command?: string; output?: string; hordeId?: string };
type Member = { d: string; kind: ActivityKind; entry: SessionEntry; block?: Block; title?: string; text?: string;
  result?: Result; pictures: Picture[] };
type Placed = { item: Item; /** The last entry it's made of, as a place in the conversation. */ last: number; members: Member[] };

/** How a custom message folds in the terminal: its title, or undefined when it stands on its own. */
export function foldedTitle(entry: { customType: string; content: unknown; details?: unknown }): string | undefined {
  const renderer = messageRenderer(entry.customType);
  if (!renderer) return undefined;
  // Only the title is looked at, so a long message isn't drawn whole for it.
  const content = head(textOf(entry.content as never), 200);
  return collapsibleLabel(new CustomMessageComponent({ role: "custom", customType: entry.customType, content, display: true,
    details: entry.details, timestamp: 0 }, renderer));
}

/** What a custom message that doesn't fold says, as its own renderer draws it. */
function drawn(entry: { customType: string; content: unknown; details?: unknown }): string {
  const text = plain(textOf(entry.content as never)).trim();
  const renderer = messageRenderer(entry.customType);
  if (!renderer) return text || entry.customType;
  const lines = new CustomMessageComponent({ role: "custom", customType: entry.customType, content: entry.content as never,
    display: true, details: entry.details, timestamp: 0 }, renderer).render(10_000);
  return lines.map((line) => stripTerminalSequences(line).trim()).join("\n").trim() || text || entry.customType;
}

const message = (entry: SessionEntry): Message | undefined => entry.type === "message" ? entry.message as unknown as Message : undefined;

/** One conversation. It only reads what was added since last time, unless `/tree` moved it to another branch. */
export class Conversation {
  list: Placed[] = [];
  private entries: SessionEntry[] = [];
  private places = new Map<string, number>();
  private byId = new Map<string, number>();
  private open?: Placed;
  /** Calls that have no result yet. */
  private calls = new Map<string, { member: Member; group: Placed }>();
  private record: { getEntry(id: string): SessionEntry | undefined; getLeafId(): string | null };

  constructor(record: { getEntry(id: string): SessionEntry | undefined; getLeafId(): string | null }) { this.record = record; }

  get leaf(): string | undefined { return this.entries.at(-1)?.id; }
  /** An entry's place, or undefined when it isn't in this conversation. */
  place(entry: string): number | undefined { return this.places.get(entry); }
  entryAt(place: number): SessionEntry | undefined { return this.entries[place]; }

  /** Brings it up to the record's current end. */
  update(): void {
    const leaf = this.record.getLeafId() ?? undefined;
    if (leaf === this.leaf) return;
    const added: SessionEntry[] = [];
    let entry = leaf === undefined ? undefined : this.record.getEntry(leaf);
    while (entry && entry.id !== this.leaf) {
      added.push(entry);
      entry = entry.parentId ? this.record.getEntry(entry.parentId) : undefined;
    }
    if (!entry) {
      this.list = []; this.entries = []; this.open = undefined;
      this.places.clear(); this.byId.clear(); this.calls.clear();
    }
    for (const each of added.reverse()) {
      this.places.set(each.id, this.entries.length);
      this.entries.push(each);
      // One entry that can't be read costs itself, not the conversation.
      try { this.add(each); } catch { /* Shown as nothing, like any entry the chat doesn't know. */ }
    }
  }

  item(d: string): number | undefined { return this.byId.get(d); }
  /** The place of the first entry an item is made of. */
  start(at: number): number {
    const { d } = this.list[at].item;
    return this.places.get(d) ?? this.places.get(d.replace(/\.[^.]*$/, "")) ?? 0;
  }

  private alone(item: Item): void {
    this.open = undefined;
    this.byId.set(item.d, this.list.length);
    this.list.push({ item, last: this.entries.length - 1, members: [] });
  }

  private join(member: Omit<Member, "pictures" | "entry">): { member: Member; group: Placed } {
    const joined: Member = { ...member, entry: this.entries.at(-1)!, pictures: [] };
    const group = this.open ??= { item: { d: member.d, k: "g" }, last: 0, members: [] };
    group.members.push(joined);
    this.recount(group);
    return { member: joined, group };
  }

  /** A group the terminal shows nothing for isn't in the list yet. It's the newest, so its place is the end. */
  private recount(group: Placed): void {
    group.last = this.entries.length - 1;
    const counts = countActivity(group.members.map((member) => member.kind));
    if (!counts) return;
    const pictures = group.members.flatMap((member) => member.pictures);
    group.item = { d: group.item.d, k: "g", ...(counts.commands ? { c: counts.commands } : {}), ...(counts.reads ? { r: counts.reads } : {}),
      ...(counts.edits ? { e: counts.edits } : {}), ...(counts.messages ? { m: counts.messages } : {}), ...(pictures.length ? { p: pictures } : {}) };
    if (this.byId.has(group.item.d)) return;
    this.byId.set(group.item.d, this.list.length);
    this.list.push(group);
  }

  private pictures(entry: string, content: unknown): Picture[] {
    return Array.isArray(content) ? content.flatMap((block: Block, at) => block?.type === "image" && typeof block.data === "string"
      ? [{ d: `${entry}.${at}`, ...pictureSize(block.data) }] : []) : [];
  }

  private add(entry: SessionEntry): void {
    if (entry.type === "compaction") return this.alone({ d: entry.id, k: "z", tk: entry.tokensBefore ?? 0 });
    if (entry.type === "branch_summary") {
      if (entry.summary) this.alone({ d: entry.id, k: "n", x: "Summary of another branch", o: 1 });
      return;
    }
    if (entry.type === "custom_message") {
      if (!entry.display) return;
      const title = foldedTitle(entry);
      if (title !== undefined) this.join({ d: entry.id, kind: "message", title, text: plain(textOf(entry.content as never)) });
      else {
        const { x, xa } = cut(drawn(entry), LINE_MAX, "x");
        this.alone({ d: entry.id, k: "n", x, ...(xa ? { o: 1 as const } : {}) });
      }
      return;
    }
    const said = message(entry);
    if (!said) return;
    if (said.role === "bashExecution") {
      return this.alone({ d: entry.id, k: "n", x: head(plain(`$ ${said.command ?? ""}`), LINE_MAX), o: 1 });
    }
    if (said.role === "user") return this.addUser(entry, said);
    if (said.role === "assistant") return this.addReply(entry, said);
    if (said.role === "toolResult") this.addResult(entry, said);
  }

  private addUser(entry: SessionEntry, said: Message): void {
    const text = textOf(said.content, "");
    const notice = hcNotice(text);
    if (notice !== undefined) { this.join({ d: entry.id, kind: "message", title: "hc", text: plain(notice) }); return; }
    const skill = parseSkillBlock(text);
    const pictures = this.pictures(entry.id, said.content);
    if (!text && !pictures.length) return; // The terminal shows nothing either.
    this.alone({ d: entry.id, k: "u", ...cut(skill ? skill.userMessage ?? "" : text, USER_MAX, "x"), ...(skill ? { sk: skill.name } : {}),
      ...(pictures.length ? { p: pictures } : {}), ...(typeof said.hordeId === "string" ? { n: said.hordeId } : {}) });
  }

  private addReply(entry: SessionEntry, said: Message): void {
    const blocks = Array.isArray(said.content) ? said.content : [];
    // Pi draws a reply's texts and thoughts first, and then its calls.
    blocks.forEach((block, at) => {
      const d = `${entry.id}.${at}`;
      if (isSpoken(block)) this.alone({ d, k: "a", x: block.text!.toWellFormed() });
      else if (isThought(block)) this.join({ d, kind: "thought", block });
    });
    blocks.forEach((block, at) => {
      if (block.type !== "toolCall") return;
      const joined = this.join({ d: `${entry.id}.${at}`, kind: toolKind(block.name ?? ""), block });
      if (block.id) this.calls.set(block.id, joined);
    });
    if (isFailure(said.stopReason ?? "")) this.join({ d: `${entry.id}.e`, kind: "notice", text: plain(said.errorMessage || said.stopReason!) });
  }

  private addResult(entry: SessionEntry, said: Message): void {
    const call = this.calls.get(said.toolCallId ?? "");
    if (!call) return;
    this.calls.delete(said.toolCallId!);
    call.member.result = said;
    call.member.pictures = this.pictures(entry.id, said.content);
    this.recount(call.group);
  }

  // ---- What's inside

  private whole(member: Member): { x: string; o?: string; df?: 1 } {
    const { block, result } = member;
    if (member.kind === "thought") return { x: plain(block?.thinking ?? "") };
    if (!block) return { x: member.text ?? "" };
    const args = block.arguments ?? {};
    const x = plain(typeof args.command === "string" ? args.command : typeof args.path === "string" ? args.path : JSON.stringify(args));
    if (!result) return { x };
    if (block.name === "edit" && typeof result.details?.diff === "string" && result.details.diff) return { x, o: plain(result.details.diff), df: 1 };
    if (block.name === "write" && !result.isError && typeof args.content === "string") return { x, o: plain(args.content) };
    return { x, o: plain(textOf(result.content)) };
  }

  private row(member: Member): Row {
    const { x, o, df } = this.whole(member);
    const { d, block, result, pictures } = member;
    if (member.kind === "thought") return { d, k: "h", ...cut(x, ROW_MAX, "x") };
    if (member.kind === "notice") return { d, k: "f", ...cut(x, ROW_MAX, "x") };
    if (member.kind === "message") return { d, k: "m", t: head(member.title ?? "", LINE_MAX), ...cut(x, ROW_MAX, "x") };
    return { d, k: "t", t: head(block?.name ?? "", LINE_MAX), ...cut(x, CALL_MAX, "x"), ...(o === undefined ? { run: 1 as const } : cut(o, ROW_MAX, "o")),
      ...(df ? { df } : {}), ...(result?.isError ? { er: 1 as const } : {}), ...(pictures.length ? { p: pictures } : {}) };
  }

  /** A group's rows, from `from` on: as many as fit, at least one. Undefined when there's no such group or row. */
  rows(d: string, from?: string): { r: Row[]; more?: 1 } | undefined {
    const at = this.byId.get(d);
    const members = at === undefined ? [] : this.list[at].members;
    const start = from === undefined ? 0 : members.findIndex((member) => member.d === from);
    if (!members.length || start < 0) return undefined;
    const r: Row[] = [];
    let units = 0;
    for (const member of members.slice(start)) {
      const row = this.row(member);
      units += row.x.length + (row.o?.length ?? 0);
      if (r.length && (r.length === OPEN_ROWS || units > OPEN_UNITS)) return { r, more: 1 };
      r.push(row);
    }
    return { r };
  }

  /** All of one message, line or row. */
  full(d: string): Full | undefined {
    const entry = this.entries[this.places.get(d) ?? this.places.get(d.replace(/\.[^.]*$/, "")) ?? -1];
    if (!entry) return undefined;
    const say = (x: string, o?: string): Full => ({ ...cut(x, FULL_MAX, "x"), ...(o === undefined ? {} : cut(o, FULL_MAX, "o")) });
    for (const placed of this.around(this.places.get(entry.id)!)) {
      const member = placed.members.find((each) => each.d === d);
      if (member) { const { x, o } = this.whole(member); return say(x, o); }
      if (placed.item.d !== d) continue;
      if (placed.item.k === "a") return say(placed.item.x ?? "");
      if (entry.type === "compaction" || entry.type === "branch_summary") return say(plain(entry.summary));
      if (entry.type === "custom_message") return say(drawn(entry));
      const said = message(entry);
      if (said?.role === "bashExecution") return say(plain(said.command ?? ""), plain(said.output ?? ""));
      const text = textOf(said?.content, "");
      const skill = parseSkillBlock(text);
      return say(skill ? skill.userMessage ?? "" : text);
    }
    return undefined;
  }

  /** The items the entry at `place` can be in: theirs is the first that ends there or later, and the ones right after. */
  private around(place: number): Placed[] {
    const start = this.list.findIndex((placed) => placed.last >= place);
    return start < 0 ? [] : this.list.slice(start);
  }

  /** Every picture, in order. */
  get originals(): { d: string; key: object; data: string; mimeType: string }[] {
    return this.list.flatMap((placed) => placed.item.p ?? []).flatMap(({ d }) => {
      const block = this.picture(d);
      return block ? [{ d, key: block, data: block.data, mimeType: block.mimeType ?? "" }] : [];
    });
  }

  picture(d: string): { data: string; mimeType?: string } | undefined {
    const [, id, at] = /^(.*)\.(\d+)$/.exec(d) ?? [];
    const entry = id === undefined ? undefined : this.entries[this.places.get(id) ?? -1];
    const content = entry && message(entry)?.content;
    const block = Array.isArray(content) ? content[Number(at)] : undefined;
    return block?.type === "image" && typeof block.data === "string" ? block as { data: string; mimeType?: string } : undefined;
  }
}
