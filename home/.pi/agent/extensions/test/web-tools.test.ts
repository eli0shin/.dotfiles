import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import test, { after, before } from "node:test";
import webTools from "../web-tools/index.ts";
import { parseMcpResponse } from "../web-tools/lib/web-search.ts";

type Result = { content: Array<{ type: string; text?: string }>; details: Record<string, any>; isError?: boolean };
type Tool = { name: string; execute: (id: string, params: Record<string, unknown>) => Promise<Result> };

const tools = new Map<string, Tool>();
webTools({ registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never);
const run = (name: string, params: Record<string, unknown>) => tools.get(name)!.execute("id", params);
const textOf = (result: Result) => result.content.find((part) => part.type === "text")?.text ?? "";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "web-tools-test-"));
const originalEnv = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, SEARXNG_URL: process.env.SEARXNG_URL };
let base = "";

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
  } else if (req.url?.startsWith("/search?")) {
    const query = new URL(req.url, base).searchParams.get("q");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        results: ["First", "Second"].map((title) => ({ title, url: `https://${title}.example`, content: `about ${query}` })),
      }),
    );
  } else {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("nothing here");
  }
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.TMPDIR = temp;
  process.env.SEARXNG_URL = base;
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

test("web_search returns the configured backend's results", async () => {
  const result = await run("web_search", { query: "arch linux", num_results: 1 });
  assert.ok(!result.isError);
  assert.equal(result.details.resultCount, 1);
  assert.match(textOf(result), /First\nURL: https:\/\/First\.example/);
  assert.match(textOf(result), /about arch linux/);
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
  assert.equal((await run("web_fetch", { url: "file:///etc/passwd" })).isError, true);
});
