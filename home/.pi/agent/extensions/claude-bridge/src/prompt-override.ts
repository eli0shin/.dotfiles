import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Not `prompts/`: Pi reads that name as a folder of prompt templates, and then `pi -e` on
// this directory no longer loads index.ts.
const PROMPTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "system-prompts");
let promptsDir = PROMPTS_DIR;

/** Test seam: read overrides from `dir`, or from the real folder when null. */
export function setPromptsDir(dir: string | null): void {
	promptsDir = dir ?? PROMPTS_DIR;
}

export type PromptOverride = { path: string; key: string };

/**
 * `system-prompts/<model id>.md`, sent in place of Claude Code's own system prompt text for
 * that model. Without a file the model keeps Claude Code's prompt. Read on every call
 * so an edit applies from the next prompt.
 */
export function promptOverrideFor(modelId: string): PromptOverride | undefined {
	const path = join(promptsDir, `${modelId}.md`);
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	return { path, key: createHash("sha256").update(path).update(text).digest("hex") };
}
