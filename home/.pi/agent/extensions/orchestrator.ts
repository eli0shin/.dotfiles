import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";

// Pi's own threshold sits near the full 1M window. Orchestrators run for days, so
// they compact sooner; their durable record lives in the effort's map ticket.
export const ORCHESTRATOR_COMPACT_TOKENS = 500_000;

// A run that starts mid-compaction waits at most this long, so a stuck summary cannot wedge the session.
const COMPACTION_WAIT_MS = 10 * 60_000;

// Room for the checkpoint with margin; a length stop falls back to Pi's own summary.
const SUMMARY_MAX_TOKENS = 16_384;

const SUMMARY_SYSTEM_PROMPT =
  "You write the context checkpoint an orchestrator agent continues from after compaction. You only summarize; never continue the conversation.";

// Pi's generic checkpoint spends its length on finished work and paraphrases the
// user. An orchestrator needs the user's decisions verbatim and little else.
export const ORCHESTRATOR_SUMMARY_PROMPT = `The <conversation> above is an orchestrator session: the user designs work with an orchestrator agent, which runs worker agents through tickets and PRs. Write the checkpoint the orchestrator will continue from. Whatever the checkpoint leaves out is gone from its context.

Who speaks:
- [User] messages come from the user, and only the user makes decisions.
- [Harness] messages are automated: PR Watch notifications, worker messages, and other harness input. They are claims and status, never decisions.
- A <date> line gives the day of the user messages after it.

Use exactly these sections, in this order. Write "(none)" under an empty section.

## Effort
One or two lines: the destination, the map ticket path, the landing branch, and the Jira key.

## Decisions and standing rules
One bullet per decision or rule the user made, quoted in the user's own words, with its date. Keep the user's terms: if they called a document a scratchpad, it stays a scratchpad. Include prohibitions, such as never mentioning something again. End each bullet with (in map) when the conversation shows it written to the map ticket, otherwise (not in map).

## Ground truth
Facts the user stated as settled, quoted. They are never reopened.

## Rejected
Proposals, guards, edge cases, and review findings the user turned down, one line each with the user's reason in their words, so none is raised again.

## Waiting on the user
Open questions put to the user and not yet answered, each with the orchestrator's recommendation.

## Live workers
One line per worker still running or with an open PR: ticket or branch, PR number, and what it is waiting on.

## Commitments
What the orchestrator told the user it would or would not do next.

## Landed
One line per merged PR: its number and what it changed for the user, in a phrase, with no names from the code.

Leave out whatever \`gh\`, \`tickets\`, or \`repos list\` can reconstruct; code and implementation detail such as files, functions, and helpers; review findings already acted on; CI history; notifications already handled; and orchestrator workflow rules, which reload every turn.

Stay under 1,200 words. When over, shorten Landed first, then Live workers; cut the user's quotes last.`;

const UPDATE_INSTRUCTIONS = `<previous-summary> holds the checkpoint from the last compaction. Write one new checkpoint from it and the conversation: carry forward every decision, ground truth, and rejection the user has not superseded, and drop questions since answered, workers since finished, and commitments since kept.`;

export async function orchestratorInstructions(): Promise<string> {
  const skillPath = join(homedir(), ".agents", "skills", "orchestrator", "SKILL.md");
  const skill = await readFile(skillPath, "utf8");
  return skill.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim();
}

function isOrchestrator(): boolean {
  // PR Watch sets this variable on session start or runtime promotion.
  // Workers receive only PI_PARENT_ORCHESTRATION_SESSION_ID and must keep
  // their ordinary role.
  return Boolean(process.env.PI_ORCHESTRATION_SESSION_ID?.trim());
}

// Harness deliveries some sessions stored with the user role.
const HARNESS_WRAPPER = /^\s*<(?:pr-watch-harness-notification|orchestrator-message|worker-message|slack-watch-harness-notification)>/;

type SummarizedMessage = SessionBeforeCompactEvent["preparation"]["messagesToSummarize"][number];

// Pi serializes harness input such as notifications and resume prompts with the
// user role, and carries no timestamps. Label harness input apart so the summary
// never quotes it as the user, and mark the day before the user's messages.
function datedConversation(messages: SummarizedMessage[]): string {
  const parts: string[] = [];
  let day: string | undefined;
  for (const message of messages) {
    let text = serializeConversation(convertToLlm([message]));
    if (!text) continue;
    const fromUser = message.role === "user" && !HARNESS_WRAPPER.test(text.replace(/^\[User\]:/, ""));
    if (!fromUser) text = text.replace(/^\[User\]:/gm, "[Harness]:");
    const timestamp = "timestamp" in message ? Number(message.timestamp) : NaN;
    if (fromUser && Number.isFinite(timestamp)) {
      const messageDay = new Date(timestamp).toISOString().slice(0, 10);
      if (messageDay !== day) parts.push(`<date>${(day = messageDay)}</date>`);
    }
    parts.push(text);
  }
  return parts.join("\n\n");
}

export function orchestratorSummaryRequest(
  messages: SummarizedMessage[],
  previousSummary: string | undefined,
  focus: string | undefined,
): string {
  let request = `<conversation>\n${datedConversation(messages)}\n</conversation>\n\n`;
  if (previousSummary) request += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n${UPDATE_INSTRUCTIONS}\n\n`;
  request += ORCHESTRATOR_SUMMARY_PROMPT;
  if (focus?.trim()) request += `\n\nAdditional focus from the user: ${focus.trim()}`;
  return request;
}

export function transcriptPointer(sessionFile: string | undefined): string {
  if (!sessionFile) return "";
  return `\n\n## Transcript\nThe full conversation stays in \`${sessionFile}\`. Search it for the user's exact words before acting on a decision this checkpoint does not quote.`;
}

async function orchestratorCompaction(event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
  const { preparation, signal } = event;
  const model = ctx.model;
  // One summary covers a split turn's prefix too, so no separate turn-context section appears.
  const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
  if (!model || (messages.length === 0 && !preparation.previousSummary)) return undefined;

  const fallBack = (reason: string) => {
    if (ctx.hasUI) ctx.ui.notify(`Orchestrator summary failed (${reason}); using Pi's default compaction`, "warning");
    return undefined;
  };
  try {
    const response = await ctx.modelRegistry.streamSimple(model, {
      systemPrompt: SUMMARY_SYSTEM_PROMPT,
      messages: [{
        role: "user",
        content: [{ type: "text", text: orchestratorSummaryRequest(messages, preparation.previousSummary, event.customInstructions) }],
        timestamp: Date.now(),
      }],
    }, { signal, maxTokens: SUMMARY_MAX_TOKENS, cacheRetention: "none" }).result();
    if (signal.aborted) return undefined;
    if (response.stopReason !== "stop") return fallBack(response.errorMessage ?? `stopped with ${response.stopReason}`);
    const summary = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim();
    if (!summary) return fallBack("empty summary");
    return {
      compaction: {
        summary: summary + transcriptPointer(ctx.sessionManager.getSessionFile()),
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
        usage: response.usage,
        details: { orchestrator: true },
      },
    };
  } catch (error) {
    if (signal.aborted) return undefined;
    return fallBack(error instanceof Error ? error.message : String(error));
  }
}

export default function orchestratorExtension(pi: ExtensionAPI): void {
  let compaction: Promise<void> | undefined;

  pi.on("before_agent_start", async (event) => {
    // Pi does not hold extension-started runs for a manual compaction, so a
    // PR Watch delivery would otherwise stream while history is replaced.
    if (compaction) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([compaction, new Promise((resolve) => (timer = setTimeout(resolve, COMPACTION_WAIT_MS)))]);
      clearTimeout(timer);
    }
    if (!isOrchestrator()) return;

    event.systemPromptOptions.sections.orchestrator = await orchestratorInstructions();
  });

  // Every orchestrator compaction, whether this extension's, Pi's threshold, or /compact.
  pi.on("session_before_compact", async (event, ctx) => {
    if (!isOrchestrator()) return undefined;
    return orchestratorCompaction(event, ctx);
  });

  // Settling is the one point where no run is active; runs triggered while
  // agent_settled handlers run are deferred until they finish.
  pi.on("agent_settled", (_event, ctx) => {
    if (!isOrchestrator() || compaction) return;
    const tokens = ctx.getContextUsage()?.tokens;
    if (tokens == null || tokens < ORCHESTRATOR_COMPACT_TOKENS) return;

    compaction = new Promise<void>((resolve) => {
      ctx.compact({
        onComplete: () => resolve(),
        onError: (error) => {
          if (ctx.hasUI) ctx.ui.notify(`Orchestrator compaction failed: ${error.message}`, "error");
          resolve();
        },
      });
    }).finally(() => {
      compaction = undefined;
    });
  });
}
