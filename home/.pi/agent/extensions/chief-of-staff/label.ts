// The herdr-core terminal label the Pi process holding the Chief of Staff
// role carries, so Horde can tell the Chief's terminal apart and pin it.
import { execFile, spawnSync } from "node:child_process";

export const CHIEF_LABEL = "dotfiles.pi_chief_of_staff";

type Run = (args: string[], done: (failed: boolean) => void) => void;

const runHc: Run = (args, done) => {
  execFile("hc", args, { timeout: 5000 }, (error) => done(Boolean(error)));
};

// Exit listeners run synchronously, so the clear on exit cannot use execFile.
const runHcNow = (args: string[]): void => {
  spawnSync("hc", args, { timeout: 2000, stdio: "ignore" });
};

// Writes `1` while held and "" (which removes the label) otherwise, when the
// value changes, in order. A failed write is retried on the next call. A new
// publisher has written nothing, so its first call always writes.
//
// While the label is set, a process exit listener removes it: Pi exits on an
// uncaught exception with process.exit and no session_shutdown.
export function chiefLabelPublisher(run: Run = runHc, runNow: (args: string[]) => void = runHcNow) {
  let published: string | undefined;
  let queue = Promise.resolve();
  let onExit: (() => void) | undefined;

  function unhookExit(): void {
    if (onExit) process.off("exit", onExit);
    onExit = undefined;
  }

  return {
    publish(terminal: string | undefined, held: boolean): Promise<void> {
      if (!terminal) return queue;
      unhookExit();
      if (held) {
        onExit = () => runNow(["label", terminal, `${CHIEF_LABEL}=`]);
        process.on("exit", onExit);
      }
      const value = held ? "1" : "";
      if (value === published) return queue;
      published = value;
      queue = queue.then(() => new Promise<void>((resolve) => {
        run(["label", terminal, `${CHIEF_LABEL}=${value}`], (failed) => {
          if (failed && published === value) published = undefined;
          resolve();
        });
      }));
      return queue;
    },
    // On reload the label stays; the next instance's publisher takes the exit clear over.
    release(): void {
      unhookExit();
    },
  };
}
