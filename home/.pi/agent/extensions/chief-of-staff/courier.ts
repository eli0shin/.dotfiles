// Moves the Chief of Staff's mail: one exchange() per machine with linked
// sessions, in process on the Chief's own machine and through hc's
// `exec --on` everywhere else (pi-mail exchange there). A machine that
// cannot be reached keeps its mail queued and is retried on a later round,
// so a target that disconnects and reconnects gets everything in order.
import { spawn } from "node:child_process";
import {
  applyExchange,
  exchange,
  exchangeMachines,
  exchangeRequestFor,
  isExchangeResponse,
  readChiefMailState,
  recordUnreachable,
  writeChiefMailState,
  type ExchangeRequest,
  type ExchangeResponse,
  type MailRecord,
} from "./mail.ts";

export type MailMachine = { id: string; local: boolean };

export type MailTransport = {
  // Runs exchange() on the machine, or throws saying why it could not.
  exchange(machine: MailMachine, request: ExchangeRequest): Promise<ExchangeResponse>;
};

type HcMachine = { id: string; name: string; state: string };

function run(command: string, args: string[], input: string | undefined, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error((stderr.trim().split("\n").pop() || `${command} ${args[0]} ended with ${signal ?? `code ${code}`}`)));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input ?? "");
  });
}

// The command hc runs on another machine. The machine's home is the working
// directory there, and pi-mail comes with these dotfiles.
export const REMOTE_EXCHANGE = ["sh", "-c", 'exec "$HOME/.local/bin/pi-mail" exchange'];

// Local mail in process; another machine's through hc, which names it by
// this core's name for it. The name can change, so it is looked up by the
// machine's permanent ID each round.
export function hcTransport(root: string, options: { hc?: string; timeoutS?: number } = {}): MailTransport {
  const hc = options.hc ?? "hc";
  const timeoutS = options.timeoutS ?? 30;
  return {
    async exchange(machine, request) {
      if (machine.local) return exchange(root, request);
      const listing: unknown = JSON.parse(await run(hc, ["machine", "ls", "--json"], undefined, 15_000));
      const machines = (listing as { machines?: HcMachine[] })?.machines ?? [];
      const found = machines.find((candidate) => candidate.id === machine.id);
      if (!found) throw new Error("hc on this machine no longer reaches it (not in hc machine ls)");
      if (found.state !== "connected") throw new Error(`hc reports ${found.name} ${found.state}`);
      const output = await run(
        hc,
        ["exec", "--on", found.name, "--timeout", String(timeoutS), "-i", ...REMOTE_EXCHANGE],
        JSON.stringify(request),
        (timeoutS + 15) * 1000,
      );
      const response: unknown = JSON.parse(output);
      if (!isExchangeResponse(response)) throw new Error(`pi-mail on ${found.name} answered with something else`);
      return response;
    },
  };
}

export type CourierResult = { received: MailRecord[]; problems: string[]; contacted: string[] };

// One round: an exchange with each machine due. The state is read and
// written under lock; the exchanges themselves run outside it, and their
// results apply to the state as it is by then, by message ID.
export async function runCourier(
  root: string,
  transport: MailTransport,
  options: {
    lock: <T>(work: () => Promise<T>) => Promise<T>;
    due?: (machine: MailMachine) => boolean;
    // True once the caller no longer holds the Chief's mail, such as after
    // a reload. A result then goes unrecorded; the next holder's round
    // repeats the exchange, which changes nothing twice.
    stale?: () => boolean;
    now?: () => number;
  },
): Promise<CourierResult> {
  const now = options.now ?? Date.now;
  const plans = await options.lock(async () => {
    const state = await readChiefMailState(root);
    const plans: Array<{ machine: MailMachine; request: ExchangeRequest }> = [];
    for (const id of await exchangeMachines(root, state)) {
      const machine = { id, local: Object.values(state.links).some((link) => link.machineId === id && link.local) };
      if (options.due && !options.due(machine)) continue;
      plans.push({ machine, request: await exchangeRequestFor(root, state, id) });
    }
    return plans;
  });
  const result: CourierResult = { received: [], problems: [], contacted: [] };
  for (const { machine, request } of plans) {
    let response: ExchangeResponse | undefined;
    let failure: string | undefined;
    try {
      response = await transport.exchange(machine, request);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (options.stale?.()) break;
    result.contacted.push(machine.id);
    await options.lock(async () => {
      if (options.stale?.()) return;
      const state = await readChiefMailState(root);
      if (response) {
        const applied = await applyExchange(root, state, machine.id, response, now());
        result.received.push(...applied.received);
        result.problems.push(...applied.problems);
      } else recordUnreachable(state, machine.id, failure ?? "unknown", now());
      await writeChiefMailState(root, state);
    });
  }
  return result;
}
