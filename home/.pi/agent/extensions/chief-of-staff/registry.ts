// Which sessions in this Pi process hold which role. Pi loads every extension
// again for each session, and the Chief of Staff extension and PR Watch each
// own one half of the roles, so the record lives on globalThis, keyed by
// session ID. The Chief extension sets the Chief role; PR Watch sets the
// orchestration roles. Each reads the other's to keep the roles apart.

// "held": this process holds the Chief role. "standby": this session owns the
// role but another live Pi process holds it, such as the copy it was resumed from.
export type ChiefRole = "held" | "standby";
export type CoordinationRole = "orchestrator" | "worker";

type Registry = {
  chief: Map<string, ChiefRole>;
  coordination: Map<string, CoordinationRole>;
  listeners: Set<(sessionId: string) => void>;
  // Tokens of the Chief role holders in this process, live until they release.
  holderTokens: Set<string>;
  // Rereads a session's Chief role from the record, per session.
  refreshers: Map<string, () => Promise<void>>;
  // Whether PR Watch in this process runs the session (true) or waits on
  // standby for another process holding its orchestration role (false).
  prWatchHolds: Map<string, boolean>;
  // Tokens of the mail holders in this process, live until they release.
  mailHolderTokens: Set<string>;
  // Sessions whose Chief mail holder here owns an open errand.
  errandOwners: Set<string>;
};

const REGISTRY = Symbol.for("dotfiles.chief-of-staff.registry");

// The record outlives a /reload, which can load a newer version of this
// file, so every field is filled in on its own.
function registry(): Registry {
  const globals = globalThis as typeof globalThis & { [REGISTRY]?: Partial<Registry> };
  const record = (globals[REGISTRY] ??= {});
  record.chief ??= new Map();
  record.coordination ??= new Map();
  record.listeners ??= new Set();
  record.holderTokens ??= new Set();
  record.refreshers ??= new Map();
  record.prWatchHolds ??= new Map();
  record.mailHolderTokens ??= new Set();
  record.errandOwners ??= new Set();
  return record as Registry;
}

function notify(sessionId: string): void {
  for (const listener of [...registry().listeners]) listener(sessionId);
}

// The session's Chief of Staff role in this process, if it owns the role.
export function chiefRole(sessionId: string | undefined): ChiefRole | undefined {
  return sessionId ? registry().chief.get(sessionId) : undefined;
}

export function setChiefRole(sessionId: string, role: ChiefRole | undefined): void {
  const chief = registry().chief;
  if (chief.get(sessionId) === role) return;
  if (role) chief.set(sessionId, role);
  else chief.delete(sessionId);
  notify(sessionId);
}

// The session's orchestration role in this process, as PR Watch resolved it.
export function coordinationRole(sessionId: string | undefined): CoordinationRole | undefined {
  return sessionId ? registry().coordination.get(sessionId) : undefined;
}

export function setCoordinationRole(sessionId: string, role: CoordinationRole | undefined): void {
  const coordination = registry().coordination;
  if (coordination.get(sessionId) === role) return;
  if (role) coordination.set(sessionId, role);
  else coordination.delete(sessionId);
  notify(sessionId);
}

// Calls listener with the session ID whenever either role of a session
// changes. Returns the unsubscribe function; call it on session shutdown.
export function onRoleChange(listener: (sessionId: string) => void): () => void {
  registry().listeners.add(listener);
  return () => registry().listeners.delete(listener);
}

export function chiefHolderTokens(): Set<string> {
  return registry().holderTokens;
}

// The Chief extension instance running a session registers how to reread its
// role. Another Pi process running a copy of the session can take the role
// up at any time, so PR Watch rereads it before an action that would give the
// session a role or a watch, rather than wait for the periodic check.
export function setChiefRefresher(sessionId: string, refresh: (() => Promise<void>) | undefined): void {
  const refreshers = registry().refreshers;
  if (refresh) refreshers.set(sessionId, refresh);
  else refreshers.delete(sessionId);
}

export async function refreshChiefRole(sessionId: string | undefined): Promise<void> {
  const refresh = sessionId ? registry().refreshers.get(sessionId) : undefined;
  await refresh?.().catch(() => undefined);
}

// Set by PR Watch once it has resolved a session's role in this process:
// true when this process runs it, false while another process holds its
// orchestration role and this one waits on standby. Undefined until then.
// The Chief's mail reads a session's messages only where this is true, so a
// standby copy of an orchestrator never takes them.
export function prWatchHolds(sessionId: string | undefined): boolean | undefined {
  return sessionId ? registry().prWatchHolds.get(sessionId) : undefined;
}

export function setPrWatchHolds(sessionId: string, holds: boolean | undefined): void {
  const map = registry().prWatchHolds;
  if (map.get(sessionId) === holds) return;
  if (holds === undefined) map.delete(sessionId);
  else map.set(sessionId, holds);
  notify(sessionId);
}

export function mailHolderTokens(): Set<string> {
  return registry().mailHolderTokens;
}

// Set by the Chief's mail while this process holds a session's mail and the
// session owns an open errand (start_errand). PR Watch gives such a session
// yield_turn, for the errand's talk-to-the-user contract (map 024, D1).
export function errandOwner(sessionId: string | undefined): boolean {
  return sessionId ? registry().errandOwners.has(sessionId) : false;
}

export function setErrandOwner(sessionId: string, owns: boolean): void {
  const owners = registry().errandOwners;
  if (owners.has(sessionId) === owns) return;
  if (owns) owners.add(sessionId);
  else owners.delete(sessionId);
  notify(sessionId);
}
