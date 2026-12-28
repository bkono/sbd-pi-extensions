import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { category } from "./activity.js";
import { lifecycle } from "./minions.js";
import { wrap } from "./renderer.js";
import { crossedBoundary, densities, type Group, Transcript } from "./transcript.js";

export default function transcriptExtension(pi: ExtensionAPI) {
  const transcript = new Transcript();
  let active = false;
  function restore(ctx: ExtensionContext) {
    if (active) transcript.restore(ctx.sessionManager.buildContextEntries());
  }
  pi.on("session_start", (_, ctx) => {
    active = ctx.mode === "tui";
    if (!active) return;
    ctx.ui.setHiddenThinkingLabel("");
    restore(ctx);
  });
  pi.on("session_tree", (_, ctx) => restore(ctx));
  pi.on("session_compact", (_, ctx) => restore(ctx));
  pi.on("message_end", ({ message }, ctx) => {
    if (!active) return;
    if (message?.role === "assistant" && crossedBoundary(ctx.sessionManager, message))
      transcript.endRun();
    transcript.message(message);
  });
  pi.registerToolRenderer((name, next) => {
    const native = next();
    return active && native && category(name) ? wrap(transcript, native) : native;
  });
  pi.registerMessageRenderer("minion-lifecycle", lifecycle(transcript));

  pi.registerCommand("density", {
    description: "Set transcript density: compact, grouped, or native",
    getArgumentCompletions: (prefix) =>
      densities.filter((s) => s.startsWith(prefix)).map((value) => ({ label: value, value })),
    async handler(args, ctx) {
      if (!active) return;
      const choice =
        args.trim() ||
        (await ctx.ui.select(`Transcript density (${transcript.density})`, [...densities]));
      if (!choice) return;
      const density = densities.find((d) => d === choice);
      if (!density) return ctx.ui.notify(`Choose ${densities.join(", ")}`, "error");
      transcript.setDensity(density);
      ctx.ui.setHiddenThinkingLabel(density === "native" ? undefined : "");
      ctx.ui.notify(`Transcript: ${density}`);
    },
  });
  async function fold(ctx: ExtensionContext) {
    if (!active) return;
    if (transcript.density === "native" || ctx.ui.getToolsExpanded()) {
      ctx.ui.notify("Switch to compact or grouped with tools collapsed first.");
      return;
    }
    const choices = new Map<string, Group>(
      transcript.groups
        .flatMap((group, i) => {
          const label = group
            .labels()
            .map((l) => l.text)
            .join(" · ");
          return label ? [[`${i + 1} ${group.open ? "▾" : "▸"} ${label}`, group] as const] : [];
        })
        .reverse(),
    );
    if (!choices.size) return ctx.ui.notify("No tool groups yet.");
    const selected = await ctx.ui.select("Toggle tool group", [...choices.keys()]);
    if (selected) choices.get(selected)?.toggle();
  }
  const description = "Expand or collapse one group of tool calls";
  pi.registerCommand("fold", { description, handler: (_, ctx) => fold(ctx) });
  pi.registerShortcut("alt+o", { description, handler: fold });
}
