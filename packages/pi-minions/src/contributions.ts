import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { logger } from "./logger.js";
import type { AgentKind } from "./types.js";

/**
 * Other extensions extend minions over `pi.events`, without importing this package.
 *
 * Handshake: minions emits READY with its API when it loads and whenever it hears HELLO. A
 * contributor emits HELLO when it loads, and on READY emits CONTRIBUTE. Either load order works.
 * A contribution replaces the previous one from the same source on that connection.
 */
export const MINIONS_HELLO_EVENT = "pi-minions:hello";
export const MINIONS_READY_EVENT = "pi-minions:ready";
export const MINIONS_CONTRIBUTE_EVENT = "pi-minions:contribute";

/** The only dispatch-bound child capability a contributor may add. */
export const PARENT_RECALL_TOOL_NAME = "parent_recall";

/** Parent context and child identity for one dispatch. Bound by minions at the tool call. */
export interface ParentRecallDispatch {
  /** Dispatching parent's live extension context. Snapshot branch/state inside the factory. */
  parent: ExtensionContext;
  /** Identity of the child receiving this grant. */
  child: Readonly<{
    id: string;
    name: string;
    task: string;
    /** Discovered agent name, or undefined for an ephemeral worker. */
    agent?: string;
    kind: AgentKind;
    groupId?: string;
  }>;
  /** Explicit observation-group references selected on this task. Opaque to minions. */
  observationGroups: readonly string[];
}

/**
 * A task-local grant. Minions injects `tool` only into this child and invokes `dispose`
 * exactly once when the child reaches terminal, fails to launch, or its parent manager is
 * disposed. The tool must be named `parent_recall`, must not accept a session/path selector,
 * and must check revocation on every call including an in-flight one.
 */
export interface ParentRecallGrant {
  tool: ToolDefinition;
  dispose: () => void | Promise<void>;
}

export type ParentRecallFactory = (dispatch: ParentRecallDispatch) => ParentRecallGrant | undefined;

export interface MinionsContribution {
  /** Stable contributor id, e.g. the package name. Replaces this source on the same connection. */
  source: string;
  /** Agent directories, discovered above built-ins and below user and project agents. */
  agentDirs?: string[];
  /** Tools injected only into children of the named agent. */
  agentTools?: Record<string, ToolDefinition[]>;
  /** Tool names never active in any child session. */
  parentOnlyTools?: string[];
  /**
   * Optional factory for a task-bound `parent_recall` tool. Minions calls it once per task
   * that explicitly selected observation groups, with the dispatching parent's context and the
   * child identity, and binds its `dispose` to that child's lifetime. It is never called for
   * tasks without selected groups.
   */
  parentRecall?: ParentRecallFactory;
}

/** Per-parent view of contributions. Two parents with the same source never share a map. */
export interface MinionsContributions {
  agentDirs(): string[];
  toolsFor(agent: string | undefined): ToolDefinition[];
  parentOnlyTools(): ReadonlySet<string>;
  parentRecallFactory(): ParentRecallFactory | undefined;
}

const fallbackContributions = new Map<string, MinionsContribution>();
const connections = new Map<symbol, Map<string, MinionsContribution>>();

function isContribution(value: unknown): value is MinionsContribution {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { source?: unknown }).source === "string" &&
    (value as { source: string }).source.length > 0
  );
}

function createLookup(getValues: () => MinionsContribution[]): MinionsContributions {
  return {
    agentDirs: () => [...new Set(getValues().flatMap((c) => c.agentDirs ?? []))],
    toolsFor: (agent) => {
      if (!agent) return [];
      return getValues()
        .flatMap((c) => c.agentTools?.[agent] ?? [])
        .filter((tool) => tool.name !== PARENT_RECALL_TOOL_NAME);
    },
    parentOnlyTools: () => new Set(getValues().flatMap((c) => c.parentOnlyTools ?? [])),
    parentRecallFactory: () => {
      for (const contribution of getValues()) {
        if (typeof contribution.parentRecall === "function") return contribution.parentRecall;
      }
      return undefined;
    },
  };
}

function globalValues(): MinionsContribution[] {
  const values = [...fallbackContributions.values()];
  for (const local of connections.values()) values.push(...local.values());
  return values;
}

/** Live aggregate used by direct dispatch calls without an explicit parent connection. */
export function activeContributions(): MinionsContributions {
  return createLookup(globalValues);
}

/** Test seam. Also clears all connected contribution scopes. */
export function setContribution(contribution: MinionsContribution): void {
  fallbackContributions.set(contribution.source, contribution);
}

/** Test seam. */
export function clearContributions(): void {
  fallbackContributions.clear();
  for (const local of connections.values()) local.clear();
  connections.clear();
}

export function contributedAgentDirs(): string[] {
  return activeContributions().agentDirs();
}

export function contributedToolsFor(agent: string | undefined): ToolDefinition[] {
  return activeContributions().toolsFor(agent);
}

export function contributedParentOnlyTools(): ReadonlySet<string> {
  return activeContributions().parentOnlyTools();
}

export interface ResolvedParentRecall {
  tools: ToolDefinition[];
  /** Idempotent disposal for this task's grant. Never rejects. */
  dispose: () => Promise<void>;
}

const NO_DISPOSE = (): Promise<void> => Promise.resolve();

const FORBIDDEN_RECALL_PARAMETERS = new Set([
  "session",
  "sessionid",
  "sessionfile",
  "sessionpath",
  "path",
  "paths",
  "cwd",
  "branch",
  "branchid",
]);

function hasSelectorParameter(tool: ToolDefinition): boolean {
  const parameters = tool.parameters as { properties?: unknown } | undefined;
  if (!parameters || typeof parameters !== "object") return false;
  const properties = parameters.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return false;
  return Object.keys(properties).some((key) => FORBIDDEN_RECALL_PARAMETERS.has(key.toLowerCase()));
}

function safeInvokeDispose(
  childId: string,
  dispose: (() => void | Promise<void>) | undefined,
): Promise<void> {
  if (!dispose) return Promise.resolve();
  try {
    const result = dispose();
    return Promise.resolve(result).catch((err: unknown) => {
      logger.warn("contributions", "parent-recall-dispose-error", {
        childId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  } catch (err) {
    logger.warn("contributions", "parent-recall-dispose-error", {
      childId,
      error: err instanceof Error ? err.message : String(err),
    });
    return Promise.resolve();
  }
}

function onceDispose(childId: string, dispose: () => void | Promise<void>): () => Promise<void> {
  let started: Promise<void> | undefined;
  return () => {
    if (started) return started;
    started = safeInvokeDispose(childId, dispose);
    return started;
  };
}

/**
 * Resolve one task's optional dispatch-bound parent_recall grant. Fail closed: absent
 * contributor, no selected groups, factory failure, wrong tool name/selector or invalid grant
 * all yield no tool and a no-op disposer. A valid grant is integrated with a once-only disposer.
 */
export function resolveParentRecallGrant(
  contributions: MinionsContributions,
  dispatch: ParentRecallDispatch,
): ResolvedParentRecall {
  const observationGroups = [...dispatch.observationGroups];
  if (observationGroups.length === 0) return { tools: [], dispose: NO_DISPOSE };
  const factory = contributions.parentRecallFactory();
  if (!factory) return { tools: [], dispose: NO_DISPOSE };

  let raw: ParentRecallGrant | undefined;
  try {
    raw = factory({
      parent: dispatch.parent,
      child: Object.freeze({ ...dispatch.child }),
      observationGroups: Object.freeze(observationGroups),
    });
  } catch (err) {
    logger.warn("contributions", "parent-recall-factory-error", {
      childId: dispatch.child.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return { tools: [], dispose: NO_DISPOSE };
  }

  const rawDispose =
    raw && typeof raw === "object" && typeof raw.dispose === "function"
      ? raw.dispose.bind(raw)
      : undefined;
  if (
    !raw ||
    typeof raw !== "object" ||
    !raw.tool ||
    raw.tool.name !== PARENT_RECALL_TOOL_NAME ||
    hasSelectorParameter(raw.tool) ||
    !rawDispose
  ) {
    if (rawDispose) void safeInvokeDispose(dispatch.child.id, rawDispose);
    logger.warn("contributions", "invalid-parent-recall-grant", {
      childId: dispatch.child.id,
      toolName: raw && typeof raw === "object" ? raw.tool?.name : undefined,
    });
    return { tools: [], dispose: NO_DISPOSE };
  }
  return {
    tools: [raw.tool],
    dispose: onceDispose(dispatch.child.id, rawDispose),
  };
}

export function connectContributions(
  pi: Pick<ExtensionAPI, "events">,
  api: MinionsReadyApi,
): MinionsContributions {
  const id = Symbol("minions-contributions");
  const local = new Map<string, MinionsContribution>();
  connections.set(id, local);
  const contributions = createLookup(() => [...local.values(), ...fallbackContributions.values()]);
  pi.events.on(MINIONS_CONTRIBUTE_EVENT, (data: unknown) => {
    if (isContribution(data)) local.set(data.source, data);
  });
  pi.events.on(MINIONS_HELLO_EVENT, () => {
    pi.events.emit(MINIONS_READY_EVENT, api);
  });
  pi.events.emit(MINIONS_READY_EVENT, api);
  return contributions;
}

export interface MinionsReadyApi {
  /** Orchestrated children that have not reached a terminal status. */
  liveOrchestrated(): number;
}
