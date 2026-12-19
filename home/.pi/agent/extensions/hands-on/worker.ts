// Who directs an orchestrator's worker: its orchestrator, or the user, who
// has gone hands-on with it (map 002, D5; docs/agents/hands-on.md).
//   <orchestration dir>/direction/<encoded worker session id>.json
// Whichever conversation the user says it in writes it: the worker's PR
// Watch (worker_direction) or the orchestrator's hands-on script. The newer
// `since` is the direction. No Pi imports: the scripts and tests read it too.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type WorkerDirector = "user" | "orchestrator";

export type WorkerDirection = {
  version: 1;
  orchestrationId: string;
  workerSessionId: string;
  branch: string;
  director: WorkerDirector;
  // When this direction began.
  since: number;
  // The conversation the user said it in.
  by: "worker" | "orchestrator";
  // When the user last went hands-on; kept after the hand-back for the handoff.
  handsOnSince?: number;
  // The user handed the worker back in the orchestrator's conversation, and
  // the worker has not yet sent its handoff.
  handoffOwed?: true;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isWorkerDirection(value: unknown): value is WorkerDirection {
  return isObject(value) && value.version === 1 &&
    typeof value.orchestrationId === "string" && Boolean(value.orchestrationId) &&
    typeof value.workerSessionId === "string" && Boolean(value.workerSessionId) &&
    typeof value.branch === "string" &&
    (value.director === "user" || value.director === "orchestrator") &&
    Number.isSafeInteger(value.since) &&
    (value.by === "worker" || value.by === "orchestrator") &&
    (value.handsOnSince === undefined || Number.isSafeInteger(value.handsOnSince)) &&
    (value.handoffOwed === undefined || value.handoffOwed === true);
}

export function workerDirectionDirectory(orchestrationDirectory: string): string {
  return join(orchestrationDirectory, "direction");
}

export function workerDirectionPath(orchestrationDirectory: string, workerSessionId: string): string {
  return join(workerDirectionDirectory(orchestrationDirectory), `${encodeURIComponent(workerSessionId)}.json`);
}

// The worker's direction, undefined when none was ever recorded (its
// orchestrator directs it). An unreadable file throws: a worker that cannot
// tell must not take its hold off.
export async function readWorkerDirection(orchestrationDirectory: string, workerSessionId: string): Promise<WorkerDirection | undefined> {
  let text: string;
  try {
    text = await readFile(workerDirectionPath(orchestrationDirectory, workerSessionId), "utf8");
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (!isWorkerDirection(value) || value.workerSessionId !== workerSessionId) {
    throw new Error(`unreadable worker direction for ${workerSessionId}`);
  }
  return value;
}

// Every worker's direction in an orchestration, by worker session ID.
export async function readWorkerDirections(orchestrationDirectory: string): Promise<{ directions: Record<string, WorkerDirection>; errors: string[] }> {
  const directions: Record<string, WorkerDirection> = {};
  const errors: string[] = [];
  let names: string[];
  try {
    names = (await readdir(workerDirectionDirectory(orchestrationDirectory))).filter((name) => name.endsWith(".json"));
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return { directions, errors };
    throw error;
  }
  for (const name of names) {
    try {
      const value: unknown = JSON.parse(await readFile(join(workerDirectionDirectory(orchestrationDirectory), name), "utf8"));
      if (!isWorkerDirection(value) || `${encodeURIComponent(value.workerSessionId)}.json` !== name) {
        throw new Error("schema or identity does not match");
      }
      directions[value.workerSessionId] = value;
    } catch (error) {
      errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { directions, errors };
}

export async function writeWorkerDirection(orchestrationDirectory: string, direction: WorkerDirection): Promise<void> {
  const path = workerDirectionPath(orchestrationDirectory, direction.workerSessionId);
  await mkdir(workerDirectionDirectory(orchestrationDirectory), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(direction, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function time(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}
