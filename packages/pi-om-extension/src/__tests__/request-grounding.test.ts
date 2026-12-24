import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { OM_SECTION } from "../context.js";
import { buildObserverUserMessage, observe } from "../observer.js";
import { recallRange } from "../recall.js";
import { SessionOM } from "../runtime.js";
import { OM_CHUNK, OM_REFLECTION, replayState } from "../state.js";
import {
  append,
  assistantText,
  assistantToolCall,
  commit,
  config,
  customMessage,
  enableOM,
  fakeRegistry,
  makeHost,
  newSession,
  OBSERVATION_RESPONSE,
  systemMessages,
  textOf,
  toolResult,
  toolStep,
  user,
} from "./helpers.js";

const STALE_TASK = "STALE_TASK: keep fixing auth";
const STALE_REPLY = "STALE_REPLY: suggest continuing auth";
const STALE_REFLECT_TITLE = "STALE_REFLECT_TITLE";

const HINTED_OBSERVER_RESPONSE = `<observations>
Date: Nov 11, 2026
* 🔴 (10:00) User wants to fix the auth login bug
* 🔴 (10:02) CORRECTION: migrate billing records instead of fixing auth login
</observations>

<current-task>
${STALE_TASK}
</current-task>

<suggested-response>
${STALE_REPLY}
</suggested-response>

<thread-title>
Billing migration
</thread-title>`;

const HINTED_REFLECTOR_RESPONSE = `<observations>
Date: Nov 11, 2026
* 🔴 (10:02) CORRECTION: migrate billing records instead of fixing auth login
</observations>

<current-task>
${STALE_TASK}
</current-task>

<suggested-response>
${STALE_REPLY}
</suggested-response>

<thread-title>
${STALE_REFLECT_TITLE}
</thread-title>`;

const REPLAY_CONFIG = config({
  messageTokens: 300,
  bufferTokens: 100,
  observationBlockAfter: 600,
  retentionFloor: 100,
  previousObserverTokens: 1_000,
  observerToolResultMaxTokens: 5_000,
  reflectionTokens: 50,
  reflectionBufferAt: 25,
  reflectionBlockAfter: 50,
  bufferWaitMs: 1_000,
  modelCallTimeoutMs: 1_000,
});

function hasStaleHint(text: string): boolean {
  return (
    text.includes(STALE_TASK) ||
    text.includes(STALE_REPLY) ||
    text.includes(STALE_REFLECT_TITLE) ||
    /<current-task>/i.test(text) ||
    /<suggested-response>/i.test(text) ||
    /Please continue naturally/.test(text) ||
    /suggested response is provided/i.test(text)
  );
}

describe("request grounding", () => {
  it("grounds both observer paths, keeps corrections, title and recall, and drops unsolicited hints", async () => {
    const session = newSession();
    enableOM(session);
    const registry = fakeRegistry();
    registry.respond = (context) =>
      String(context.systemPrompt).includes("observation reflector")
        ? HINTED_REFLECTOR_RESPONSE
        : HINTED_OBSERVER_RESPONSE;
    let sessionName: string | undefined;
    const host = {
      ...makeHost(session, registry),
      getSessionName: () => sessionName,
      setSessionName: (name: string) => {
        sessionName = name;
      },
    };
    const om = new SessionOM(session.getSessionId(), REPLAY_CONFIG);

    const goalEntryId = append(session, user("GOAL: fix the auth login bug"));
    om.startRun(host);

    // Buffered observation path.
    const first = await toolStep(om, session, host, 140);
    await om.settled();
    const bufferedCall = registry.calls.find((call) =>
      call.system.includes("You are the memory consciousness"),
    );
    expect(bufferedCall).toBeDefined();
    expect(bufferedCall!.user).toContain(`source=${goalEntryId}`);
    expect(bufferedCall!.user).toContain(`part=${goalEntryId}.m0.content`);
    expect(bufferedCall!.user).toContain(`source=${first.assistantEntryId}`);
    expect(bufferedCall!.user).toContain(`source=${first.resultEntryId}`);
    expect(bufferedCall!.user).toMatch(/Output <observations> every time\.$/);
    expect(hasStaleHint(bufferedCall!.system)).toBe(false);
    expect(hasStaleHint(bufferedCall!.user)).toBe(false);
    expect(sessionName).toBe("Billing migration");

    commit(
      session,
      om.onSettle({ contextEntries: session.buildSessionProjection().entries }, host),
    );
    expect(
      session.getBranch().some((entry) => entry.type === "custom" && entry.customType === OM_CHUNK),
    ).toBe(true);

    // User correction followed by a child lifecycle packet; the correction stays raw.
    const correctionEntryId = append(
      session,
      user("CORRECTION: migrate billing records instead of fixing auth login"),
    );
    const childEntryId = customMessage(
      session,
      "minion-lifecycle",
      "- child-1 finished: priced the invoice batch",
      { changed: [{ childId: "child-1" }] },
    );
    append(session, assistantToolCall("big-read", "read", { path: "billing/big.log" }));
    const bigResultId = append(session, toolResult("big-read", "read", textOf(900)));
    append(session, assistantText("Continuing the billing migration after the child result"));

    // Blocking synchronous observation path, then activation and reflection.
    const drafts = await om.onTurnEnd(
      { contextEntries: session.buildSessionProjection().entries },
      host,
    );
    commit(session, drafts);
    expect(om.events.some((event) => event.kind === "block")).toBe(true);
    expect(om.events.some((event) => event.kind === "reflect-sync")).toBe(true);

    const observerCalls = registry.calls.filter((call) =>
      call.system.includes(
        "You are the memory consciousness of an AI assistant. Your observations will be the ONLY information",
      ),
    );
    const syncCall = observerCalls.find((call) => call.user.includes(correctionEntryId));
    expect(syncCall).toBeDefined();
    expect(syncCall!.user).toContain(`source=${correctionEntryId}`);
    expect(syncCall!.user).toContain(`part=${correctionEntryId}.m0.content`);
    expect(syncCall!.user).toContain("CORRECTION: migrate billing records");
    expect(syncCall!.user).toContain(`source=${childEntryId}`);
    expect(syncCall!.user).toContain("Custom minion-lifecycle");
    expect(syncCall!.user).toContain(`custom=minion-lifecycle`);
    expect(syncCall!.user).not.toContain("Output <observations> every time.");
    expect(
      observerCalls.some(
        (call) =>
          call.user.includes(`source=${bigResultId}`) || call.user.includes("billing/big.log"),
      ),
    ).toBe(true);
    for (const call of registry.calls) {
      expect(hasStaleHint(call.system)).toBe(false);
      expect(hasStaleHint(call.user)).toBe(false);
    }

    let state = replayState(session.getBranch());
    expect(state.activated.length).toBeGreaterThan(0);
    expect(state.reflection).toBeDefined();
    expect(state.reflection!.observations).toContain("CORRECTION: migrate billing records");
    expect(state.reflection!.observations).toContain("<observation-group");
    expect(sessionName).toBe("Billing migration");

    for (const entry of session.getBranch()) {
      if (entry.type !== "custom") continue;
      if (entry.customType !== OM_CHUNK && entry.customType !== OM_REFLECTION) continue;
      const serialized = JSON.stringify(entry.data);
      expect(hasStaleHint(serialized)).toBe(false);
      expect(entry.data).not.toHaveProperty("currentTask");
      expect(entry.data).not.toHaveProperty("suggestedResponse");
      expect(entry.data).not.toHaveProperty("latestTask");
      expect(entry.data).not.toHaveProperty("latestSuggestion");
    }

    // Compaction keeps the protected correction raw (or carries it verbatim in the summary),
    // then replay rebuilds memory without stale hints.
    const compaction = await om.onCompact(host);
    expect(compaction).toBeDefined();
    const correction = "CORRECTION: migrate billing records instead of fixing auth login";
    expect(
      compaction!.summary.includes(correction) ||
        compaction!.firstKeptEntryId === correctionEntryId,
    ).toBe(true);
    expect(compaction!.firstKeptEntryId).toBe(correctionEntryId);
    session.appendCompaction(compaction!.summary, compaction!.firstKeptEntryId, 0);
    om.onCompacted(host);
    om.dispose();

    const replayed = new SessionOM(session.getSessionId(), REPLAY_CONFIG);
    replayed.startRun(host);
    await replayed.onContext(host);
    const full = [...systemMessages(), ...contextMessagesFor(session)];
    const projected = replayed.onSystem(full, host);
    expect(projected).toBeDefined();
    const section = (projected![0] as { sections?: Record<string, string> } | undefined)
      ?.sections?.[OM_SECTION];
    expect(section).toContain("<observational-memory>");
    expect(section).toContain("<observations>");
    expect(section).toContain("om_recall");
    expect(section).toContain("CORRECTION: migrate billing records");
    expect(hasStaleHint(section ?? "")).toBe(false);
    const visible = JSON.stringify(projected!.slice(1));
    expect(visible).toContain("CORRECTION: migrate billing records instead of fixing auth login");
    expect(hasStaleHint(visible)).toBe(false);
    expect(sessionName).toBe("Billing migration");

    state = replayState(session.getBranch());
    const reflectedRange = state.reflection?.observations.match(/range="([^"]+)"/)?.[1];
    expect(reflectedRange).toBeDefined();
    const recalled = recallRange(session.getBranch(), reflectedRange!);
    expect(recalled).toContain("CORRECTION: migrate billing records instead of fixing auth login");
    expect(recalled).toContain("child-1 finished");
  });

  it("keeps stable entry and message indices within one source entry on both observer paths", async () => {
    const messages: AgentMessage[] = [
      user("first message in entry"),
      assistantText("second message in entry"),
    ];
    const entryIds = [
      { entryId: "entry-multi", messageIndex: 0 },
      { entryId: "entry-multi", messageIndex: 1 },
    ];
    for (const buffered of [false, true]) {
      const registry = fakeRegistry();
      registry.respond = () => OBSERVATION_RESPONSE;
      await observe(
        registry,
        [makeHost(newSession(), registry).model!],
        {
          messages,
          entryIds,
          activeObservations: "",
          buffered,
          previousObserverTokens: 1_000,
          toolResultMaxTokens: 5_000,
        },
        { timeoutMs: 1_000 },
      );
      const prompt = registry.calls[0]!.user;
      expect(prompt).toContain("source=entry-multi");
      expect(prompt).toContain("part=entry-multi.m0.content");
      expect(prompt).toContain("part=entry-multi.m1.b0.text");
      expect(prompt).not.toContain("source=message-0");
      expect(prompt).not.toContain("source=message-1");
      expect(prompt).toContain("first message in entry");
      expect(prompt).toContain("second message in entry");
      expect(
        buildObserverUserMessage({
          messages,
          entryIds,
          activeObservations: "",
          buffered,
          previousObserverTokens: 1_000,
          toolResultMaxTokens: 5_000,
        }),
      ).toBe(prompt);
    }
  });
});

function contextMessagesFor(session: ReturnType<typeof newSession>): AgentMessage[] {
  return session
    .buildSessionProjection()
    .messages.filter((message) => (message as { role?: string }).role !== "system");
}
