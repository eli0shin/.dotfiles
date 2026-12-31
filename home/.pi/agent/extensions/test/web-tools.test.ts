import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import test, { after, before } from "node:test";
import webTools from "../web-tools/index.ts";
import { DEFAULT_TIMEOUT_SECONDS, parseMcpResponse, runSearch } from "../web-tools/lib/web-search.ts";

type Result = { content: Array<{ type: string; text?: string }>; details: Record<string, any>; isError?: boolean };
type Tool = { name: string; execute: (id: string, params: Record<string, unknown>) => Promise<Result> };

const tools = new Map<string, Tool>();
webTools({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never);
const run = (name: string, params: Record<string, unknown>) => tools.get(name)!.execute("id", params);
const textOf = (result: Result) => result.content.find((part) => part.type === "text")?.text ?? "";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "web-tools-test-"));
const originalEnv = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
let base = "";

const filler = `<style>${"p{color:red}".repeat(500)}</style>`;
// How sites that turned web_fetch away answered on 2026-12-30.
const blockedPages: Record<string, { status?: number; headers?: Record<string, string>; body: string }> = {
  "/cloudflare": { status: 403, headers: { "cf-mitigated": "challenge" }, body: "<title>Just a moment...</title>" },
  "/refusal": { status: 403, body: "<p>Please enable JS and disable any ad blocker</p>" },
  "/plain-refusal": { status: 403, headers: { "Content-Type": "text/plain" }, body: "Forbidden" },
  "/unauthorized": { status: 401, body: "<p>Please enable JS and disable any ad blocker</p>" },
  "/vercel": { status: 429, headers: { "x-vercel-mitigated": "challenge" }, body: "<title>Vercel Security Checkpoint</title>" },
};
const emptyPages: typeof blockedPages = {
  "/app-shell": { body: `<html><head><title>X</title>${filler}</head><body><div id="root"></div></body></html>` },
  "/small-bot-check": { body: "<html><body><script>check()</script></body></html>" },
};
const pages: typeof blockedPages = {
  ...blockedPages,
  ...emptyPages,
  "/short": { body: "<html><body><p>All systems normal.</p></body></html>" },
  "/missing-app": { status: 404, body: `<html><head>${filler}<script>app()</script></head><body><p>Not found</p></body></html>` },
};

const server = http.createServer((req, res) => {
  if (req.url === "/page") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      "<html><head><title>A &amp; B</title><script>if (a < b) hidden()</script></head>" +
        '<body><nav>Menu</nav><main><h1>Hello</h1><p>See <a href="/docs">the docs</a>.</p></main></body></html>',
    );
  } else if (req.url === "/paper.pdf") {
    res.writeHead(200, { "Content-Type": "application/pdf" });
    res.end("%PDF-1.4 fixture");
  } else if (pages[req.url ?? ""]) {
    const { status = 200, headers = {}, body } = pages[req.url!];
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...headers });
    res.end(body);
  } else {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("nothing here");
  }
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.TMPDIR = temp;
});

after(() => {
  server.close();
  server.closeAllConnections();
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(temp, { recursive: true, force: true });
});

test("registers web_search and web_fetch", () => {
  assert.deepEqual([...tools.keys()].sort(), ["web_fetch", "web_search"]);
});

// Runs one search against stand-ins for Exa and Brave, each a queue of replies
// whose last one repeats, and returns the outcome and the requests they got.
type Reply = { status?: number; headers?: Record<string, string>; body: unknown };
async function search(env: Record<string, string>, exa: Reply[], brave: Reply[] = []) {
  const requests: Array<{ service: string; url: URL; token?: string }> = [];
  const queues: Record<string, Reply[]> = { exa: [...exa], brave: [...brave] };
  const backends = http.createServer((req, res) => {
    req.resume();
    const url = new URL(req.url!, "http://localhost");
    const service = url.pathname.slice(1);
    requests.push({ service, url, token: req.headers["x-subscription-token"] as string | undefined });
    const queue = queues[service];
    const reply = queue.length > 1 ? queue.shift()! : queue[0];
    res.writeHead(reply.status ?? 200, { "Content-Type": "application/json", ...reply.headers });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => backends.listen(0, "127.0.0.1", resolve));
  const root = `http://127.0.0.1:${(backends.address() as AddressInfo).port}`;
  try {
    const outcome = await runSearch({
      query: "arch linux",
      numResults: 1,
      signal: AbortSignal.timeout(10_000),
      env,
      endpoints: { exa: `${root}/exa`, brave: `${root}/brave` },
    }).catch((error: Error) => error);
    return { outcome, requests, services: requests.map((request) => request.service) };
  } finally {
    backends.close();
    backends.closeAllConnections();
  }
}

const exaText = (text: string, isError = false): Reply => ({ body: { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], isError } } });
const exaResults = exaText("Title: Arch\nURL: https://archlinux.org");
const exaOutOfCredits = exaText("web_search_exa error (402): You have exceeded your credits limit.", true);
const exaFreeLimit: Reply = {
  status: 429,
  body: { jsonrpc: "2.0", id: null, error: { code: -32000, message: "You've hit Exa's free MCP rate limit." } },
};
const braveResults: Reply = { body: { web: { results: [{ title: "Arch", url: "https://archlinux.org", description: "A distribution" }] } } };

test("web_search uses Exa, with its key when there is one, whatever other keys are set", async () => {
  const keyed = await search({ EXA_API_KEY: "exa-key", BRAVE_API_KEY: "brave-key", TAVILY_API_KEY: "t", SEARXNG_URL: "http://s" }, [exaResults]);
  assert.deepEqual(keyed.outcome, { backend: "exa", text: "Title: Arch\nURL: https://archlinux.org", resultCount: 1 });
  assert.deepEqual(keyed.services, ["exa"]);
  assert.equal(keyed.requests[0].url.searchParams.get("exaApiKey"), "exa-key");

  const free = await search({}, [exaResults]);
  assert.equal((free.outcome as { backend: string }).backend, "exa-free");
  assert.equal(free.requests[0].url.searchParams.get("exaApiKey"), null);
});

test("web_search searches with Brave when Exa refuses because of a limit", async () => {
  const rateLimited = exaText("web_search_exa error (429): Too many requests", true);
  for (const [env, refusal] of [
    [{ EXA_API_KEY: "exa-key" }, exaOutOfCredits],
    [{ EXA_API_KEY: "exa-key" }, rateLimited],
    [{}, exaFreeLimit],
  ] as const) {
    const { outcome, requests, services } = await search({ ...env, BRAVE_API_KEY: "brave-key" }, [refusal], [braveResults]);
    assert.deepEqual(outcome, { backend: "brave", text: "1. Arch\nURL: https://archlinux.org\nSnippet: A distribution", resultCount: 1 });
    assert.deepEqual(services, ["exa", "brave"]);
    assert.equal(requests[1].token, "brave-key");
  }
});

test("web_search reports Exa's limit when there is no Brave key", async () => {
  for (const [env, refusal, message] of [
    [{ EXA_API_KEY: "exa-key" }, exaOutOfCredits, /exceeded your credits limit/],
    [{}, exaFreeLimit, /free MCP rate limit/],
  ] as const) {
    const { outcome, services } = await search(env, [refusal]);
    assert.ok(outcome instanceof Error);
    assert.match(outcome.message, message);
    assert.match(outcome.message, /Set BRAVE_API_KEY/);
    assert.deepEqual(services, ["exa"]);
  }
});

test("web_search keeps an Exa failure that isn't a limit, without its key", async () => {
  const { outcome, services } = await search(
    { EXA_API_KEY: "exa-key", BRAVE_API_KEY: "brave-key" },
    [exaText("web_search_exa error (401): Invalid API key exa-key", true)],
    [braveResults],
  );
  assert.ok(outcome instanceof Error);
  assert.match(outcome.message, /Invalid API key \[REDACTED\]/);
  assert.deepEqual(services, ["exa"]);
});

test("web_search waits out Brave's per-second limit, but not its monthly quota", async () => {
  const env = { EXA_API_KEY: "exa-key", BRAVE_API_KEY: "brave-key" };
  const refusal = (remaining: string): Reply => ({
    status: 429,
    headers: { "x-ratelimit-remaining": remaining, "x-ratelimit-reset": "1, 77866" },
    body: { error: { detail: "Request rate limit exceeded for plan" } },
  });
  const busy = await search(env, [exaOutOfCredits], [refusal("0, 1996"), braveResults]);
  assert.equal((busy.outcome as { backend: string }).backend, "brave");
  assert.deepEqual(busy.services, ["exa", "brave", "brave"]);

  const spent = await search(env, [exaOutOfCredits], [refusal("0, 0")]);
  assert.ok(spent.outcome instanceof Error);
  assert.match(spent.outcome.message, /credits limit[^]*Brave search failed \(429\)/);
  assert.deepEqual(spent.services, ["exa", "brave"]);
});

test("eight searches at once all get through Brave's one a second", async () => {
  let accepted = -Infinity;
  const backends = http.createServer((req, res) => {
    req.resume();
    const send = ({ status = 200, headers, body }: Reply) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.url!.startsWith("/exa")) return send(exaOutOfCredits);
    if (performance.now() - accepted < 1000) {
      return send({ status: 429, headers: { "x-ratelimit-remaining": "0, 1996", "x-ratelimit-reset": "1, 77866" }, body: {} });
    }
    accepted = performance.now();
    send(braveResults);
  });
  await new Promise<void>((resolve) => backends.listen(0, "127.0.0.1", resolve));
  const root = `http://127.0.0.1:${(backends.address() as AddressInfo).port}`;
  try {
    const signal = AbortSignal.timeout(DEFAULT_TIMEOUT_SECONDS * 1000);
    const outcomes = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        runSearch({
          query: `search ${i}`,
          signal,
          env: { BRAVE_API_KEY: "brave-key" },
          endpoints: { exa: `${root}/exa`, brave: `${root}/brave` },
        }).then((outcome) => outcome.backend, (error: Error) => error.message),
      ),
    );
    assert.deepEqual(outcomes, Array(8).fill("brave"));
  } finally {
    backends.close();
    backends.closeAllConnections();
  }
});

test("an Exa reply survives progress notifications after it and CR line breaks", () => {
  const reply = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[]}}\n\n';
  const progress = 'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n';
  assert.equal(parseMcpResponse(reply + progress, "text/event-stream").id, 1);
  assert.equal(parseMcpResponse((reply + progress).replaceAll("\n", "\r"), "text/event-stream").id, 1);
});

test("web_fetch returns a page's main content as Markdown", async () => {
  const text = textOf(await run("web_fetch", { url: `${base}/page` }));
  assert.match(text, /Title: A & B/);
  assert.match(text, /# Hello/);
  assert.ok(text.includes(`[the docs](${base}/docs)`));
  assert.doesNotMatch(text, /hidden|Menu/);
});

test("web_fetch reads a PDF with pdftotext, and saves it when pdftotext is missing", async () => {
  const bin = path.join(temp, "bin");
  fs.mkdirSync(bin);
  process.env.PATH = bin;
  try {
    const saved = await run("web_fetch", { url: `${base}/paper.pdf` });
    assert.match(textOf(saved), /Saved .* to: /);
    assert.equal(fs.readFileSync(saved.details.savedTo, "utf8"), "%PDF-1.4 fixture");

    fs.writeFileSync(path.join(bin, "pdftotext"), "#!/bin/sh\necho 'text of the paper'\n", { mode: 0o755 });
    assert.match(textOf(await run("web_fetch", { url: `${base}/paper.pdf` })), /PDF saved to: .*\n\ntext of the paper/);
  } finally {
    process.env.PATH = originalEnv.PATH;
  }
});

test("web_fetch reports an HTTP error and refuses other protocols", async () => {
  const missing = await run("web_fetch", { url: `${base}/missing` });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /Status: 404/);
  assert.doesNotMatch(textOf(missing), /browse/);
  assert.equal((await run("web_fetch", { url: "file:///etc/passwd" })).isError, true);
});

test("web_fetch sends the agent to browse when the site blocks it", async () => {
  for (const page of Object.keys(blockedPages)) {
    for (const raw of [false, true]) {
      const result = await run("web_fetch", { url: base + page, raw });
      assert.equal(result.isError, true, page);
      assert.match(textOf(result), /the site blocked web_fetch\. Open it in Eli's browser with the browse skill/, page);
    }
  }
});

test("web_fetch sends the agent to browse when a page has almost no text", async () => {
  for (const page of Object.keys(emptyPages)) {
    assert.match(textOf(await run("web_fetch", { url: base + page })), /almost no readable text.*browse skill/, page);
  }
});

test("web_fetch leaves a short page and an ordinary 404 alone", async () => {
  for (const page of ["/page", "/short", "/missing-app"]) {
    assert.doesNotMatch(textOf(await run("web_fetch", { url: base + page })), /browse/, page);
  }
});
