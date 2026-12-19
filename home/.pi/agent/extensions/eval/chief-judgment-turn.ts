// What the user would see of one eval turn: every visible text block the
// model wrote, in order, across every assistant message and step, before its
// tool calls included. The Agent SDK can split one assistant reply into
// several messages, one per content block, so no message stands for the
// whole turn. Nothing is filtered.
export type SdkMessage = { type: string; message?: { content?: Array<{ type: string; text?: string; name?: string }> } };

export function collectTurn() {
  const texts: string[] = [];
  let yielded = false;
  return {
    // Takes each SDK message in order; returns true once the turn has ended
    // with yield_turn, as Pi's terminating tool ends it.
    add(message: SdkMessage): boolean {
      if (message.type !== "assistant") return yielded;
      for (const block of message.message?.content ?? []) {
        if (block.type === "text" && block.text?.trim()) texts.push(block.text);
        if (block.type === "tool_use" && String(block.name).endsWith("yield_turn")) yielded = true;
      }
      return yielded;
    },
    get text(): string {
      return texts.join("\n\n");
    },
    get yielded(): boolean {
      return yielded;
    },
  };
}
