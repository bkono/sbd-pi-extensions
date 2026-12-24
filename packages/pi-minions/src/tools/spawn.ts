import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";
import { Type } from "typebox";
import { discoverAgents, requireAgent } from "../agents.js";
import { getConfig } from "../config.js";
import { activeContributions, type MinionsContributions } from "../contributions.js";
import { logger } from "../logger.js";
import {
  defaultMinionTemplate,
  generateAvailableId,
  generateId,
  pickMinionName,
} from "../minions.js";
import { modelPolicyFor } from "../model-context.js";
import { selectModel } from "../model-policy.js";
import { BatchCoordinator, runSingleMinion } from "../spawn/index.js";
import type { SubsessionManager } from "../subsessions/manager.js";
import type { AgentTree } from "../tree.js";
import type { AgentConfig, AgentStatus, UsageStats } from "../types.js";
import { emptyUsage, ObservationGroupReferencesSchema, parseObservationGroups } from "../types.js";

const TaskDescriptor = Type.Object({
  task: Type.String(),
  agent: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  observationGroups: ObservationGroupReferencesSchema,
});

export const SpawnToolParams = Type.Object({
  task: Type.Optional(
    Type.String({ description: "Task to delegate to the agent (use this OR tasks, not both)" }),
  ),
  agent: Type.Optional(
    Type.String({
      description:
        "Discovered agent/template name. Call list_agents if unsure. If omitted, spawns an ephemeral minion.",
    }),
  ),
  model: Type.Optional(Type.String({ description: "Override the agent's model" })),
  tasks: Type.Optional(
    Type.Array(TaskDescriptor, {
      minItems: 1,
      description: "Array of task descriptors for batch spawning (use this OR task, not both)",
    }),
  ),
  observationGroups: ObservationGroupReferencesSchema,
});
export type SpawnToolParams = Static<typeof SpawnToolParams>;

function isBatchParams(params: SpawnToolParams): boolean {
  return "tasks" in params && Array.isArray(params.tasks) && params.tasks.length > 0;
}

export interface BatchMinionItem {
  id: string;
  name: string;
  agentName: string;
  task: string;
  status: AgentStatus;
  usage: UsageStats;
  model?: string;
  finalOutput: string;
  activity?: string;
  spinnerFrame?: number;
}

export interface SpawnToolDetails {
  id: string;
  name: string;
  agentName: string;
  task: string;
  status: AgentStatus;
  usage: UsageStats;
  model?: string;
  finalOutput: string;
  activity?: string;
  spinnerFrame?: number;
  isBatch?: boolean;
  minions?: BatchMinionItem[];
  outputPreviewLines?: number;
  spinnerFrames?: string[];
}

function resolveAgentConfig(
  agentName: string,
  cwd: string,
  contributions: MinionsContributions,
): AgentConfig {
  return requireAgent(agentName, cwd, { contributions });
}

async function executeSpawn(
  specs: Array<{ task: string; agent?: string; model?: string; observationGroups?: string[] }>,
  toolCallId: string,
  tree: AgentTree,
  pi: ExtensionAPI,
  subsessionManager: SubsessionManager,
  signal: AbortSignal | undefined,
  onUpdate: AgentToolUpdateCallback<SpawnToolDetails> | undefined,
  ctx: ExtensionContext,
  contributions: MinionsContributions,
): Promise<AgentToolResult<SpawnToolDetails>> {
  const isSingleMinion = specs.length === 1;
  const piConfig = getConfig(ctx);
  const spinnerFrames = piConfig.display.spinnerFrames;
  const outputPreviewLines = piConfig.display.outputPreviewLines;

  if (!piConfig.allowEphemeral) {
    const ephemeralSpecs = specs.filter((s) => !s.agent);
    if (ephemeralSpecs.length > 0) {
      const { agents } = discoverAgents(ctx.cwd, "both", { contributions });
      const available = agents.map((a) => `- ${a.name}: ${a.description}`).join("\n");
      throw new Error(
        `Ephemeral minions are disabled. You must specify a named agent.\n\nAvailable agents:\n${available || "(none found)"}`,
      );
    }
  }

  logger.info("spawn:tool", isSingleMinion ? "start" : "batch-start", {
    count: specs.length,
    kind: "spawn",
    groupId: undefined,
  });

  if (!isSingleMinion) {
    logger.debug("spawn:tool", "batch-minions", {
      minions: specs.map((s, i) => ({
        index: i,
        agent: s.agent ?? "ephemeral",
        task: s.task.slice(0, 50),
      })),
    });
  }

  const parentToolNames = pi.getAllTools().map((tool) => ({
    name: tool.name,
    sourceInfo: tool.sourceInfo,
  }));
  const assignedNames = new Set<string>();
  const reservedIds = new Set<string>();

  const policy = modelPolicyFor(ctx, tree, piConfig.modes, ctx.cwd, contributions);
  const minions: BatchMinionItem[] = specs.map((spec) => {
    const id = generateAvailableId(tree, reservedIds);
    reservedIds.add(id);
    const agentConfig = spec.agent
      ? resolveAgentConfig(spec.agent, ctx.cwd, contributions)
      : undefined;
    const name = pickMinionName(tree, id, ctx, agentConfig?.displayName, assignedNames);
    assignedNames.add(name);

    const config = agentConfig ?? defaultMinionTemplate(name, { model: spec.model });
    // Display only; runSingleMinion resolves and enforces the same selection.
    const selection = selectModel(spec.model, config, policy);
    const resolvedModel = ("ref" in selection ? selection.ref : undefined) ?? ctx.model?.id;

    return {
      id,
      name,
      agentName: spec.agent ?? "ephemeral",
      task: spec.task,
      status: "running",
      usage: emptyUsage(),
      model: resolvedModel,
      finalOutput: "",
      spinnerFrame: 0,
    };
  });

  for (const m of minions) {
    // Foreground spawn is not an orchestration group member.
    const node = tree.add(m.id, m.name, m.task, {
      kind: "spawn",
      agentName: m.agentName,
      model: m.model,
    });
    m.activity = node.lastActivity;
    logger.info("spawn:tool", "child", {
      id: node.id,
      kind: node.kind,
      groupId: node.groupId,
    });
  }

  const controller = new AbortController();
  if (signal) {
    const onAbort = () => controller.abort();
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const batchId = generateId();
  const batchName = isSingleMinion ? minions[0].name : `batch-${batchId.slice(0, 8)}`;
  const coordinator = new BatchCoordinator({
    minions,
    isSingleMinion,
    batchId,
    batchName,
    batchTask: isSingleMinion ? minions[0].task : `batch of ${specs.length} minions`,
    outputPreviewLines,
    spinnerFrames,
    onUpdate,
  });
  coordinator.start();

  const sessionPromises = minions.map((m, index) => {
    const spec = specs[index];
    if (!spec) throw new Error(`No spec found for minion at index ${index}`);
    return runSingleMinion({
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
    });
  });

  // Foreground spawn blocks the parent turn until every child is terminal.
  const results = await Promise.allSettled(sessionPromises);
  coordinator.stop();

  const anyFailed = results.some(
    (r) => r.status === "rejected" || !(r.value as { success: boolean }).success,
  );
  const completedCount = minions.filter((m) => m.status === "completed").length;
  const failedCount = minions.filter((m) => m.status === "failed").length;
  const finalStatus = coordinator.getStatus();
  coordinator.emit(true);
  coordinator.disconnect();

  const firstMinion = minions[0];
  const finalOutput = coordinator.getOutput();

  if (isSingleMinion) {
    logger.info("spawn:tool", finalStatus === "completed" ? "completed" : "failed", {
      id: firstMinion.id,
      exitCode: anyFailed ? 1 : 0,
    });
  } else {
    logger.info("spawn:tool", "batch-complete", {
      count: specs.length,
      status: finalStatus,
      succeeded: completedCount,
      failed: failedCount,
    });
  }

  const resultText = isSingleMinion
    ? `Minion ${firstMinion.name} (${firstMinion.id}) ${finalStatus}.\n\n${finalOutput || "(no output)"}`
    : `Batch complete: ${completedCount} completed${failedCount > 0 ? `, ${failedCount} failed` : ""}\n\n${finalOutput}`;

  const result: AgentToolResult<SpawnToolDetails> = {
    content: [{ type: "text", text: resultText }],
    details: {
      id: isSingleMinion ? firstMinion.id : batchId,
      name: isSingleMinion ? firstMinion.name : batchName,
      agentName: isSingleMinion ? firstMinion.agentName : "batch",
      task: isSingleMinion ? firstMinion.task : `batch of ${specs.length} minions`,
      status: finalStatus,
      model: isSingleMinion ? firstMinion.model : undefined,
      usage: minions.reduce(
        (acc, m) => ({
          input: acc.input + m.usage.input,
          output: acc.output + m.usage.output,
          cacheRead: acc.cacheRead + m.usage.cacheRead,
          cacheWrite: acc.cacheWrite + m.usage.cacheWrite,
          cost: acc.cost + m.usage.cost,
          contextTokens: acc.contextTokens + m.usage.contextTokens,
          turns: acc.turns + m.usage.turns,
        }),
        emptyUsage(),
      ),
      finalOutput,
      isBatch: true,
      minions: [...minions],
      outputPreviewLines,
      spinnerFrames,
    },
  };

  for (const m of minions) {
    const currentNode = tree.get(m.id);
    if (currentNode?.status === "aborted") {
      throw new Error(
        `[HALTED] Minion ${m.name} (${m.id}) was stopped by the user. This is intentional — do NOT retry or re-spawn.`,
      );
    }
  }

  if (anyFailed) {
    if (isSingleMinion) {
      const errorMsg = firstMinion.finalOutput || "exited with error";
      throw new Error(`Minion ${firstMinion.name} (${firstMinion.id}) failed: ${errorMsg}`);
    }

    const failedNames = minions.filter((m) => m.status === "failed").map((m) => m.name);
    throw new Error(
      `Batch spawn failed. Failed minions: ${failedNames.join(", ")}. Check individual outputs for details.`,
    );
  }

  return result;
}

export function spawn(
  tree: AgentTree,
  pi: ExtensionAPI,
  subsessionManager: SubsessionManager,
  contributions: MinionsContributions = activeContributions(),
) {
  return async function execute(
    _toolCallId: string,
    params: SpawnToolParams,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<SpawnToolDetails> | undefined,
    ctx: ExtensionContext,
  ): Promise<AgentToolResult<SpawnToolDetails>> {
    const hasTask = params.task && typeof params.task === "string" && params.task.length > 0;
    const hasTasks = isBatchParams(params);

    if (hasTask && hasTasks) {
      throw new Error("Cannot specify both 'task' and 'tasks'. Use one or the other.");
    }
    if (!hasTask && !hasTasks) {
      throw new Error("Must specify either 'task' (single) or 'tasks' (batch).");
    }
    if (hasTasks && params.observationGroups !== undefined) {
      throw new Error(
        "Cannot specify observationGroups with 'tasks'; set observationGroups on each task descriptor.",
      );
    }

    let specs: Array<{
      task: string;
      agent?: string;
      model?: string;
      observationGroups?: string[];
    }>;
    if (hasTasks) {
      specs = (params.tasks || []).map((descriptor, index) => {
        const parsed = parseObservationGroups(descriptor.observationGroups);
        if (!parsed.ok) {
          throw new Error(`Invalid observationGroups for task ${index}: ${parsed.error}`);
        }
        return {
          task: descriptor.task,
          agent: descriptor.agent,
          model: descriptor.model,
          observationGroups: parsed.groups,
        };
      });
    } else {
      const parsed = parseObservationGroups(params.observationGroups);
      if (!parsed.ok) {
        throw new Error(`Invalid observationGroups: ${parsed.error}`);
      }
      specs = [
        {
          task: params.task || "",
          agent: params.agent,
          model: params.model,
          observationGroups: parsed.groups,
        },
      ];
    }

    logger.debug("spawn:tool", hasTasks ? "batch-mode" : "single-mode", {
      count: specs.length,
    });

    return executeSpawn(
      specs,
      _toolCallId,
      tree,
      pi,
      subsessionManager,
      signal,
      onUpdate,
      ctx,
      contributions,
    );
  };
}
