import { execFile } from "node:child_process";
import { appendFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Feed } from "./feed.ts";

// Serves this session's messages to Horde's chat view. Everything it does is in feed.ts; this connects it to Pi and
// to the terminal's label, which is how Horde finds it.

export const CHAT_LABEL = "dotfiles.pi_chat";
const LABEL_TRIES = 5;
const LOG_MAX_BYTES = 256 * 1024;

const chatFolder = () => join(homedir(), ".local", "state", "pi-chat");

/** Mistakes go to a file: on Pi's screen they would be in the way of the work. */
function report(error: unknown): void {
  const path = join(chatFolder(), "errors.log");
  if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX_BYTES) return;
  appendFileSync(path, `${new Date().toISOString()} ${process.pid} ${error instanceof Error ? error.stack : String(error)}\n`, { mode: 0o600 });
}

const hcLabel = (terminal: string, value: string): Promise<boolean> => new Promise((resolve) => {
  try {
    execFile("hc", ["label", terminal, `${CHAT_LABEL}=${value}`], { timeout: 5000 }, (error) => resolve(!error));
  } catch { resolve(false); }
});

export default function chatFeed(pi: ExtensionAPI): void {
  const terminal = process.env.HC_TERMINAL_ID;
  if (!terminal) return;
  let feed: Feed | undefined;
  let labelling: Promise<void> = Promise.resolve();

  function start(ctx: ExtensionContext): void {
    const own: Feed = new Feed({
      session: ctx.sessionManager,
      isIdle: () => ctx.isIdle(),
      abort: () => ctx.abort(),
      hasPendingMessages: () => ctx.hasPendingMessages(),
      send: (text) => pi.sendUserMessage(text, { deliverAs: "steer", expandPromptTemplates: false }),
      oneAtATime: () => pi.getSettings().steeringMode !== "all",
    }, {
      folder: chatFolder(),
      report,
      label: (value) => {
        // herdr-core may be restarting.
        const attempt = async (tries: number): Promise<void> => {
          if (feed !== own || await hcLabel(terminal!, value) || tries <= 1) return;
          await new Promise((resolve) => { setTimeout(resolve, 2000).unref(); });
          return attempt(tries - 1);
        };
        labelling = attempt(LABEL_TRIES);
        return Promise.resolve();
      },
    });
    feed = own;
    void own.start();
  }

  pi.on("session_start", (_event, ctx) => {
    try {
      feed?.stop();
      feed = undefined;
      // Headless modes share the terminal of the Pi that started them.
      if (ctx.mode === "tui") start(ctx);
    } catch (error) { try { report(error); } catch { /* The chat is off; Pi goes on. */ } }
  });
  pi.on("session_shutdown", async (event) => {
    if (!feed) return;
    feed.stop();
    feed = undefined;
    // A label still on its way would land on top of the next feed's. Pi waits for this.
    await Promise.race([labelling, new Promise((resolve) => { setTimeout(resolve, 1000).unref(); })]);
    // For the other reasons the next feed sets it.
    if (event.reason === "quit") await hcLabel(terminal, "");
  });

  pi.on("message_start", (event) => { feed?.safely(() => feed!.messageStarted(event.message)); });
  pi.on("message_update", (event) => {
    feed?.safely(() => feed!.messageUpdated(event.message, event.assistantMessageEvent.type === "text_end"));
  });
  pi.on("message_end", (event) => {
    const message = feed?.safely(() => feed!.messageEnded(event.message));
    return message ? { message: message as typeof event.message } : undefined;
  });
  pi.on("turn_end", async (event) => { await feed?.safely(() => feed!.turnEnded(event.outcome)); });
  pi.on("agent_start", () => { feed?.safely(() => feed!.runStarted()); });
  pi.on("agent_settled", () => { feed?.safely(() => feed!.runSettled()); });
  pi.on("session_compact_failed", (event) => {
    feed?.safely(() => feed!.compactionEnded(event.aborted ? undefined : event.errorMessage));
  });
  pi.on("session_compact", () => { feed?.safely(() => feed!.compactionEnded()); });
  const changed = () => { feed?.safely(() => feed!.changed()); };
  pi.on("before_agent_start", changed);
  pi.on("session_before_compact", changed);
  pi.on("session_before_tree", changed);
  pi.on("session_tree", changed);
}
