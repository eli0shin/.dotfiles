#!/usr/bin/env node

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { projectPromptCapture, PromptCaptures } from "../src/prompt-capture.js";
import { codemodeGuidance, withGuidelines } from "../src/tool-guidance.js";
import { activateWithMockPi } from "./lib/mock-pi.mjs";

const { __test } = await import("../src/index.js");

describe("tool guidelines", () => {
	it("puts a tool's guidelines at the end of its description and leaves the others alone", () => {
		const read = { name: "read", description: "Read a file.\n", parameters: { type: "object" } };
		const ls = { name: "ls", description: "List files.\n" };
		const [described, untouched] = withGuidelines([read, ls], { read: ["Use read, not cat.", "Read once."], other: ["Unserved."] });

		assert.deepEqual(described, { ...read, description: "Read a file.\n\n- Use read, not cat.\n- Read once." });
		assert.equal(untouched, ls);
		assert.equal(read.description, "Read a file.\n", "pi's own tool is not changed");
		assert.deepEqual(withGuidelines([ls], undefined), [ls]);
	});

	it("records them from pi's prompt options", () => {
		const handlers = activateWithMockPi();
		handlers.get("before_agent_start")({
			systemPrompt: "rendered",
			systemPromptOptions: { toolGuidelines: { read: ["Use read, not cat."] } },
		}, { sessionManager: { getSessionId: () => "s-guidelines" } });

		assert.deepEqual(__test.promptCaptures.resolve("s-guidelines").toolGuidelines, { read: ["Use read, not cat."] });
	});
});

describe("codemode guidance", () => {
	const TOOLS = ["read", "bash", "edit", "write", "codemode"];

	it("names codemode as Claude sees it and tools as scripts call them", () => {
		const text = codemodeGuidance(TOOLS);
		assert.match(text, /`mcp__custom-tools__codemode` is the default way to act/);
		assert.match(text, /`tools\.edit\(\{path, edits: \[\{oldText, newText\}\]\}\)`/);
		assert.doesNotMatch(text, /tools\.mcp__/);
	});

	it("says nothing without codemode or without a tool it is about", () => {
		for (const missing of TOOLS) {
			assert.equal(codemodeGuidance(TOOLS.filter((name) => name !== missing)), undefined, missing);
		}
	});

	it("goes last in the projected prompt", () => {
		const captures = new PromptCaptures();
		captures.record("session", { contextFiles: [], skills: [], append: "be careful", sections: { codemode: "namespaces" } });
		const toolGuidance = codemodeGuidance(TOOLS);

		assert.equal(
			projectPromptCapture(captures.resolve("session"), { skillReadTool: "mcp", toolGuidance }),
			`be careful\n\n<codemode>\nnamespaces\n</codemode>\n\n${toolGuidance}`,
		);
	});
});
