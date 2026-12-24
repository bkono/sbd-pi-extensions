import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it } from "vitest";

import {
  activatableChunks,
  type ContextUnit,
  describeUnit,
  liveBufferedChunks,
  selectSafePrefix,
} from "../engine.js";
import { type Host, SessionOM } from "../runtime.js";
import { type ChunkData, OM_ACTIVATION, OM_CHUNK, replayState } from "../state.js";
import { formatStatusReport } from "../ui.js";
import {
  append,
  assistantText,
  assistantToolCall,
  commit,
  config,
  contextMessages,
  enableOM,
  type FakeRegistry,
  fakeRegistry,
  makeHost,
  newSession,
  request,
  textOf,
  toolResult,
  user,
} from "./helpers.js";

const liveConfig = () =>
  config({
    messageTokens: 100_000,
    observationBlockAfter: 200_000,
    bufferTokens: 100,
    retentionFloor: 20,
    reflectionTokens: 10_000_000,
    reflectionBufferAt: 9_000_000,
    reflectionBlockAfter: 11_000_000,
  });

function statusBufferedLine(om: SessionOM, host: Host): string {
  const report = formatStatusReport(om.snapshot(host), om.events, om.cacheTtlMs(host));
  return report.split("\n").find((line) => line.includes("buffered chunks:")) ?? "";
}

function liveCountFromReport(om: SessionOM, host: Host): number {
  const match = /buffered chunks: (\d+)/.exec(statusBufferedLine(om, host));
  if (!match) throw new Error("missing buffered chunks line in /om");
  return Number(match[1]);
}

function activeChunkEntryIds(session: SessionManager): string[] {
  const state = replayState(session.getBranch());
  return state.activated.flatMap((id) => state.chunks.get(id)?.entryIds ?? []);
}

function observableUnits(session: SessionManager): ContextUnit[] {
  return session
    .buildSessionProjection()
    .entries.filter((entry) => entry.messages.length > 0)
    .map((entry) =>
      describeUnit(entry.sourceEntry.id, entry.sourceEntry.type, entry.messages, 1, true),
    );
}

function assistantToolCalls(ids: string[]): AgentMessage {
  const base = assistantToolCall(ids[0]!, "read", { path: `${ids[0]}.ts` }) as unknown as {
    content: unknown[];
  };
  return {
    ...base,
    content: ids.map((id) => ({
      type: "toolCall",
      id,
      name: "read",
      arguments: { path: `${id}.ts` },
    })),
  } as AgentMessage;
}

function seededChunk(id: string, entryIds: string[]): ChunkData {
  return {
    v: 1,
    id,
    observations: `* 🔴 (10:00) ${id}`,
    observationTokens: 5,
    messageTokens: 10,
    entryIds,
    range: `${entryIds[0]}:${entryIds.at(-1)}`,
    createdAt: 0,
    model: "m",
  };
}

describe("live ordered chunk coverage", () => {
  let session: SessionManager;
  let registry: FakeRegistry;
  let now: number;
  let host: Host & { statuses: (string | undefined)[] };
  let om: SessionOM;

  beforeEach(() => {
    session = newSession();
    enableOM(session);
    registry = fakeRegistry();
    now = Date.now();
    host = makeHost(session, registry, { now: () => now });
    om = new SessionOM(session.getSessionId(), liveConfig());
  });

  async function bufferBoundary(target: SessionOM = om): Promise<void> {
    await target.onTurnEnd({ contextEntries: session.buildSessionProjection().entries }, host);
    await target.settled();
    commit(
      session,
      target.onSettle({ contextEntries: session.buildSessionProjection().entries }, host),
    );
    await target.settled();
  }

  it("re-observes an older stale remainder first and never revives duplicate coverage", async () => {
    const start = append(session, user(textOf(1_200)));
    const oldEntry = append(session, assistantText(textOf(1_200)));
    await bufferBoundary();

    const secondRequest = append(session, user(textOf(30)));
    const laterEntry = append(session, assistantText(textOf(1_200)));
    await bufferBoundary();

    const state0 = replayState(session.getBranch());
    expect(state0.buffered).toHaveLength(2);
    const [older, later] = state0.buffered;
    expect(older!.entryIds).toEqual([start, oldEntry]);
    expect(later!.entryIds).toEqual([secondRequest, laterEntry]);
    expect(liveBufferedChunks(state0, observableUnits(session)).map((c) => c.id)).toEqual([
      older!.id,
      later!.id,
    ]);
    expect(liveCountFromReport(om, host)).toBe(2);

    // Omit an entry from the older chunk. Only the older chunk is stale; /om counts live
    // chunks, not the raw buffered list.
    session.appendContextEdit(oldEntry, null);
    const state1 = replayState(session.getBranch());
    expect(state1.buffered).toHaveLength(2);
    expect(liveCountFromReport(om, host)).toBe(1);
    expect(om.snapshot(host).status.liveChunks).toBe(1);
    expect(om.snapshot(host).status.unbuffered.map((u) => u.entryId)).toEqual([start]);
    expect(liveBufferedChunks(state1, observableUnits(session)).map((chunk) => chunk.id)).toEqual([
      later!.id,
    ]);

    // Re-observe the older chunk's remainder, then restore the omitted entry with a
    // non-null context_edit. The restored old chunk must not revive beside its replacement.
    await bufferBoundary();
    const state2 = replayState(session.getBranch());
    expect(state2.buffered).toHaveLength(3);
    const replacement = state2.buffered.find(
      (chunk) => chunk.id !== older!.id && chunk.id !== later!.id,
    )!;
    expect(replacement.entryIds).toEqual([start]);
    const live2 = liveBufferedChunks(state2, observableUnits(session));
    expect(live2.map((chunk) => chunk.id)).toEqual([replacement.id, later!.id]);
    expect(liveCountFromReport(om, host)).toBe(2);

    session.appendContextEdit(oldEntry, { content: [{ type: "text", text: textOf(50) }] });
    const state3 = replayState(session.getBranch());
    expect(state3.buffered).toHaveLength(3);
    // Chronology is branch order, not chunk creation order: the older remainder precedes the
    // later chunk, and the restored stale chunk is gone from live coverage.
    const live3 = liveBufferedChunks(state3, observableUnits(session));
    expect(live3.map((chunk) => chunk.id)).toEqual([replacement.id, later!.id]);
    const liveIds = live3.flatMap((chunk) => chunk.entryIds);
    expect(new Set(liveIds).size).toBe(liveIds.length);
    expect(liveIds).not.toContain(oldEntry);
    expect(liveCountFromReport(om, host)).toBe(2);
    // Exact stored IDs remain intact for checkpoint recovery.
    expect(state3.chunks.get(older!.id)!.entryIds).toEqual([start, oldEntry]);

    // TTL activation at run start publishes the older remainder before the later chunk.
    now += 2 * 60 * 60 * 1_000;
    om.startRun(host);
    await request(om, session, host);
    commit(
      session,
      om.onSettle({ contextEntries: session.buildSessionProjection().entries }, host),
    );
    await om.settled();
    const state4 = replayState(session.getBranch());
    expect(state4.activated).toEqual([replacement.id, later!.id]);
    expect(state4.activated).not.toContain(older!.id);
    expect(om.snapshot(host).status.liveChunks).toBe(0);
    expect(liveCountFromReport(om, host)).toBe(0);
    const activatedEntries = activeChunkEntryIds(session);
    expect(new Set(activatedEntries).size).toBe(activatedEntries.length);
    expect(activatedEntries).not.toContain(oldEntry);
    // The protected request stays raw and visible; the restored entry stays visible because
    // it was not covered by a live chunk.
    const visible = JSON.stringify(contextMessages(session));
    expect(visible).toContain("lorem");
    expect(
      session
        .buildSessionProjection()
        .entries.some(
          (entry) => entry.sourceEntry.id === secondRequest && entry.messages.length > 0,
        ),
    ).toBe(true);
    expect(
      session
        .buildSessionProjection()
        .entries.some((entry) => entry.sourceEntry.id === oldEntry && entry.messages.length > 0),
    ).toBe(true);

    // Restart reproduces the same chronology, live count, unique IDs and /om report.
    om.dispose();
    const restarted = new SessionOM(session.getSessionId(), liveConfig());
    restarted.startRun(host);
    await restarted.onContext(host);
    const state5 = replayState(session.getBranch());
    expect(state5.activated).toEqual([replacement.id, later!.id]);
    expect(restarted.snapshot(host).status.liveChunks).toBe(0);
    const report = formatStatusReport(
      restarted.snapshot(host),
      restarted.events,
      restarted.cacheTtlMs(host),
    );
    expect(report).toContain("buffered chunks: 0");
    const restartedEntries = activeChunkEntryIds(session);
    expect(restartedEntries).toEqual(activatedEntries);

    // Compact twice without progress: the repeat declines with undefined. Then advance the
    // keep boundary and compact successfully.
    const first = await restarted.onCompact(host);
    expect(first).toBeDefined();
    session.appendCompaction(first!.summary, first!.firstKeptEntryId, 0);
    restarted.onCompacted(host);
    const repeat = await restarted.onCompact(host);
    expect(repeat).toBeUndefined();

    // Make progress: keep the restored raw entry by observing and activating it with a new
    // message, then leave a newer unobserved tail for the next keep boundary.
    const beforeAdvance = append(session, user(textOf(60)));
    await bufferBoundary(restarted);
    const nextAssistant = append(session, assistantText(textOf(5)));
    now += 2 * 60 * 60 * 1_000;
    restarted.startRun(host);
    await request(restarted, session, host);
    commit(
      session,
      restarted.onSettle({ contextEntries: session.buildSessionProjection().entries }, host),
    );
    await restarted.settled();
    expect(replayState(session.getBranch()).observedEntryIds.has(oldEntry)).toBe(true);
    expect(beforeAdvance).toBeTruthy();
    const second = await restarted.onCompact(host);
    expect(second).toBeDefined();
    expect(second!.firstKeptEntryId).not.toBe(first!.firstKeptEntryId);
    expect(second!.summary).not.toBe(first!.summary);
    session.appendCompaction(second!.summary, second!.firstKeptEntryId, 0);
    restarted.onCompacted(host);
    expect(await restarted.onCompact(host)).toBeUndefined();
    expect(nextAssistant).toBeTruthy();
  });

  it("does not activate a later chunk before an older stale remainder is re-observed", async () => {
    const state = replayState([]);
    const chunk = (id: string, entryIds: string[]): ChunkData => ({
      v: 1,
      id,
      observations: `* 🔴 (10:00) ${id}`,
      observationTokens: 5,
      messageTokens: 10,
      entryIds,
      range: `${entryIds[0]}:${entryIds.at(-1)}`,
      createdAt: 0,
      model: "m",
    });
    const unit = (id: string): ContextUnit => ({
      entryId: id,
      messages: [user(id)],
      tokens: 10,
      observable: true,
      read: true,
      role: "user",
      toolCallIds: [],
      toolResultIds: [],
    });
    const units = [unit("a"), unit("b"), unit("c")];
    const older = chunk("older", ["a", "b"]);
    const later = chunk("later", ["c"]);
    // `a` is omitted from the older chunk; its remainder `b` is not re-observed yet.
    const staleUnits = [units[1]!, units[2]!];
    const stale = { ...state, buffered: [older, later] };
    expect(liveBufferedChunks(stale, staleUnits).map((c) => c.id)).toEqual(["later"]);
    expect(activatableChunks(stale, staleUnits)).toEqual([]);

    // Re-observing the older remainder creates a branch-earlier chunk and unblocks both.
    const replacement = chunk("replacement", ["b"]);
    const reobserved = { ...state, buffered: [older, later, replacement] };
    expect(liveBufferedChunks(reobserved, staleUnits).map((c) => c.id)).toEqual([
      "replacement",
      "later",
    ]);
    expect(activatableChunks(reobserved, staleUnits).map((c) => c.id)).toEqual([
      "replacement",
      "later",
    ]);

    // Restoring `a` revives the older chunk's full entry set, but its replacement owns `b`,
    // so the old chunk stays stale and cannot duplicate coverage.
    const restored = { ...state, buffered: [older, later, replacement] };
    const liveWithRestored = liveBufferedChunks(restored, units);
    expect(liveWithRestored.map((c) => c.id)).toEqual(["replacement", "later"]);
    const owned = liveWithRestored.flatMap((c) => c.entryIds);
    expect(new Set(owned).size).toBe(owned.length);
    expect(activatableChunks(restored, units).map((c) => c.id)).toEqual(["replacement", "later"]);
  });

  it("keeps the protected request, incomplete tool pair and unread result visible at compaction", async () => {
    const requestEntry = append(session, user("CORRECTION: keep this protected request"));
    const callEntry = append(session, assistantToolCall("pair-1", "read", { path: "x.ts" }));
    const resultEntry = append(session, toolResult("pair-1", "read", "UNREAD_RESULT_BODY"));
    session.appendCustomEntry(OM_CHUNK, {
      v: 1,
      id: "seeded",
      observations: "* 🔴 (10:00) Seen request and call",
      observationTokens: 5,
      messageTokens: 10,
      entryIds: [requestEntry, callEntry],
      range: `${requestEntry}:${callEntry}`,
      createdAt: 0,
      model: "m",
    } satisfies ChunkData);
    session.appendCustomEntry(OM_ACTIVATION, {
      v: 1,
      chunkIds: ["seeded"],
      trigger: "threshold",
      at: 0,
      messageTokens: 10,
    });
    const fresh = new SessionOM(session.getSessionId(), config());
    const compaction = await fresh.onCompact(host);
    expect(compaction).toBeDefined();
    // The boundary moves back from the unread result to its call, keeping the pair whole;
    // the protected request is carried verbatim in the summary.
    expect(compaction!.firstKeptEntryId).toBe(callEntry);
    expect(compaction!.summary).toContain("CORRECTION: keep this protected request");
    session.appendCompaction(compaction!.summary, compaction!.firstKeptEntryId, 0);
    fresh.onCompacted(host);
    const visible = contextMessages(session);
    expect(visible.some((m) => (m as { role?: string }).role === "toolResult")).toBe(true);
    expect(JSON.stringify(visible)).toContain("UNREAD_RESULT_BODY");
    expect(JSON.stringify(visible)).toContain("CORRECTION: keep this protected request");

    // The next actual request and boundary edits keep the observed call visible beside the
    // unread result that compaction kept raw.
    const next = await request(fresh, session, host);
    const nextJson = JSON.stringify(next);
    expect(nextJson).toContain('"id":"pair-1"');
    expect(nextJson).toContain("UNREAD_RESULT_BODY");
    const drafts = await fresh.onTurnEnd(
      { contextEntries: session.buildSessionProjection().entries },
      host,
    );
    expect(
      drafts.some((draft) => draft.type === "context_edit" && draft.targetId === callEntry),
    ).toBe(false);
    commit(session, drafts);
    const afterEdit = session.buildSessionProjection().entries;
    expect(
      afterEdit.some((entry) => entry.sourceEntry.id === callEntry && entry.messages.length > 0),
    ).toBe(true);
    expect(
      afterEdit.some((entry) => entry.sourceEntry.id === resultEntry && entry.messages.length > 0),
    ).toBe(true);
    expect(
      session
        .getBranch()
        .some((entry) => entry.type === "context_edit" && entry.targetId === callEntry),
    ).toBe(false);
    const after = await request(fresh, session, host);
    expect(JSON.stringify(after)).toContain('"id":"pair-1"');
    expect(JSON.stringify(after)).toContain("UNREAD_RESULT_BODY");

    fresh.dispose();
    expect(resultEntry).toBeTruthy();
  });

  it("retains a whole multi-call exchange across projection and boundary edits", async () => {
    const callEntry = append(session, assistantToolCalls(["c1", "c2"]));
    const result1 = append(session, toolResult("c1", "read", "MULTI_RESULT_ONE"));
    const result2 = append(session, toolResult("c2", "read", "MULTI_RESULT_TWO"));
    session.appendCustomEntry(OM_CHUNK, {
      ...seededChunk("seeded", [callEntry, result1]),
      observations: "* 🔴 (10:00) Seen multi-call head",
    } satisfies ChunkData);
    session.appendCustomEntry(OM_ACTIVATION, {
      v: 1,
      chunkIds: ["seeded"],
      trigger: "threshold",
      at: 0,
      messageTokens: 10,
    });
    const fresh = new SessionOM(session.getSessionId(), config());
    const compaction = await fresh.onCompact(host);
    expect(compaction).toBeDefined();
    expect(compaction!.firstKeptEntryId).toBe(callEntry);
    session.appendCompaction(compaction!.summary, compaction!.firstKeptEntryId, 0);
    fresh.onCompacted(host);

    const sent = await request(fresh, session, host);
    const sentJson = JSON.stringify(sent);
    expect(sentJson).toContain('"id":"c1"');
    expect(sentJson).toContain('"id":"c2"');
    expect(sentJson).toContain("MULTI_RESULT_ONE");
    expect(sentJson).toContain("MULTI_RESULT_TWO");
    const drafts = await fresh.onTurnEnd(
      { contextEntries: session.buildSessionProjection().entries },
      host,
    );
    expect(
      drafts.some(
        (draft) =>
          draft.type === "context_edit" &&
          (draft.targetId === callEntry || draft.targetId === result1),
      ),
    ).toBe(false);
    commit(session, drafts);
    const projectedIds = new Set(
      session
        .buildSessionProjection()
        .entries.filter((entry) => entry.messages.length > 0)
        .map((entry) => entry.sourceEntry.id),
    );
    expect(projectedIds.has(callEntry)).toBe(true);
    expect(projectedIds.has(result1)).toBe(true);
    expect(projectedIds.has(result2)).toBe(true);
    const again = JSON.stringify(await request(fresh, session, host));
    expect(again).toContain("MULTI_RESULT_ONE");
    expect(again).toContain("MULTI_RESULT_TWO");
    fresh.dispose();
  });

  it("splits background observations at live covered intervals and publishes in branch order", async () => {
    const a = append(session, user(textOf(1_200)));
    const b = append(session, assistantText(textOf(1_200)));
    await bufferBoundary();
    const c = append(session, user(textOf(1_200)));
    const d = append(session, assistantText(textOf(1_200)));
    await bufferBoundary();
    const before = replayState(session.getBranch());
    expect(before.buffered.map((chunk) => chunk.entryIds)).toEqual([
      [a, b],
      [c, d],
    ]);
    const older = before.buffered[0]!;
    const later = before.buffered[1]!;

    session.appendContextEdit(b, null);
    const e = append(session, user(textOf(60)));
    const f = append(session, assistantText(textOf(60)));
    await bufferBoundary();
    // The old remainder `a` was observed alone, never crossing live [c,d].
    const one = replayState(session.getBranch());
    const remainder = one.buffered.find((chunk) => chunk.id !== older.id && chunk.id !== later.id)!;
    expect(remainder.entryIds).toEqual([a]);
    // Commit the next background chunk for [e,f] as well; no stall after the first segment.
    commit(
      session,
      om.onSettle({ contextEntries: session.buildSessionProjection().entries }, host),
    );
    await om.settled();
    const two = replayState(session.getBranch());
    const tail = two.buffered.find(
      (chunk) => chunk.id !== older.id && chunk.id !== later.id && chunk.id !== remainder.id,
    )!;
    expect(tail.entryIds).toEqual([e, f]);
    expect(
      liveBufferedChunks(two, observableUnits(session)).map((chunk) => chunk.entryIds),
    ).toEqual([[a], [c, d], [e, f]]);

    // Activate with no retained-tail bias so all three live chunks publish in branch order.
    om.dispose();
    om = new SessionOM(session.getSessionId(), { ...liveConfig(), retentionFloor: 0 });
    now += 2 * 60 * 60 * 1_000;
    om.startRun(host);
    await request(om, session, host);
    commit(
      session,
      om.onSettle({ contextEntries: session.buildSessionProjection().entries }, host),
    );
    await om.settled();
    const activated = replayState(session.getBranch()).activated;
    expect(activated).toEqual([remainder.id, later.id, tail.id]);
    expect(activated).not.toContain(older.id);
    const activatedEntries = activeChunkEntryIds(session);
    expect(activatedEntries).toEqual([a, c, d, e, f]);
    expect(new Set(activatedEntries).size).toBe(activatedEntries.length);
  });

  it("splits blocking observations at live covered intervals without stalling", async () => {
    const a = append(session, user(textOf(1_200)));
    const b = append(session, assistantText(textOf(1_200)));
    const c = append(session, user(textOf(1_200)));
    const d = append(session, assistantText(textOf(1_200)));
    const e = append(session, user(textOf(60)));
    const f = append(session, assistantText(textOf(60)));
    session.appendCustomEntry(OM_CHUNK, seededChunk("older", [a, b]));
    session.appendCustomEntry(OM_CHUNK, seededChunk("later", [c, d]));
    session.appendContextEdit(b, null);
    const blocking = new SessionOM(session.getSessionId(), {
      ...liveConfig(),
      retentionFloor: 0,
    });
    const result = await blocking.onCompact(host);
    expect(result).toBeDefined();
    const state = replayState(session.getBranch());
    const fresh = [...state.chunks.values()].filter(
      (chunk) => chunk.id !== "older" && chunk.id !== "later",
    );
    expect(fresh.map((chunk) => chunk.entryIds)).toEqual([[a], [e, f]]);
    for (const chunk of fresh) {
      expect(chunk.entryIds).not.toContain(c);
      expect(chunk.entryIds).not.toContain(d);
    }
    expect(
      liveBufferedChunks(state, observableUnits(session)).map((chunk) => chunk.entryIds),
    ).toEqual([[a], [c, d], [e, f]]);
    blocking.dispose();
    expect(result).toBeDefined();
  });

  it("re-observes an orphaned stale call across live intervals and makes progress after restart", async () => {
    const a = append(session, user(textOf(1_200)));
    const b = append(session, assistantText(textOf(1_200)));
    await bufferBoundary();
    const call = append(session, assistantToolCall("stale-call", "read", { path: "stale.ts" }));
    const result = append(session, toolResult("stale-call", "read", textOf(1_200)));
    await bufferBoundary();
    const c = append(session, user(textOf(1_200)));
    const d = append(session, assistantText(textOf(1_200)));
    await bufferBoundary();
    const seeded = replayState(session.getBranch());
    expect(seeded.buffered.map((chunk) => chunk.entryIds)).toEqual([
      [a, b],
      [call, result],
      [c, d],
    ]);
    const stale = seeded.buffered[1]!;

    // Omit the stale call's result; the call remainder is followed in full chronology by
    // later user/assistant entries across live [c,d], so it is an orphan, not pending.
    session.appendContextEdit(result, null);
    const e = append(session, user(textOf(60)));
    const f = append(session, assistantText(textOf(60)));
    await bufferBoundary();
    const one = replayState(session.getBranch());
    const orphanChunk = one.buffered.find(
      (chunk) =>
        chunk.id !== seeded.buffered[0]!.id &&
        chunk.id !== seeded.buffered[1]!.id &&
        chunk.id !== seeded.buffered[2]!.id,
    )!;
    expect(orphanChunk.entryIds).toEqual([call]);
    // Commit the following split segment [e,f] too; the orphan chunk did not stall it.
    commit(
      session,
      om.onSettle({ contextEntries: session.buildSessionProjection().entries }, host),
    );
    await om.settled();
    const two = replayState(session.getBranch());
    const tail = two.buffered.find(
      (chunk) =>
        chunk.id !== seeded.buffered[0]!.id &&
        chunk.id !== seeded.buffered[1]!.id &&
        chunk.id !== seeded.buffered[2]!.id &&
        chunk.id !== orphanChunk.id,
    )!;
    expect(tail.entryIds).toEqual([e, f]);
    expect(
      liveBufferedChunks(two, observableUnits(session)).map((chunk) => chunk.entryIds),
    ).toEqual([[a, b], [call], [c, d], [e, f]]);

    // Restart, then publish in branch order with the orphan chunk included and stale chunk
    // retired. Positive progress must not stall on the orphan or on a wake boundary.
    om.dispose();
    const restarted = new SessionOM(session.getSessionId(), {
      ...liveConfig(),
      retentionFloor: 0,
    });
    now += 2 * 60 * 60 * 1_000;
    restarted.startRun(host);
    await request(restarted, session, host);
    commit(
      session,
      restarted.onSettle({ contextEntries: session.buildSessionProjection().entries }, host),
    );
    await restarted.settled();
    const after = replayState(session.getBranch());
    expect(after.activated).toEqual([
      seeded.buffered[0]!.id,
      orphanChunk.id,
      seeded.buffered[2]!.id,
      tail.id,
    ]);
    expect(after.activated).not.toContain(stale.id);
    const activatedEntries = activeChunkEntryIds(session);
    expect(activatedEntries).toEqual([a, b, call, c, d, e, f]);
    expect(new Set(activatedEntries).size).toBe(activatedEntries.length);
    expect(restarted.snapshot(host).status.liveChunks).toBe(0);
    const compaction = await restarted.onCompact(host);
    expect(compaction).toBeDefined();
    restarted.dispose();
  });

  it("observes an orphaned stale call in its split blocking segment too", async () => {
    const a = append(session, user(textOf(1_200)));
    const b = append(session, assistantText(textOf(1_200)));
    const call = append(session, assistantToolCall("blocked-call", "read", { path: "blocked.ts" }));
    const result = append(session, toolResult("blocked-call", "read", textOf(1_200)));
    const c = append(session, user(textOf(1_200)));
    const d = append(session, assistantText(textOf(1_200)));
    const e = append(session, user(textOf(60)));
    const f = append(session, assistantText(textOf(60)));
    session.appendCustomEntry(OM_CHUNK, seededChunk("older", [a, b]));
    session.appendCustomEntry(OM_CHUNK, seededChunk("stale", [call, result]));
    session.appendCustomEntry(OM_CHUNK, seededChunk("middle", [c, d]));
    session.appendContextEdit(result, null);
    const blocking = new SessionOM(session.getSessionId(), {
      ...liveConfig(),
      retentionFloor: 0,
    });
    const resultCompaction = await blocking.onCompact(host);
    expect(resultCompaction).toBeDefined();
    const state = replayState(session.getBranch());
    const fresh = [...state.chunks.values()].filter(
      (chunk) => !["older", "stale", "middle"].includes(chunk.id),
    );
    expect(fresh.map((chunk) => chunk.entryIds)).toEqual([[call], [e, f]]);
    expect(
      liveBufferedChunks(state, observableUnits(session)).map((chunk) => chunk.entryIds),
    ).toEqual([[a, b], [call], [c, d], [e, f]]);
    blocking.dispose();
  });

  it("does not treat a genuine pending call as orphaned across split segments", () => {
    const pending: ContextUnit = {
      entryId: "pending",
      messages: [assistantToolCall("pending-call", "read", { path: "pending.ts" })],
      tokens: 10,
      observable: true,
      read: true,
      role: "assistant",
      toolCallIds: ["pending-call"],
      toolResultIds: [],
    };
    const earlier: ContextUnit = {
      entryId: "earlier",
      messages: [user("moved on")],
      tokens: 10,
      observable: true,
      read: true,
      role: "user",
      toolCallIds: [],
      toolResultIds: [],
    };
    expect(selectSafePrefix([pending], [earlier, pending])).toEqual([]);
    const orphan: ContextUnit = {
      ...pending,
      entryId: "orphan",
      toolCallIds: ["orphan-call"],
    };
    const later: ContextUnit = { ...earlier, entryId: "later" };
    expect(selectSafePrefix([orphan], [orphan, later])).toEqual([orphan]);
  });
});
