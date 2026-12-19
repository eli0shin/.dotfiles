// The herdr-core terminal label a session carries while the user is
// hands-on with work another agent directs (map 002, D5). pi-roster reads
// it into each session's `hands_on`, so agent status finds a handoff the
// user forgot (docs/agents/hands-on.md). The extension that owns the
// relationship writes it: PR Watch for a worker, Chief mail for a session
// that owns Chief assignments. A session is never both.
import { execFile } from "node:child_process";

export const HANDS_ON_LABEL = "dotfiles.pi_hands_on";

export type HandsOnLabel = {
  // When the user went hands-on (the earliest, for several assignments).
  since_ms: number;
  // Who directed the work before the user: whom it goes back to with a handoff.
  from: "orchestrator" | "chief-of-staff";
  orchestration?: string;
  // The Chief's assignments the user directs here.
  assignments?: string[];
};

// JSON for the label, or "" (which removes it) when the user directs nothing here.
export function handsOnLabelValue(label: HandsOnLabel | undefined): string {
  return label ? JSON.stringify(label) : "";
}

type Run = (args: string[], done: (failed: boolean) => void) => void;

const runHc: Run = (args, done) => {
  execFile("hc", args, { timeout: 5000 }, (error) => done(Boolean(error)));
};

// Writes the label on the terminal when its value changes, in order. A
// failed write is retried on the next call. publish(undefined) forgets what
// was written, as on session start, so the next value is written anyway.
export function handsOnLabelPublisher(run: Run = runHc) {
  let published: string | undefined;
  let queue = Promise.resolve();
  return {
    reset(): void {
      published = undefined;
    },
    publish(terminal: string | undefined, label: HandsOnLabel | undefined): Promise<void> {
      if (!terminal) return queue;
      const value = handsOnLabelValue(label);
      if (value === published) return queue;
      published = value;
      queue = queue.then(() => new Promise<void>((resolve) => {
        run(["label", terminal, `${HANDS_ON_LABEL}=${value}`], (failed) => {
          if (failed && published === value) published = undefined;
          resolve();
        });
      }));
      return queue;
    },
  };
}
