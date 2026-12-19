// Who directs each Chief assignment a session owns: the Chief of Staff, or
// the user, who has gone hands-on with it (map 002, D5;
// docs/agents/hands-on.md). Per assignment, so a session that owns other
// work keeps doing it as before.
//
// The Chief keeps its view on the assignment (assignments.ts) and sends it
// with the session's briefs; the session keeps its own beside its mail:
//   <chief root>/mail/sessions/<session id>/direction.json
// Each side changes it when the user says so in its conversation, and the
// session's Pi tells the Chief with a message carrying `direction`. The
// newer `since` wins on both sides, so they agree once each has heard.
// No Pi imports.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type Director = "user" | "chief-of-staff";

export type AssignmentDirection = {
  director: Director;
  // When this direction began.
  since: number;
  // The conversation the user said it in: the owner's or the Chief's.
  by: "session" | "chief-of-staff";
  // When the user last went hands-on; kept after the hand-back.
  handsOnSince?: number;
  // The user handed it back in the Chief's conversation, and the session
  // has not yet sent its handoff.
  handoffOwed?: true;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isAssignmentDirection(value: unknown): value is AssignmentDirection {
  return isObject(value) && (value.director === "user" || value.director === "chief-of-staff") &&
    Number.isSafeInteger(value.since) && (value.by === "session" || value.by === "chief-of-staff") &&
    (value.handsOnSince === undefined || Number.isSafeInteger(value.handsOnSince)) &&
    (value.handoffOwed === undefined || value.handoffOwed === true);
}

// The user directs it, or handed it back and its handoff is still owed:
// either way the Chief's messages about it wait.
export function heldByUser(direction: AssignmentDirection | undefined): boolean {
  return direction?.director === "user" || direction?.handoffOwed === true;
}

export function newer(candidate: AssignmentDirection | undefined, current: AssignmentDirection | undefined): boolean {
  return Boolean(candidate) && (!current || candidate!.since > current.since);
}

// A time later than the current direction's, so a change always wins.
export function nextSince(current: AssignmentDirection | undefined, now = Date.now()): number {
  return Math.max(now, (current?.since ?? 0) + 1);
}

function directionPath(sessionDirectory: string): string {
  return join(sessionDirectory, "direction.json");
}

// By assignment ID. A file that cannot be read throws, so a session never
// lets go of a hold it cannot see.
export async function readDirections(sessionDirectory: string): Promise<Record<string, AssignmentDirection>> {
  let text: string;
  try {
    text = await readFile(directionPath(sessionDirectory), "utf8");
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return {};
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (!isObject(value) || value.version !== 1 || !isObject(value.assignments)) throw new Error("direction.json is not readable");
  const directions: Record<string, AssignmentDirection> = {};
  for (const [id, direction] of Object.entries(value.assignments)) {
    if (isAssignmentDirection(direction)) directions[id] = direction;
  }
  return directions;
}

export async function writeDirections(sessionDirectory: string, directions: Record<string, AssignmentDirection>): Promise<void> {
  const path = directionPath(sessionDirectory);
  await mkdir(sessionDirectory, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ version: 1, assignments: directions }, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function time(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}
