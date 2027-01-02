import { chmodSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { deflateRawSync } from "node:zlib";
import { head } from "./text.ts";

// The chat protocol's calls, over HTTP on a Unix socket: Horde runs `curl` next to it.

const STATUS = { bad: 400, call: 404, gone: 404, session: 409, big: 413, nopic: 422, broken: 500 };
const BODY_MAX = 2 * 1024 * 1024;

export class Refusal extends Error {
  code: keyof typeof STATUS;
  constructor(code: keyof typeof STATUS, message: string) { super(message); this.code = code; }
}

export type Call = { name: string; query: URLSearchParams; body(): Promise<unknown>; /** Runs when whoever asked has gone. */ onGone(work: () => void): void };

const pack = (answer: unknown): Buffer => deflateRawSync(JSON.stringify(answer), { level: 9 });

function readBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const pieces: Buffer[] = [];
    let size = 0;
    // What is too much is still read, so curl gets to the answer.
    request.on("data", (piece: Buffer) => { size += piece.length; if (size <= BODY_MAX) pieces.push(piece); });
    request.on("error", reject);
    request.on("end", () => {
      if (size > BODY_MAX) { reject(new Refusal("big", `at most ${BODY_MAX} bytes`)); return; }
      try { resolve(JSON.parse(Buffer.concat(pieces).toString("utf8"))); } catch { reject(new Refusal("bad", "the body isn't JSON")); }
    });
  });
}

/** Listens on `socket`, which only this user can open. An error in `handle` is an answer, never more. */
export async function serve(socket: string, handle: (call: Call) => Promise<object | Buffer>): Promise<Server> {
  const server = createServer((request, response) => {
    response.on("error", () => {});
    const gone: (() => void)[] = [];
    response.on("close", () => { for (const work of gone) try { work(); } catch { /* Nobody is left to tell. */ } });
    const reply = (status: number, body: Buffer) => {
      if (response.destroyed || response.headersSent) return;
      response.writeHead(status, { "content-length": body.length, connection: "close" });
      response.end(body);
    };
    const run = async () => {
      const { pathname, searchParams } = new URL(request.url ?? "/", "http://pi");
      const name = /^\/v1\/([a-z]+)$/.exec(pathname)?.[1];
      if (!name) throw new Refusal("call", "no such call");
      const answer = await handle({ name, query: searchParams, body: () => readBody(request), onGone: (work) => { gone.push(work); } });
      reply(200, Buffer.isBuffer(answer) ? answer : pack(answer));
    };
    run().catch((error: unknown) => {
      const e = error instanceof Refusal ? error.code : "broken";
      reply(STATUS[e], pack({ e, m: head(error instanceof Refusal ? error.message : String(error), 300) }));
    }).catch(() => { response.destroy(); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  server.on("error", () => {});
  server.unref();
  chmodSync(socket, 0o600);
  return server;
}
