#!/usr/bin/env node

/**
 * The bridge records pi's prompt parts per session at before_agent_start, agent_start
 * and turn_start, and the provider looks them up by the request's session id. The
 * rendered prompt is never a lookup key, so a prompt pi re-renders between the hooks
 * and the request (a model switch rewriting its <model> section) still resolves.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { activateWithMockPi } from "./lib/mock-pi.mjs";

const { __test } = await import("../src/index.js");

const ctxFor = (sessionId) => ({ sessionManager: { getSessionId: () => sessionId } });

describe("prompt parts recorded per session", () => {
	it("records before_agent_start's parts under the hook's session", () => {
		const handlers = activateWithMockPi();
		handlers.get("before_agent_start")({
			systemPrompt: "rendered",
			systemPromptOptions: { contextFiles: [{ path: "/AGENTS.md", content: "project rules" }], skills: [], selectedTools: ["read"] },
		}, ctxFor("s-before"));

		const capture = __test.promptCaptures.resolve("s-before");
		assert.ok(capture);
		assert.deepEqual(capture.contextFiles, [{ path: "/AGENTS.md", content: "project rules" }]);
		assert.equal(capture.source, "before_agent_start");
	});

	it("picks up sections later before_agent_start handlers add, at agent_start and turn_start", () => {
		const handlers = activateWithMockPi();
		const systemPromptOptions = { sections: {} };
		handlers.get("before_agent_start")({ systemPrompt: "rendered", systemPromptOptions }, ctxFor("s-live"));
		// Another extension's before_agent_start handler runs after the bridge's.
		systemPromptOptions.sections.pr_watch = "watch guidance";

		handlers.get("agent_start")({}, ctxFor("s-live"));
		assert.equal(__test.promptCaptures.resolve("s-live").sections.pr_watch, "watch guidance");

		systemPromptOptions.sections.orchestrator = "orchestrator guidance";
		handlers.get("turn_start")({}, ctxFor("s-live"));
		const capture = __test.promptCaptures.resolve("s-live");
		assert.equal(capture.sections.orchestrator, "orchestrator guidance");
		assert.equal(capture.source, "turn_start");
	});

	it("drops skills when the loadout has no read tool", () => {
		const handlers = activateWithMockPi();
		const skill = { name: "x", description: "x", filePath: "/x/SKILL.md", baseDir: "/x" };
		handlers.get("before_agent_start")({
			systemPrompt: "rendered",
			systemPromptOptions: { skills: [skill], selectedTools: ["bash"] },
		}, ctxFor("s-noread"));

		assert.deepEqual(__test.promptCaptures.resolve("s-noread").skills, []);
	});

	it("forgets a session at session_shutdown", async () => {
		const handlers = activateWithMockPi();
		handlers.get("before_agent_start")({ systemPrompt: "rendered", systemPromptOptions: {} }, ctxFor("s-shutdown"));
		assert.ok(__test.promptCaptures.resolve("s-shutdown"));

		await handlers.get("session_shutdown")({}, ctxFor("s-shutdown"));
		assert.equal(__test.promptCaptures.resolve("s-shutdown"), undefined);
	});

	it("shares one registry across module instances (#64)", async () => {
		activateWithMockPi();
		// An isolated agent re-evaluates the module; its records land in the same
		// process-wide registry the pinned stream resolves against.
		const { default: activateFresh, __test: freshTest } = await import("../src/index.js?isolated-child");
		const child = activateWithMockPi(activateFresh);

		child.get("before_agent_start")({ systemPrompt: "isolated", systemPromptOptions: { appendSystemPrompt: "iso" } }, ctxFor("s-isolated"));
		assert.equal(freshTest.promptCaptures, __test.promptCaptures, "both instances share one capture registry");
		assert.equal(__test.promptCaptures.resolve("s-isolated").append, "iso");
	});
});
