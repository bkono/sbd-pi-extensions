import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { bindTreeActivity } from "../activity.js";
import { findAgent, unknownAgentMessage } from "../agents.js";
import { getConfig, type ResolvedConfig } from "../config.js";
import {
  activeContributions,
  type MinionsContributions,
  resolveParentRecallGrant,
} from "../contributions.js";
import type { PathOverlapLog } from "../coordination/index.js";
import { logger } from "../logger.js";
import {
  defaultMinionTemplate,
  generateAvailableId,
  generateId,
  pickMinionName,
} from "../minions.js";
import { modelPolicyFor } from "../model-context.js";
import { selectModel } from "../model-policy.js";
import {
  createLifecycleId,
  type InjectedCommTools,
  injectOrchestratedCommTools,
  isResolveGroupReject,
  MinionCommMailbox,
  type OrchestrationGroupState,
  type OrchestrationLifecycleEvent,
} from "../orchestration/index.js";
import { formatOrchestrateText } from "../renderers/orchestrate.js";
import { installSessionTimeout, resolveEffectiveTimeout } from "../session-timeout.js";
import { applyStepLimit } from "../step-limit.js";
import type { SubsessionManager } from "../subsessions/manager.js";
import type { ParentToolRef } from "../subsessions/types.js";
import { TASK_TYPES } from "../task-types.js";
import { type AgentTree, isTerminalStatus } from "../tree.js";
import {
  type AgentConfig,
  type OrchestratedTaskDescriptor,
  type OrchestrateInput,
  OrchestrateInputSchema,
  type OrchestrateResult,
  parseObservationGroups,
  type TaskType,
} from "../types.js";

export const OrchestrateToolParams = OrchestrateInputSchema;

/** print/json hosts die after the prompt; orchestrate needs a live tui/rpc process. */
export const ORCHESTRATE_REJECT_REASONS = {
  nonPersistentHost: "orchestrate requires a persistent host (tui or rpc)",
  missingDescription: "missing description",
  missingTask: "missing task",
  unknownTaskType: "unknown taskType",
  unknownAgent: "unknown agent",
  unknownModel: "unknown model",
  ephemeralDisabled: "ephemeral minions are disabled",
  invalidObservationGroups: "invalid observationGroups",
  registrationAborted: "registration aborted",
  idAllocationFailed: "unable to allocate unique minion id",
} as const;

export type OrchestrateRejectReason =
  (typeof ORCHESTRATE_REJECT_REASONS)[keyof typeof ORCHESTRATE_REJECT_REASONS];

export function isPersistentHost(mode: string): boolean {
  return mode === "tui" || mode === "rpc";
}

export interface OrchestrateDeps {
  tree: AgentTree;
  pi: Pick<ExtensionAPI, "getAllTools">;
  subsessionManager: Pick<SubsessionManager, "startChild" | "getSessionHandle" | "abortSession">;
  groups: OrchestrationGroupState;
  /**
   * Additional extra-tool names unioned with bound comm names.
   * Do not use this to rewrite allowlist math.
   */
  extraTools?: readonly string[];
  /** Parent-scoped contributions. Defaults to the live aggregate for direct test calls. */
  contributions?: MinionsContributions;
  /** Shared in-process mailbox. 3.2 owns live delivery. */
  mailbox?: MinionCommMailbox;
  /** Pending overlap notices for the next real parent packet. */
  overlaps?: PathOverlapLog;
  now?: () => number;
  /** Deterministic collision fault injection; production uses generateId. */
  generateId?: () => string;
  /** Override bound-tool injection. Default binds list/send/announce/inspect with childId closed over. */
  injectCommTools?: (input: {
    childId: string;
    lifecycleId: string;
    epoch: number;
    groupId: string;
  }) => InjectedCommTools;
  /** Event path 1.8 consumes. Do not deliver parent packets here. */
  onLifecycle?: (event: OrchestrationLifecycleEvent) => void;
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isTaskType(value: unknown): value is TaskType {
  return typeof value === "string" && (TASK_TYPES as readonly string[]).includes(value);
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
    throw new Error(ORCHESTRATE_REJECT_REASONS.unknownModel);
  }

  throw new Error(ORCHESTRATE_REJECT_REASONS.unknownModel);
}

function resolveAgentConfig(
  agent: string | undefined,
  name: string,
  model: string | undefined,
  cwd: string,
  contributions: MinionsContributions,
): AgentConfig | { reject: string } {
  if (!agent) return defaultMinionTemplate(name, { model });
  const found = findAgent(agent, cwd, { contributions });
  if (!found) return { reject: unknownAgentMessage(agent) };
  return found;
}

function allRejectedError(rejected: OrchestrateResult["rejected"]): Error {
  return new Error(
    formatOrchestrateText({
      groupId: "",
      accepted: [],
      rejected,
    }),
  );
}

function logOrchestrate(
  msg: string,
  data: {
    groupId?: string;
    childId?: string;
    hostMode: string;
    accepted: number;
    rejected: number;
    reasons: string[];
  },
): void {
  logger.info("orchestrate", msg, data);
}

interface RegisteredChild {
  id: string;
  lifecycleId: string;
  epoch?: number;
  name: string;
  task: OrchestratedTaskDescriptor;
  config: AgentConfig;
  parentModel: Model<Api> | undefined;
}

function injectBoundCommTools(
  deps: OrchestrateDeps,
  mailbox: MinionCommMailbox,
  group: { groupId: string; cwd: string },
  childId: string,
  lifecycleId: string,
  epoch: number,
): InjectedCommTools {
  if (deps.injectCommTools)
    return deps.injectCommTools({ childId, lifecycleId, epoch, groupId: group.groupId });
  return injectOrchestratedCommTools({
    childId,
    groupId: group.groupId,
    lifecycleId,
    epoch,
    groups: deps.groups,
    cwd: group.cwd,
    tree: deps.tree,
    mailbox,
    overlaps: deps.overlaps,
    now: deps.now,
    kind: "orchestrated",
  });
}

function startRegisteredChild(
  deps: OrchestrateDeps,
  mailbox: MinionCommMailbox,
  ctx: ExtensionContext,
  group: { groupId: string; cwd: string },
  toolCallId: string,
  parentToolNames: readonly ParentToolRef[],
  child: RegisteredChild,
  piConfig: ResolvedConfig,
  contributions: MinionsContributions,
): Promise<void> {
  const { tree, subsessionManager } = deps;
  const { id, lifecycleId, epoch, name, task, config, parentModel } = child;
  if (epoch === undefined) return Promise.reject(new Error("registration epoch missing"));
  const stepLimit = { reached: false };
  const node = tree.get(id);
  if (node?.lifecycleId !== lifecycleId || isTerminalStatus(node.status)) {
    return Promise.resolve();
  }
  const injected = injectBoundCommTools(deps, mailbox, group, id, lifecycleId, epoch);
  const agentTools = task.agent ? contributions.toolsFor(config.name) : [];
  const parentRecall = resolveParentRecallGrant(contributions, {
    parent: ctx,
    child: {
      id,
      name,
      task: task.task,
      agent: task.agent,
      kind: "orchestrated",
      groupId: group.groupId,
    },
    observationGroups: task.observationGroups ?? [],
  });
  const disposeParentRecall = parentRecall.dispose;
  const authority = { groupId: group.groupId, childId: id, lifecycleId, epoch };
  const ownsLiveAuthority = (): boolean => {
    const current = tree.get(id);
    return (
      deps.groups.ownsLifecycle(authority) &&
      current?.kind === "orchestrated" &&
      current.groupId === group.groupId &&
      current.lifecycleId === lifecycleId &&
      current.lifecycleEpoch === epoch &&
      !isTerminalStatus(current.status)
    );
  };
  const bound = bindTreeActivity(tree, id, lifecycleId, ownsLiveAuthority);

  return subsessionManager
    .startChild({
      id,
      name,
      task: task.task,
      config,
      spawnedBy: toolCallId,
      cwd: group.cwd,
      kind: "orchestrated",
      groupId: group.groupId,
      taskType: task.taskType,
      description: task.description,
      domain: task.domain,
      modelRegistry: ctx.modelRegistry,
      parentModel,
      parentToolNames,
      customTools: [...injected.tools, ...agentTools, ...parentRecall.tools],
      extraTools: [
        ...injected.names,
        ...agentTools.map((tool) => tool.name),
        ...parentRecall.tools.map((tool) => tool.name),
        ...(deps.extraTools ?? []),
      ],
      onDispose: disposeParentRecall,
      toolSyncEnabled: piConfig.toolSync.enabled,
      toolSyncMaxWait: piConfig.toolSync.maxWait * 1000,
      onToolActivity: bound.onToolActivity,
      onToolOutput: bound.onToolOutput,
      onTextDelta: bound.onTextDelta,
      onAgentEnd: bound.onAgentEnd,
      onTurnEnd: (turnCount) => {
        if (!ownsLiveAuthority()) return;
        bound.onTurnEnd(turnCount);
        applyStepLimit({
          count: turnCount,
          steps: config.steps,
          state: stepLimit,
          steer: (text) => subsessionManager.getSessionHandle(id)?.steer(text),
          abort: () => {
            subsessionManager.abortSession(id);
          },
        });
      },
      onUsageUpdate: (usage) => {
        if (ownsLiveAuthority()) tree.updateUsage(id, usage);
      },
      onComplete: (result) => {
        if (!ownsLiveAuthority()) return;
        const status = result.status ?? (result.exitCode === 0 ? "completed" : "failed");
        tree.updateStatus(id, status, result.exitCode, result.error);
      },
    })
    .then(async (handle) => {
      const sessionTimeout = installSessionTimeout({
        timeoutMs: resolveEffectiveTimeout(config.timeout),
        steer: (text) => handle.steer(text),
        abort: () => {
          handle.abort();
        },
      });
      try {
        const current = tree.get(id);
        if (
          current?.lifecycleId !== lifecycleId ||
          current.lifecycleEpoch !== epoch ||
          !deps.groups.ownsLifecycle(authority)
        )
          return;
        if (isTerminalStatus(current.status)) {
          const terminal = await handle.wait();
          deps.onLifecycle?.({
            class: terminal.class,
            groupId: group.groupId,
            childId: id,
            lifecycleId,
            epoch,
            error: terminal.error,
            output: terminal.output || undefined,
          });
          return;
        }
        tree.markLiveHandle(id);
        deps.onLifecycle?.({
          class: "started",
          groupId: group.groupId,
          childId: id,
          lifecycleId,
          epoch,
        });
        const terminal = await handle.wait();
        deps.onLifecycle?.({
          class: terminal.class,
          groupId: group.groupId,
          childId: id,
          lifecycleId,
          epoch,
          error: terminal.error,
          output: terminal.output || undefined,
        });
      } finally {
        sessionTimeout.clear();
        await disposeParentRecall();
      }
    })
    .catch(async (err: unknown) => {
      await disposeParentRecall();
      const error = err instanceof Error ? err.message : String(err);
      if (ownsLiveAuthority()) tree.updateStatus(id, "failed", 1, error);
      deps.onLifecycle?.({
        class: "failed",
        groupId: group.groupId,
        childId: id,
        lifecycleId,
        epoch,
        error,
      });
      logger.info("orchestrate", "start-failed", {
        groupId: group.groupId,
        childId: id,
        hostMode: ctx.mode,
        error,
      });
    });
}

export function orchestrate(deps: OrchestrateDeps) {
  const mailbox = deps.mailbox ?? new MinionCommMailbox();
  return async function execute(
    toolCallId: string,
    params: OrchestrateInput,
    signal: AbortSignal | undefined,
    _onUpdate: unknown,
    ctx: ExtensionContext,
  ): Promise<AgentToolResult<OrchestrateResult>> {
    const hostMode = ctx.mode;
    const contributions = deps.contributions ?? activeContributions();
    if (!isPersistentHost(hostMode)) {
      logOrchestrate("host-rejected", {
        hostMode,
        accepted: 0,
        rejected: 0,
        reasons: [ORCHESTRATE_REJECT_REASONS.nonPersistentHost],
      });
      throw new Error(ORCHESTRATE_REJECT_REASONS.nonPersistentHost);
    }

    const tasks = Array.isArray(params.tasks) ? params.tasks : [];
    if (tasks.length === 0) {
      throw new Error("Must specify at least one task.");
    }

    const previewed = deps.groups.previewGroup({
      groupId: optionalString(params.groupId),
      cwd: optionalString(params.cwd),
      parentCwd: ctx.cwd,
    });
    if (isResolveGroupReject(previewed)) {
      logOrchestrate("group-rejected", {
        groupId: optionalString(params.groupId),
        hostMode,
        accepted: 0,
        rejected: 0,
        reasons: [previewed.reject],
      });
      throw new Error(previewed.reject);
    }

    const { tree } = deps;
    const piConfig = getConfig({ ...ctx, cwd: previewed.cwd });
    const policy = modelPolicyFor(ctx, tree, piConfig.modes, previewed.cwd, contributions);
    const accepted: OrchestrateResult["accepted"] = [];
    const rejected: OrchestrateResult["rejected"] = [];
    const registered: RegisteredChild[] = [];
    const assignedNames = new Set<string>();

    for (let index = 0; index < tasks.length; index++) {
      if (signal?.aborted) {
        rejected.push({ index, reason: ORCHESTRATE_REJECT_REASONS.registrationAborted });
        continue;
      }

      const spec = tasks[index] as OrchestratedTaskDescriptor;
      const task = optionalString(spec?.task);
      const description = optionalString(spec?.description);
      if (!description) {
        rejected.push({ index, reason: ORCHESTRATE_REJECT_REASONS.missingDescription });
        continue;
      }
      if (!task) {
        rejected.push({ index, reason: ORCHESTRATE_REJECT_REASONS.missingTask });
        continue;
      }
      if (spec.taskType !== undefined && !isTaskType(spec.taskType)) {
        rejected.push({
          index,
          reason: ORCHESTRATE_REJECT_REASONS.unknownTaskType,
          value: String(spec.taskType),
        });
        continue;
      }

      const parsedGroups = parseObservationGroups(spec.observationGroups);
      if (!parsedGroups.ok) {
        rejected.push({
          index,
          reason: ORCHESTRATE_REJECT_REASONS.invalidObservationGroups,
          value: parsedGroups.error,
        });
        continue;
      }

      const agent = optionalString(spec.agent);
      if (!agent && !piConfig.allowEphemeral) {
        rejected.push({ index, reason: ORCHESTRATE_REJECT_REASONS.ephemeralDisabled });
        continue;
      }

      let id: string;
      try {
        id = generateAvailableId(tree, new Set(), deps.generateId ?? generateId);
      } catch {
        rejected.push({ index, reason: ORCHESTRATE_REJECT_REASONS.idAllocationFailed });
        continue;
      }
      const lifecycleId = createLifecycleId();
      const name = pickMinionName(tree, id, ctx, agent, assignedNames);
      const config = resolveAgentConfig(
        agent,
        name,
        optionalString(spec.model),
        previewed.cwd,
        contributions,
      );
      if ("reject" in config) {
        rejected.push({ index, reason: config.reject, value: agent });
        continue;
      }

      const selection = selectModel(optionalString(spec.model), config, policy);
      if ("reject" in selection) {
        rejected.push({ index, reason: selection.reject, value: agent });
        continue;
      }
      if (selection.ignored)
        logger.warn("orchestrate", "model ignored", { detail: selection.ignored });

      let parentModel: Model<Api> | undefined;
      try {
        parentModel = resolveModelReference(selection.ref, ctx);
      } catch {
        rejected.push({
          index,
          reason: ORCHESTRATE_REJECT_REASONS.unknownModel,
          value: selection.ref,
        });
        continue;
      }

      assignedNames.add(name);

      const descriptor: OrchestratedTaskDescriptor = {
        task,
        description,
        agent,
        taskType: spec.taskType,
        model: optionalString(spec.model),
        domain: spec.domain,
        observationGroups: parsedGroups.groups.length > 0 ? parsedGroups.groups : undefined,
      };

      tree.add(id, name, task, {
        kind: "orchestrated",
        groupId: previewed.groupId,
        taskType: descriptor.taskType,
        description,
        domain: spec.domain,
        agentName: agent ?? "ephemeral",
        model: parentModel ? formatModelReference(parentModel) : descriptor.model,
        completionNudge: config.completionNudge,
        status: "pending",
        lifecycleId,
      });

      accepted.push({ childId: id, description, state: "starting" });
      registered.push({ id, lifecycleId, name, task: descriptor, config, parentModel });
    }

    if (accepted.length === 0) {
      logOrchestrate("result", {
        groupId: previewed.created ? undefined : previewed.groupId,
        hostMode,
        accepted: 0,
        rejected: rejected.length,
        reasons: rejected.map((item) => item.reason),
      });
      throw allRejectedError(rejected);
    }

    if (previewed.created) {
      deps.groups.commitGroup(previewed);
    }
    const epoch = deps.groups.acceptLiveWork(
      previewed.groupId,
      registered.map((child) => ({ childId: child.id, lifecycleId: child.lifecycleId })),
    );
    if (epoch === undefined) throw new Error(ORCHESTRATE_REJECT_REASONS.registrationAborted);
    for (const child of registered) {
      child.epoch = epoch;
      tree.setLifecycleEpoch(child.id, child.lifecycleId, epoch);
    }

    const parentToolNames = deps.pi.getAllTools().map((tool) => ({
      name: tool.name,
      sourceInfo: tool.sourceInfo,
    }));
    for (const child of registered) {
      // Registration is done. Start is detached; tool AbortSignal does not abort children.
      void startRegisteredChild(
        deps,
        mailbox,
        ctx,
        previewed,
        toolCallId,
        parentToolNames,
        child,
        piConfig,
        contributions,
      ).catch((err: unknown) => {
        const error = err instanceof Error ? err.message : String(err);
        logger.error("orchestrate", "detached-start", {
          groupId: previewed.groupId,
          childId: child.id,
          hostMode,
          error,
        });
      });
    }

    const result: OrchestrateResult = {
      groupId: previewed.groupId,
      accepted,
      rejected,
    };

    logOrchestrate("result", {
      groupId: result.groupId,
      childId: accepted.map((item) => item.childId).join(",") || undefined,
      hostMode,
      accepted: accepted.length,
      rejected: rejected.length,
      reasons: rejected.map((item) => item.reason),
    });

    return {
      content: [{ type: "text", text: formatOrchestrateText(result) }],
      details: result,
    };
  };
}
