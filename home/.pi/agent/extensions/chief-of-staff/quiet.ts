// The Chief of Staff's explicit silence (map 002, D2, D9). The model decides
// whether a turn needs a reply; when it decides not, it ends the turn with
// yield_turn (PR Watch's, shared with orchestrators), and Pi skips the model
// call that would follow. Nothing here reads or changes what it wrote. A turn
// that ended by yielding reports `idle` to the terminal (OSC 7501) instead
// of Pi's `done`, so Horde shows no new reply to look at.
// No Pi imports: tests drive it with plain messages.

export const YIELD_TOOL = "yield_turn";

type Block = { type: string; name?: string };
export type AssistantLike = { role: string; content: Block[] | string; stopReason?: string };

export function callsYield(message: AssistantLike | undefined): boolean {
  return Boolean(message && Array.isArray(message.content) && message.content.some((block) => block.type === "toolCall" && block.name === YIELD_TOOL));
}

// OSC 7501's resting report for a run with nothing to show
// (https://www.superlogical.com/rex/docs/build/program-status).
export const IDLE_STATUS = "\x1b]7501;state=idle:app=pi\x1b\\";

// Whether this Pi reports program status: Pi sends it to terminals that
// answer its query, such as herdr-core's, or when PI_PROGRAM_STATUS=1.
export function reportsProgramStatus(env: NodeJS.ProcessEnv, interactive: boolean): boolean {
  if (env.PI_PROGRAM_STATUS === "0" || !interactive) return false;
  return env.PI_PROGRAM_STATUS === "1" || Boolean(env.HC_TERMINAL_ID);
}
