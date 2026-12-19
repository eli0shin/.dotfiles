import assert from "node:assert/strict";
import test from "node:test";

import { collectTurn, type SdkMessage } from "../eval/chief-judgment-turn.ts";

const text = (value: string): SdkMessage => ({ type: "assistant", message: { content: [{ type: "text", text: value }] } });
const toolUse = (name: string): SdkMessage => ({ type: "assistant", message: { content: [{ type: "tool_use", name }] } });
const result: SdkMessage = { type: "user", message: { content: [{ type: "tool_result" }] } };

test("the eval scores everything the turn showed: a preamble before a tool-only yield is not silence", () => {
  const turn = collectTurn();
  for (const message of [text("Quick note: the FFS report landed."), toolUse("mcp__chief__yield_turn")]) turn.add(message);
  assert.equal(turn.yielded, true);
  assert.equal(turn.text, "Quick note: the FFS report landed.");
});

test("text from earlier steps, before and between tool calls, stays in the turn", () => {
  const turn = collectTurn();
  const messages = [text("Let me check the meeting."), toolUse("mcp__chief__read"), result, text("Sam will review it."), toolUse("mcp__chief__message_session"), result, text("Told the orchestrator.")];
  for (const message of messages) turn.add(message);
  assert.equal(turn.yielded, false);
  assert.equal(turn.text, "Let me check the meeting.\n\nSam will review it.\n\nTold the orchestrator.");
});

test("a yield with no text anywhere in the turn is silent, and text in the yielding message counts", () => {
  const silent = collectTurn();
  for (const message of [toolUse("mcp__chief__read"), result, toolUse("mcp__chief__yield_turn")]) silent.add(message);
  assert.deepEqual([silent.yielded, silent.text], [true, ""]);
  const mixed = collectTurn();
  mixed.add({ type: "assistant", message: { content: [{ type: "text", text: "Nothing new." }, { type: "tool_use", name: "mcp__chief__yield_turn" }] } });
  assert.deepEqual([mixed.yielded, mixed.text], [true, "Nothing new."]);
});
