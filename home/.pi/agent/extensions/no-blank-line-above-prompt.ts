import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, type Component, type TUI } from "@earendil-works/pi-tui";

// Pi refills the container above the prompt box on every widget change, always starting with a blank line, and has no
// setting for it. Refuse that line. In a layout this doesn't recognise, nothing is touched and the blank line stays.

const PROBE = "no-blank-line-above-prompt";

function refuseLeadingSpacer(container: Container): () => void {
  const original = container.addChild;
  const addChild = (component: Component) => {
    if (container.children.length === 0 && component instanceof Spacer) return;
    original.call(container, component);
  };
  container.addChild = addChild;
  return () => {
    if (container.addChild === addChild) container.addChild = original;
  };
}

/** The container Pi put `widget` in, when it starts with the blank line. */
function findSpacedContainer(tui: Pick<TUI, "children">, widget: Component): Container | undefined {
  return tui.children.find((child): child is Container =>
    child instanceof Container && child.children[0] instanceof Spacer && child.children.includes(widget));
}

export default function noBlankLineAbovePrompt(pi: ExtensionAPI): void {
  let restore: (() => void) | undefined;

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    // A widget that is gone before Pi draws again: it shows which container holds the widgets, and removing it makes
    // Pi refill that container.
    const widget = new Container();
    let tui: TUI | undefined;
    ctx.ui.setWidget(PROBE, (current) => {
      tui = current;
      return widget;
    });
    const container = tui && findSpacedContainer(tui, widget);
    if (container) restore = refuseLeadingSpacer(container);
    ctx.ui.setWidget(PROBE, undefined);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (!restore) return;
    restore();
    restore = undefined;
    ctx.ui.setWidget(PROBE, undefined);
  });
}
