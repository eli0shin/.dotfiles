// Test extension: registers a tool that blocks until the test releases it, so
// the harness can inject messages via RPC while the tool handler is waiting for
// a result. The test releases every call, current and later, by creating the
// file named by SLOW_TOOL_RELEASE_FILE, and holds them again by deleting it.
import { existsSync, watch } from "node:fs";
import { dirname } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Resolves once `file` exists. Watching starts before the first check, so a release is never missed. */
function released(file: string, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("aborted"));
		let settled = false;
		const finish = (error?: Error) => {
			if (settled) return;
			settled = true;
			watcher.close();
			signal?.removeEventListener("abort", abort);
			if (error) reject(error);
			else resolve();
		};
		const abort = () => finish(new Error("aborted"));
		const watcher = watch(dirname(file), () => { if (existsSync(file)) finish(); });
		signal?.addEventListener("abort", abort, { once: true });
		if (existsSync(file)) finish();
	});
}

export default function (pi: ExtensionAPI) {
	const releaseFile = process.env.SLOW_TOOL_RELEASE_FILE;
	if (!releaseFile) throw new Error("slow-tool-extension: SLOW_TOOL_RELEASE_FILE is not set");
	const params = Type.Object({
		label: Type.Optional(Type.String({ description: "A label to echo back in the result" })),
	});
	pi.registerTool<typeof params>({
		name: "SlowTool",
		label: "A tool that takes a while to return",
		description: "Waits until it is released, then returns. Use this when asked to call SlowTool.",
		parameters: params,
		async execute(_id, params, signal) {
			await released(releaseFile, signal);
			const label = params.label ? ` (${params.label})` : "";
			return { content: [{ type: "text" as const, text: `SlowTool completed${label}` }], details: {} };
		},
	});
}
