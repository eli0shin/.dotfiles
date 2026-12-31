// Loaded beside restart/ in the real Pi processes of restart.test.ts: what an
// idle agent can wait for. A code review here never finishes.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCodeReview } from "../../code-review/index.ts";
import usageLimitResume from "../../usage-limit-resume/index.ts";

// As if Pi started this many milliseconds later.
const later = Number(process.env.RESTART_TEST_LATER ?? 0);
if (later) {
  const now = Date.now;
  Date.now = () => now() + later;
}

export default function restartWaits(pi: ExtensionAPI): void {
  registerCodeReview(pi, {
    async startReview() {
      return { sessionId: "review-1", sessionFile: "/reviews/review-1.jsonl", model: "fake/reviewer", done: new Promise(() => {}) };
    },
    async runReview() {
      throw new Error("interactive reviews run in the background");
    },
  });
  usageLimitResume(pi);
}
