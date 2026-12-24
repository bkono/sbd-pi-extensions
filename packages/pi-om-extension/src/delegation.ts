import {
  observationGroupSourceIdentity,
  parseObservationGroups,
} from "./upstream/observation-groups.js";

/**
 * Pinned chunk identity available to one grant/dispatch snapshot. `entryIds` are the
 * chunk's exact covered session entry ids; a range string is never consulted.
 */
export interface PinnedObservationChunk {
  id: string;
  entryIds: readonly string[];
}

/** Why one observation-group reference cannot authorize any source entries. */
export type ObservationGrantDenialReason =
  | "missing-group"
  | "duplicate-group"
  | "unverified-lineage"
  | "malformed-lineage"
  | "unknown-source-chunk"
  | "duplicate-source-chunk"
  | "invalid-entry-ids";

export interface ResolvedObservationGroupGrant {
  /** Group id from the serialized observation group, or the requested id when missing. */
  groupId: string;
  grantable: boolean;
  /** Exact verified source chunk ids. Empty when ungrantable. */
  sourceChunkIds: string[];
  /** Exact covered entry ids, deduped and in chunk order. Empty when ungrantable. */
  entryIds: string[];
  deniedReason?: ObservationGrantDenialReason;
}

export interface ObservationGrantRequest {
  /**
   * Serialized observation groups, treated as opaque by the checkpoint owner. This may be
   * `renderActiveObservations(state)` or a persisted `ReflectionData.observations` string.
   */
  observations: string;
  /** Chunks pinned in the same dispatch snapshot, normally `ChunkData` values. */
  chunks: readonly PinnedObservationChunk[];
  /**
   * Explicit group references selected by the parent. When omitted every serialized group
   * id is resolved in document order. Duplicate requested ids are resolved once.
   */
  groupIds?: readonly string[];
}

export interface ObservationGrantResolution {
  /** One verdict per requested group id (or per serialized group id when omitted). */
  groups: ResolvedObservationGroupGrant[];
  /** Exact union of entry ids across grantable groups only, deduped in group order. */
  entryIds: string[];
  /** True only when at least one group was resolved and every resolved group is grantable. */
  allGrantable: boolean;
}

const GRANT_DENIED: Pick<
  ResolvedObservationGroupGrant,
  "grantable" | "sourceChunkIds" | "entryIds"
> = {
  grantable: false,
  sourceChunkIds: [],
  entryIds: [],
};

function denied(
  groupId: string,
  deniedReason: ObservationGrantDenialReason,
): ResolvedObservationGroupGrant {
  return { groupId, ...GRANT_DENIED, deniedReason };
}

function validEntryIds(chunk: PinnedObservationChunk): string[] | undefined {
  if (!Array.isArray(chunk.entryIds) || chunk.entryIds.length === 0) return undefined;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const id of chunk.entryIds) {
    if (typeof id !== "string" || id.length === 0) return undefined;
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * One resolver for the grant owner. Resolves explicit serialized observation-group
 * references to their exact covered entry ids from a pinned chunk snapshot.
 *
 * Security contract:
 * - Group ids, `range`, rendered text and model-written claims never authorize entries.
 *   Only a verified `sources` lineage (validated chunk by chunk) or a genuine base
 *   chunk group (no kind and no sources attribute, id equal to an exact pinned chunk id)
 *   can be granted. Historical reflected groups, unknown kinds, and model-controlled
 *   attributes without explicit verified sources are ungrantable.
 * - Ambiguous, duplicate, missing, empty, or unknown lineage is ungrantable (fail closed).
 * - Entry ids are the exact chunk `entryIds`, deduped in source order; noncontiguous
 *   membership is preserved and any gap/envelope entry is excluded.
 * - Pure and synchronous: no session, branch, filesystem or provider access.
 */
export function resolveObservationGroupGrants(
  request: ObservationGrantRequest,
): ObservationGrantResolution {
  const chunks = new Map<string, PinnedObservationChunk>();
  const duplicateChunkIds = new Set<string>();
  for (const chunk of request.chunks) {
    if (!chunk || typeof chunk.id !== "string" || chunk.id.length === 0) continue;
    if (chunks.has(chunk.id)) duplicateChunkIds.add(chunk.id);
    else chunks.set(chunk.id, chunk);
  }

  const serialized = parseObservationGroups(request.observations);
  const groupsById = new Map<string, typeof serialized>();
  const serializedOrder: string[] = [];
  for (const group of serialized) {
    const existing = groupsById.get(group.id);
    if (existing) existing.push(group);
    else {
      groupsById.set(group.id, [group]);
      serializedOrder.push(group.id);
    }
  }

  const requestedIds = request.groupIds ? [...new Set(request.groupIds)] : serializedOrder;

  const groups = requestedIds.map((groupId): ResolvedObservationGroupGrant => {
    if (typeof groupId !== "string" || groupId.length === 0) {
      return denied(String(groupId), "missing-group");
    }
    const matches = groupsById.get(groupId);
    if (!matches || matches.length === 0) return denied(groupId, "missing-group");
    if (matches.length > 1) return denied(groupId, "duplicate-group");

    const group = matches[0]!;
    const identity = observationGroupSourceIdentity(group);
    if (identity.kind === "unavailable") return denied(groupId, "unverified-lineage");
    if (identity.kind === "explicit") {
      if (identity.sourceChunkIds.length === 0) return denied(groupId, "unverified-lineage");
      if (
        identity.sourceChunkIds.some((id) => typeof id !== "string" || id.length === 0) ||
        new Set(identity.sourceChunkIds).size !== identity.sourceChunkIds.length
      ) {
        return denied(groupId, "malformed-lineage");
      }
    }
    const sourceChunkIds = identity.sourceChunkIds;

    const entryIds: string[] = [];
    const seenEntries = new Set<string>();
    for (const sourceChunkId of sourceChunkIds) {
      if (duplicateChunkIds.has(sourceChunkId)) {
        return denied(groupId, "duplicate-source-chunk");
      }
      const chunk = chunks.get(sourceChunkId);
      if (!chunk) {
        return denied(
          groupId,
          identity.kind === "explicit" ? "unknown-source-chunk" : "unverified-lineage",
        );
      }
      const chunkEntries = validEntryIds(chunk);
      if (!chunkEntries) return denied(groupId, "invalid-entry-ids");
      for (const entryId of chunkEntries) {
        if (seenEntries.has(entryId)) continue;
        seenEntries.add(entryId);
        entryIds.push(entryId);
      }
    }
    if (entryIds.length === 0) return denied(groupId, "invalid-entry-ids");
    return {
      groupId,
      grantable: true,
      sourceChunkIds,
      entryIds,
    };
  });

  const grantedEntries: string[] = [];
  const seenGranted = new Set<string>();
  for (const group of groups) {
    if (!group.grantable) continue;
    for (const entryId of group.entryIds) {
      if (seenGranted.has(entryId)) continue;
      seenGranted.add(entryId);
      grantedEntries.push(entryId);
    }
  }

  return {
    groups,
    entryIds: grantedEntries,
    allGrantable: groups.length > 0 && groups.every((group) => group.grantable),
  };
}
