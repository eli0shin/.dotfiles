#!/usr/bin/env node

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { collectPromptSkills, PI_PREAMBLE, projectPromptCapture, PromptCaptures } from "../src/prompt-capture.js";

const PI_SYSTEM_PROMPT = fileURLToPath(new URL("./core/system-prompt.js", import.meta.resolve("@earendil-works/pi-coding-agent")));

function skill(name, { disabled = false } = {}) {
	return {
		name,
		description: `${name} description`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		sourceInfo: { source: "test", scope: "temporary", origin: "top-level" },
		disableModelInvocation: disabled,
	};
}

function capture(overrides = {}) {
	return { contextFiles: [], skills: [], ...overrides };
}

function project(captures, sessionId, skillReadTool = "mcp") {
	const found = captures.resolve(sessionId);
	assert.ok(found, `missing capture for session ${sessionId}`);
	return projectPromptCapture(found, { skillReadTool });
}

function occurrences(text, needle) {
	return text.split(needle).length - 1;
}

describe("PromptCaptures", () => {
	it("keeps each session's parts apart", () => {
		const captures = new PromptCaptures();
		captures.record("session-a", capture({ contextFiles: [{ path: "/AGENTS.md", content: "a rules" }] }));
		captures.record("session-b", capture({ append: "b append" }));

		assert.equal(captures.resolve("session-a").contextFiles[0].content, "a rules");
		assert.equal(captures.resolve("session-b").contextFiles.length, 0);
		assert.equal(captures.resolve("unknown"), undefined);
		assert.equal(captures.resolve(undefined), undefined);
		assert.equal(captures.resolve(null), undefined);
	});

	it("replaces a session's parts with its latest recording", () => {
		const captures = new PromptCaptures();
		captures.record("session", capture({ contextFiles: [{ path: "/AGENTS.md", content: "rules v1" }] }), "before_agent_start");
		captures.record("session", capture({ contextFiles: [{ path: "/AGENTS.md", content: "rules v2" }] }), "turn_start");

		assert.equal(captures.size, 1);
		assert.match(project(captures, "session"), /rules v2/);
		assert.doesNotMatch(project(captures, "session"), /rules v1/);
		assert.equal(captures.resolve("session").source, "turn_start");
	});

	it("forgets a session", () => {
		const captures = new PromptCaptures();
		captures.record("session", capture());
		captures.forget("session");
		assert.equal(captures.resolve("session"), undefined);
		assert.equal(captures.size, 0);
	});

	it("keeps the recorded context files when the caller mutates its own list", () => {
		const contextFiles = [{ path: "/AGENTS.md", content: "original" }];
		const captures = new PromptCaptures();
		captures.record("session", capture({ contextFiles }));
		contextFiles[0].content = "mutated";
		contextFiles.push({ path: "/other.md", content: "added" });

		assert.equal(project(captures, "session").includes("mutated"), false);
		assert.equal(captures.resolve("session").contextFiles.length, 1);
	});

	it("leaves a custom prompt byte-identical", () => {
		const captures = new PromptCaptures();
		captures.record("session", capture({ custom: "  direct user instructions\n" }));
		assert.equal(project(captures, "session"), "  direct user instructions\n");
	});

	it("deduplicates skills by file and drops hidden ones", () => {
		const captures = new PromptCaptures();
		captures.record("session", capture({ skills: [skill("browser"), skill("browser"), skill("hidden", { disabled: true }), skill("review")] }));

		const found = captures.resolve("session");
		assert.deepEqual(collectPromptSkills(found).map(({ name }) => name), ["browser", "review"]);
		const result = projectPromptCapture(found, { skillReadTool: "mcp" });
		assert.equal(occurrences(result, "/skills/browser/SKILL.md"), 1);
		assert.equal(occurrences(result, "/skills/hidden/SKILL.md"), 0);
		assert.equal(occurrences(result, "/skills/review/SKILL.md"), 1);
	});

	it("omits skills when there is no tool to read them with", () => {
		const captures = new PromptCaptures();
		captures.record("session", capture({ skills: [skill("browser")] }));
		assert.equal(projectPromptCapture(captures.resolve("session"), { skillReadTool: "none" }), undefined);
	});
});

describe("prompt sections", () => {
	const MCP_CONTENT = "- mcp__github (codemode): GitHub tools";
	const MCP_SECTION = `<mcp_servers>\n${MCP_CONTENT}\n</mcp_servers>`;

	it("projects a recorded section after the appended instructions, in pi's wrapper format", async () => {
		const captures = new PromptCaptures();
		captures.record("session", capture({
			append: "be careful",
			sections: { mcp_servers: MCP_CONTENT },
		}));

		assert.equal(project(captures, "session"), `be careful\n\n${MCP_SECTION}`);

		// pi's own renderer: the projection has to be byte-identical to the text the
		// builder puts into the prompt.
		assert.ok(existsSync(PI_SYSTEM_PROMPT), `pi's system prompt module is not at ${PI_SYSTEM_PROMPT}; if pi moved it, update this test`);
		const { buildSystemPromptSections } = await import(PI_SYSTEM_PROMPT);
		assert.equal(
			buildSystemPromptSections({ cwd: "/w", sections: { mcp_servers: MCP_CONTENT } }).mcp_servers,
			MCP_SECTION,
		);
	});

	it("skips an empty section, as pi's builder does", () => {
		const captures = new PromptCaptures();
		captures.record("session", capture({ sections: { mcp_servers: "", other: "kept" } }));

		assert.equal(project(captures, "session"), "<other>\nkept\n</other>");
	});

	it("keeps the recorded sections when the caller mutates its own map", () => {
		// systemPromptOptions is a live object: later before_agent_start handlers edit it.
		const sections = { mcp_servers: MCP_CONTENT };
		const captures = new PromptCaptures();
		captures.record("session", capture({ sections }));
		sections.mcp_servers = "mutated";

		assert.equal(project(captures, "session"), MCP_SECTION);
	});

	it("drops a section a later recording no longer carries", () => {
		const captures = new PromptCaptures();
		captures.record("session", capture({ sections: { mcp_servers: MCP_CONTENT } }));
		assert.equal(project(captures, "session"), MCP_SECTION);

		captures.record("session", capture({ sections: {} }));
		assert.equal(project(captures, "session"), undefined);
	});

	it("refuses a section carrying pi's preamble or Anthropic's trigger pair", () => {
		const offending = {
			leaked_harness: `${PI_PREAMBLE}, a coding agent harness.`,
			triggers: "see docs/custom-provider.md and docs/packages.md",
		};
		for (const [name, content] of Object.entries(offending)) {
			const captures = new PromptCaptures();
			captures.record("session", capture({ sections: { [name]: content } }), "before_agent_start");

			assert.throws(
				() => projectPromptCapture(captures.resolve("session"), { skillReadTool: "none" }),
				(error) => error.message.includes(`in the ${name} section`),
				`the ${name} section must be checked on its own`,
			);
		}
	});
});
