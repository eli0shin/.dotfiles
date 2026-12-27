import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";

// Fullscreen Pi sends each picture once and only places it after that. When Horde attaches again or catches up on a
// hidden tab, herdr-core repaints its screen without pictures (herdrdev/herdr-core#234), so they stay blank. Horde
// reports focus each time, so make Pi forget what it sent before then. Pi sends the others when they scroll into view.
// `uploadedKittyImages` is Pi's own. If a Pi update changes it, nothing is touched.

const PROBE = "resend-pictures";
const FOCUS = /\x1b\[([IO])/g;
const PICTURE_ID = /\x1b_G[^;]*?\bi=(\d+)/;
// Horde reports focus just before it asks for the repaint, so pictures sent at once could still miss it.
const SETTLE_MS = 150;
// Coming back often changes the size, which can make Pi send its pictures by itself. Attaching applies the size, and
// the focus follows a round trip later.
const RESIZE_MS = 2000;

type Sent = Map<unknown, { transmissionGeneration?: number } | undefined>;
type PiTui = TUI & { uploadedKittyImages?: unknown; getScreenLines?(): string[] };

/** The pictures Pi takes the terminal to hold. Undefined in regular mode and in a Pi this doesn't recognise. */
function sentPictures(tui: PiTui): Sent | undefined {
  const sent = tui.uploadedKittyImages;
  return sent instanceof Map && typeof tui.getScreenLines === "function" ? sent : undefined;
}

/** Makes Pi forget the pictures in `before` that it hasn't sent again since, and draw those on screen. */
function forget(tui: PiTui, before: Sent): void {
  const sent = sentPictures(tui);
  if (!sent) return;
  const onScreen = new Set<unknown>(tui.getScreenLines!().map((line) => Number(PICTURE_ID.exec(line)?.[1])));
  let redraw = false;
  for (const [id, picture] of before) {
    if (sent.get(id)?.transmissionGeneration !== picture?.transmissionGeneration) continue;
    sent.delete(id);
    if (onScreen.has(id)) redraw = true;
  }
  if (redraw) tui.requestRender(true);
}

export default function resendPictures(pi: ExtensionAPI): void {
  if (!process.env.HC_TERMINAL_ID) return;
  let cleanup: (() => void) | undefined;

  pi.on("session_start", (_event, ctx) => {
    cleanup?.();
    cleanup = undefined;
    if (ctx.mode !== "tui") return;

    let tui: PiTui | undefined;
    ctx.ui.setWidget(PROBE, (current) => {
      tui = current;
      return { render: () => [], invalidate() {} };
    });
    ctx.ui.setWidget(PROBE, undefined);
    if (!tui) return;
    const current: PiTui = tui;

    let timer: NodeJS.Timeout | undefined;
    let resized: { at: number; before: Sent } | undefined;
    const copy = (): Sent => new Map(sentPictures(current));
    const onResize = () => { resized = { at: performance.now(), before: copy() }; };
    const onFocus = (gained: boolean) => {
      clearTimeout(timer);
      const recent = resized && performance.now() - resized.at < RESIZE_MS ? resized.before : undefined;
      resized = undefined;
      if (!gained) return;
      const before = recent ?? copy();
      if (before.size > 0) timer = setTimeout(() => forget(current, before), SETTLE_MS);
    };
    // Fullscreen Pi keeps focus events from extensions, so read them from stdin.
    const onInput = (data: Buffer | string) => {
      for (const [, event] of data.toString().matchAll(FOCUS)) onFocus(event === "I");
    };
    process.stdout.on("resize", onResize);
    process.stdin.on("data", onInput);

    cleanup = () => {
      clearTimeout(timer);
      process.stdout.off("resize", onResize);
      process.stdin.off("data", onInput);
    };
  });

  pi.on("session_shutdown", () => {
    cleanup?.();
    cleanup = undefined;
  });
}
