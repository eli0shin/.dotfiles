// Where the Chief of Staff keeps its state on this machine. A module of its
// own, with no Pi imports, so pi-mail can run it on any machine with Node.
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

export function chiefOfStaffRoot(): string {
  const configured = process.env.PI_CHIEF_OF_STAFF_STATE_DIR?.trim();
  if (configured) return configured;
  const state = process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  return join(state, "pi", "chief-of-staff");
}

// The Workbench, where the Chief of Staff works and the collectors land.
export function workbenchDirectory(): string {
  return resolve(process.env.PI_CHIEF_OF_STAFF_WORKBENCH?.trim() || join(homedir(), "code", "workbench"));
}

export function inWorkbench(cwd: string): boolean {
  const path = relative(workbenchDirectory(), resolve(cwd));
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}
