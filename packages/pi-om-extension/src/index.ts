import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  type ExtensionAPI,
  type ExtensionContext,
  type SessionBoundaryDraft,
  VERSION,
} from "@earendil-works/pi-coding-agent";

import { resolveConfig } from "./config.js";
import { connectMinions } from "./minions.js";
import type { ModelAccess } from "./models.js";
import { registerRecallTool } from "./recall-tool.js";
import { type Host, PREFIX_SIGNAL_CHANNEL, SessionOM } from "./runtime.js";
import {
  controlEntry,
  type EffectiveOM,
  OM_CONTROL,
  readExplicitChoice,
} from "./session-control.js";
import { type ChunkData, OM_CHUNK, renderActiveObservations } from "./state.js";
import { formatStatusReport, registerRenderers } from "./ui.js";

export { resolveConfig } from "./config.js";
export { SessionOM } from "./runtime.js";
export { controlEntry, OM_CONTROL, readExplicitChoice } from "./session-control.js";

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

function toggleConfirmation(sessionId: string, mode: EffectiveOM): string {
  if (mode.kind === "active") return `OM enabled for session ${sessionId}.`;
  if (mode.desired) {
    const why = mode.disabled ? "disabled by PI_OM_DISABLE" : "no observer model is available";
    const readable = mode.published ? " Existing memory and recall remain readable." : "";
    return `OM selected for session ${sessionId}, blocked: ${why}. No observational memory work will run.${readable}`;
  }
  if (mode.kind === "paused") {
    const why = mode.disabled
      ? " PI_OM_DISABLE=1 blocks all work."
      : mode.reason === "no-observer"
        ? " No observer model is available."
        : "";
    return `OM paused for session ${sessionId}.${why} Existing memory and recall remain readable.`;
  }
  const why = mode.disabled
    ? " PI_OM_DISABLE=1 blocks all work."
    : mode.reason === "no-observer"
      ? " No observer model is available."
      : "";
  return `OM off for session ${sessionId}.${why} Input is unchanged.`;
}

/**
 * Observational memory for Pi, ported from Mastra Code's OM (`@mastra/memory@1.41.0`).
 * Starts off in every new Pi session; /om:toggle is the only action that selects this
 * session, and /om only reports status. All state lives in the session as `om.*` custom
 * entries plus context edits.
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
  const minions = connectMinions(pi);
  const recall = registerRecallTool(pi, config);

  function session(ctx: ExtensionContext): SessionOM {
    const id = ctx.sessionManager.getSessionId();
    let om = sessions.get(id);
    if (!om) {
      for (const [otherId, other] of sessions) {
        other.dispose("switch");
        sessions.delete(otherId);
      }
      om = new SessionOM(id, config, {
        onInvalidate: (reason) => minions.invalidate(reason, id),
      });
      sessions.set(id, om);
    }
    return om;
  }

  function host(ctx: ExtensionContext): Host {
    return {
      registry: ctx.modelRegistry as unknown as ModelAccess,
      model: ctx.model,
      branch: () => ctx.sessionManager.getBranch(),
      entries: () => ctx.sessionManager.getEntries(),
      projection: () => ctx.sessionManager.buildSessionProjection().entries,
      isIdle: () => ctx.isIdle(),
      appendEntry: (customType, data) => pi.appendEntry(customType, data),
      setStatus: (text) => ctx.ui.setStatus(STATUS_KEY, text),
      getSessionName: () => pi.getSessionName(),
      setSessionName: (name) => pi.setSessionName(name),
      now: () => Date.now(),
    };
  }

  function bindParent(ctx: ExtensionContext, om: SessionOM): void {
    minions.setParent({
      sessionId: om.sessionId,
      branch: () => ctx.sessionManager.getBranch(),
      entries: () => ctx.sessionManager.getEntries(),
    });
  }

  function indexChunks(ctx: ExtensionContext, drafts: readonly SessionBoundaryDraft[] = []): void {
    chunkIndex.clear();
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === OM_CHUNK) {
        const data = entry.data as ChunkData | undefined;
        if (data?.id) chunkIndex.set(data.id, data);
      }
    }
    for (const draft of drafts) {
      if (draft.type === "custom" && draft.customType === OM_CHUNK) {
        const data = draft.data as ChunkData | undefined;
        if (data?.id) chunkIndex.set(data.id, data);
      }
    }
  }

  registerRenderers(pi, (id) => chunkIndex.get(id));

  pi.on("session_start", (_event, ctx) => {
    const om = session(ctx);
    bindParent(ctx, om);
    om.refresh(host(ctx));
    indexChunks(ctx);
    recall.sync(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId();
    const om = sessions.get(id);
    if (!om) {
      minions.invalidate("shutdown", id);
      return;
    }
    om.dispose("shutdown");
    sessions.delete(om.sessionId);
  });

  pi.on("model_select", (_event, ctx) => {
    const om = session(ctx);
    om.onModelSelect(host(ctx));
    recall.sync(ctx);
  });

  pi.on("agent_start", (_event, ctx) => {
    session(ctx).startRun(host(ctx));
  });

  pi.on("context", async (_event, ctx) => {
    const om = session(ctx);
    const h = host(ctx);
    recall.sync(ctx);
    await om.onContext(h);
    recall.sync(ctx);
    // Emitted from `context` so every `context_with_system` handler (hashline masks there)
    // has it for this request, whatever the load order.
    const signal = om.prefixSignal(h);
    if (signal) pi.events.emit(PREFIX_SIGNAL_CHANNEL, { source: "pi-om", ...signal });
    return undefined;
  });

  pi.on("context_with_system", (event, ctx) => {
    recall.sync(ctx);
    const messages = session(ctx).onSystem(event.messages as AgentMessage[], host(ctx));
    return messages ? { messages } : undefined;
  });

  pi.on("turn_end", async (event, ctx) => {
    const drafts = await session(ctx).onTurnEnd(
      { contextEntries: event.context.contextEntries },
      host(ctx),
    );
    indexChunks(ctx, drafts);
    if (drafts.length === 0) return undefined;
    return { entries: [...event.entries, ...drafts] };
  });

  pi.on("agent_before_settle", (event, ctx) => {
    const drafts = session(ctx).onSettle(
      { contextEntries: event.context.contextEntries },
      host(ctx),
    );
    indexChunks(ctx, drafts);
    if (drafts.length === 0) return undefined;
    return { entries: [...event.entries, ...drafts] };
  });

  pi.on("session_tree", (_event, ctx) => {
    const om = session(ctx);
    om.onTreeChange(host(ctx));
    bindParent(ctx, om);
    indexChunks(ctx);
    recall.sync(ctx);
  });

  pi.on("session_compact", (_event, ctx) => {
    session(ctx).onCompacted(host(ctx));
    indexChunks(ctx);
    recall.sync(ctx);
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
        details: { observationalMemory: true },
      },
    };
  });

  pi.registerCommand("om:toggle", {
    description: "Enable or pause observational memory for this session",
    handler: async (args, ctx) => {
      const id = ctx.sessionManager.getSessionId();
      if (args.trim().length > 0) {
        ctx.ui.notify(
          `Cannot toggle OM for session ${id}: /om:toggle takes no arguments. Nothing changed.`,
          "warning",
        );
        return;
      }
      const current = readExplicitChoice(ctx.sessionManager.getEntries(), id).enabled;
      const next = !current;
      try {
        pi.appendEntry(OM_CONTROL, controlEntry(id, next));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`Could not change OM for session ${id}: ${reason}`, "error");
        return;
      }
      const recorded = readExplicitChoice(ctx.sessionManager.getEntries(), id);
      if (recorded.enabled !== next) {
        ctx.ui.notify(`OM choice was not recorded for session ${id}. Nothing changed.`, "error");
        return;
      }
      const om = session(ctx);
      const h = host(ctx);
      const mode = om.onControlChanged(h);
      if (mode.kind === "active") bindParent(ctx, om);
      recall.sync(ctx);
      ctx.ui.notify(
        toggleConfirmation(id, mode),
        mode.kind === "active" || (!mode.desired && !mode.disabled) ? "info" : "warning",
      );
    },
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
      const snapshot = om.snapshot(h);
      ctx.ui.notify(formatStatusReport(snapshot, om.events, om.cacheTtlMs(h)), "info");
    },
  });
}
