/**
 * Tests for MODELS construction + resolveModel.
 * Pins: catalog-driven picker excludes pi-ai's dated snapshot aliases, family
 * shortcuts resolve newest-first regardless of sort order, projection strips
 * pi-ai's baseUrl/api/provider/headers, and the runtime policy gates [1m] ids
 * on measurement and plan settings.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyLongContext, buildModels, claudeCodeModelId, fillCatalogGaps, resolveClaudeCodeRuntimeModel, resolveModel, bridgeModelsNamed } from "../src/models.js";
import { getModels } from "@earendil-works/pi-ai/compat";

const PRO = { plan: "pro", longContextExtraUsage: false };
const MAX = { plan: "max", longContextExtraUsage: false };
const EXTRA = { plan: "pro", longContextExtraUsage: true };

// Simulated pi-ai registry entry — extra fields mimic the ones pi-ai exposes
// that must not leak into the provider-registered MODELS array.
const mockPiAiModel = (id, extra = {}) => ({
	id, name: id, reasoning: true, input: ["text"], cost: { input: 1, output: 1 },
	contextWindow: 200000, maxTokens: 8000,
	// Leaky fields that should be stripped by the projection:
	baseUrl: "https://api.anthropic.com", api: "anthropic", provider: "anthropic",
	headers: { "x-api-key": "LEAK" },
	...extra,
});

const oneM = (id) => mockPiAiModel(id, { contextWindow: 1000000 });

const find = (models, id) => models.find((m) => m.id === id);

describe("MODELS projection", () => {
	it("driven by pi-ai's real anthropic catalog, minus dated snapshot aliases", () => {
		const models = buildModels(getModels("anthropic"));
		for (const m of models) {
			assert.doesNotMatch(m.id, /-20\d{6}$/, "no dated snapshot ids in the picker");
			assert.equal(m.baseUrl, undefined);
			assert.equal(m.api, undefined);
			assert.equal(m.provider, undefined);
			assert.equal(m.headers, undefined);
			assert.deepEqual(m.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		}
		// Spot-check coverage of every current family.
		assert.ok(find(models, "claude-opus-5"), "opus-5 present");
		assert.ok(find(models, "claude-fable-5-1"), "fable-5-1 present");
		assert.ok(find(models, "claude-haiku-4-5"), "haiku present");
	});

	it("sorts newest generation first within each family", () => {
		const models = buildModels([
			oneM("claude-opus-4-7"), oneM("claude-opus-5"),
			oneM("claude-sonnet-5"), oneM("claude-opus-4-6"),
		]);
		assert.deepEqual(models.map((m) => m.id), ["claude-opus-5", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-5"]);
	});

	it("keeps dated aliases from stealing shortcuts from bare ids", () => {
		const models = buildModels([mockPiAiModel("claude-opus-4-5-20251101"), mockPiAiModel("claude-opus-4-5")]);
		assert.deepEqual(models.map((m) => m.id), ["claude-opus-4-5"]);
		assert.equal(resolveModel(models, "opus-4-5")?.id, "claude-opus-4-5");
	});

	it("sinks unknown families below the known shortcut families", () => {
		const models = buildModels([oneM("claude-proxy-x"), oneM("claude-opus-5")]);
		assert.deepEqual(models.map((m) => m.id), ["claude-opus-5", "claude-proxy-x"]);
	});

	it("forwards pi-ai's thinkingLevelMap verbatim", () => {
		const withMap = () => mockPiAiModel("claude-sonnet-5", { thinkingLevelMap: { xhigh: "xhigh", max: "max" } });
		const models = buildModels([withMap()]);
		assert.deepEqual(find(models, "claude-sonnet-5")?.thinkingLevelMap, { xhigh: "xhigh", max: "max" });
	});

	it("forwards undefined thinkingLevelMap unchanged (no fabricated defaults)", () => {
		const models = buildModels([mockPiAiModel("claude-haiku-4-5")]);
		assert.equal(find(models, "claude-haiku-4-5")?.thinkingLevelMap, undefined);
	});
});

describe("fillCatalogGaps", () => {
	const gap = { id: "claude-opus-9-1", name: "Claude Opus 9.1", copyOf: "claude-opus-9" };
	const wanted = new Set(["claude-opus-9-1"]);

	it("copies the predecessor's entry under the new id and name", () => {
		const base = oneM("claude-opus-9", { thinkingLevelMap: { xhigh: "xhigh" } });
		const filled = fillCatalogGaps([base], wanted, [gap]);
		assert.deepEqual(find(filled, "claude-opus-9-1"), { ...base, id: "claude-opus-9-1", name: "Claude Opus 9.1" });
		assert.equal(find(filled, "claude-opus-9"), base);
	});

	it("adds nothing the settings don't name", () => {
		assert.deepEqual(fillCatalogGaps([oneM("claude-opus-9")], new Set(), [gap]).map((m) => m.id), ["claude-opus-9"]);
	});

	it("defers to the catalog once it ships the model", () => {
		const shipped = oneM("claude-opus-9-1", { name: "From pi-ai" });
		const filled = fillCatalogGaps([oneM("claude-opus-9"), shipped], wanted, [gap]);
		assert.deepEqual(filled.filter((m) => m.id === "claude-opus-9-1"), [shipped]);
	});

	it("adds nothing when the predecessor is missing", () => {
		assert.deepEqual(fillCatalogGaps([oneM("claude-opus-8")], wanted, [gap]).map((m) => m.id), ["claude-opus-8"]);
	});

	it("makes a named opus-5-6 a registered 1M model with opus-5-5's metadata", () => {
		const registered = applyLongContext(buildModels(fillCatalogGaps(getModels("anthropic"), new Set(["claude-opus-5-6"]))), PRO);
		const opus56 = find(registered, "claude-opus-5-6");
		const opus55 = find(registered, "claude-opus-5-5");
		assert.equal(opus56.name, "Claude Opus 5.6 1M");
		assert.equal(opus56.contextWindow, 1000000);
		assert.deepEqual(opus56.thinkingLevelMap, opus55.thinkingLevelMap);
		assert.equal(resolveClaudeCodeRuntimeModel(opus56, PRO).cliModelId, "claude-opus-5-6[1m]");
		assert.equal(resolveModel(registered, "opus")?.id, "claude-opus-5-6");
	});

	it("leaves opus-5-6 out where the settings don't name it", () => {
		const registered = buildModels(fillCatalogGaps(getModels("anthropic"), new Set(["claude-opus-5-5"])));
		assert.equal(find(registered, "claude-opus-5-6"), undefined);
		assert.equal(resolveModel(registered, "opus")?.id, "claude-opus-5-5");
	});
});

describe("bridgeModelsNamed", () => {
	const named = (settings, roles = {}) => [...bridgeModelsNamed("claude-bridge", settings, roles)];

	it("takes the default model only under this provider", () => {
		assert.deepEqual(named({ defaultProvider: "claude-bridge", defaultModel: "claude-opus-5-6" }), ["claude-opus-5-6"]);
		assert.deepEqual(named({ defaultProvider: "anthropic", defaultModel: "claude-opus-5-6" }), []);
	});

	it("takes enabledModels entries for this provider and ignores the rest", () => {
		assert.deepEqual(named({ enabledModels: ["claude-bridge/claude-opus-5-6", "anthropic/claude-opus-9", "claude-opus-7", 3] }), ["claude-opus-5-6"]);
	});

	it("takes every role's default and eligible models, whatever the settings say", () => {
		const roles = {
			worker: { default: "claude-bridge/claude-opus-5-6", eligible: ["claude-bridge/claude-fable-5-2"] },
			review: { default: "openai-codex/gpt-6.2-sol", eligible: ["claude-bridge/claude-opus-5-6"] },
		};
		assert.deepEqual(named({ defaultProvider: "openai-codex", defaultModel: "gpt-6.2-sol" }, roles), ["claude-opus-5-6", "claude-fable-5-2"]);
	});

	it("reads missing or malformed fields as naming nothing", () => {
		assert.deepEqual(named({}), []);
		assert.deepEqual(named({ defaultProvider: "claude-bridge", defaultModel: 5, enabledModels: "x" }, { worker: null, review: { eligible: "x" } }), []);
	});
});

describe("resolveModel", () => {
	const models = buildModels(getModels("anthropic"));

	it("opus shortcut resolves to the newest opus in the catalog", () => {
		// buildModels sorts newest-first within a family and resolveModel's partial
		// tiebreak ranks by the same version, so a new Anthropic release (pi-ai 0.87.1
		// added claude-opus-5-5) keeps both green without edits here.
		const newestOpus = models.find((m) => m.id.includes("opus"));
		assert.ok(newestOpus, "catalog contains an opus model");
		assert.equal(resolveModel(models, "opus")?.id, newestOpus.id);
		// Order independence: reversed input puts the oldest opus first, so a resolver
		// that settled for the first partial match would fail here.
		assert.equal(resolveModel([...models].reverse(), "opus")?.id, newestOpus.id);
	});

	it("exact id beats newer partial match (claude-fable-5 → fable-5, not 5-1)", () => {
		assert.equal(resolveModel(models, "claude-fable-5")?.id, "claude-fable-5");
	});
});

describe("Claude Code runtime policy", () => {
	it("measured-1M ids send [1m] on every plan", () => {
		for (const id of ["claude-opus-5-6", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-fable-5", "claude-fable-5-1", "claude-fable-5-2", "claude-sonnet-5-5", "claude-sonnet-5", "claude-haiku-5-5"]) {
			assert.deepEqual(resolveClaudeCodeRuntimeModel(oneM(id), PRO), { cliModelId: `${id}[1m]`, contextWindow: 1000000 });
		}
	});

	it("unmeasured ids serve bare at 200K even when pi-ai declares 1M (sonnet-4-5)", () => {
		assert.deepEqual(resolveClaudeCodeRuntimeModel(oneM("claude-sonnet-4-5"), PRO), { cliModelId: "claude-sonnet-4-5", contextWindow: 200000 });
	});

	it("declared 200K maps to bare id", () => {
		assert.deepEqual(resolveClaudeCodeRuntimeModel(mockPiAiModel("claude-haiku-4-5"), PRO), { cliModelId: "claude-haiku-4-5", contextWindow: 200000 });
	});

	it("measured exception: opus-4-6 1M is plan-gated", () => {
		assert.deepEqual(resolveClaudeCodeRuntimeModel(oneM("claude-opus-4-6"), PRO), { cliModelId: "claude-opus-4-6", contextWindow: 200000 });
		assert.deepEqual(resolveClaudeCodeRuntimeModel(oneM("claude-opus-4-6"), MAX), { cliModelId: "claude-opus-4-6[1m]", contextWindow: 1000000 });
		assert.deepEqual(resolveClaudeCodeRuntimeModel(oneM("claude-opus-4-6"), EXTRA), { cliModelId: "claude-opus-4-6[1m]", contextWindow: 1000000 });
	});

	it("measured exception: sonnet-4-6 1M requires extra usage", () => {
		assert.deepEqual(resolveClaudeCodeRuntimeModel(oneM("claude-sonnet-4-6"), PRO), { cliModelId: "claude-sonnet-4-6", contextWindow: 200000 });
		assert.deepEqual(resolveClaudeCodeRuntimeModel(oneM("claude-sonnet-4-6"), EXTRA), { cliModelId: "claude-sonnet-4-6[1m]", contextWindow: 1000000 });
	});

	it("forceTwoHundredK overrides an optimistic 1M declaration", () => {
		assert.deepEqual(
			resolveClaudeCodeRuntimeModel(oneM("claude-future-9"), { ...PRO, forceTwoHundredK: ["claude-future-9"] }),
			{ cliModelId: "claude-future-9", contextWindow: 200000 },
		);
	});

	it("unknown model falls back to bare id at 200K", () => {
		assert.deepEqual(resolveClaudeCodeRuntimeModel(mockPiAiModel("claude-future-9-9"), PRO), { cliModelId: "claude-future-9-9", contextWindow: 200000 });
	});
});

describe("claudeCodeModelId", () => {
	it("returns the measured SDK request id", () => {
		assert.equal(claudeCodeModelId({ id: "claude-opus-5", contextWindow: 1000000 }, PRO), "claude-opus-5[1m]");
		assert.equal(claudeCodeModelId({ id: "claude-opus-4-7", contextWindow: 1000000 }, PRO), "claude-opus-4-7[1m]");
		assert.equal(claudeCodeModelId({ id: "claude-haiku-4-5", contextWindow: 200000 }, PRO), "claude-haiku-4-5");
	});
});

describe("applyLongContext", () => {
	const models = buildModels(getModels("anthropic"));

	it("registers 1M for measured-1M models", () => {
		const registered = applyLongContext(models, PRO);
		assert.equal(find(registered, "claude-opus-5").contextWindow, 1000000);
		assert.equal(find(registered, "claude-opus-4-7").contextWindow, 1000000);
		assert.equal(find(registered, "claude-fable-5-1").contextWindow, 1000000);
	});

	// Every 1M model in pi-ai's catalog is measured, so add one pi-ai could ship next.
	it("leaves an unmeasured model pi-ai declares 1M at 200K", () => {
		const catalog = buildModels([...getModels("anthropic"), oneM("claude-sonnet-9-9")]);
		assert.equal(find(applyLongContext(catalog, PRO), "claude-sonnet-9-9").contextWindow, 200000);
	});

	it("haiku shortcut and no-match still resolve", () => {
		assert.equal(resolveModel(models, "haiku")?.id, "claude-haiku-5-5");
		assert.equal(resolveModel(models, "gpt-9"), undefined);
	});

	it("plan gates only the measured exceptions", () => {
		const pro = applyLongContext(models, PRO);
		assert.equal(find(pro, "claude-opus-4-6").contextWindow, 200000);
		assert.equal(find(pro, "claude-sonnet-4-6").contextWindow, 200000);

		const max = applyLongContext(models, MAX);
		assert.equal(find(max, "claude-opus-4-6").contextWindow, 1000000);
		assert.equal(find(max, "claude-sonnet-4-6").contextWindow, 200000);

		const extra = applyLongContext(models, EXTRA);
		assert.equal(find(extra, "claude-opus-4-6").contextWindow, 1000000);
		assert.equal(find(extra, "claude-sonnet-4-6").contextWindow, 1000000);

		// Does not mutate the source table used for id resolution.
		assert.equal(find(models, "claude-opus-4-6").contextWindow, 1000000);
	});

	it("labels exactly the registered 1M models", () => {
		const pro = applyLongContext(models, PRO);
		assert.equal(find(pro, "claude-opus-5").name, "Claude Opus 5 1M");
		assert.equal(find(pro, "claude-opus-4-6").name, "Claude Opus 4.6");
		assert.equal(find(pro, "claude-haiku-4-5").name, "Claude Haiku 4.5 (latest)");

		const extra = applyLongContext(models, EXTRA);
		assert.equal(find(extra, "claude-sonnet-4-6").name, "Claude Sonnet 4.6 1M");
	});
});

it("claude-opus-5-5 requests 1M on Pro", () => {
	assert.deepEqual(resolveClaudeCodeRuntimeModel({ id: "claude-opus-5-5" }, PRO), { cliModelId: "claude-opus-5-5[1m]", contextWindow: 1000000 });
});
