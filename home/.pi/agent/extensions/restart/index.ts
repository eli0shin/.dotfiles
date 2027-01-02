// Continues a run that a restart cut off (docs/agents/restart.md).
import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Text } from "@earendil-works/pi-tui";
import { registerMessageRenderer } from "../compact-activity/rules.ts";
import {
  forgetRestart, markEnding, openSession, recordIdle, recordRestart, recordRun, removeRecord, restartLines, type Restart, type UnfinishedCall,
} from "./record.ts";

const MESSAGE_TYPE = "restart-notice";
// The whole call is in the conversation already. This is enough to tell which one it was.
const MAX_ARGUMENTS = 500;
// What Pi itself takes for a terminal that is gone.
const LOST_TERMINAL = new Set(["EIO", "EPIPE", "ENOTCONN", "ENOTTY"]);

function describeCall({ name, arguments: args }: UnfinishedCall): string {
  const text = JSON.stringify(args);
  return `- ${name} ${text.length > MAX_ARGUMENTS ? `${text.slice(0, MAX_ARGUMENTS)}…` : text}`;
}

function notice(restart: Restart, lines: string[], startsTurn: boolean): string {
  const at = new Date(restart.at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "long" });
  const text = [
    `Pi was cut off ${restart.exact ? "at" : "some time after"} ${at}: the machine restarted, the terminal closed, or Pi died. It is running again now.`,
  ];
  if (restart.run) {
    text.push("You were in the middle of a run, which did not finish.");
    if (restart.run.unfinished.length > 0) {
      text.push([
        "These tool calls had no result yet. Each may or may not have finished, so check before you repeat one:",
        ...restart.run.unfinished.map(describeCall),
      ].join("\n"));
    }
  }
  if (lines.length > 0) text.push(lines.join("\n"));
  if (startsTurn && restart.run) text.push("Continue.");
  return `<restart-notice>\n${text.join("\n\n")}\n</restart-notice>`;
}

export default function restart(pi: ExtensionAPI): void {
  // The restart the agent hasn't heard about yet. Its record stays until the
  // run that carries the message starts, so losing Pi before then loses nothing.
  let untold: Restart | undefined;
  let running = false;
  let ending = false;
  let opened = false;
  // Whether Pi itself was started on this session, in the terminal it was cut off in.
  let reopened = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settling: ReturnType<typeof setInterval> | undefined;
  let stopListening = () => {};

  registerMessageRenderer(pi, MESSAGE_TYPE, (message, { expanded, outputPad }, theme) => {
    const box = new Box(outputPad, 0);
    box.addChild(new Text(theme.fg("customMessageLabel", `${expanded ? "▾" : "▸"} ${MESSAGE_TYPE}`), 0, 0));
    if (expanded) {
      box.addChild(new Markdown(String(message.content), 0, 0, getMarkdownTheme(), {
        color: (text) => theme.fg("customMessageText", text),
      }));
    }
    return box;
  });

  function message(ctx: ExtensionContext, restart: Restart, startsTurn: boolean) {
    return { customType: MESSAGE_TYPE, content: notice(restart, restartLines(pi, restart, ctx.sessionManager), startsTurn), display: true };
  }

  // session_shutdown has the same reason for a signal and for quitting, so
  // this hears what Pi hears. Its listeners run before Pi's, and so before
  // any extension hears that the run settled.
  function listen(ctx: ExtensionContext): void {
    const end = () => {
      if (ending) return;
      ending = true;
      if (ctx.isIdle()) running = false;
      if (!untold) recordRestart(ctx.sessionManager, running);
      markEnding(ctx.sessionManager);
    };
    const lost = (error: NodeJS.ErrnoException) => {
      if (LOST_TERMINAL.has(error.code ?? "")) end();
    };
    const signals = ["SIGTERM", "SIGHUP"] as const;
    const streams = [process.stdin, process.stdout, process.stderr];
    for (const signal of signals) process.prependListener(signal, end);
    for (const stream of streams) stream.prependListener("error", lost);
    stopListening = () => {
      for (const signal of signals) process.off(signal, end);
      for (const stream of streams) stream.off("error", lost);
    };
  }

  // Extensions hear session_start one after another, and one before this can
  // start a run there, as Chief mail does. So whichever event comes first opens the session.
  function open(ctx: ExtensionContext): void {
    if (opened || ctx.mode !== "tui" || !ctx.sessionManager.getSessionFile()) return;
    opened = true;
    untold = openSession(ctx.sessionManager);
    listen(ctx);
  }

  // An idle session hears about the restart only when an extension has lines about it.
  function forgetIfNothingToTell(ctx: ExtensionContext): void {
    if (!untold || untold.run || restartLines(pi, untold, ctx.sessionManager).length > 0) return;
    untold = undefined;
    forgetRestart(ctx.sessionManager);
  }

  pi.on("session_start", (event, ctx) => {
    open(ctx);
    reopened = event.reason === "startup" && untold?.terminal !== undefined && untold.terminal === process.env.HC_TERMINAL_ID;
  });

  // Pi asks for this once every extension's session_start is done, so each had
  // the chance to ask about the restart.
  pi.on("resources_discover", (_event, ctx) => {
    forgetIfNothingToTell(ctx);
    if (!untold || !reopened) return;
    // Pi draws the saved conversation right after this event. The turn comes after that.
    timer = setTimeout(() => {
      // A run that something else started carries the message instead.
      if (untold && ctx.isIdle()) pi.sendMessage(message(ctx, untold, true), { triggerTurn: true });
    }, 0);
  });

  pi.on("before_agent_start", (event, ctx) => {
    open(ctx);
    forgetIfNothingToTell(ctx);
    if (!untold || (event.messageType === "custom" && event.message.customType === MESSAGE_TYPE)) return;
    return { message: message(ctx, untold, false) };
  });

  pi.on("agent_start", (_event, ctx) => {
    open(ctx);
    clearInterval(settling);
    if (!opened || running || ending) return;
    running = true;
    untold = undefined;
    recordRun(ctx.sessionManager);
  });

  function settle(ctx: ExtensionContext): void {
    if (!ctx.isIdle()) return;
    clearInterval(settling);
    if (!running || ending) return;
    running = false;
    recordIdle(ctx.sessionManager);
  }

  // Extensions hear agent_settled one after another, and one before this can
  // take seconds, as PR Watch does for a worker. The run is over before that,
  // so this watches for it from the last sign of the run: a retry, compaction
  // or continuation can still follow agent_end.
  pi.on("agent_end", (_event, ctx) => {
    clearInterval(settling);
    if (running && !ending) settling = setInterval(() => settle(ctx), 20);
  });

  pi.on("agent_settled", (_event, ctx) => settle(ctx));

  pi.on("session_shutdown", (event, ctx) => {
    clearTimeout(timer);
    clearInterval(settling);
    stopListening();
    if (opened && !ending && !untold && event.reason !== "reload") removeRecord(ctx.sessionManager);
  });
}
