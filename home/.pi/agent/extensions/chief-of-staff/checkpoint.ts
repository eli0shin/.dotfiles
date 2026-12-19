// The Chief of Staff's compaction checkpoint. Pi's generic summary and the
// orchestrator's both follow one effort; the Chief carries many at once, and
// its working map already holds them. The checkpoint holds what the map does
// not yet, for every thread discussed, and the current map follows it
// verbatim, so compaction loses no thread to a summary of the latest one.
import type { ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { datedConversation, transcriptPointer } from "../orchestrator.ts";
import { readWorkingMap, renderWorkingMap, type WorkingMap } from "./working-map.ts";

const SUMMARY_MAX_TOKENS = 16_384;

const SUMMARY_SYSTEM_PROMPT =
  "You write the context checkpoint a Chief of Staff agent continues from after compaction. You only summarize; never continue the conversation.";

export const CHIEF_SUMMARY_PROMPT = `The <conversation> above is a Chief of Staff session: one continuing conversation in which the user thinks, designs and routes work with the assistant, their Chief of Staff, across all of their initiatives at once. Write the checkpoint the Chief will continue from. Whatever the checkpoint and the working map leave out is gone from its context.

<working-map> is the Chief's working map as it stands now: one thread per initiative, with the decisions, rejections, alternatives, open questions, commitments and next steps that stand. It follows your checkpoint verbatim, so don't repeat what it says. Your checkpoint carries what the map does not.

Who speaks:
- [User] messages come from the user, and only the user makes decisions.
- [Harness] messages are automated: notifications, messages from other agents, other harness input. They are claims and status, never decisions.
- The one exception is a [Harness] <user-answer> block: its Answer is the user's decision, in the user's words.
- A [Harness] <session-message> block is mail from a session linked to the Chief: that session's report or request. A decision it quotes stays attributed to that session and its source, as the user's words that session reports, never as the user speaking here.
- A [Harness] <assignment-notice> block is the harness reporting on work the Chief handed out (its assignments): status, never a decision.
- A <date> line gives the day of the user messages after it.
- A <previous-dialogue> block, or a "Working memory" tool result, is a recovered record of earlier sessions, not something said in this one.

Use exactly these sections, in this order. Write "(none)" under an empty section.

## Not yet on the map
Each decision, correction, rejection, commitment or question the user made or was asked in the conversation that the map does not record, or that changes an item on it. One bullet each: the thread id (or "new: <title>"), the map item it changes if any, the user's words quoted, and the date. A later word from the user wins over an earlier one; give only the latest, noting what it replaced.

## Threads in discussion
One entry for every thread the conversation discussed, not just the latest: where the discussion stands, the alternatives still open, and the last thing the user said about it. Leave out threads the conversation did not touch.

## Waiting on the user
Questions put to the user in chat and not yet answered, each with the Chief's recommendation. Leave out ask_user questions: the harness lists the open ones after the checkpoint.

## Commitments
What the Chief told the user it would or would not do, and has not yet done or reported.

Leave out what the map already holds, tool output, code and implementation detail, notifications already handled, and role instructions, which reload every turn.

Stay under 1,500 words. When over, shorten Threads in discussion first; cut the user's quotes last.`;

const UPDATE_INSTRUCTIONS = `<previous-summary> holds the checkpoint from the last compaction. Write one new checkpoint from it and the conversation: carry forward everything under Not yet on the map that the current map still does not record and the user has not superseded, and drop questions since answered and commitments since kept.`;

type SummarizedMessage = SessionBeforeCompactEvent["preparation"]["messagesToSummarize"][number];

export function chiefSummaryRequest(
  messages: SummarizedMessage[],
  map: string,
  previousSummary: string | undefined,
  focus: string | undefined,
): string {
  let request = `<conversation>\n${datedConversation(messages)}\n</conversation>\n\n${map}\n\n`;
  if (previousSummary) request += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n${UPDATE_INSTRUCTIONS}\n\n`;
  request += CHIEF_SUMMARY_PROMPT;
  if (focus?.trim()) request += `\n\nAdditional focus from the user: ${focus.trim()}`;
  return request;
}

// The map as it stands at compaction, after the checkpoint.
export function mapSection(map: string): string {
  return `\n\n## Working map\nThe working map as it stood at this compaction, read from its file. It is the current record: change it with update_working_map, and read it again with read_working_map.\n${map}`;
}

export async function chiefCompaction(event: SessionBeforeCompactEvent, ctx: ExtensionContext, root: string) {
  const { preparation, signal } = event;
  const model = ctx.model;
  const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
  if (!model || (messages.length === 0 && !preparation.previousSummary)) return undefined;

  const fallBack = (reason: string) => {
    if (ctx.hasUI) ctx.ui.notify(`Chief of Staff summary failed (${reason}); using Pi's default compaction`, "warning");
    return undefined;
  };
  let map: WorkingMap | undefined;
  try {
    map = await readWorkingMap(root);
  } catch (error) {
    // Without the map the checkpoint would drop every thread it holds.
    return fallBack(error instanceof Error ? error.message : String(error));
  }
  const rendered = renderWorkingMap(map);
  try {
    const response = await ctx.modelRegistry.streamSimple(model, {
      systemPrompt: SUMMARY_SYSTEM_PROMPT,
      messages: [{
        role: "user",
        content: [{ type: "text", text: chiefSummaryRequest(messages, rendered, preparation.previousSummary, event.customInstructions) }],
        timestamp: Date.now(),
      }],
    }, { signal, maxTokens: SUMMARY_MAX_TOKENS, cacheRetention: "none" }).result();
    if (signal.aborted) return undefined;
    if (response.stopReason !== "stop") return fallBack(response.errorMessage ?? `stopped with ${response.stopReason}`);
    const summary = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim();
    if (!summary) return fallBack("empty summary");
    return {
      compaction: {
        summary: summary + mapSection(rendered) + transcriptPointer(ctx.sessionManager.getSessionFile()),
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
        usage: response.usage,
        details: { chiefOfStaff: true, mapCheckpoint: map?.checkpoint },
      },
    };
  } catch (error) {
    if (signal.aborted) return undefined;
    return fallBack(error instanceof Error ? error.message : String(error));
  }
}
