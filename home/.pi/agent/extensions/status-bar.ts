import type { ContextUsage, ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// Replaces Pi's footer. Only the terminal's height picks what it shows: under TALL_ROWS just the watched PRs, or
// no footer at all; from there up, title and statuses over context usage and model.

const TALL_ROWS = 32;
// PR Watch keeps this status to the watched PRs' numbers; whatever else it has to say is under another key.
const PRS_STATUS = "pr-watch";
const GAP = 2;

type BarTheme = Pick<Theme, "fg">;

export type Bar = {
  title: string | undefined;
  statuses: ReadonlyMap<string, string>;
  /** Called only for a tall terminal: working it out reads the whole session. */
  context: () => ContextUsage | undefined;
  model: ExtensionContext["model"];
  thinkingLevel: string;
};

function formatWindow(tokens: number): string {
  if (tokens < 1_000) return `${tokens}`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1_000)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function fit(text: string, width: number): string {
  return width > 0 ? truncateToWidth(text, width, "…") : "";
}

/** `left` gives way to `right`. */
function spread(left: string, right: string, width: number): string {
  const end = fit(right, width);
  const start = fit(left, end ? width - visibleWidth(end) - GAP : width);
  return start + " ".repeat(Math.max(0, width - visibleWidth(start) - visibleWidth(end))) + end;
}

function titleLine(title: string, prs: string, others: string, width: number, theme: BarTheme): string {
  // On a narrow terminal the other statuses shorten first, then the title, down to a third of the line.
  const titleRoom = title ? Math.min(visibleWidth(title), Math.floor(width / 3)) + GAP : 0;
  const shownPrs = fit(prs, width - titleRoom);
  const shownOthers = fit(others, width - titleRoom - (shownPrs ? visibleWidth(shownPrs) + 1 : 0));
  return spread(theme.fg("dim", title), [shownOthers, shownPrs].filter(Boolean).join(" "), width);
}

function contextText(usage: ContextUsage | undefined, model: Bar["model"], theme: BarTheme): string {
  const percent = usage ? usage.percent : 0;
  const text = `${percent === null ? "?" : `${percent.toFixed(1)}%`}/${formatWindow(usage?.contextWindow ?? model?.contextWindow ?? 0)}`;
  // Pi's own warning levels.
  return theme.fg((percent ?? 0) > 90 ? "error" : (percent ?? 0) > 70 ? "warning" : "dim", text);
}

function modelText(model: Bar["model"], thinkingLevel: string): string {
  if (!model) return "no-model";
  if (!model.reasoning) return model.id;
  return `${model.id} • ${thinkingLevel === "off" ? "thinking off" : thinkingLevel}`;
}

export function barLines(bar: Bar, width: number, rows: number, theme: BarTheme): string[] {
  const prs = singleLine(bar.statuses.get(PRS_STATUS) ?? "");
  if (rows < TALL_ROWS) return prs ? [fit(prs, width)] : [];

  const others = [...bar.statuses]
    .filter(([key]) => key !== PRS_STATUS)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, text]) => singleLine(text))
    .filter(Boolean)
    .join(" ");
  const title = singleLine(bar.title ?? "");
  return [
    ...(title || prs || others ? [titleLine(title, prs, others, width, theme)] : []),
    spread(contextText(bar.context(), bar.model, theme), theme.fg("dim", modelText(bar.model, bar.thinkingLevel)), width),
  ];
}

/** Context usage reads the whole session and the footer draws on every frame, so reuse it until either changes. */
function contextReader(ctx: ExtensionContext): () => ContextUsage | undefined {
  let last: { leaf: string | null; model: ExtensionContext["model"]; usage: ContextUsage | undefined } | undefined;
  return () => {
    const leaf = ctx.sessionManager.getLeafId();
    const model = ctx.model;
    if (!last || last.leaf !== leaf || last.model !== model) last = { leaf, model, usage: ctx.getContextUsage() };
    return last.usage;
  };
}

export default function statusBar(pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const context = contextReader(ctx);
    // Pi drops this footer before it replaces the session or reloads, so `ctx` is current whenever it draws.
    ctx.ui.setFooter((tui, theme, footerData) => ({
      render: (width) => barLines({
        title: ctx.sessionManager.getSessionName(),
        statuses: footerData.getExtensionStatuses(),
        context,
        model: ctx.model,
        thinkingLevel: pi.getThinkingLevel(),
      }, width, tui.terminal.rows, theme),
      invalidate() {},
    }));
  });
}
