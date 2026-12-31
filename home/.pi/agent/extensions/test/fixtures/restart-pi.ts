// Loaded beside restart/ in the real Pi processes of restart.test.ts: a model
// that does what the last user message says, and a log of what happens.
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { recordSubscriptionLimit } from "../../claude-bridge/src/rate-limit.ts";
import { addRestartLines, restartOf } from "../../restart/record.ts";

const log = (event: string, data: object = {}) =>
  appendFileSync(process.env.RESTART_TEST_LOG!, `${JSON.stringify({ event, pid: process.pid, ...data })}\n`);

export default function restartPi(pi: ExtensionAPI): void {
  // Only a claude-bridge model has usage limits that end by themselves.
  for (const provider of ["fake", "claude-bridge"]) pi.registerProvider(provider, {
    api: "fake", apiKey: "offline", baseUrl: "http://127.0.0.1:1",
    models: [{ id: "fake", name: "fake", input: ["text"], reasoning: false, contextWindow: 128_000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const answer: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
        content: [], stopReason: "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const messages = context.messages.filter((message) => message.role !== "system").map((message) => ({
        role: message.role,
        text: typeof message.content === "string" ? message.content : message.content
          .map((block) => block.type === "text" ? block.text : block.type === "toolCall" ? JSON.stringify(block.arguments) : "").join(""),
      }));
      log("request", { messages });
      const last = messages.at(-1)!.text;
      // Typed, or in a message another extension sent.
      if (/^hang$/m.test(last)) {
        options?.signal?.addEventListener("abort", () =>
          stream.push({ type: "error", reason: "aborted", error: { ...answer, stopReason: "aborted", errorMessage: "Operation aborted" } }));
      } else if (last === "limit") {
        const error: AssistantMessage = { ...answer, stopReason: "error", errorMessage: "Claude quota exceeded — rate limit" };
        recordSubscriptionLimit(error, { status: "rejected", rateLimitType: "five_hour", resetsAt: Math.ceil(Date.now() / 1000) + 60 });
        stream.push({ type: "error", reason: "error", error });
      } else if (last.startsWith("run ") || last.startsWith("review ")) {
        const call: { name: string; arguments: Record<string, string> } = last.startsWith("run ")
          ? { name: "bash", arguments: { command: last.slice(4) } }
          : { name: "run_code_review", arguments: { taskContext: last.slice(7) } };
        const message: AssistantMessage = { ...answer, stopReason: "toolUse",
          content: [{ type: "toolCall", id: `call-${Date.now()}`, ...call }] };
        stream.push({ type: "done", reason: "toolUse", message });
      } else {
        stream.push({ type: "done", reason: "stop", message: { ...answer, content: [{ type: "text", text: "answered" }] } });
      }
      return stream;
    },
  });

  // Loaded before restart/, this starts a run before restart/ hears session_start.
  const start = process.env.RESTART_TEST_STARTS;
  const running = new Promise<void>((resolve) => pi.on("message_end", () => resolve()));
  const lines = process.env.RESTART_TEST_LINES;
  if (lines) addRestartLines(pi, () => [lines]);
  pi.on("session_start", async (event, ctx) => {
    log("start", { reason: event.reason, session: ctx.sessionManager.getSessionId(), restart: restartOf(ctx.sessionManager) });
    if (!start) return;
    pi.sendMessage({ customType: "mail", content: start, display: true }, { triggerTurn: true });
    await running;
  });
  pi.on("resources_discover", () => log("opened"));
  pi.on("agent_settled", async (_event, ctx) => {
    log("settled", { restart: restartOf(ctx.sessionManager) });
    if (process.env.RESTART_TEST_SLOW_SETTLE) await new Promise((resolve) => setTimeout(resolve, 60_000));
  });
  pi.on("session_shutdown", (event, ctx) => log("shutdown", { reason: event.reason, restart: restartOf(ctx.sessionManager) }));
}
