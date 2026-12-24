import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { ResolvedOMConfig } from "./config.js";
import type { ModelAccess } from "./models.js";
import { recallRange, recallSearch } from "./recall.js";
import {
  type EffectiveOM,
  effectiveModeFromSession,
  recallUnavailableReason,
} from "./session-control.js";

export const OM_RECALL_TOOL = "om_recall";

export interface RecallToolApi {
  tool: ToolDefinition;
  /** Whether om_recall may be exposed and executed for this context. */
  allowed(ctx: ExtensionContext): boolean;
  /** Effective mode derived from the calling session's own entries and active branch. */
  mode(ctx: ExtensionContext): EffectiveOM;
  /** Keep Pi's active tool list aligned with the calling session's effective mode. */
  sync(ctx: ExtensionContext): boolean;
}

export function effectiveModeForContext(
  ctx: ExtensionContext,
  config: ResolvedOMConfig,
): EffectiveOM {
  return effectiveModeFromSession({
    sessionId: ctx.sessionManager.getSessionId(),
    entries: ctx.sessionManager.getEntries(),
    branch: ctx.sessionManager.getBranch(),
    config,
    registry: ctx.modelRegistry as unknown as ModelAccess,
  });
}

function refusal(ctx: ExtensionContext, config: ResolvedOMConfig) {
  const mode = effectiveModeForContext(ctx, config);
  const reason = recallUnavailableReason(mode);
  return {
    content: [{ type: "text" as const, text: `om_recall is unavailable: ${reason}.` }],
    details: undefined,
    isError: true,
  };
}

/**
 * Register om_recall once with defaultActive false. Visibility is synchronized from the
 * current session's effective mode, and execution is gated independently so direct calls
 * cannot read raw history for a fresh-off session. Paging lives in recall.ts.
 */
export function registerRecallTool(pi: ExtensionAPI, config: ResolvedOMConfig): RecallToolApi {
  const Parameters = Type.Object({
    range: Type.Optional(
      Type.String({ description: "Observation group range, `firstEntryId:lastEntryId`." }),
    ),
    query: Type.Optional(
      Type.String({ description: "Case-insensitive text to search for in raw history." }),
    ),
  });

  const tool: ToolDefinition = {
    name: OM_RECALL_TOOL,
    label: "Recall history",
    description:
      "Read raw messages from earlier in this session that observational memory has summarized. Pass an observation group `range` (`first:last` entry ids) or a search `query`.",
    parameters: Parameters,
    defaultActive: false,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const typed = params as { range?: string; query?: string };
      const mode = effectiveModeForContext(ctx, config);
      if (!mode.recall) return refusal(ctx, config);
      // Always resolve against the calling session's own active branch, never a shared one.
      const branch = ctx.sessionManager.getBranch();
      const text = typed.range
        ? recallRange(branch, typed.range)
        : typed.query
          ? recallSearch(branch, typed.query)
          : "Pass a `range` from an observation group or a `query`.";
      return { content: [{ type: "text" as const, text }], details: undefined };
    },
  };

  pi.registerTool(tool);

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== OM_RECALL_TOOL) return undefined;
    const mode = effectiveModeForContext(ctx, config);
    if (mode.recall) return undefined;
    return {
      block: true,
      reason: `om_recall is unavailable: ${recallUnavailableReason(mode)}.`,
    };
  });

  const api: RecallToolApi = {
    tool,
    allowed: (ctx) => effectiveModeForContext(ctx, config).recall,
    mode: (ctx) => effectiveModeForContext(ctx, config),
    sync(ctx) {
      const allowed = api.allowed(ctx);
      if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") {
        return allowed;
      }
      const current = pi.getActiveTools();
      const has = current.includes(OM_RECALL_TOOL);
      if (allowed && !has) pi.setActiveTools([...current, OM_RECALL_TOOL]);
      else if (!allowed && has) {
        pi.setActiveTools(current.filter((name) => name !== OM_RECALL_TOOL));
      }
      return allowed;
    },
  };
  return api;
}
