// Loaded beside chat-feed/ in the real Pi processes of chat-feed-pi.test.ts: a model that does what the last user
// message says, and commands for what Pi otherwise asks about in a dialog.
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";

const log = (event: string, data: object = {}) =>
  appendFileSync(process.env.CHAT_TEST_LOG!, `${JSON.stringify({ event, pid: process.pid, ...data })}\n`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default function chatFeedPi(pi: ExtensionAPI): void {
  pi.registerProvider("fake", {
    api: "fake", apiKey: "offline", baseUrl: "http://127.0.0.1:1",
    models: [{ id: "fake", name: "fake", input: ["text", "image"], reasoning: false, contextWindow: 128_000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context, options) {
      const stream = createAssistantMessageEventStream();
      const answer: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), content: [], stopReason: "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const messages = context.messages.filter((message) => message.role !== "system");
      const at = messages.findLastIndex((message) => message.role === "user");
      const content = messages[at]?.content;
      const asked = typeof content === "string" ? content : (content ?? []).map((block) => block.type === "text" ? block.text : "").join("");
      log("request", { asked });
      const say = async (words: number, name: string) => {
        const block = { type: "text" as const, text: "" };
        answer.content.push(block);
        const contentIndex = answer.content.length - 1;
        stream.push({ type: "text_start", contentIndex, partial: answer });
        for (let word = 0; word < words && !options?.signal?.aborted; word++) {
          const delta = `${name}${word} `;
          block.text += delta;
          stream.push({ type: "text_delta", contentIndex, delta, partial: answer });
          await sleep(10);
        }
        stream.push({ type: "text_end", contentIndex, content: block.text, partial: answer });
      };
      const run = async () => {
        stream.push({ type: "start", partial: answer });
        if (asked === "fail" || asked.includes("Additional focus: fail")) {
          stream.push({ type: "error", reason: "error", error: { ...answer, stopReason: "error", errorMessage: "no such luck" } });
          return;
        }
        if (asked === "work" && at === messages.length - 1) {
          await say(60, "before");
          answer.content.push({ type: "toolCall", id: `call-${Date.now()}`, name: "bash", arguments: { command: "sleep 1; echo done" } });
          answer.stopReason = "toolUse";
        } else if (asked === "readpic" && at === messages.length - 1) {
          answer.content.push({ type: "toolCall", id: `call-${Date.now()}`, name: "read", arguments: { path: "shot.png" } });
          answer.stopReason = "toolUse";
        } else if (asked === "hang") while (!options?.signal?.aborted) await sleep(10);
        else await say(asked === "long" || asked === "work" ? 120 : 3, "word");
        if (options?.signal?.aborted) {
          stream.push({ type: "error", reason: "aborted", error: { ...answer, stopReason: "aborted", errorMessage: "aborted" } });
        } else stream.push({ type: "done", reason: answer.stopReason === "toolUse" ? "toolUse" : "stop", message: answer });
      };
      void run();
      return stream;
    },
  });
  pi.registerCommand("test-tree", { handler: async (_args, ctx) => {
    await ctx.navigateTree(ctx.sessionManager.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "user")[1].id);
    log("moved");
  } });
  pi.registerCommand("test-fork", { handler: async (_args, ctx) => {
    await ctx.fork(ctx.sessionManager.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "user").at(-1)!.id);
  } });
  pi.registerCommand("test-resume", { handler: async (path, ctx) => { await ctx.switchSession(path); } });
  pi.on("session_start", (event, ctx) => log("start", { reason: event.reason, session: ctx.sessionManager.getSessionId(), file: ctx.sessionManager.getSessionFile() }));
  pi.on("session_compact", () => log("compacted"));
  pi.on("session_compact_failed", () => log("not compacted"));
  pi.on("agent_settled", () => log("settled"));
  pi.on("session_shutdown", (event) => log("shutdown", { reason: event.reason }));
}
