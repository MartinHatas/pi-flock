import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@mariozechner/pi-tui";

export const PROGRESS_CHANGED = "pi-workflow:progress-changed";
export type ProgressState = {
  title: string;
  color: "accent" | "warning" | "success" | "error" | "dim";
  objective?: string;
  summary?: string;
  details?: string[];
};

const clean = (text: string) => stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

function latestRecap(ctx: ExtensionContext) {
  const entry = ctx.sessionManager.getBranch().findLast((item) => item.type === "custom" && item.customType === "ac-recap" && typeof item.data?.text === "string");
  if (entry?.type !== "custom") return;
  const timestamp = Date.parse(entry.timestamp);
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  return { text: clean(entry.data.text), age: Number.isFinite(minutes) ? `${minutes < 1 ? "<1" : minutes}m ago` : "" };
}

export function registerProgress(pi: ExtensionAPI, stateFor: (ctx: ExtensionContext) => ProgressState) {
  let context: ExtensionContext | undefined;
  const refresh = () => {
    const ctx = context;
    if (!ctx?.hasUI) return;
    const recap = latestRecap(ctx);
    const state = stateFor(ctx);
    ctx.ui.setWidget("workflow-progress", (_tui, theme) => ({
      invalidate() {},
      render(width: number) {
        if (width <= 0) return [];
        const lines = [
          theme.bold(theme.fg(state.color, state.title)) + (state.summary ? theme.fg("muted", ` · ${clean(state.summary)}`) : ""),
          ...(state.objective ? [`◎ ${clean(state.objective)}`] : []),
          recap ? `↳ ${recap.age ? `${recap.age} · ` : ""}${recap.text}` : "↳ No recap yet · /recap to write one",
        ];
        return lines.map((line) => {
          const clipped = truncateToWidth(` ${line}`, width, "…");
          return theme.bg("toolPendingBg", clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped))));
        });
      },
    }), { placement: "aboveEditor" });
  };

  pi.on("session_start", (_event, ctx) => { context = ctx; refresh(); });
  pi.on("session_tree", () => refresh());
  pi.on("session_shutdown", () => { context = undefined; });
  pi.events?.on(PROGRESS_CHANGED, refresh);
  pi.registerCommand("progress", {
    description: "Read the full goal, live status, and saved recap",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      const state = stateFor(ctx);
      const recap = latestRecap(ctx);
      const content = [state.summary, state.objective && `Goal: ${state.objective}`, ...(state.details ?? []), "", recap ? `Recap${recap.age ? ` · ${recap.age}` : ""}: ${recap.text}` : "No saved recap. Use /recap to write one."]
        .filter((line): line is string => typeof line === "string").map(clean);
      await ctx.ui.custom<void>((tui, theme, _keys, done) => {
        let offset = 0;
        let page = 1;
        let total = 0;
        return {
          invalidate() {},
          render(width: number) {
            if (width <= 0) return [];
            const lines = content.flatMap((line) => wrapTextWithAnsi(line, width));
            page = Math.max(1, tui.terminal.rows - 8);
            total = lines.length;
            offset = Math.max(0, Math.min(offset, total - page));
            return [theme.bold(theme.fg(state.color, `/progress · ${state.title}`)), ...lines.slice(offset, offset + page), theme.fg("dim", `${offset + 1}–${Math.min(offset + page, total)}/${total} · ↑↓ PgUp/Dn · Esc close`)].map((line) => truncateToWidth(line, width, "…"));
          },
          handleInput(data: string) {
            if (matchesKey(data, "escape")) return done();
            if (matchesKey(data, "up")) offset--;
            else if (matchesKey(data, "down")) offset++;
            else if (matchesKey(data, "pageUp")) offset -= page;
            else if (matchesKey(data, "pageDown")) offset += page;
            else if (matchesKey(data, "home")) offset = 0;
            else if (matchesKey(data, "end")) offset = total;
            else return;
            tui.requestRender();
          },
        };
      });
    },
  });
  return refresh;
}
