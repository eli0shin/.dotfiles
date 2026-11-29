import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
	createStallGuardFetch,
	firstRealEvent,
	isGuardedRequest,
	type StallGuardOptions,
	type StallInfo,
	stallGuardOptionsFromEnv,
} from "../provider-reliability/stall-guard.ts";

const URL_MESSAGES = "https://api.anthropic.com/v1/messages?beta=true";
const STREAM_INIT = { method: "POST", body: JSON.stringify({ model: "m", stream: true }) };
const PING = "event: ping\ndata: {\"type\": \"ping\"}\n\n";
const START = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1"}}\n\n';
const STOP = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
const HEADERS = { "content-type": "text/event-stream", "request-id": "req_test" };

/** Lets queued promise callbacks and stream reads run. Not a wall-clock wait. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The guard's timers and Date.now move only when the test ticks them. */
function fakeClock(t: TestContext): (ms: number) => void {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
	return (ms) => t.mock.timers.tick(ms);
}

type Connection = {
	init: RequestInit;
	respond(status?: number): void;
	send(text: string): void;
	end(): void;
};

/** A fake upstream the test drives step by step; aborts like undici. */
function fakeFetch() {
	const connections: Connection[] = [];
	const encoder = new TextEncoder();
	const fn = ((_input: unknown, init?: RequestInit) =>
		new Promise<Response>((resolve, reject) => {
			let stream!: ReadableStreamDefaultController<Uint8Array>;
			const body = new ReadableStream<Uint8Array>({ start: (controller) => { stream = controller; } });
			const signal = init?.signal;
			const onAbort = () => {
				reject(signal!.reason);
				try { stream.error(signal!.reason); } catch { /* already closed */ }
			};
			if (signal?.aborted) return onAbort();
			signal?.addEventListener("abort", onAbort, { once: true });
			connections.push({
				init: init ?? {},
				respond: (status = 200) => resolve(new Response(body, { status, headers: HEADERS })),
				send: (text) => stream.enqueue(encoder.encode(text)),
				end: () => stream.close(),
			});
		})) as typeof fetch;
	return { fn, connections };
}

function options(overrides: Partial<StallGuardOptions> = {}) {
	const resends: StallInfo[] = [];
	const giveUps: StallInfo[] = [];
	const opts: StallGuardOptions = {
		firstEventDeadlineMs: 200,
		postHeadersGraceMs: 60,
		maxResends: 2,
		onResend: (info) => resends.push(info),
		onGiveUp: (info) => giveUps.push(info),
		...overrides,
	};
	return { opts, resends, giveUps };
}

test("only guards streaming POSTs to Anthropic's Messages API", () => {
	assert.equal(isGuardedRequest(URL_MESSAGES, STREAM_INIT), true);
	assert.equal(isGuardedRequest(URL_MESSAGES, { method: "POST", body: '{"stream":false}' }), false);
	assert.equal(isGuardedRequest("https://api.anthropic.com/v1/models", STREAM_INIT), false);
	assert.equal(isGuardedRequest("https://example.com/v1/messages", STREAM_INIT), false);
	assert.equal(isGuardedRequest(URL_MESSAGES, { body: STREAM_INIT.body }), false);
});

test("finds the first non-ping SSE event only once it is complete", () => {
	assert.equal(firstRealEvent(PING + PING), undefined);
	assert.equal(firstRealEvent(PING + "event: message_start\ndata: {"), undefined);
	assert.equal(firstRealEvent(PING + START), "message_start");
	assert.equal(firstRealEvent('data: {"type":"message_start"}\r\n\r\n'), "message_start");
	assert.equal(firstRealEvent('event: error\ndata: {"type":"error"}\n\n'), "error");
});

test("hands back the full stream, pings included, when message_start arrives in time", async (t) => {
	const tick = fakeClock(t);
	const { fn, connections } = fakeFetch();
	const { opts, resends } = options();
	const pending = createStallGuardFetch(fn, opts)(URL_MESSAGES, STREAM_INIT);
	await settle();
	tick(199);
	connections[0].respond();
	connections[0].send(PING);
	connections[0].send(START);
	connections[0].send(STOP);
	connections[0].end();
	const response = await pending;
	tick(10_000); // the deadline is disarmed once the first real event arrives
	assert.equal(await response.text(), PING + START + STOP);
	assert.equal(response.headers.get("request-id"), "req_test");
	assert.equal(connections.length, 1);
	assert.deepEqual(resends, []);
});

test("re-sends when response headers never arrive", async (t) => {
	const tick = fakeClock(t);
	const { fn, connections } = fakeFetch();
	const { opts, resends } = options();
	const pending = createStallGuardFetch(fn, opts)(URL_MESSAGES, STREAM_INIT);
	await settle();
	tick(199);
	await settle();
	assert.equal(connections.length, 1, "nothing is re-sent before the deadline");
	tick(1);
	await settle();
	assert.equal(connections.length, 2);
	connections[1].respond();
	connections[1].send(START + STOP);
	connections[1].end();
	assert.equal(await (await pending).text(), START + STOP);
	assert.equal(connections[1].init.body, STREAM_INIT.body);
	assert.equal(resends.length, 1);
	assert.equal(resends[0].stage, "headers");
	assert.equal(resends[0].attempt, 1);
	assert.equal(resends[0].elapsedMs, 200);
});

test("re-sends when headers arrive but only pings follow", async (t) => {
	const tick = fakeClock(t);
	const { fn, connections } = fakeFetch();
	const { opts, resends } = options();
	const pending = createStallGuardFetch(fn, opts)(URL_MESSAGES, STREAM_INIT);
	await settle();
	connections[0].respond();
	await settle();
	for (let i = 0; i < 59; i++) {
		connections[0].send(PING);
		tick(1);
		await settle();
	}
	assert.equal(connections.length, 1, "pings do not extend the post-headers grace");
	tick(1);
	await settle();
	assert.equal(connections.length, 2);
	connections[1].respond();
	connections[1].send(START + STOP);
	connections[1].end();
	assert.equal(await (await pending).text(), START + STOP);
	assert.equal(resends[0].stage, "first_event");
	assert.equal(resends[0].requestId, "req_test");
	assert.equal(resends[0].elapsedMs, 60, "post-headers grace fires before the overall deadline");
});

test("gives up with a retryable timeout error after maxResends", async (t) => {
	const tick = fakeClock(t);
	const { fn, connections } = fakeFetch();
	const { opts, resends, giveUps } = options({ maxResends: 1, firstEventDeadlineMs: 50 });
	const rejected = assert.rejects(createStallGuardFetch(fn, opts)(URL_MESSAGES, STREAM_INIT), /timed out/);
	await settle();
	tick(50);
	await settle();
	tick(50);
	await rejected;
	assert.equal(connections.length, 2);
	assert.equal(resends.length, 1);
	assert.equal(giveUps.length, 1);
});

test("a caller abort rejects without re-sending", async (t) => {
	fakeClock(t);
	const { fn, connections } = fakeFetch();
	const { opts, resends } = options({ firstEventDeadlineMs: 5_000 });
	const controller = new AbortController();
	const rejected = assert.rejects(
		createStallGuardFetch(fn, opts)(URL_MESSAGES, { ...STREAM_INIT, signal: controller.signal }),
		/user abort/,
	);
	await settle();
	controller.abort(new Error("user abort"));
	await rejected;
	assert.equal(connections.length, 1);
	assert.deepEqual(resends, []);
});

test("a caller abort after hand-off still cancels the stream", async (t) => {
	fakeClock(t);
	const { fn, connections } = fakeFetch();
	const { opts } = options();
	const controller = new AbortController();
	const pending = createStallGuardFetch(fn, opts)(URL_MESSAGES, { ...STREAM_INIT, signal: controller.signal });
	await settle();
	connections[0].respond();
	connections[0].send(START);
	const response = await pending;
	const rejected = assert.rejects(response.text(), /user abort/);
	connections[0].send(PING);
	await settle();
	controller.abort(new Error("user abort"));
	await rejected;
});

test("error responses and unguarded requests pass through untouched", async (t) => {
	fakeClock(t);
	const { fn, connections } = fakeFetch();
	const { opts } = options();
	const guarded = createStallGuardFetch(fn, opts);
	const failed = guarded(URL_MESSAGES, STREAM_INIT);
	await settle();
	connections[0].respond(529);
	connections[0].send('{"error":"overloaded"}');
	connections[0].end();
	assert.equal((await failed).status, 529);
	const unguarded = guarded("https://example.com/", {});
	await settle();
	connections[1].respond();
	await unguarded;
	assert.equal(connections.length, 2);
});

test("OpenAI requests pass through with the original input, init, signal, and response", async () => {
	const input = "https://chatgpt.com/backend-api/codex/responses";
	const init = { ...STREAM_INIT, signal: new AbortController().signal };
	const response = new Response("codex response");
	let calls = 0;
	const inner = (async (actualInput, actualInit) => {
		calls++;
		assert.equal(actualInput, input);
		assert.equal(actualInit, init);
		return response;
	}) as typeof fetch;
	const { opts, resends, giveUps } = options({ firstEventDeadlineMs: 1 });
	assert.equal(await createStallGuardFetch(inner, opts)(input, init), response);
	assert.equal(calls, 1);
	assert.deepEqual(resends, []);
	assert.deepEqual(giveUps, []);
});

test("a zero deadline disables the guard", async (t) => {
	const tick = fakeClock(t);
	const { fn, connections } = fakeFetch();
	const { opts, resends } = options({ firstEventDeadlineMs: 0 });
	const pending = createStallGuardFetch(fn, opts)(URL_MESSAGES, STREAM_INIT);
	await settle();
	tick(60_000);
	await settle();
	connections[0].respond();
	connections[0].send(PING);
	connections[0].end();
	assert.equal(await (await pending).text(), PING);
	assert.equal(connections.length, 1);
	assert.deepEqual(resends, []);
});

test("reads overrides from the environment and ignores invalid values", () => {
	assert.deepEqual(
		stallGuardOptionsFromEnv({ PI_STALL_FIRST_EVENT_DEADLINE_MS: "40000", PI_STALL_MAX_RESENDS: "x" }),
		{ firstEventDeadlineMs: 40_000, postHeadersGraceMs: 3_000, maxResends: 2 },
	);
});
