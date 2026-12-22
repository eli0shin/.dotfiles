import { MCP_TOOL_PREFIX } from "./skills.js";

// What pi tells other models about its tools, and Claude would miss. Pi's `rules`
// prompt section carries each tool's guidelines, but the bridge sends Claude Code's
// preset in place of pi's own prompt, so none of them arrived.

const CODEMODE = "codemode";
/** Tools the codemode guidance is about, with the arguments scripts pass them. */
const SCRIPTED_TOOLS: Record<string, string> = {
	read: "{path}",
	edit: "{path, edits: [{oldText, newText}]}",
	write: "{path, content}",
	bash: "{command}",
};

/** The tools with pi's guidelines at the end of each description, as pi itself shows
 *  a tool to codemode scripts. In the description rather than the system prompt so a
 *  live process can take an added tool: a changed system prompt restarts it. */
export function withGuidelines<T extends { name: string; description: string }>(
	tools: readonly T[], guidelines: Record<string, string[]> | undefined,
): T[] {
	return tools.map((tool) => {
		const bullets = (guidelines?.[tool.name] ?? []).map((line) => `- ${line}`);
		return bullets.length > 0 ? { ...tool, description: `${tool.description.trim()}\n\n${bullets.join("\n")}` } : tool;
	});
}

/** System prompt text that makes codemode Claude's default way to act, or undefined
 *  when codemode or the tools it is about are not served. Pi's one-line guideline does
 *  not do it: with that alone Claude keeps to bash, and writes files from Python and
 *  heredocs (see diag/CODEMODE.md). */
export function codemodeGuidance(toolNames: readonly string[]): string | undefined {
	const served = new Set(toolNames);
	const scripted = Object.keys(SCRIPTED_TOOLS);
	if (!served.has(CODEMODE) || !scripted.every((name) => served.has(name))) return undefined;
	const codemode = `\`${MCP_TOOL_PREFIX}${CODEMODE}\``;
	const signatures = scripted.map((name) => `\`tools.${name}(${SCRIPTED_TOOLS[name]})\``).join(", ");
	return `# Tool use in this harness
${codemode} is the default way to act here. Every tool call is a full model turn, so don't spend one on a single read, search or shell command: put everything the next decision needs into one script. Run independent calls together with \`Promise.allSettled\` and dependent steps in order. This holds for the whole session, whatever earlier turns did.
- Inside a script, tools are JavaScript functions without the MCP prefix: ${signatures}.
- Read files with \`tools.read\`, and change them with \`tools.edit\` and \`tools.write\`. \`tools.bash\` is for running programs: rg, git, tests, builds.
- Do parsing, counting, joining and text processing in the script's JavaScript. Don't write Python, or Node, sed or heredoc scripts in bash for it.
- Call a file or shell tool directly only when one call is all the step needs. Always call tools that steer the session or ask the user directly, never from a script: one that ends the turn does not end it from there.
For example, call ${codemode} with code: \`const [file, hits] = await Promise.all([tools.read({path: "a.ts"}), tools.bash({command: "rg -n foo src"})]); return {file, hits: hits.output}\``;
}
