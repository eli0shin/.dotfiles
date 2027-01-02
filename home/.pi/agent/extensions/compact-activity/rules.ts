import { CustomMessageComponent, type ExtensionAPI, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component } from "@earendil-works/pi-tui";

// What counts as a group of activity, and how it's counted. The terminal (index.ts) and Horde's chat view
// (../chat-feed/) both take it from here, so the two always agree.

/** Notices are errors and warnings: kept in the details, never counted. */
export type ActivityKind = "command" | "read" | "edit" | "message" | "thought" | "notice";
export type ActivityCounts = { commands: number; reads: number; edits: number; messages: number };

export function toolKind(toolName: string): ActivityKind {
  if (toolName === "read") return "read";
  return toolName === "edit" || toolName === "write" ? "edit" : "command";
}

/** Undefined when nothing in the group is counted: the group then stays silent. */
export function countActivity(kinds: readonly ActivityKind[]): ActivityCounts | undefined {
  const count = (kind: ActivityKind) => kinds.filter((each) => each === kind).length;
  const counts = { commands: count("command"), reads: count("read"), edits: count("edit"), messages: count("message") };
  return counts.commands || counts.reads || counts.edits || counts.messages ? counts : undefined;
}

type Block = { type: string; text?: string; thinking?: string };
/** A thought that joins the group. */
export const isThought = (block: Block): boolean => block.type === "thinking" && Boolean(block.thinking?.trim());
/** Text that stands on its own and ends the group before it. */
export const isSpoken = (block: Block): boolean => block.type === "text" && Boolean(block.text?.trim());
/** A reply that failed, was stopped or was cut off: its notice joins the group. */
export const isFailure = (stopReason: string): boolean => ["error", "aborted", "length"].includes(stopReason);

// herdr-core delivers its notices (a terminal exited, a message from another
// terminal, ...) as plain user messages wrapped in <hc>…</hc>; a message from
// another terminal names its sender, <hc from="t2y5">…</hc>. Only messages made
// wholly of such notices count; anything else the user typed stays as it is.
const HC_OPEN = String.raw`<hc((?:\s+[\w-]+="[^"]*")*)\s*>`;
const HC_TAG = String.raw`(?:<hc(?:\s[^>]*)?>|<\/hc>)`;
const HC_NOTICE = new RegExp(String.raw`^\s*(?:${HC_OPEN}(?:(?!${HC_TAG})[\s\S])*<\/hc>\s*)+$`);
const HC_PARTS = new RegExp(String.raw`${HC_OPEN}([\s\S]*?)<\/hc>`, "g");

/** What a user message made only of herdr-core's notices says, with who sent each: "from t2y5" leads its text. */
export function hcNotice(text: string): string | undefined {
  if (!HC_NOTICE.test(text)) return undefined;
  return [...text.matchAll(HC_PARTS)].map(([, attributes, body]) => {
    const header = [...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => `${name} ${value}`)
      .join(" · ");
    return header ? `${header}\n${body.trim()}` : body.trim();
  }).join("\n\n");
}

// A custom message is collapsible when its renderer draws a "▸ label" title
// collapsed and "▾ label" expanded (PR watch, code review, ...). They join the
// surrounding activity group. Messages that render the same either way, or use
// Pi's default box, stay visible on their own.
const WIDE = 10_000;
const labels = new WeakMap<CustomMessageComponent, string | null>();

function titleLabel(component: CustomMessageComponent, marker: "▸" | "▾"): string | undefined {
  const title = component.render(WIDE).map((line) => stripTerminalSequences(line).trim()).find(Boolean);
  return title?.startsWith(`${marker} `) ? title.slice(2) : undefined;
}

/** The title a collapsible custom message folds to, or undefined when it doesn't fold. */
export function collapsibleLabel(component: Component): string | undefined {
  if (!(component instanceof CustomMessageComponent)) return undefined;
  const expanded = (component as unknown as { _expanded?: unknown })._expanded;
  if (typeof expanded !== "boolean") return undefined;
  let label = labels.get(component);
  if (label === undefined) {
    // Probe both states once; the label does not depend on expansion.
    component.setExpanded(false);
    const collapsed = titleLabel(component, "▸");
    component.setExpanded(true);
    label = collapsed !== undefined && collapsed === titleLabel(component, "▾") ? collapsed : null;
    component.setExpanded(expanded);
    labels.set(component, label);
  }
  return label ?? undefined;
}

// Pi doesn't say how another extension draws its messages, and only the ones on screen carry their renderer. The chat
// needs the older ones too, so renderers registered through here can be looked up. Each extension gets its own copy of
// this module, hence globalThis.
const RENDERERS = Symbol.for("dotfiles.message_renderers");
function renderers(): Map<string, MessageRenderer<any>> {
  const shared = globalThis as { [RENDERERS]?: Map<string, MessageRenderer<any>> };
  return shared[RENDERERS] ??= new Map();
}

/** Registers a custom message's renderer with Pi, and lets Horde's chat fold the message as the terminal does. */
export function registerMessageRenderer<T = unknown>(pi: Pick<ExtensionAPI, "registerMessageRenderer">, customType: string,
  renderer: MessageRenderer<T>): void {
  pi.registerMessageRenderer(customType, renderer);
  renderers().set(customType, renderer);
}

export const messageRenderer = (customType: string): MessageRenderer | undefined => renderers().get(customType);
