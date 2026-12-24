import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { wrapInObservationGroup } from "./upstream/observation-groups";

/**
 * OM state lives in the Pi session as custom entries on the active branch:
 *
 * - `om.chunk`: one observer result covering a contiguous run of entries.
 * - `om.activation`: chunks swapped into active memory. Intent precedes the edits
 *   so a partial write is recoverable before Pi calls the next boundary.
 * - `om.reflection`: a new memory generation that folds a set of activated chunks.
 *
 * Active memory = latest reflection + chunks activated after it. Everything is
 * branch-relative, so `/tree` and fork carry a consistent OM state.
 */
export const OM_CHUNK = "om.chunk";
export const OM_ACTIVATION = "om.activation";
export const OM_REFLECTION = "om.reflection";

export const OM_READY = "om.reflection.ready";

export interface PreparedReflection {
  wholeFoldGroup?: string;
  v: 1;
  baseReflectionId?: string;
  chunkIds: string[];
  inputTokens: number;
  observations: string;
  observationTokens: number;
  model: string;
}
export interface CompactionDetails {
  observationalMemory: true;
  activation: ActivationData;
  nativeSummaryId?: string;
}

export type ActivationTrigger = "threshold" | "ttl" | "provider_change" | "block" | "compaction";

export interface ChunkData {
  v: 1;
  id: string;
  observations: string;
  observationTokens: number;
  /** Message tokens of the covered entries when the chunk was observed. */
  messageTokens: number;
  entryIds: string[];
  /** `firstEntryId:lastEntryId`, used by recall. */
  range: string;
  createdAt: number;
  model: string;
  /** Title the observer proposed; OM applies it as the Pi session name unless the user named it. */
  threadTitle?: string;
}

export interface ActivationData {
  v: 1;
  chunkIds: string[];
  trigger: ActivationTrigger;
  omitIds?: string[];
  reflection?: ReflectionData;
  at: number;
  /** Message tokens removed from context by this activation. */
  messageTokens: number;
}

export interface ReflectionData {
  wholeFoldGroup?: string;
  omitIds?: string[];
  v: 1;
  id: string;
  generation: number;
  observations: string;
  observationTokens: number;
  /** Activated chunks whose content this reflection replaces. */
  foldedChunkIds: string[];
  at: number;
  model: string;
}

export type OMEntryDraft =
  | { customType: typeof OM_READY; data: PreparedReflection }
  | { customType: typeof OM_CHUNK; data: ChunkData }
  | { customType: typeof OM_ACTIVATION; data: ActivationData }
  | { customType: typeof OM_REFLECTION; data: ReflectionData };

export interface OMState {
  chunks: Map<string, ChunkData>;
  /** Activated chunk ids, in activation order. */
  activated: string[];
  reflection?: ReflectionData;
  /** Activated chunks not folded into the latest reflection, in activation order. */
  activeChunks: ChunkData[];
  /** Buffered chunks that are not activated yet, in creation order. */
  buffered: ChunkData[];
  /** Entries covered by any activated chunk (folded or not). */
  observedEntryIds: Set<string>;
  /** Entries covered by buffered chunks. */
  bufferedEntryIds: Set<string>;
  observationTokens: number;
  generation: number;
  /** Intent still missing a subsequent edit. Later independent edits always win. */
  missingEdits: Set<string>;
  /** Context edits outside the first null write for an OM omission. */
  independentEdits: Set<string>;
  prepared?: PreparedReflection;
  replacementId?: string;
  /** Last OM write that changed what the model sees (activation or reflection). */
  lastActivationAt?: number;
}

function isOMCustomEntry(
  entry: SessionEntry,
): entry is SessionEntry & { type: "custom"; customType: string; data: unknown } {
  return (
    entry.type === "custom" &&
    typeof (entry as { customType?: unknown }).customType === "string" &&
    (entry as { customType: string }).customType.startsWith("om.")
  );
}

/** Replays OM state from branch entries plus drafts not yet committed. */
export function replayState(
  entries: readonly SessionEntry[],
  pending: readonly OMEntryDraft[] = [],
): OMState {
  const drafts: OMEntryDraft[] = [];
  let replacementId: string | undefined;
  const missingEdits = new Set<string>();
  const independentEdits = new Set<string>();
  for (const entry of entries) {
    if (entry.type === "context_edit") {
      if (!missingEdits.delete(entry.targetId) || entry.replacement !== null)
        independentEdits.add(entry.targetId);
    }
    if (entry.type === "compaction") {
      replacementId = entry.id;
      const details = entry.details as CompactionDetails | undefined;
      const data = details?.observationalMemory ? details.activation : undefined;
      if (data?.v === 1) {
        drafts.push({ customType: OM_ACTIVATION, data });
        for (const id of data.omitIds ?? []) missingEdits.add(id);
      }
    }
    if (!isOMCustomEntry(entry)) continue;
    const data = entry.data as ActivationData | undefined;
    if (data?.v !== 1) continue;
    if (entry.customType === OM_ACTIVATION || entry.customType === OM_REFLECTION) {
      replacementId = entry.id;
      for (const id of data.omitIds ?? []) missingEdits.add(id);
    }
    if ([OM_CHUNK, OM_ACTIVATION, OM_REFLECTION, OM_READY].includes(entry.customType)) {
      drafts.push({ customType: entry.customType, data } as OMEntryDraft);
    }
  }
  drafts.push(...pending);
  for (const draft of pending) {
    if (draft.customType === OM_ACTIVATION || draft.customType === OM_REFLECTION) {
      for (const id of draft.data.omitIds ?? []) missingEdits.add(id);
    }
  }
  const chunks = new Map<string, ChunkData>();
  const chunkOrder: string[] = [];
  const activated: string[] = [];
  const activatedSet = new Set<string>();
  let reflection: ReflectionData | undefined;
  let prepared: PreparedReflection | undefined;
  let lastActivationAt: number | undefined;

  for (const draft of drafts) {
    switch (draft.customType) {
      case OM_CHUNK:
        if (!chunks.has(draft.data.id)) chunkOrder.push(draft.data.id);
        chunks.set(draft.data.id, draft.data);
        break;
      case OM_READY:
        prepared = draft.data;
        break;
      case OM_ACTIVATION:
        for (const id of draft.data.chunkIds) {
          if (!chunks.has(id) || activatedSet.has(id)) continue;
          activatedSet.add(id);
          activated.push(id);
        }
        if (draft.data.reflection) reflection = draft.data.reflection;
        lastActivationAt = draft.data.at;
        break;
      case OM_REFLECTION:
        reflection = draft.data;
        lastActivationAt = draft.data.at;
        break;
    }
  }
  const folded = new Set(reflection?.foldedChunkIds ?? []);
  const activeChunks = activated
    .filter((id) => !folded.has(id))
    .map((id) => chunks.get(id))
    .filter((chunk): chunk is ChunkData => chunk !== undefined);

  const observedEntryIds = new Set<string>();
  for (const id of activated)
    for (const entryId of chunks.get(id)?.entryIds ?? []) observedEntryIds.add(entryId);

  const buffered: ChunkData[] = [];
  const bufferedEntryIds = new Set<string>();
  for (const id of chunkOrder) {
    if (activatedSet.has(id)) continue;
    const chunk = chunks.get(id)!;
    // A chunk that overlaps observed entries is stale (a sync pass covered them first).
    if (chunk.entryIds.some((entryId) => observedEntryIds.has(entryId))) continue;
    buffered.push(chunk);
    for (const entryId of chunk.entryIds) bufferedEntryIds.add(entryId);
  }

  const observationTokens =
    (reflection?.observationTokens ?? 0) +
    activeChunks.reduce((sum, chunk) => sum + chunk.observationTokens, 0);

  return {
    chunks,
    activated,
    reflection,
    activeChunks,
    buffered,
    observedEntryIds,
    bufferedEntryIds,
    observationTokens,
    generation: reflection?.generation ?? 0,
    missingEdits,
    independentEdits,
    replacementId,
    prepared:
      prepared &&
      prepared.baseReflectionId === reflection?.id &&
      prepared.chunkIds.every((id) => activeChunks.some((chunk) => chunk.id === id))
        ? prepared
        : undefined,
    lastActivationAt,
  };
}

/** Active memory text: reflection, then each active chunk as an observation group. */
export function renderActiveObservations(state: OMState): string {
  const parts: string[] = [];
  if (state.reflection?.observations.trim()) parts.push(state.reflection.observations.trim());
  for (const chunk of state.activeChunks) {
    if (!chunk.observations.trim()) continue;
    parts.push(wrapInObservationGroup(chunk.observations, chunk.range, chunk.id));
  }
  return parts.join("\n\n");
}

export function hasActiveMemory(state: OMState): boolean {
  return Boolean(state.reflection?.observations.trim()) || state.activeChunks.length > 0;
}

/**
 * Mastra async-buffer `prepare` (combineObservationsForBuffering): a buffered observer sees
 * active memory plus every buffered chunk still pending activation, so the chain of task,
 * progress and counts survives until activation.
 */
export function renderObserverContext(
  state: OMState,
  live: readonly ChunkData[] = state.buffered,
): string {
  const active = renderActiveObservations(state);
  if (live.length === 0) return active;
  const pending = live
    .map((chunk) => wrapInObservationGroup(chunk.observations, chunk.range, chunk.id))
    .join("\n\n");
  if (!active) return pending;
  return `${active}\n\n--- BUFFERED (pending activation) ---\n\n${pending}`;
}
