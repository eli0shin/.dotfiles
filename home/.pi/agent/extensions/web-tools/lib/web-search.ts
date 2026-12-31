// Web search client for Pi's web_search tool.
// Searches with Exa's hosted MCP endpoint, on EXA_API_KEY's account when it is
// set and on the free service otherwise. When Exa refuses because of a limit and
// BRAVE_API_KEY is set, the same search runs on Brave. Imports nothing from Pi,
// so it runs under plain Node for tests.

import { setTimeout as sleep } from "node:timers/promises";

export const DEFAULT_NUM_RESULTS = 8;
export const MAX_NUM_RESULTS = 20;
export const DEFAULT_TIMEOUT_SECONDS = 25;
export const MAX_TIMEOUT_SECONDS = 60;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export const EXA_MCP_URL = "https://mcp.exa.ai/mcp";
export const BRAVE_SEARCH_URL = "https://api.search.brave.com/res/v1/web/search";
export const USER_AGENT = "pi-web-search";

export type BackendName = "brave" | "exa" | "exa-free";

export interface SearchOutcome {
  backend: BackendName;
  text: string;
  resultCount: number;
}

export interface SearchOptions {
  query: string;
  numResults?: number;
  signal: AbortSignal;
  env?: Record<string, string | undefined>;
  endpoints?: {
    exa?: string;
    brave?: string;
  };
}

export function sanitizeError(message: string, secrets: Array<string | undefined>): string {
  let clean = message;
  for (const secret of secrets) {
    if (!secret) continue;
    clean = clean.replaceAll(secret, "[REDACTED]");
    clean = clean.replaceAll(encodeURIComponent(secret), "[REDACTED]");
  }
  return clean;
}

async function readTextCapped(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    if (signal.aborted) throw signal.reason ?? new Error("aborted");
    const { done, value } = await reader.read();
    if (done) break;
    const remaining = MAX_RESPONSE_BYTES - total;
    if (value.byteLength >= remaining) {
      chunks.push(value.subarray(0, remaining));
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

export function parseMcpResponse(raw: string, contentType: string): any {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Exa search returned an empty response");

  if (contentType.includes("text/event-stream") || /^\s*(?:event:|data:)/m.test(trimmed)) {
    let lastPayload: any;
    let dataLines: string[] = [];

    const flush = () => {
      if (dataLines.length === 0) return;
      const joined = dataLines.join("\n").trim();
      dataLines = [];
      if (!joined || joined === "[DONE]") return;
      try {
        // MCP can interleave progress notifications with the tool reply.
        const payload = JSON.parse(joined);
        if (payload?.result !== undefined || payload?.error !== undefined) lastPayload = payload;
      } catch {
        // Ignore non-JSON SSE control frames.
      }
    };

    for (const line of trimmed.split(/\r\n|[\r\n]/)) {
      if (line === "") {
        flush();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    flush();

    if (lastPayload !== undefined) return lastPayload;
    throw new Error("Exa search returned an unreadable event stream");
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    throw new Error(`Exa search returned invalid JSON: ${trimmed.slice(0, 200)}`);
  }
}

function formatEntries(
  items: Array<{ title?: string; url?: string; dateLabel?: string; date?: string; snippet?: string }>,
): string {
  if (items.length === 0) return "(no results)";
  return items
    .map((item, i) => {
      const lines = [`${i + 1}. ${item.title?.trim() || "(untitled)"}`, `URL: ${item.url ?? ""}`];
      if (item.date && item.dateLabel) lines.push(`${item.dateLabel}: ${item.date}`);
      if (item.snippet?.trim()) lines.push(`Snippet: ${item.snippet.trim()}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

/** Exa refused the search because of a limit, not because the search was wrong. */
class ExaLimitError extends Error {}

// With a key, the hosted endpoint answers 200 and puts the API's own status in
// the tool's error text: "web_search_exa error (402): ...".
function exaError(message: string, status?: number): Error {
  const code = status ?? Number(/error \((\d{3})\)/i.exec(message)?.[1]);
  const limited = code === 402 || code === 429 || /rate limit/i.test(message);
  return limited ? new ExaLimitError(message) : new Error(message);
}

async function searchExa(
  endpoint: string,
  query: string,
  numResults: number,
  signal: AbortSignal,
  apiKey?: string,
): Promise<SearchOutcome> {
  const target = new URL(endpoint);
  if (apiKey) target.searchParams.set("exaApiKey", apiKey);

  const response = await fetch(target, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "web_search_exa",
        arguments: {
          query,
          objective: query,
          numResults,
        },
      },
    }),
  });

  const raw = await readTextCapped(response, signal);
  if (!response.ok) {
    const detail = raw.trim().slice(0, 300) || response.statusText;
    throw exaError(`Exa search failed (${response.status}): ${detail}`, response.status);
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const payload = parseMcpResponse(raw, contentType);

  if (payload?.error) {
    throw exaError(`Exa error: ${payload.error.message ?? JSON.stringify(payload.error)}`);
  }

  const parts: Array<{ type?: string; text?: string }> = payload?.result?.content ?? [];
  const text = parts
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text!.trim())
    .filter(Boolean)
    .join("\n\n");

  if (payload?.result?.isError) {
    throw exaError(text || "Exa search returned an error");
  }

  const resultCount = (text.match(/^Title:/gm) ?? []).length;
  return {
    backend: apiKey ? "exa" : "exa-free",
    text: text || "(no results)",
    resultCount,
  };
}

// Brave's free plan allows one request a second, so searches that leave Exa
// together would refuse each other. Returns how long to wait before the next
// attempt, or undefined when the month's quota is what ran out. Both headers
// list the per-second window first and the month last.
function braveRetryDelay(response: Response): number | undefined {
  if (response.status !== 429) return undefined;
  const remaining = response.headers.get("x-ratelimit-remaining")?.split(",").map(Number) ?? [];
  if (!(remaining.length > 1 && remaining[remaining.length - 1] > 0)) return undefined;
  const reset = Number(response.headers.get("x-ratelimit-reset")?.split(",")[0]);
  return (reset > 0 ? reset : 1) * 1000 + Math.random() * 500;
}

async function searchBrave(
  endpoint: string,
  apiKey: string,
  query: string,
  numResults: number,
  signal: AbortSignal,
): Promise<SearchOutcome> {
  const url = new URL(endpoint);
  url.searchParams.set("q", query);
  url.searchParams.set("count", String(numResults));

  const request = () =>
    fetch(url, {
      signal,
      headers: {
        Accept: "application/json",
        "X-Subscription-Token": apiKey,
        "User-Agent": USER_AGENT,
      },
    });
  let response = await request();
  // Only the call's signal limits the attempts: the more searches wait together,
  // the more turns each may lose.
  while (true) {
    const delay = braveRetryDelay(response);
    if (delay === undefined) break;
    await response.body?.cancel().catch(() => {});
    await sleep(delay, undefined, { signal });
    response = await request();
  }
  const raw = await readTextCapped(response, signal);
  if (!response.ok) {
    const detail = sanitizeError(raw.trim().slice(0, 300) || response.statusText, [apiKey]);
    throw new Error(`Brave search failed (${response.status}): ${detail}`);
  }

  const data = JSON.parse(raw) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string; age?: string }> };
  };
  const items = (data.web?.results ?? []).slice(0, numResults);
  const text = formatEntries(
    items.map((item) => ({
      title: item.title,
      url: item.url,
      dateLabel: "Age",
      date: item.age,
      snippet: item.description,
    })),
  );

  return { backend: "brave", text, resultCount: items.length };
}

export async function runSearch(options: SearchOptions): Promise<SearchOutcome> {
  const env = options.env ?? process.env;
  const query = options.query.trim();
  if (!query) throw new Error("query must not be empty");

  const numResults = Math.min(Math.max(Math.round(options.numResults ?? DEFAULT_NUM_RESULTS), 1), MAX_NUM_RESULTS);

  const braveKey = env.BRAVE_API_KEY?.trim();
  const exaKey = env.EXA_API_KEY?.trim();

  try {
    try {
      return await searchExa(options.endpoints?.exa ?? EXA_MCP_URL, query, numResults, options.signal, exaKey);
    } catch (error) {
      if (!(error instanceof ExaLimitError)) throw error;
      if (!braveKey) throw new Error(`${error.message}\nSet BRAVE_API_KEY to search with Brave when Exa refuses.`);
      try {
        return await searchBrave(options.endpoints?.brave ?? BRAVE_SEARCH_URL, braveKey, query, numResults, options.signal);
      } catch (braveError) {
        throw new Error(`${messageOf(error)}\n${messageOf(braveError)}`);
      }
    }
  } catch (error) {
    throw new Error(sanitizeError(messageOf(error), [braveKey, exaKey]));
  }
}

function messageOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return (error.cause as Error | undefined)?.message ?? error.message;
}
