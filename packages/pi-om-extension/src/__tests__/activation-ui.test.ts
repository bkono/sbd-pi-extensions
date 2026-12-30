import type { EntryRenderer, ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { type ActivationData, type ChunkData, OM_ACTIVATION, replayState } from "../state.js";
import { registerRenderers } from "../ui.js";
import { extension } from "./extension.js";
import {
  append,
  assistantText,
  assistantToolCall,
  deferred,
  fakeModel,
  newSession,
  systemMessages,
  textOf,
  toolResult,
  user,
} from "./helpers.js";

const theme = { fg: (_color: string, text: string) => text } as Theme;
const observations = "Date: Nov 11, 2026\n* A remembered fact";

function chunk(id: string, observationTokens: number): ChunkData {
  return {
    v: 1,
    id,
    observations: `${observations} ${id}`,
    observationTokens,
    messageTokens: 9_000,
    entryIds: [],
    range: "a:b",
    createdAt: 0,
    model: "test",
  };
}

function line(
  renderer: EntryRenderer<ActivationData>,
  data: ActivationData,
  expanded = false,
): string {
  const entry = { type: "custom", customType: OM_ACTIVATION, data } as Parameters<
    EntryRenderer<ActivationData>
  >[0];
  return (
    renderer(entry, { expanded }, theme)
      ?.render(120)
      .map((row) => row.trimEnd())
      .join("\n") ?? ""
  );
}

describe("activation transcript", () => {
  it("refreshes the idle footer immediately on model selection in both directions", async () => {
    const { fire, ctx, session, toggle } = extension();
    await toggle();
    await fire("session_start", {});
    await fire("agent_before_settle", {
      context: { contextEntries: session.buildSessionProjection().entries },
      entries: [],
    });
    expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("om", expect.stringContaining("/100.0k"));
    for (const [provider, id, threshold] of [
      ["anthropic", "claude-opus-5-5", "/100.0k"],
      ["anthropic", "claude-opus-4-6", "/100.0k"],
      ["anthropic", "claude-opus-5-5", "/100.0k"],
      ["openai-codex", "gpt-6.1-sol", "/100.0k"],
    ] as const) {
      const previousModel = ctx.model;
      ctx.model = fakeModel(provider, id);
      await fire("model_select", {
        type: "model_select",
        model: ctx.model,
        previousModel,
        source: "set",
      });
      expect(ctx.ui.setStatus).toHaveBeenLastCalledWith("om", expect.stringContaining(threshold));
    }
    await fire("session_shutdown", {});
  });

  it("renders MastraCode activation copy and keeps expanded observation text", () => {
    const chunks = new Map([
      ["a", chunk("a", 700)],
      ["b", chunk("b", 500)],
      ["c", chunk("c", 200)],
    ]);
    let renderer: EntryRenderer<ActivationData> | undefined;
    registerRenderers(
      {
        registerEntryRenderer: (type: string, callback: EntryRenderer<ActivationData>) => {
          if (type === OM_ACTIVATION) renderer = callback;
        },
      } as unknown as ExtensionAPI,
      (id) => chunks.get(id),
    );
    expect(renderer).toBeDefined();
    const data: ActivationData = {
      v: 1,
      chunkIds: ["a", "b", "c"],
      trigger: "threshold",
      at: 0,
      messageTokens: 26_900,
    };
    expect(line(renderer!, data)).toBe(
      "✓ Activated 3 observations: -26.9k msg tokens, +1.4k obs tokens",
    );
    expect(line(renderer!, data, true)).toBe(
      `✓ Activated 3 observations: -26.9k msg tokens, +1.4k obs tokens\n${[...chunks.values()].map((value) => value.observations).join("\n\n")}`,
    );
    expect(line(renderer!, { ...data, chunkIds: ["a"], messageTokens: 1_000 })).toBe(
      "✓ Activated observations: -1k msg tokens, +0.7k obs tokens",
    );
    expect(line(renderer!, { ...data, chunkIds: ["b"], messageTokens: 0 })).toBe(
      "✓ Activated observations: -0 msg tokens, +0.5k obs tokens",
    );
  });

  it("indexes catch-up chunks before a wake publishes and projects their memory", async () => {
    const h = extension();
    await h.fire("session_start");
    await h.toggle();
    await h.send();
    append(h.session, user("fix auth"));
    append(h.session, assistantToolCall("job", "read", { path: "big.log" }));
    append(h.session, toolResult("job", "read", textOf(61000)));
    append(h.session, assistantText("done"));
    await h.fire("turn_end", {
      ...h.boundary(),
      message: { role: "assistant", usage: { input: 991, cacheRead: 80, cacheWrite: 7 } },
    });
    await vi.waitFor(() =>
      expect(replayState(h.session.getBranch()).buffered.length).toBeGreaterThan(0),
    );
    expect(replayState(h.session.getBranch()).activated).toHaveLength(0);
    await h.fire("agent_settled");
    h.ctx.model = fakeModel("anthropic", "claude-opus-5-5");
    const sent = await h.send();
    expect(JSON.stringify(sent[0])).toContain("fix auth bug");
    const entry = h.session
      .getBranch()
      .find((e) => e.type === "custom" && e.customType === OM_ACTIVATION);
    if (entry?.type !== "custom") throw Error("no activation");
    expect(
      line(
        h.renderers.get(OM_ACTIVATION) as EntryRenderer<ActivationData>,
        entry.data as ActivationData,
        true,
      ),
    ).toContain("fix auth bug");
    await h.commands.get("om")!("", h.ctx);
    expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('"cacheRead":80'),
      "info",
    );
  });

  it("keeps the latest explicit selection by parent ID across branch changes, reload and late commands", async () => {
    const h = extension();
    await h.fire("session_start");
    const a = h.session;
    const root = append(a, user("a"));
    const original = await h.send();
    expect(h.pi.getActiveTools()).toEqual(["read"]);
    await expect(h.recall({ query: "a" })).rejects.toThrow(/off/);
    await h.commands.get("om")!("toggle", h.ctx);
    expect(await h.send()).toEqual(original);
    expect(a.getEntries()).toHaveLength(1);
    await h.toggle();
    expect(h.pi.getActiveTools()).toContain("om_recall");
    a.branch(root);
    await h.fire("session_tree");
    expect(await h.recall({ query: "a" })).toContain(root);
    const reloaded = extension(a);
    await reloaded.fire("session_start");
    expect(reloaded.pi.getActiveTools()).toContain("om_recall");
    const b = newSession();
    const late = h.toggle();
    await h.switchTo(b);
    await late;
    expect(h.pi.getActiveTools()).toEqual(["read"]);
    expect(b.getEntries()).toHaveLength(0);
    await h.switchTo(a);
    expect(h.pi.getActiveTools()).toContain("om_recall");
    await h.toggle();
    expect(h.pi.getActiveTools()).toEqual(["read"]);
    expect(h.registry.calls).toHaveLength(0);
    h.registry.auth.clear();
    await h.toggle();
    expect(h.ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("No observer"),
      "warning",
    );
  });

  it("drops late work on pause, keeps off requests and blocks direct tool calls", async () => {
    const h = extension();
    const held = deferred<string>();
    h.registry.respond = () => held.promise;
    await h.fire("session_start");
    await h.toggle();
    append(h.session, user("start"));
    append(h.session, assistantText(textOf(7000)));
    await h.fire("turn_end", h.boundary());
    expect(h.registry.calls).toHaveLength(1);
    await h.toggle();
    held.resolve("<observations>* old</observations><thread-title>Late title</thread-title>");
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.pi.setSessionName).not.toHaveBeenCalled();
    expect(replayState(h.session.getBranch()).chunks.size).toBe(0);
    await expect(h.recall({ query: "start" })).rejects.toThrow(/off/);
    expect(await h.fire("session_before_compact", { preparation: {} })).toBeUndefined();
    expect(await h.fire("context_with_system", { messages: systemMessages() })).toBeUndefined();
  });
});
