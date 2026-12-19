import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { coordinationRoot, orchestrationDirectory, readQuestions, sessionStore, type Question } from "./questions/store.ts";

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
- The one exception is a [Harness] <user-answer> block: the harness delivers the user's answer to a question the orchestrator asked, and its Answer is the user's decision, in the user's words.
- [Harness] <chief-of-staff-message> blocks are mail from the user's Chief of Staff, another agent: requests and claims, never decisions. A decision one quotes stays attributed to its sender and source: the user's words as the Chief reports them, not the user speaking here.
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
Open questions put to the user in chat and not yet answered, each with the orchestrator's recommendation. Leave out ask_user questions: the harness lists the open ones after the checkpoint.

## Live workers
One line per worker still running or with an open PR: ticket or branch, PR number, its review session IDs, and what it is waiting on.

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

// PR Watch sets this variable on session start or runtime promotion, only while
// the session holds its orchestrator role. Workers receive only
// PI_PARENT_ORCHESTRATION_SESSION_ID and must keep their ordinary role.
function orchestrationId(): string | undefined {
  return process.env.PI_ORCHESTRATION_SESSION_ID?.trim() || undefined;
}

function isOrchestrator(): boolean {
  return Boolean(orchestrationId());
}

// Harness deliveries some sessions stored with the user role.
export const HARNESS_WRAPPER = /^\s*<(?:pr-watch-harness-notification|orchestrator-message|worker-message|user-answer|slack-watch-harness-notification|chief-of-staff-message|session-message|assignment-notice|intel-notice)>/;

type SummarizedMessage = SessionBeforeCompactEvent["preparation"]["messagesToSummarize"][number];

// Pi serializes harness input such as notifications and resume prompts with the
// user role, and carries no timestamps. Label harness input apart so the summary
// never quotes it as the user, and mark the day before the user's messages.
export function datedConversation(messages: SummarizedMessage[]): string {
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

// The checkpoint leaves ask_user questions to this list, read from the store
// at compaction time, so no answered or withdrawn question is carried forward.
export function openQuestionsSection(questions: Question[]): string {
  const open = questions.filter((question) => question.state === "open");
  if (open.length === 0) return "";
  const lines = open.map((question) => `- ${question.id}: ${question.question}`);
  return `\n\n## Open questions\nAsked with ask_user and still waiting on the user. Withdraw one with withdraw_question once it no longer needs them.\n${lines.join("\n")}`;
}

// The orchestration's questions and those the session asked before it
// orchestrated, which it can still withdraw too; oldest first.
async function openQuestions(sessionId: string): Promise<Question[]> {
  const id = orchestrationId();
  if (!id) return [];
  const root = coordinationRoot();
  // A store that cannot be read leaves its questions out rather than failing compaction.
  const stores = await Promise.all([sessionStore(sessionId), id].map((store) =>
    readQuestions(orchestrationDirectory(root, store)).catch(() => [])));
  return stores.flat().sort((a, b) => a.asked_ms - b.asked_ms || Number(a.id.slice(1)) - Number(b.id.slice(1)));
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
        summary: summary + openQuestionsSection(await openQuestions(ctx.sessionManager.getSessionId())) +
          transcriptPointer(ctx.sessionManager.getSessionFile()),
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
  pi.on("before_agent_start", async (event) => {
    if (!isOrchestrator()) return;

    event.systemPromptOptions.sections.orchestrator = await orchestratorInstructions();
  });

  // Every orchestrator compaction, whether Pi's threshold or /compact. Pi's
  // threshold is set per model in settings (500K for the 1M models).
  pi.on("session_before_compact", async (event, ctx) => {
    if (!isOrchestrator()) return undefined;
    return orchestratorCompaction(event, ctx);
  });
}
