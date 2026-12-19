// The one Chief of Staff role and who holds it, in a directory of its own:
//   owner.json    the role's record: its address, the session that is the
//                 Chief of Staff now (owner), and the sessions before it
//   holder.json   the one live Pi process running the owner session
// The address names the role, not a Pi session, so it stays the same when
// another session takes the role over. Only the holder writes owner.json, and
// always with one atomic rename, so a takeover that stops partway leaves
// either the old record or the whole new one.
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { claimRoleFile, releaseRoleFile, type RoleHolder } from "../pr-watch.ts";

export const CHIEF_OF_STAFF_ADDRESS = "chief-of-staff";
// Enough earlier tenures to walk back past several short-lived ones.
const MAX_PREDECESSORS = 20;

// A session's time as the Chief of Staff.
export type ChiefTenure = {
  sessionId: string;
  sessionFile: string;
  since: number;
  // Set once the tenure has ended: another session took the role over
  // ("replaced") or the session gave it up ("stopped").
  until?: number;
  ended?: "replaced" | "stopped";
};

export type ChiefRecord = {
  version: 1;
  address: typeof CHIEF_OF_STAFF_ADDRESS;
  // The Chief of Staff now; absent after it stopped and before the next one.
  owner?: ChiefTenure;
  // Earlier tenures, most recent first. The first is the owner's predecessor.
  predecessors: ChiefTenure[];
};

export function chiefOfStaffRoot(): string {
  const configured = process.env.PI_CHIEF_OF_STAFF_STATE_DIR?.trim();
  if (configured) return configured;
  const state = process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  return join(state, "pi", "chief-of-staff");
}

function recordPath(root: string): string {
  return join(root, "owner.json");
}

export function holderPath(root: string): string {
  return join(root, "holder.json");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isTenure(value: unknown): value is ChiefTenure {
  return (
    isObject(value) && typeof value.sessionId === "string" && Boolean(value.sessionId) &&
    typeof value.sessionFile === "string" && Number.isSafeInteger(value.since) &&
    (value.until === undefined || Number.isSafeInteger(value.until)) &&
    (value.ended === undefined || value.ended === "replaced" || value.ended === "stopped")
  );
}

function isChiefRecord(value: unknown): value is ChiefRecord {
  return (
    isObject(value) && value.version === 1 && value.address === CHIEF_OF_STAFF_ADDRESS &&
    (value.owner === undefined || isTenure(value.owner)) &&
    Array.isArray(value.predecessors) && value.predecessors.every(isTenure)
  );
}

// The role's record, or undefined before any session took the role up. An
// unreadable record throws rather than reading as empty, so no takeover can
// write over the predecessors it names.
export async function readChiefRecord(root = chiefOfStaffRoot()): Promise<ChiefRecord | undefined> {
  let text: string;
  try {
    text = await readFile(recordPath(root), "utf8");
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (!isChiefRecord(value)) throw new Error(`The Chief of Staff record ${recordPath(root)} is not readable`);
  return value;
}

async function writeChiefRecord(root: string, record: ChiefRecord): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = join(root, `.owner.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, recordPath(root));
  } finally {
    await rm(temporary, { force: true });
  }
}

// The session the Chief of Staff took over from: the latest earlier tenure.
export function predecessorOf(record: ChiefRecord | undefined): ChiefTenure | undefined {
  return record?.predecessors[0];
}

type Claimant = {
  sessionId: string;
  sessionFile: string;
  holder: RoleHolder;
  isLive: (holder: RoleHolder) => boolean;
  now?: number;
};

export type TakeUpResult =
  // tookOver: the role passed to the claimant now, rather than it already owning it.
  | { held: true; record: ChiefRecord; predecessor?: ChiefTenure; tookOver: boolean }
  | { held: false; holder?: RoleHolder };

// Makes the claimant the Chief of Staff. It first claims the holder file,
// which fails while another live Pi process holds the role, then records
// itself as the owner and the previous owner as its predecessor.
export async function takeUpChiefRole(root: string, claimant: Claimant): Promise<TakeUpResult> {
  const claim = await claimRoleFile(holderPath(root), claimant.holder, claimant.isLive);
  if (!claim.held) return { held: false, holder: claim.holder };
  let previous: ChiefRecord | undefined;
  try {
    previous = await readChiefRecord(root);
  } catch (error) {
    await releaseRoleFile(holderPath(root), claimant.holder.token);
    throw error;
  }
  const now = claimant.now ?? Date.now();
  const owner = previous?.owner;
  if (owner?.sessionId === claimant.sessionId) {
    return { held: true, record: previous!, predecessor: predecessorOf(previous), tookOver: false };
  }
  const predecessors = owner
    ? [{ ...owner, until: now, ended: "replaced" as const }, ...(previous?.predecessors ?? [])]
    : previous?.predecessors ?? [];
  const record: ChiefRecord = {
    version: 1,
    address: CHIEF_OF_STAFF_ADDRESS,
    owner: { sessionId: claimant.sessionId, sessionFile: claimant.sessionFile, since: now },
    predecessors: predecessors.slice(0, MAX_PREDECESSORS),
  };
  try {
    await writeChiefRecord(root, record);
  } catch (error) {
    await releaseRoleFile(holderPath(root), claimant.holder.token);
    throw error;
  }
  return { held: true, record, predecessor: predecessorOf(record), tookOver: true };
}

export type ResumeResult =
  | { outcome: "held"; record: ChiefRecord }
  | { outcome: "standby"; holder?: RoleHolder }
  | { outcome: "not-owner" };

// Takes the role back for a session that already owns it, such as on resume
// or reload. A session that does not own it takes nothing here: becoming the
// Chief of Staff is always an explicit takeUpChiefRole.
export async function resumeChiefRole(root: string, claimant: Omit<Claimant, "sessionFile">): Promise<ResumeResult> {
  const record = await readChiefRecord(root);
  if (record?.owner?.sessionId !== claimant.sessionId) return { outcome: "not-owner" };
  const claim = await claimRoleFile(holderPath(root), claimant.holder, claimant.isLive);
  if (!claim.held) return { outcome: "standby", holder: claim.holder };
  // A takeover can finish between the read and the claim.
  const current = await readChiefRecord(root);
  if (current?.owner?.sessionId !== claimant.sessionId) {
    await releaseRoleFile(holderPath(root), claimant.holder.token);
    return { outcome: "not-owner" };
  }
  return { outcome: "held", record: current };
}

// Whether the holder token still holds the role for the session.
export async function holdsChiefRole(root: string, sessionId: string, token: string): Promise<boolean> {
  const [holder, record] = await Promise.all([
    readFile(holderPath(root), "utf8").then((text) => JSON.parse(text) as unknown, () => undefined),
    readChiefRecord(root),
  ]);
  return isObject(holder) && holder.token === token && record?.owner?.sessionId === sessionId;
}

// The owner gives the role up: the record keeps it as the next owner's
// predecessor, and the holder file goes.
export async function stopChiefRole(
  root: string,
  stopping: { sessionId: string; token: string; now?: number },
): Promise<void> {
  const record = await readChiefRecord(root);
  const owner = record?.owner;
  if (record && owner?.sessionId === stopping.sessionId) {
    await writeChiefRecord(root, {
      version: 1,
      address: CHIEF_OF_STAFF_ADDRESS,
      predecessors: [
        { ...owner, until: stopping.now ?? Date.now(), ended: "stopped" as const },
        ...record.predecessors,
      ].slice(0, MAX_PREDECESSORS),
    });
  }
  await releaseRoleFile(holderPath(root), stopping.token);
}

// Lets the role go without giving it up, such as when the process exits.
export async function releaseChiefRole(root: string, token: string): Promise<void> {
  await releaseRoleFile(holderPath(root), token);
}
