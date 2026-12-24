import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  appendLiveNarrativeTail,
  bindTreeActivity,
  NARRATIVE_PREVIEW_MAX,
  sanitizeActivityText,
} from "../activity.js";
import { requireAgent } from "../agents.js";
import { type MinionsContributions, resolveParentRecallGrant } from "../contributions.js";
import { logger } from "../logger.js";
import { defaultMinionTemplate } from "../minions.js";
import { modelPolicyFor } from "../model-context.js";
import { type ModesConfig, selectModel } from "../model-policy.js";
import { runMinionSession } from "../spawn.js";
import type { SubsessionManager } from "../subsessions/manager.js";
import type { ParentToolRef } from "../subsessions/types.js";
import type { BatchMinionItem } from "../tools/spawn.js";
import type { AgentTree } from "../tree.js";
import type { AgentConfig, SpawnResult } from "../types.js";
import type { BatchCoordinator } from "./batch.js";

function resolveAgentConfig(
  agentName: string,
  cwd: string,
  contributions: MinionsContributions,
): AgentConfig {
  return requireAgent(agentName, cwd, { contributions });
}

function formatModelReference(model: Model<Api>): string {
  return `${model.provider}/${model.id}`;
}

function resolveModelReference(
  modelReference: string | undefined,
  ctx: ExtensionContext,
): Model<Api> | undefined {
  if (!modelReference?.trim()) return ctx.model;

  const requested = modelReference.trim();
  const availableModels = ctx.modelRegistry.getAll();

  if (requested.includes("/")) {
    const [provider, ...idParts] = requested.split("/");
    const modelId = idParts.join("/");
    const found = provider ? ctx.modelRegistry.find(provider, modelId) : undefined;
    if (found) return found;
  }

  const exactMatches = availableModels.filter(
    (model) =>
      model.id === requested ||
      model.name === requested ||
      formatModelReference(model) === requested,
  );

  if (exactMatches.length === 1) return exactMatches[0];
  if (exactMatches.length > 1) {
    throw new Error(
      `Model reference "${requested}" is ambiguous. Use provider/model, e.g. ${exactMatches
        .slice(0, 5)
        .map(formatModelReference)
        .join(", ")}.`,
    );
  }

  const available = availableModels.slice(0, 20).map(formatModelReference).join(", ");
  throw new Error(
    `Model "${requested}" not found. Use a known provider/model reference. Available examples: ${
      available || "none"
    }`,
  );
}

export async function runSingleMinion(opts: {
  spec: { task: string; agent?: string; model?: string; observationGroups?: string[] };
  m: BatchMinionItem;
  isSingleMinion: boolean;
  toolCallId: string;
  controller: AbortController;
  tree: AgentTree;
  ctx: ExtensionContext;
  piConfig: {
    toolSync: { enabled: boolean; maxWait: number };
    modes: ModesConfig;
  };
  parentToolNames: readonly ParentToolRef[];
  subsessionManager: SubsessionManager;
  coordinator: BatchCoordinator;
  contributions: MinionsContributions;
}): Promise<{
  success: boolean;
  result?: SpawnResult;
  error?: string;
}> {
  const {
    spec,
    m,
    isSingleMinion,
    toolCallId,
    controller,
    tree,
    ctx,
    piConfig,
    parentToolNames,
    subsessionManager,
    coordinator,
    contributions,
  } = opts;

  let disposeParentRecall: (() => Promise<void>) | undefined;
  try {
    const config = spec.agent
      ? resolveAgentConfig(spec.agent, ctx.cwd, contributions)
      : defaultMinionTemplate(m.name, { model: spec.model });

    const selection = selectModel(
      spec.model,
      config,
      modelPolicyFor(ctx, tree, piConfig.modes, ctx.cwd, contributions),
    );
    if ("reject" in selection) throw new Error(selection.reject);
    if (selection.ignored)
      logger.warn("spawn:tool", "model ignored", { detail: selection.ignored });
    const selectedModel = resolveModelReference(selection.ref, ctx);
    if (selection.ref && selectedModel) {
      m.model = formatModelReference(selectedModel);
    }
    const agentTools = spec.agent ? contributions.toolsFor(config.name) : [];
    const parentRecall = resolveParentRecallGrant(contributions, {
      parent: ctx,
      child: {
        id: m.id,
        name: m.name,
        task: spec.task,
        agent: spec.agent,
        kind: "spawn",
      },
      observationGroups: spec.observationGroups ?? [],
    });
    disposeParentRecall = parentRecall.dispose;

    const bound = bindTreeActivity(tree, m.id);
    let narrativeTail = "";
    const pushForeground = () => {
      m.activity = tree.get(m.id)?.lastActivity;
      coordinator.emit(true);
    };
    const unsubActivity = tree.onNodeChange(m.id, pushForeground);
    let result: SpawnResult;
    try {
      pushForeground();
      result = await runMinionSession(config, spec.task, {
        id: m.id,
        name: m.name,
        signal: controller.signal,
        modelRegistry: ctx.modelRegistry,
        parentModel: selectedModel,
        cwd: ctx.cwd,
        subsessionManager,
        spawnedBy: toolCallId,
        parentSessionPath: ctx.sessionManager?.getSessionFile() ?? undefined,
        parentToolNames,
        customTools: [...agentTools, ...parentRecall.tools],
        extraTools: [
          ...agentTools.map((tool) => tool.name),
          ...parentRecall.tools.map((t) => t.name),
        ],
        onDispose: disposeParentRecall,
        toolSyncEnabled: piConfig.toolSync.enabled,
        toolSyncMaxWait: piConfig.toolSync.maxWait * 1000,
        tree,
        onToolActivity: bound.onToolActivity,
        onToolOutput: bound.onToolOutput,
        onTextDelta: (delta) => {
          narrativeTail = appendLiveNarrativeTail(narrativeTail, delta);
          m.finalOutput = sanitizeActivityText(narrativeTail, NARRATIVE_PREVIEW_MAX);
          bound.onTextDelta(delta);
        },
        onTurnEnd: (turnCount) => {
          narrativeTail = "";
          bound.onTurnEnd(turnCount);
        },
        onAgentEnd: bound.onAgentEnd,
        onUsageUpdate: (usage) => {
          tree.updateUsage(m.id, usage);
          m.usage = {
            ...m.usage,
            input: usage.input,
            output: usage.output,
            cacheRead: usage.cacheRead,
            cacheWrite: usage.cacheWrite,
            cost: usage.cost,
          };
        },
      });
    } finally {
      unsubActivity();
      await disposeParentRecall?.();
    }

    const resultStatus = result.status ?? (result.exitCode === 0 ? "completed" : "failed");
    m.status = resultStatus;
    m.finalOutput = result.finalOutput;
    m.usage = result.usage;
    tree.updateStatus(m.id, resultStatus, result.exitCode, result.error);
    tree.updateUsage(m.id, result.usage);
    coordinator.emit(true);

    if (!isSingleMinion) {
      logger.debug("spawn:tool", "batch-minion-finished", {
        id: m.id,
        name: m.name,
        status: m.status,
        exitCode: result.exitCode,
      });
    }

    return { success: result.exitCode === 0, result };
  } catch (err) {
    await disposeParentRecall?.();
    const msg = err instanceof Error ? err.message : String(err);
    m.status = "failed";
    m.finalOutput = msg;
    tree.updateStatus(m.id, "failed", 1, msg);
    logger.error("spawn:tool", isSingleMinion ? "failed" : "batch-minion-failed", {
      id: m.id,
      name: m.name,
      error: msg,
    });
    return { success: false, error: msg };
  }
}
