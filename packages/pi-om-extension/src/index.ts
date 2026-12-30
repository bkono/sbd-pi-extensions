import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type ExtensionAPI, type ExtensionContext, VERSION } from "@earendil-works/pi-coding-agent";

import { resolveConfig } from "./config.js";
import type { ModelAccess } from "./models.js";
import { parentRecall, recall, recallParams, sources } from "./recall.js";
import { type Host, PREFIX_SIGNAL_CHANNEL, SessionOM } from "./runtime.js";
import { type ChunkData, OM_CHUNK, renderActiveObservations } from "./state.js";
import { formatStatusReport, registerRenderers } from "./ui.js";

export { resolveConfig } from "./config.js";
export { SessionOM } from "./runtime.js";

const STATUS_KEY = "om";

/**
 * Pi 0.87.0 added context_with_system, context edits and actionable turn_end boundaries.
 * On an older Pi those hooks never fire: OM would activate chunks without the edits that
 * omit their messages, so it must not run at all.
 */
export const MIN_PI_VERSION = "0.87.0";

export function isSupportedPiVersion(version: string | undefined, min = MIN_PI_VERSION): boolean {
  if (!version) return false;
  const parse = (v: string) =>
    v
      .split(/[.-]/)
      .slice(0, 3)
      .map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parse(version), parse(min)];
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]!;
  }
  return true;
}

/**
 * Observational memory for Pi, ported from Mastra Code's OM (`@mastra/memory@1.41.0`).
 * All state lives in the session as `om.*` custom entries plus context edits.
 */
export default function piObservationalMemory(pi: ExtensionAPI): void {
  if (!isSupportedPiVersion(VERSION) || typeof pi.registerEntryRenderer !== "function") {
    pi.on("session_start", (_event, ctx) => {
      ctx.ui.notify(
        `pi-om-extension 1.x needs Pi >= ${MIN_PI_VERSION}; this is Pi ${VERSION ?? "unknown"}. Observational memory is off.`,
        "error",
      );
    });
    return;
  }
  const config = resolveConfig();
  const sessions = new Map<string, SessionOM>();
  const chunkIndex = new Map<string, ChunkData>();

  function session(ctx: ExtensionContext): SessionOM {
    const id = ctx.sessionManager.getSessionId();
    let om = sessions.get(id);
    if (!om) {
      for (const [otherId, other] of sessions) {
        other.dispose();
        sessions.delete(otherId);
      }
      om = new SessionOM(id, config);
      sessions.set(id, om);
    }
    return om;
  }

  function host(ctx: ExtensionContext): Host {
    const id = ctx.sessionManager.getSessionId();
    return {
      selected: () => {
        if (ctx.sessionManager.getSessionId() !== id || sessions.get(id)?.sessionId !== id)
          return false;
        const entries = ctx.sessionManager.getEntries();
        for (let i = entries.length - 1; i >= 0; i--) {
          const entry = entries[i]!;
          if (entry.type !== "custom" || entry.customType !== "om.selection") continue;
          const data = entry.data as { sessionId?: string; enabled?: boolean } | undefined;
          if (data?.sessionId === id) return data.enabled === true;
        }
        return false;
      },
      signal: ctx.signal,
      cwd: ctx.cwd,
      get skills() {
        return pi
          .getCommands()
          .filter((command) => command.source === "skill")
          .map((command) => ({
            name: command.name.slice("skill:".length),
            filePath: command.sourceInfo.path,
          }));
      },
      registry: ctx.modelRegistry as unknown as ModelAccess,
      model: ctx.model,
      branch: () => ctx.sessionManager.getBranch(),
      projection: () => ctx.sessionManager.buildSessionProjection().entries,
      appendEntry: (customType, data) => {
        if (customType === OM_CHUNK) {
          const chunk = data as ChunkData;
          chunkIndex.set(chunk.id, chunk);
        }
        pi.appendEntry(customType, data);
      },
      setStatus: (text) => ctx.ui.setStatus(STATUS_KEY, text),
      getSessionName: () => pi.getSessionName(),
      setSessionName: (name) => pi.setSessionName(name),
      now: () => Date.now(),
    };
  }

  function indexChunks(ctx: ExtensionContext): void {
    chunkIndex.clear();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === OM_CHUNK) {
        const data = entry.data as ChunkData | undefined;
        if (data?.id) chunkIndex.set(data.id, data);
      }
    }
  }

  registerRenderers(pi, (id) => chunkIndex.get(id));

  function syncRecall(ctx: ExtensionContext) {
    const allowed = session(ctx).canRead(host(ctx));
    const active = pi.getActiveTools();
    if (active.includes("om_recall") !== allowed)
      pi.setActiveTools(
        allowed ? [...active, "om_recall"] : active.filter((name) => name !== "om_recall"),
      );
  }

  pi.events.on("pi-minions:ready", () => {
    pi.events.emit("pi-minions:contribute", {
      source: "pi-om-extension",
      excludedChildTools: ["om_recall"],
      taskTools(ctx: ExtensionContext, groups: string[], live: () => boolean) {
        const om = sessions.get(ctx.sessionManager.getSessionId());
        if (!om) return [];
        const h = host(ctx);
        const alive = om.grantLifetime(h);
        const tool = parentRecall(
          groups,
          om.snapshot(h).state,
          h.branch(),
          () => live() && alive(),
        );
        return tool ? [tool] : [];
      },
    });
  });
  pi.events.emit("pi-minions:hello", undefined);

  pi.on("session_start", (_event, ctx) => {
    syncRecall(ctx);
    indexChunks(ctx);
    session(ctx).onModelSelect(host(ctx));
  });
  pi.on("session_shutdown", () => {
    for (const om of sessions.values()) om.dispose();
    sessions.clear();
  });
  pi.on("model_select", (_event, ctx) => {
    session(ctx).onModelSelect(host(ctx));
    syncRecall(ctx);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    syncRecall(ctx);
  });
  pi.on("agent_settled", (_event, ctx) => {
    session(ctx).onIdle();
  });

  pi.on("context_with_system", async (event, ctx) => {
    const om = session(ctx);
    const h = host(ctx);
    const messages = await om.onSystem(event.messages as AgentMessage[], h);
    const signal = om.prefixSignal(h);
    if (signal) pi.events.emit(PREFIX_SIGNAL_CHANNEL, { source: "pi-om", ...signal });
    return messages ? { messages } : undefined;
  });
  pi.on("turn_end", async (event, ctx) => {
    if (event.outcome === "aborted") return;
    const drafts = await session(ctx).onTurnEnd(
      {
        contextEntries: event.context.contextEntries,
        usage: event.message?.role === "assistant" ? event.message.usage : undefined,
      },
      host(ctx),
    );
    if (drafts.length === 0) return undefined;
    return { entries: [...event.entries, ...drafts] };
  });

  pi.on("agent_before_settle", (event, ctx) => {
    const drafts = session(ctx).onSettle(
      { contextEntries: event.context.contextEntries },
      host(ctx),
    );
    if (drafts.length === 0) return undefined;
    return { entries: [...event.entries, ...drafts] };
  });

  pi.on("session_tree", (_event, ctx) => {
    session(ctx).onTreeChange(host(ctx));
    syncRecall(ctx);
    indexChunks(ctx);
  });

  pi.on("session_compact", (_event, ctx) => {
    session(ctx).onCompacted(host(ctx));
    syncRecall(ctx);
    indexChunks(ctx);
  });

  pi.on("session_before_compact", async (event, ctx) => {
    const result = await session(ctx).onCompact(host(ctx), event.signal);
    indexChunks(ctx);
    if (!result) return undefined;
    return {
      compaction: {
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        details: result.details,
      },
    };
  });

  pi.registerCommand("om", {
    description: "Show observational memory status, or `/om observations` for active memory",
    handler: async (args, ctx) => {
      const om = session(ctx);
      const h = host(ctx);
      if (args.trim() === "observations") {
        const text = renderActiveObservations(om.snapshot(h).state);
        ctx.ui.notify(text || "(no active observations yet)", "info");
        return;
      }
      ctx.ui.notify(formatStatusReport(om.snapshot(h), om.events, om.cacheTtlMs(h)), "info");
    },
  });

  pi.registerCommand("om:toggle", {
    description: "Toggle observational memory for this parent session only",
    handler: async (args, ctx) => {
      const om = session(ctx);
      const h = host(ctx);
      const before = h.selected();
      await Promise.resolve();
      if (sessions.get(om.sessionId) !== om) return;
      if (ctx.sessionManager.getSessionId() !== om.sessionId || h.selected() !== before) {
        ctx.ui.notify("Session changed. Run /om:toggle again.", "warning");
        return;
      }
      if (args.trim() || config.disabled || process.env.PI_OM_DISABLE === "1") {
        ctx.ui.notify(
          args.trim() ? "Use /om:toggle without arguments." : "Blocked by PI_OM_DISABLE.",
          "warning",
        );
        return;
      }
      if (!before && !om.enabled({ ...h, selected: () => true })) {
        ctx.ui.notify("No observer available. Configure PI_OM_MODEL or sign in first.", "warning");
        return;
      }
      pi.appendEntry("om.selection", { sessionId: om.sessionId, enabled: !before });
      om.onModelSelect(h);
      syncRecall(ctx);
      ctx.ui.notify(
        before
          ? "Observational memory paused for this session."
          : "Observational memory enabled for this session.",
        "info",
      );
    },
  });

  pi.registerTool({
    name: "om_recall",
    label: "Recall history",
    defaultActive: false,
    description:
      "Recall this branch's raw history. Search by literal query, read a range or page a part by entry ID, part and offset.",
    parameters: recallParams,
    async execute(_id, params, _signal, _update, ctx) {
      const om = sessions.get(ctx.sessionManager.getSessionId());
      if (!om?.canRead(host(ctx))) throw new Error("Observational memory is off for this session");
      return {
        content: [{ type: "text", text: recall(sources(ctx.sessionManager.getBranch()), params) }],
        details: undefined,
      };
    },
  });
}
