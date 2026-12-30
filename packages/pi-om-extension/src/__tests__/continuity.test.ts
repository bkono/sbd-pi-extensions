import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { SessionOM } from "../runtime.js";
import { type ChunkData, OM_ACTIVATION, OM_CHUNK, OM_READY, replayState } from "../state.js";
import { countTokens, IMAGE_TOKEN_ESTIMATE, MessageTokenCache } from "../tokens.js";
import { extension } from "./extension.js";
import {
  append,
  assistantText,
  assistantToolCall,
  commit,
  config,
  contextMessages,
  fakeModel,
  fakeRegistry,
  makeHost,
  newSession,
  systemMessages,
  textOf,
  toolResult,
  user,
} from "./helpers.js";

function prepare(
  s: SessionManager,
  id: string,
  entryIds: string[],
  messageTokens: number,
  observationTokens = 20,
) {
  const data: ChunkData = {
    v: 1,
    id,
    entryIds,
    range: `${entryIds[0]}:${entryIds.at(-1)}`,
    observations: `* 🔴 (10:00) Evidence ${id}`,
    observationTokens,
    messageTokens,
    createdAt: 0,
    model: "fixture",
  };
  s.appendCustomEntry(OM_CHUNK, data);
}
function seed(s: SessionManager) {
  const old = append(s, user("old"));
  prepare(s, "old", [old], 5, 41000);
  s.appendCustomEntry(OM_ACTIVATION, {
    v: 1,
    chunkIds: ["old"],
    omitIds: [old],
    at: 1,
    trigger: "threshold",
    messageTokens: 5,
  });
  s.appendCustomEntry(OM_READY, {
    v: 1,
    chunkIds: ["old"],
    inputTokens: 41000,
    observations: "* 🔴 (10:00) durable reflection",
    observationTokens: 20,
    model: "fixture",
  });
}
function full(s: SessionManager) {
  return [...systemMessages(), ...contextMessages(s)];
}
function rehydrate(s: SessionManager, newId = false) {
  const header = newId ? newSession().getHeader() : s.getHeader();
  return SessionManager.inMemory(
    s.getCwd(),
    {},
    JSON.parse(JSON.stringify([header, ...s.getBranch()])),
  );
}
it("holds prepared observations past 100k and a reflection across retries and packets until one genuine wake", async () => {
  const h = extension();
  const s = h.session;
  await h.fire("session_start");
  await h.toggle();
  const initial = await h.send();
  expect(initial).toEqual(systemMessages());
  seed(s);
  const first = append(s, user("the assignment"));
  const big = append(s, assistantText(textOf(61000)));
  prepare(s, "a", [first, big], 61000);
  const before = await h.send();
  await h.fire("turn_end", h.boundary());
  expect(h.registry.calls).toHaveLength(0);
  expect(JSON.stringify(before[0])).toContain("Evidence old");
  const second = append(s, assistantText(textOf(41000)));
  prepare(s, "b", [second], 41000);
  s.appendCustomMessageEntry("minion-lifecycle", `in-run packet${textOf(2500)}`, true);
  await h.fire("agent_start");
  const retry = await h.send();
  expect(retry[0]).toEqual(before[0]);
  expect(replayState(s.getBranch()).activated).toEqual(["old"]);
  await h.fire("agent_settled");
  s.appendCustomMessageEntry("minion-lifecycle", "idle return", true);
  const wake = await h.send();
  expect(JSON.stringify(wake[0])).toContain("durable reflection");
  expect(JSON.stringify(wake)).toContain("the assignment");
  expect(JSON.stringify(wake)).toContain("idle return");
  expect(replayState(s.getBranch()).activated).toEqual(["old", "a", "b"]);
  expect(replayState(s.getBranch()).generation).toBe(1);
  expect((await h.send())[0]).toEqual(wake[0]);
  expect(
    s.getBranch().filter((e) => e.type === "custom" && e.customType === OM_ACTIVATION),
  ).toHaveLength(2);
});

it("counts effective tools once, remeasures same-request pressure, and retries relief after a smaller window switch", async () => {
  const s = newSession();
  const host = makeHost(s, fakeRegistry(), { model: fakeModel("anthropic", "claude-opus-5-5") });
  host.model!.contextWindow = 64000;
  const om = new SessionOM(s.getSessionId(), config());
  await om.onSystem(full(s), host);
  const id = append(s, assistantText(`SAFE HISTORY ${textOf(5000)}`));
  prepare(s, "safe", [id], 5000);
  const request = append(s, user("corrected target"));
  const call = append(s, assistantToolCall("now", "read", { path: "x" }));
  const result = append(s, toolResult("now", "read", "UNREAD"));
  const patch = (size: number) =>
    ({
      role: "system",
      sections: { extra: "earlier hook" },
      toolsAdded: [{ name: "heavy", description: textOf(size), parameters: {} }],
      content: "",
      timestamp: 2,
    }) as AgentMessage;
  const previous = patch(46000);
  const raw = [...full(s), previous, patch(1000)];
  expect(await om.onSystem(raw, host)).toBeUndefined();
  const pressured = [...full(s), previous];
  const out = await om.onSystem(pressured, host);
  expect(out).toContain(previous);
  expect(JSON.stringify(out)).not.toContain("SAFE HISTORY");
  expect(JSON.stringify(out)).toContain("corrected target");
  expect(JSON.stringify(out)).toContain("UNREAD");
  const cache = new MessageTokenCache();
  expect(cache.visible(pressured)).toBeGreaterThan(48000);
  expect(cache.visible(out!)).toBeLessThan(48000);
  expect(replayState(s.getBranch()).observedEntryIds).toEqual(new Set([id]));
  append(s, assistantText("Read it"));
  const again = await om.onSystem([...full(s), patch(49000)], host);
  expect(JSON.stringify(again)).not.toContain("UNREAD");
  expect(JSON.stringify(again)).toContain("corrected target");
  for (const entry of [request, call, result])
    expect(replayState(s.getBranch()).observedEntryIds.has(entry)).toBe(true);
  host.model!.contextWindow = 0;
  await om.onSystem([...full(s), patch(49000)], host);
  expect(om.events.at(-1)?.detail).toContain("limit=200000");
});

it("reconciles a published exchange at each partial write twice, including read-only recovery and later independent changes", async () => {
  const s = newSession();
  const host = makeHost(s, fakeRegistry());
  const om = new SessionOM(s.getSessionId(), config());
  const ask = append(s, user("latest correction"));
  const call = append(s, assistantToolCall("c", "read", { path: "one" }));
  const result = append(s, toolResult("c", "read", "paired output"));
  const answer = append(s, assistantText(textOf(8000), { provider: "anthropic" }));
  prepare(s, "original", [ask, call, result, answer], 8000);
  await om.onSystem(full(s), host);
  const drafts = om.onSettle({ contextEntries: host.projection() }, host);
  expect(drafts).toHaveLength(3);
  for (let cut = 0; cut <= drafts.length; cut++) {
    const interrupted = rehydrate(s);
    commit(interrupted, drafts.slice(0, cut));
    for (const mode of ["paused", "disabled", "unavailable", "on", "on"]) {
      const resumed = rehydrate(interrupted);
      const h = makeHost(resumed, fakeRegistry(mode === "unavailable" ? [] : undefined));
      h.selected = () => mode !== "paused";
      const restored = new SessionOM(
        resumed.getSessionId(),
        config({ disabled: mode === "disabled" }),
      );
      const shown = JSON.stringify(await restored.onSystem(full(resumed), h));
      expect(shown).toContain("Evidence original");
      expect(shown).toContain("latest correction");
      expect(shown).not.toMatch(/paired output|toolCall/);
      const edits = restored.onSettle({ contextEntries: h.projection() }, h);
      expect(edits).toHaveLength(
        mode === "on" ? replayState(interrupted.getBranch()).missingEdits.size : 0,
      );
      commit(interrupted, edits);
      expect(replayState(interrupted.getBranch()).activated).toEqual(["original"]);
    }
  }
  s.appendContextEdit(answer, { content: "independent replacement" });
  expect(JSON.stringify(await om.onSystem(full(s), host))).toContain("independent replacement");
  expect(
    om
      .onSettle({ contextEntries: host.projection() }, host)
      .some((e) => e.type === "context_edit" && e.targetId === answer),
  ).toBe(false);
});

it("preserves native-only evidence and loaded roles across cancellation, landing before notification, restart, fork and rewind", async () => {
  const s = newSession();
  const h = makeHost(s, fakeRegistry());
  h.skills = ["proof", "slash", "tail"].map((name) => ({
    name,
    filePath: `/skills/${name}/SKILL.md`,
  }));
  const om = new SessionOM(s.getSessionId(), config());
  const root = append(s, user("start"));
  const read = (id: string, name: string, body: string) => {
    const call = append(s, assistantToolCall(id, "read", { path: `/skills/${name}/SKILL.md` }));
    append(s, toolResult(id, "read", body));
    return call;
  };
  read("proof", "proof", "verbatim rules");
  const skill =
    '<skill name="slash" location="/skills/slash/SKILL.md">\nReferences are relative to /skills/slash.\n\nFull slash body\n</skill>';
  append(s, user(`${skill}\n\nold arguments`));
  append(s, user("new assignment"));
  const retained = append(s, assistantText(textOf(8000)));
  s.appendCompaction("Native correction: Alice owns a.ts only", retained, 9000);
  const tail = read("tail", "tail", `tail rules${textOf(2600)}`);
  append(s, assistantText("done"));
  const plan = await om.onCompact(h);
  expect(plan).toBeDefined();
  expect(replayState(s.getBranch()).activated).toHaveLength(0);
  expect(plan?.firstKeptEntryId).toBe(tail);
  s.appendCompaction(plan!.summary, plan!.firstKeptEntryId, 12000, plan!.details, true);
  for (const fork of [false, false, true]) {
    const restart = rehydrate(s, fork);
    const restored = new SessionOM(restart.getSessionId(), config());
    const again = makeHost(restart, fakeRegistry());
    again.skills = h.skills;
    again.selected = () => !fork;
    const messages = await restored.onSystem(full(restart), again);
    const text = JSON.stringify(messages);
    expect(text.match(/Alice owns a.ts only/g)).toHaveLength(1);
    expect(text.match(/verbatim rules/g)).toHaveLength(1);
    expect(text.match(/tail rules/g)).toHaveLength(1);
    expect(text).not.toContain("old arguments");
    expect(text).toContain("new assignment");
    expect(messages?.some((m) => m.role === "user" && m.content === skill)).toBe(true);
    const index = messages!.findIndex((m) => m.role === "toolResult" && m.toolCallId === "proof");
    expect(index).toBeGreaterThan(0);
    expect(messages![index - 1]).toMatchObject({
      role: "assistant",
      content: [{ type: "toolCall", id: "proof" }],
    });
    expect(JSON.stringify(messages![0])).not.toContain("verbatim rules");
    expect(replayState(restart.getBranch()).activated).toEqual(plan?.details.activation.chunkIds);
  }
  s.branch(root);
  om.onTreeChange(h);
  expect(await om.onSystem(full(s), h)).toBeUndefined();
});

it("charges visible skill loads first and refreshes changed text without reviving partial, failed or unrelated reads", async () => {
  const s = newSession();
  const h = makeHost(s, fakeRegistry());
  const om = new SessionOM(s.getSessionId(), config());
  h.skills = ["a", "b", "c"].map((name) => ({ name, filePath: `/${name}/SKILL.md` }));
  let seq = 0;
  function read(name: string, body: string, fields = {}, error = false) {
    const id = String(++seq);
    const call = append(s, assistantToolCall(id, "read", { path: `/${name}/SKILL.md`, ...fields }));
    append(s, { ...toolResult(id, "read", body), isError: error } as AgentMessage);
    return call;
  }
  read("a", `OLDEST ${textOf(8700)}`);
  read("b", `MIDDLE ${textOf(8700)}`);
  const kept = read("c", `VISIBLE ${textOf(8700)}`);
  s.appendCompaction("checkpoint", kept, 30000);
  const view = await om.onSystem(full(s), h);
  expect(JSON.stringify(view)).not.toContain("OLDEST");
  expect(JSON.stringify(view?.[0])).toContain("Reload missing skills before relying on them: a");
  expect(JSON.stringify(view).match(/VISIBLE/g)).toHaveLength(1);
  expect(JSON.stringify(view)).toContain("MIDDLE");
  read("a", "RELOADED");
  read("a", "wrong", { offset: 2 });
  read("a", "failed", {}, true);
  read("a", "partial\n\n[5 more lines in file. Use offset=2 to continue.]", { limit: 1 });
  read("other/a", "unrelated");
  const next = append(s, user("next assignment"));
  s.appendCompaction("later", next, 28000);
  const later = JSON.stringify(await om.onSystem(full(s), h));
  expect(later).toContain("RELOADED");
  expect(later).not.toMatch(/OLDEST|wrong|failed|partial|unrelated/);
});

it("protects published roles on a disabled clone and restores the selected parent's uncovered history", async () => {
  const h = extension();
  await h.fire("session_start");
  await h.toggle();
  const s = h.session;
  const root = append(s, user("private assignment"));
  const call = append(s, assistantToolCall("skill", "read", { path: "/skills/proof/SKILL.md" }));
  const result = append(s, toolResult("skill", "read", "VERBATIM BODY"));
  const answer = append(s, assistantText(textOf(7500), { provider: "anthropic" }));
  prepare(s, "role", [root, call, result, answer], 7500);
  const first = await h.send();
  expect(first.filter((m) => m.role === "toolResult")).toHaveLength(1);
  expect(first.filter((m) => m.role === "assistant")).toHaveLength(1);
  const edits = (await h.fire("agent_before_settle", h.boundary())) as {
    entries: Parameters<typeof commit>[1];
  };
  commit(s, edits.entries);
  await h.fire("session_shutdown");
  const clone = extension(rehydrate(s, true));
  await clone.fire("session_start");
  expect(clone.pi.getActiveTools()).toContain("om_recall");
  const raw = await clone.send();
  expect(JSON.stringify(raw)).toContain("VERBATIM BODY");
  expect(await clone.recall({ query: "VERBATIM BODY" })).toContain(result);
  expect(await clone.fire("turn_end", clone.boundary())).toBeUndefined();
  expect(clone.registry.calls).toHaveLength(0);
  const resumed = extension(rehydrate(s));
  await resumed.fire("session_start");
  await resumed.toggle();
  append(resumed.session, user("new instructions"));
  append(resumed.session, assistantText(textOf(7100)));
  await resumed.fire("turn_end", resumed.boundary());
  expect(resumed.registry.calls).toHaveLength(0);
  expect(JSON.stringify(await resumed.send())).toContain("VERBATIM BODY");
  await resumed.toggle();
  await resumed.fire("turn_end", resumed.boundary());
  expect(resumed.registry.calls[0]?.user).toContain("new instructions");
});

it("keeps the effective system and passthrough content in the pressure decision, including images and summaries", () => {
  const cache = new MessageTokenCache();
  const messages = [
    { role: "system", content: "base", sections: { ephemeral: textOf(4000) }, timestamp: 0 },
    { role: "system", content: "", sections: { ephemeral: null }, timestamp: 1 },
    { role: "compactionSummary", summary: textOf(5500), timestamp: 2 },
    {
      role: "user",
      content: [{ type: "image", mimeType: "image/png", data: "AA==" }],
      timestamp: 3,
    },
    { role: "custom", customType: "minion-lifecycle", content: textOf(2500), timestamp: 4 },
    { role: "bashExecution", command: "cmd", output: textOf(500), timestamp: 5 },
  ] as AgentMessage[];
  expect(cache.visible(messages)).toBe(
    countTokens("base") +
      countTokens(textOf(5500)) +
      IMAGE_TOKEN_ESTIMATE +
      countTokens(textOf(2500)) +
      countTokens(`cmd\n${textOf(500)}`),
  );
});

it("keeps a complete raw tail when all entries are prepared and honors a later independent edit", async () => {
  const s = newSession();
  const h = makeHost(s, fakeRegistry());
  const om = new SessionOM(s.getSessionId(), config());
  const root = append(s, user("current assignment"));
  const prior = append(s, assistantText(textOf(7500)));
  const call = append(s, assistantToolCall("tail", "read", { path: "x" }));
  const result = append(s, toolResult("tail", "read", `raw tail ${textOf(2500)}`));
  const last = append(s, assistantText("finished"));
  prepare(s, "all", [root, prior, call, result, last], 10000);
  const plan = await om.onCompact(h);
  expect(plan?.firstKeptEntryId).toBe(call);
  s.appendCompaction(plan!.summary, call, 12000, plan!.details, true);
  const messages = await om.onSystem(full(s), h);
  expect(messages?.filter((m) => m.role === "toolResult")).toHaveLength(1);
  expect(JSON.stringify(messages)).toContain("raw tail");
  expect(JSON.stringify(messages)).toContain("current assignment");
  s.appendContextEdit(result, { content: "replaced result" });
  append(s, user("next"));
  const next = append(s, assistantText(textOf(8000), { provider: "anthropic" }));
  prepare(s, "next", [next], 8000);
  om.onIdle();
  const updated = await om.onSystem(full(s), h);
  expect(JSON.stringify(updated)).toContain("replaced result");
  expect(
    updated?.some(
      (m) =>
        m.role === "assistant" && m.content.some((b) => b.type === "toolCall" && b.id === "tail"),
    ),
  ).toBe(true);
  expect(await om.onCompact(h)).toBeUndefined();
});

it("matches the remaining correction when an earlier hook filters another user message at the same timestamp", async () => {
  const s = newSession();
  const h = makeHost(s, fakeRegistry());
  const om = new SessionOM(s.getSessionId(), config());
  const old = append(s, user("outdated assignment", 12345));
  const latest = append(s, user("new ownership", 12345));
  const response = append(s, assistantText(textOf(8000), { provider: "anthropic" }));
  prepare(s, "same-time", [old, latest, response], 8000);
  const messages = full(s).filter((m) => m.role !== "user" || m.content !== "outdated assignment");
  const projected = await om.onSystem(structuredClone(messages), h);
  expect(projected?.filter((m) => m.role === "user")).toEqual([user("new ownership", 12345)]);
});

it("chains prior observations while catching up, without publishing them", async () => {
  const s = newSession();
  const registry = fakeRegistry();
  const h = makeHost(s, registry);
  const om = new SessionOM(s.getSessionId(), config());
  append(s, user("long assignment"));
  for (let i = 0; i < 6; i++) append(s, assistantText(textOf(10500)));
  await om.onTurnEnd({ contextEntries: h.projection() }, h);
  await om.settled();
  expect(registry.calls[1]?.user).toContain("User asked to fix auth bug");
  expect(replayState(s.getBranch()).activated).toEqual([]);
});
