import type { Skill } from "@earendil-works/pi-coding-agent";
import { formatProjectContext } from "./agents-md.js";
import { debugLogPath } from "./log-paths.js";
import { renderSkillsBlock, type SkillReadTool } from "./skills.js";

// The portable parts of what pi assembled for a session's prompt, kept so the bridge
// can append them after Claude Code's own preset. Pi hands the provider only the
// rendered prompt string, so the bridge records the parts from pi's hooks and looks
// them up by pi session id when the session's request arrives.

export type PromptCaptureInput = {
	custom?: string;
	append?: string;
	contextFiles: { path: string; content: string }[];
	skills: Skill[];
	/** Custom prompt sections from `systemPromptOptions.sections`, raw content keyed by
	 *  section name. pi renders each one as `<name>\ncontent\n</name>` after the built-in
	 *  sections; the projection does the same. */
	sections?: Record<string, string>;
	/** Each registered tool's prompt guidelines, from its definition; see src/tool-guidance.ts. */
	toolGuidelines?: Record<string, string[]>;
};

export type PromptCapture = PromptCaptureInput & {
	/** Which bridge hook last recorded it (before_agent_start | agent_start | turn_start). */
	source?: string;
};

/**
 * The latest prompt parts recorded for each pi session.
 *
 * Keyed by session rather than by the rendered prompt: the rendered prompt changes
 * under pi's own control between the hooks and the request (a model switch rewrites
 * its `<model>` section, an idle triggerTurn skips before_agent_start), and none of
 * those changes touch the parts forwarded here.
 */
export class PromptCaptures {
	private readonly captures = new Map<string, PromptCapture>();

	record(sessionId: string, input: PromptCaptureInput, source?: string): void {
		this.captures.set(sessionId, {
			custom: input.custom,
			append: input.append,
			contextFiles: input.contextFiles.map((file) => ({ ...file })),
			skills: [...input.skills],
			// Copied, not referenced: the caller's systemPromptOptions is a live object that
			// later before_agent_start handlers mutate.
			sections: { ...input.sections },
			toolGuidelines: { ...input.toolGuidelines },
			source,
		});
	}

	resolve(sessionId: string | null | undefined): PromptCapture | undefined {
		return sessionId ? this.captures.get(sessionId) : undefined;
	}

	forget(sessionId: string): void {
		this.captures.delete(sessionId);
	}

	get size(): number {
		return this.captures.size;
	}
}

/** Pi's own preamble, the first section of every prompt pi renders for a session
 *  without a custom prompt. Machine-generated, so operator text never carries it;
 *  forwarding it makes Claude Code's subscription path read the request as a
 *  third-party app. */
export const PI_PREAMBLE = "You are a coding assistant running inside pi";

/** Both doc paths from pi's documentation-routing line. Anthropic's subscription gate
 *  rejects a system prompt carrying both, while either alone passes (issues #883, #88). */
const ANTHROPIC_THIRD_PARTY_TRIGGERS = ["docs/custom-provider.md", "docs/packages.md"];

/** One piece of the append, named so a refusal can say where it found the text. */
type PromptPart = { label: string; text: string };

const SHARED_CAPTURES_KEY = Symbol.for("claude-bridge:promptCaptures");

/** Isolated agents re-evaluate this module; a process-wide instance lets the pinned
 *  stream resolve their captures (issue #64). */
export function sharedPromptCaptures(): PromptCaptures {
	const globals = globalThis as Record<symbol, PromptCaptures | undefined>;
	return (globals[SHARED_CAPTURES_KEY] ??= new PromptCaptures());
}

export function projectPromptCapture(
	capture: PromptCapture,
	options: { skillReadTool: SkillReadTool; toolGuidance?: string },
): string | undefined {
	const parts: PromptPart[] = [];
	const context = formatProjectContext(capture.contextFiles);
	if (context) parts.push({ label: "the project context block", text: context });
	const skills = renderSkillsBlock(collectPromptSkills(capture), options.skillReadTool);
	if (skills) parts.push({ label: "the skills block", text: skills });
	if (capture.custom) parts.push({ label: "the custom prompt", text: capture.custom });
	if (capture.append) parts.push({ label: "the appended instructions", text: capture.append });
	// pi's builder renders custom sections last, after `cwd` — the one built-in section
	// with nothing portable to forward — so they follow the append here.
	for (const [name, content] of Object.entries(capture.sections ?? {})) {
		if (!content) continue;
		parts.push({ label: `the ${name} section`, text: `<${name}>\n${content}\n</${name}>` });
	}
	if (options.toolGuidance) parts.push({ label: "the tool guidance", text: options.toolGuidance });
	assertSendablePrompt(parts, capture);
	return parts.length > 0 ? parts.map((part) => part.text).join("\n\n") : undefined;
}

/** The capture's model-invocable skills, once per file. */
export function collectPromptSkills(capture: PromptCapture): Skill[] {
	const seenPaths = new Set<string>();
	return capture.skills.filter((skill) => {
		if (skill.disableModelInvocation || seenPaths.has(skill.filePath)) return false;
		seenPaths.add(skill.filePath);
		return true;
	});
}

function assertSendablePrompt(parts: readonly PromptPart[], capture: PromptCapture): void {
	const findings: string[] = [];
	for (const { label, text } of parts) {
		const offset = preambleAtLineStart(text);
		if (offset !== -1) {
			findings.push(`pi's preamble ("${PI_PREAMBLE}") in ${label}, at offset ${offset} of ${text.length} chars`);
		}
		// The pair has to co-occur in one part; the two phrases split across parts are not detected.
		if (ANTHROPIC_THIRD_PARTY_TRIGGERS.every((trigger) => text.includes(trigger))) {
			findings.push(`${ANTHROPIC_THIRD_PARTY_TRIGGERS.join(" and ")} in ${label}`);
		}
	}
	if (findings.length === 0) return;

	throw new Error([
		"prompt-capture: refusing to send this prompt. Claude Code's Anthropic path reads a request",
		"  carrying pi's harness, or the phrase pair its subscription gate rejects, as a third-party",
		"  app: it fails with 400 or is billed as extra usage.",
		...findings.map((finding) => `  Found: ${finding}.`),
		`  Recorded at: ${capture.source ?? "unknown"}.`,
		"  If it is your own text, reword or remove it. CLAUDE_BRIDGE_DEBUG=1 writes the full prompt to",
		`  ${debugLogPath()}.`,
	].join("\n"));
}

/** Offset of pi's preamble at the start of a line, or -1. Mid-line mentions are someone
 *  describing pi's prompt, not pi's prompt. */
function preambleAtLineStart(text: string): number {
	for (let offset = text.indexOf(PI_PREAMBLE); offset !== -1; offset = text.indexOf(PI_PREAMBLE, offset + PI_PREAMBLE.length)) {
		if (offset === 0 || text[offset - 1] === "\n") return offset;
	}
	return -1;
}
