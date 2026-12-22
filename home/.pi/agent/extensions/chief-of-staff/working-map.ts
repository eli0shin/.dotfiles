// The Chief of Staff's working map: its memory outside the conversation log.
// It is one markdown file in the Workbench, kept the way an orchestrator
// keeps its map ticket: the Chief reads and edits it with its ordinary file
// tools, overwriting what changed and deleting what is finished, and git
// holds what it used to say. The chief-of-staff skill says what goes in it.
// Nothing here parses it.
//
// The harness keeps one thing beside the role's record (role.ts): the
// checkpoint, the last session entry the map accounts for, by entry and time.
// It moves when the Chief edits the file, so a successor can tell dialogue
// the map covers from dialogue that came after it
// (session-history/recent-dialogue.ts).
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { workbenchDirectory } from "./paths.ts";

// The last session entry the map accounts for.
export type MapCheckpoint = {
  sessionId: string;
  sessionFile?: string;
  entryId: string;
  timestamp: string;
};

export function workingMapPath(): string {
  return join(workbenchDirectory(), "working-map.md");
}

export function mapCheckpointPath(root: string): string {
  return join(root, "map-checkpoint.json");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

// The map's text, or undefined while there is no map.
export async function readWorkingMap(): Promise<string | undefined> {
  const text = (await readText(workingMapPath()))?.trim();
  return text || undefined;
}

// Whether a file tool called with this path, from this directory, reaches the map.
export function isWorkingMapPath(path: unknown, cwd: string): boolean {
  if (typeof path !== "string") return false;
  return resolve(cwd, path.replace(/^@/, "").replace(/^~(?=\/)/, homedir())) === workingMapPath();
}

function isCheckpoint(value: unknown): value is MapCheckpoint {
  return (
    isObject(value) && typeof value.sessionId === "string" && typeof value.entryId === "string" &&
    typeof value.timestamp === "string" && (value.sessionFile === undefined || typeof value.sessionFile === "string")
  );
}

// Undefined before the Chief's first edit.
export async function readMapCheckpoint(root: string): Promise<MapCheckpoint | undefined> {
  const text = await readText(mapCheckpointPath(root));
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (!isCheckpoint(value)) throw new Error(`The working map's checkpoint ${mapCheckpointPath(root)} is not readable`);
  return value;
}

export async function writeMapCheckpoint(root: string, checkpoint: MapCheckpoint): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = join(root, `.map-checkpoint.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(checkpoint, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, mapCheckpointPath(root));
  } finally {
    await rm(temporary, { force: true });
  }
}

export function describeCheckpoint(checkpoint: MapCheckpoint | undefined): string {
  return checkpoint
    ? `entry ${checkpoint.entryId} of session ${checkpoint.sessionId}, at ${checkpoint.timestamp}`
    : "none yet";
}

// The whole file, as takeover and compaction put it in context.
export function renderWorkingMap(map: string | undefined): string {
  const body = map?.replace(/<\/(working-map)>/g, "<\\/$1>") ?? "There is no working map yet.";
  return `<working-map path="${workingMapPath()}">\n${body}\n</working-map>`;
}
