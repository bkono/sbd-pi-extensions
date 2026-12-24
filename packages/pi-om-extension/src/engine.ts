import type { AgentMessage } from "@earendil-works/pi-agent-core";

import type { ResolvedOMConfig } from "./config.js";
import type { ChunkData, OMState } from "./state.js";
import { isObservableMessage } from "./transcript.js";

/**
 * One context-producing session entry as the model sees it. This is the Pi analogue of a
 * Mastra message: entry ids are stable, so coverage is by id, never by timestamp.
 */
export interface ContextUnit {
  entryId: string;
  messages: AgentMessage[];
  tokens: number;
  /** Whether the observer should ever see it (summaries and excluded bash are not). */
  observable: boolean;
  /** Whether the model has already seen this entry (see `units` in runtime.ts). */
  read: boolean;
  /** Role of the first message. */
  role: string;
  toolCallIds: string[];
  toolResultIds: string[];
}

/** Message roles Pi accepts a `context_edit` for (session-manager appendContextEdit). */
const EDITABLE_ROLES = new Set(["user", "assistant", "toolResult", "custom"]);

export function describeUnit(
  entryId: string,
  entryType: string,
  messages: AgentMessage[],
  tokens: number,
  read: boolean,
): ContextUnit {
  const toolCallIds: string[] = [];
  const toolResultIds: string[] = [];
  for (const message of messages) {
    const m = message as {
      role?: string;
      content?: unknown;
      toolCallId?: unknown;
      stopReason?: unknown;
    };
    // Pi never writes results for calls on an aborted or failed response, and drops those
    // messages from provider context, so their calls must not hold the safe prefix open.
    const deadResponse = m.stopReason === "aborted" || m.stopReason === "error";
    if (m.role === "assistant" && Array.isArray(m.content) && !deadResponse) {
      for (const block of m.content as { type?: string; id?: unknown }[]) {
        if (block?.type === "toolCall" && typeof block.id === "string") toolCallIds.push(block.id);
      }
    }
    if (m.role === "toolResult" && typeof m.toolCallId === "string")
      toolResultIds.push(m.toolCallId);
  }
  const role = (messages[0] as { role?: string } | undefined)?.role ?? "";
  // Only entries Pi can omit with a context edit may ever be covered by a chunk; anything
  // else (a `!cmd` bash entry, summaries) stays raw in context.
  const editable =
    (entryType === "message" || entryType === "custom_message") &&
    messages.every((message) => EDITABLE_ROLES.has((message as { role?: string }).role ?? ""));
  return {
    entryId,
    messages,
    tokens,
    observable: messages.length > 0 && editable && messages.every(isObservableMessage),
    read,
    role,
    toolCallIds,
    toolResultIds,
  };
}

export interface OMStatus {
  /** Unobserved observable message tokens in context (buffered or not). */
  pendingTokens: number;
  /** Pending tokens not covered by a live buffered chunk. */
  unbufferedTokens: number;
  unobserved: ContextUnit[];
  unbuffered: ContextUnit[];
  threshold: number;
  blockAfter: number;
  shouldObserve: boolean;
  /** threshold <= pending < blockAfter: activate if a chunk is ready, never block. */
  inBand: boolean;
  /** pending >= blockAfter: the only state that may block. */
  mustBlock: boolean;
  canActivate: boolean;
  observationTokens: number;
  /** Buffered chunks live on the active branch (stale or superseded chunks excluded). */
  liveChunks: number;
}

export function computeStatus(
  units: readonly ContextUnit[],
  state: OMState,
  config: ResolvedOMConfig,
): OMStatus {
  const coverage = liveCoverage(state, units);
  const unobserved = coverage.unobserved;
  const unbuffered = coverage.unbuffered;
  const pendingTokens = sum(unobserved);
  const unbufferedTokens = sum(unbuffered);
  const threshold = config.messageTokens;
  const blockAfter = config.observationBlockAfter;
  return {
    pendingTokens,
    unbufferedTokens,
    unobserved,
    unbuffered,
    threshold,
    blockAfter,
    shouldObserve: pendingTokens >= threshold,
    inBand: pendingTokens >= threshold && pendingTokens < blockAfter,
    mustBlock: pendingTokens >= blockAfter,
    canActivate: activatableChunks(state, units).length > 0,
    observationTokens: state.observationTokens,
    liveChunks: coverage.chunks.length,
  };
}

function sum(units: readonly ContextUnit[]): number {
  return units.reduce((total, unit) => total + unit.tokens, 0);
}

/**
 * Whether a new background observation should start. Mastra triggers on crossing a
 * `bufferTokens` interval, halving the interval near the threshold. Here the interval is
 * measured on unbuffered tokens, which is equivalent and needs no persisted boundary.
 */
export function shouldBuffer(status: OMStatus, config: ResolvedOMConfig): boolean {
  if (status.mustBlock) return false;
  if (status.unbuffered.length === 0) return false;
  const rampPoint = config.messageTokens - config.bufferTokens * 1.1;
  const interval =
    status.pendingTokens >= rampPoint ? config.bufferTokens / 2 : config.bufferTokens;
  if (status.unbufferedTokens >= interval) return true;
  // In the band with nothing ready, buffer whatever exists so activation has something.
  return status.inBand && !status.canActivate;
}

/**
 * Calls whose exchange can no longer complete because the conversation moved on to a new
 * user or assistant message. Genuine pending calls (still open at the end of chronology)
 * are not included.
 */
export function orphanedToolCallIds(chronology: readonly ContextUnit[]): Set<string> {
  const open = new Set<string>();
  const orphaned = new Set<string>();
  for (const unit of chronology) {
    if (unit.role === "user" || unit.role === "assistant") {
      for (const id of open) orphaned.add(id);
      open.clear();
    }
    for (const id of unit.toolCallIds) open.add(id);
    for (const id of unit.toolResultIds) open.delete(id);
  }
  return orphaned;
}

/**
 * The longest prefix of `units` that is safe to observe. When evaluating one split segment,
 * pass the full branch `chronology` so pair/orphan safety still sees later user/assistant
 * messages and matching results across live covered intervals. Genuine pending calls stay
 * unsafe until a later message or result resolves them.
 */
export function selectSafePrefix(
  units: readonly ContextUnit[],
  chronology: readonly ContextUnit[] = units,
): ContextUnit[] {
  const orphaned = orphanedToolCallIds(chronology);
  const openCalls = new Set<string>();
  let safeLength = 0;
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index]!;
    // Once the conversation moves on (a new user or assistant message), calls still open
    // are orphans: Pi will never pair them, so they must not block the prefix (Mastra
    // selectSafeBufferPrefix treats only the newest pending call as live).
    if (unit.role === "user" || unit.role === "assistant") openCalls.clear();
    for (const id of unit.toolCallIds) {
      if (!orphaned.has(id)) openCalls.add(id);
    }
    for (const id of unit.toolResultIds) openCalls.delete(id);
    if (openCalls.size === 0) safeLength = index + 1;
  }
  return units.slice(0, safeLength);
}

/**
 * Expand a visible/retained entry set to whole tool exchanges: any call or result entry
 * linked by a tool call id keeps the entire exchange (including every call/result in a
 * multi-call assistant message) visible together. Exported so checkpoint recovery (.12)
 * and every projection, compaction and edit decision share the same pair-retention rule.
 */
export function retainToolExchangePairs(
  units: readonly ContextUnit[],
  retainedEntryIds: ReadonlySet<string>,
): Set<string> {
  const parent = units.map((_, index) => index);
  const find = (index: number): number => {
    let current = index;
    while (parent[current]! !== current) {
      parent[current] = parent[parent[current]!]!;
      current = parent[current]!;
    }
    return current;
  };
  const union = (a: number, b: number): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };
  const callOwner = new Map<string, number>();
  const resultOwner = new Map<string, number>();
  units.forEach((unit, index) => {
    for (const id of unit.toolCallIds) {
      const owner = callOwner.get(id);
      if (owner === undefined) callOwner.set(id, index);
      else union(owner, index);
    }
    for (const id of unit.toolResultIds) {
      const owner = resultOwner.get(id);
      if (owner === undefined) resultOwner.set(id, index);
      else union(owner, index);
    }
  });
  for (const [id, callIndex] of callOwner) {
    const resultIndex = resultOwner.get(id);
    if (resultIndex !== undefined) union(callIndex, resultIndex);
  }
  const groups = new Map<number, number[]>();
  units.forEach((_, index) => {
    const root = find(index);
    const group = groups.get(root);
    if (group) group.push(index);
    else groups.set(root, [index]);
  });
  const retained = new Set(retainedEntryIds);
  for (const indices of groups.values()) {
    if (!indices.some((index) => retainedEntryIds.has(units[index]!.entryId))) continue;
    for (const index of indices) retained.add(units[index]!.entryId);
  }
  return retained;
}

/**
 * Split branch-ordered candidate units at intervals covered by live buffered chunks. A new
 * observation cannot span an existing live chunk's entries merely because filtering removed
 * those covered entries from the candidate list.
 */
export function splitAtLiveCoverage(
  selected: readonly ContextUnit[],
  units: readonly ContextUnit[],
  coverage: LiveCoverage,
): ContextUnit[][] {
  if (selected.length === 0) return [];
  const positions = new Map(units.map((unit, index) => [unit.entryId, index]));
  const covered = [...coverage.bufferedEntryIds]
    .map((id) => positions.get(id))
    .filter((position): position is number => position !== undefined)
    .sort((a, b) => a - b);
  const runs: ContextUnit[][] = [];
  let current: ContextUnit[] = [];
  let previous = -1;
  for (const unit of selected) {
    const position = positions.get(unit.entryId);
    if (position === undefined) continue;
    if (current.length > 0 && covered.some((at) => at > previous && at < position)) {
      runs.push(current);
      current = [];
    }
    current.push(unit);
    previous = position;
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

export interface LiveCoverage {
  /** Live buffered chunks in branch order; every entry is owned by at most one chunk. */
  chunks: ChunkData[];
  /** Entry ids covered by those live chunks. */
  bufferedEntryIds: Set<string>;
  /** Observable entries not covered by activated chunks, in branch order. */
  unobserved: ContextUnit[];
  /** Unobserved observable entries not covered by a live buffered chunk. */
  unbuffered: ContextUnit[];
  /**
   * Entries still visible from a chunk that lost an entry and that no live chunk covers yet.
   * Later chunks wait for these older remainders to be re-observed.
   */
  staleRemainder: ContextUnit[];
}

/**
 * The one branch-relative view of buffered coverage and order used by status, scheduling,
 * activation and compaction. A chunk is live only while every entry it covers is observable
 * in the current context. Overlapping chunks resolve newest-first so a stale chunk whose
 * omitted entry is restored with a non-null `context_edit` cannot revive beside its
 * re-observed replacement (duplicate coverage). Surviving chunks are ordered by their
 * earliest entry on the active branch, not creation time, so an older stale remainder is
 * published before later chunks.
 */
export function liveCoverage(state: OMState, units: readonly ContextUnit[]): LiveCoverage {
  const observableIndex = new Map<string, number>();
  units.forEach((unit, index) => {
    if (unit.observable) observableIndex.set(unit.entryId, index);
  });

  const claimed = new Set<string>();
  const staleMissing: ChunkData[] = [];
  const selected: { index: number; order: number }[] = [];
  for (let index = state.buffered.length - 1; index >= 0; index -= 1) {
    const chunk = state.buffered[index]!;
    if (!chunk.entryIds.every((id) => observableIndex.has(id))) {
      staleMissing.push(chunk);
      continue;
    }
    if (chunk.entryIds.some((id) => claimed.has(id))) continue;
    for (const id of chunk.entryIds) claimed.add(id);
    let order = Number.POSITIVE_INFINITY;
    for (const id of chunk.entryIds) {
      const position = observableIndex.get(id)!;
      if (position < order) order = position;
    }
    selected.push({ index, order });
  }
  selected.sort((a, b) => a.order - b.order || a.index - b.index);
  const chunks = selected.map(({ index }) => state.buffered[index]!);

  const unobserved = units.filter(
    (unit) => unit.observable && !state.observedEntryIds.has(unit.entryId),
  );
  const unbuffered = unobserved.filter((unit) => !claimed.has(unit.entryId));
  const unbufferedById = new Map(unbuffered.map((unit) => [unit.entryId, unit]));
  const seenRemainder = new Set<string>();
  const staleRemainder: ContextUnit[] = [];
  for (const chunk of staleMissing) {
    for (const id of chunk.entryIds) {
      if (seenRemainder.has(id)) continue;
      const unit = unbufferedById.get(id);
      if (!unit) continue;
      seenRemainder.add(id);
      staleRemainder.push(unit);
    }
  }
  return { chunks, bufferedEntryIds: claimed, unobserved, unbuffered, staleRemainder };
}

/**
 * Live buffered chunks in branch order: every entry they cover is in context and
 * observable. A chunk that lost an entry (Pi omitted a retried error response, another
 * extension edited it out, a compaction cut through it, or it was computed on another
 * branch) is stale. Its remaining entries count as unbuffered again and get re-observed,
 * so nothing is stranded. A chunk superseded by newer overlapping coverage stays stale.
 */
export function liveBufferedChunks(state: OMState, units: readonly ContextUnit[]): ChunkData[] {
  return liveCoverage(state, units).chunks;
}

/**
 * Live buffered chunks, in branch order, up to the first unread entry or older uncovered
 * observable entry. The gap guard keeps a later chunk from publishing before an older stale
 * remainder has been re-observed.
 */
export function activatableChunks(state: OMState, units: readonly ContextUnit[]): ChunkData[] {
  const coverage = liveCoverage(state, units);
  const positions = new Map(units.map((unit, index) => [unit.entryId, index]));
  const unread = new Set(units.filter((unit) => !unit.read).map((unit) => unit.entryId));
  const remainderPositions = coverage.staleRemainder
    .map((unit) => positions.get(unit.entryId))
    .filter((position): position is number => position !== undefined);
  const ready: ChunkData[] = [];
  for (const chunk of coverage.chunks) {
    const chunkPositions = chunk.entryIds
      .map((id) => positions.get(id))
      .filter((position): position is number => position !== undefined);
    const last = chunkPositions.length > 0 ? Math.max(...chunkPositions) : -1;
    if (remainderPositions.some((position) => position < last)) break;
    if (chunk.entryIds.some((id) => unread.has(id))) break;
    ready.push(chunk);
  }
  return ready;
}

/**
 * How many leading chunks to activate. Port of Mastra `calculateProjectedMessageRemoval`:
 * remove down to the retention floor at a chunk boundary, biased toward removing slightly
 * more, with the same overshoot safeguards.
 */
export function selectActivationCount(
  chunks: readonly ChunkData[],
  pendingTokens: number,
  retentionFloor: number,
): number {
  if (chunks.length === 0) return 0;
  const target = Math.max(0, pendingTokens - retentionFloor);
  if (target === 0) return 0;

  let cumulative = 0;
  let bestOver = 0;
  let bestOverTokens = 0;
  let bestUnder = 0;
  let bestUnderTokens = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    cumulative += chunks[index]!.messageTokens;
    const boundary = index + 1;
    if (cumulative >= target) {
      if (bestOver === 0 || cumulative < bestOverTokens) {
        bestOver = boundary;
        bestOverTokens = cumulative;
      }
    } else if (cumulative > bestUnderTokens) {
      bestUnder = boundary;
      bestUnderTokens = cumulative;
    }
  }

  const maxOvershoot = retentionFloor * 0.95;
  const overshoot = bestOverTokens - target;
  const minRemaining = Math.min(1_000, retentionFloor);
  if (bestOver > 0 && overshoot <= maxOvershoot && pendingTokens - bestOverTokens >= minRemaining) {
    return bestOver;
  }
  if (bestUnder > 0 && pendingTokens - bestUnderTokens >= minRemaining) return bestUnder;
  if (bestOver > 0) return bestOver;
  return 1;
}

export type ReflectionDecision =
  | { kind: "none" }
  | { kind: "start-buffer" }
  | { kind: "activate-buffer" }
  | { kind: "sync" };

/**
 * Mastra reflection policy: buffer in the background from `reflectionBufferAt`, swap the
 * buffered reflection in at the threshold, and block only at `reflectionBlockAfter`.
 */
export function decideReflection(input: {
  observationTokens: number;
  hasBufferedReflection: boolean;
  reflectionInFlight: boolean;
  config: ResolvedOMConfig;
}): ReflectionDecision {
  const { observationTokens, hasBufferedReflection, reflectionInFlight, config } = input;
  if (observationTokens >= config.reflectionTokens) {
    if (hasBufferedReflection) return { kind: "activate-buffer" };
    if (observationTokens >= config.reflectionBlockAfter) return { kind: "sync" };
    if (!reflectionInFlight) return { kind: "start-buffer" };
    return { kind: "none" };
  }
  if (
    observationTokens >= config.reflectionBufferAt &&
    !hasBufferedReflection &&
    !reflectionInFlight
  ) {
    return { kind: "start-buffer" };
  }
  return { kind: "none" };
}

/** The oldest active items whose tokens reach `budget`, used as the buffered reflection slice. */
export function selectReflectionSlice(
  state: OMState,
  budget: number,
): {
  includeReflection: boolean;
  chunkIds: string[];
  tokens: number;
} {
  let tokens = state.reflection?.observationTokens ?? 0;
  const chunkIds: string[] = [];
  for (const chunk of state.activeChunks) {
    if (tokens >= budget && chunkIds.length > 0) break;
    chunkIds.push(chunk.id);
    tokens += chunk.observationTokens;
  }
  return { includeReflection: Boolean(state.reflection), chunkIds, tokens };
}
