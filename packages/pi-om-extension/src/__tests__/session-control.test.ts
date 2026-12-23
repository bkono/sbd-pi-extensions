import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  RegisteredCommand,
  SessionBoundaryDraft,
  ToolDefinition,
  TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";
import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OM_SECTION } from "../context.js";
import piObservationalMemory from "../index.js";
import {
  connectMinions,
  MINIONS_CONTRIBUTE_EVENT,
  MINIONS_HELLO_EVENT,
  MINIONS_READY_EVENT,
  OM_INVALIDATE_EVENT,
  type OMInvalidation,
} from "../minions.js";
import { OM_RECALL_TOOL } from "../recall-tool.js";
import { hasPublishedMemory, OM_CONTROL, readExplicitChoice } from "../session-control.js";
import { type ChunkData, OM_ACTIVATION, OM_CHUNK, OM_REFLECTION, replayState } from "../state.js";
import {
  append,
  assistantText,
  assistantToolCall,
  commit,
  contextMessages,
  deferred,
  enableOM,
  type FakeRegistry,
  fakeModel,
  fakeRegistry,
  newSession,
  OBSERVATION_RESPONSE,
  systemMessages,
  textOf,
  toolResult,
  user,
} from "./helpers.js";

const roots: string[] = [];
const TMP_BASE = "/tmp/opencode";

function tempRoot(): { root: string; cwd: string; sessionDir: string; home: string } {
  mkdirSync(TMP_BASE, { recursive: true });
  const root = mkdtempSync(join(TMP_BASE, "pi-om-session-control-"));
  roots.push(root);
  const cwd = join(root, "project");
  const sessionDir = join(root, "sessions");
  const home = join(root, "home");
  for (const dir of [cwd, sessionDir, home]) mkdirSync(dir, { recursive: true });
  return { root, cwd, sessionDir, home };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Harness {
  session: SessionManager;
  registry: FakeRegistry;
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  commands: Map<string, RegisteredCommand>;
  tools: Map<string, ToolDefinition>;
  activeTools(): string[];
  notices: { message: string; type?: string }[];
  statuses: (string | undefined)[];
  events: ReturnType<typeof createEventBus>;
  idle: boolean;
  fire(name: string, event: unknown, ctx?: ExtensionContext): Promise<any>;
  command(name: string, args?: string, ctx?: ExtensionContext): Promise<void>;
  providerInput(ctx?: ExtensionContext): Promise<unknown[]>;
  recall(params: Record<string, unknown>, ctx?: ExtensionContext): Promise<any>;
  entries(customType?: string): number;
  dispose(): Promise<void>;
}

function createHarness(
  options: {
    session?: SessionManager;
    cwd?: string;
    registry?: FakeRegistry;
    events?: ReturnType<typeof createEventBus>;
    idle?: boolean;
    model?: ReturnType<typeof fakeModel>;
  } = {},
): Harness {
  const session = options.session ?? newSession();
  const registry = options.registry ?? fakeRegistry();
  const events = options.events ?? createEventBus();
  const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
  const commands = new Map<string, RegisteredCommand>();
  const tools = new Map<string, ToolDefinition>();
  const notices: { message: string; type?: string }[] = [];
  const statuses: (string | undefined)[] = [];
  let activeTools = ["read", "bash", "edit", "write"];
  const pi = {
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
      return () => {
        const current = handlers.get(name);
        if (!current) return;
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    registerEntryRenderer: () => {},
    registerCommand(name: string, options_: Omit<RegisteredCommand, "name" | "sourceInfo">) {
      commands.set(name, { name, sourceInfo: {} as never, ...options_ });
    },
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool);
      return tool;
    },
    getActiveTools: () => [...activeTools],
    setActiveTools(names: string[]) {
      activeTools = [...new Set(names)].filter((name) =>
        name === OM_RECALL_TOOL ? tools.has(name) : name !== OM_RECALL_TOOL || tools.has(name),
      );
    },
    getAllTools: () => [...tools.keys()].map((name) => ({ name })),
    events,
    appendEntry(customType: string, data: unknown) {
      return session.appendCustomEntry(customType, data);
    },
    getSessionName: () => session.getSessionName(),
    setSessionName: (name: string) => session.appendSessionInfo(name),
  } as unknown as ExtensionAPI;

  const baseModel = options.model ?? fakeModel("openai-codex", "gpt-6.1-sol");
  const ctx = {
    sessionManager: session,
    modelRegistry: registry,
    model: baseModel,
    isIdle: () => harness.idle,
    ui: {
      setStatus: (_key: string, text: string | undefined) => statuses.push(text),
      notify: (message: string, type?: string) => notices.push({ message, type }),
    },
    cwd: options.cwd ?? "/tmp/pi-om-session-control",
    mode: "tui",
    hasUI: true,
  } as unknown as ExtensionContext;

  const harness: Harness = {
    session,
    registry,
    pi,
    ctx,
    commands,
    tools,
    notices,
    statuses,
    events,
    idle: options.idle ?? true,
    activeTools: () => [...activeTools],
    async fire(name: string, event: unknown, context: ExtensionContext = harness.ctx) {
      let result: unknown;
      for (const handler of [...(handlers.get(name) ?? [])]) {
        const out = await handler(event, context);
        if (out !== undefined) result = out;
      }
      return result;
    },
    async command(name: string, args = "", context: ExtensionContext = harness.ctx) {
      const command = commands.get(name);
      if (!command) throw new Error(`missing command ${name}`);
      await command.handler(args, context as never);
    },
    async providerInput(context: ExtensionContext = harness.ctx) {
      const full = [...systemMessages(), ...contextMessages(session)];
      const result = (await harness.fire(
        "context_with_system",
        { type: "context_with_system", messages: full },
        context,
      )) as { messages?: unknown[] } | undefined;
      return result?.messages ?? full;
    },
    async recall(params: Record<string, unknown>, context: ExtensionContext = harness.ctx) {
      const tool = tools.get(OM_RECALL_TOOL);
      if (!tool) throw new Error("om_recall was not registered");
      return await tool.execute(
        "call-recall",
        params as never,
        undefined,
        undefined,
        context as never,
      );
    },
    entries(customType?: string) {
      return session
        .getEntries()
        .filter(
          (entry) =>
            (customType === undefined && entry.type === "custom") ||
            (entry.type === "custom" && entry.customType === customType),
        ).length;
    },
    async dispose() {
      await harness.fire("session_shutdown", { type: "session_shutdown", reason: "quit" });
    },
  };
  piObservationalMemory(pi);
  return harness;
}

async function start(
  options: Parameters<typeof createHarness>[0] = {},
  reason: "startup" | "resume" | "reload" | "new" | "fork" = "startup",
): Promise<Harness> {
  const harness = createHarness(options);
  await harness.fire("session_start", { type: "session_start", reason });
  return harness;
}

function sectionOf(input: unknown[]): string | undefined {
  return (input[0] as { sections?: Record<string, string> } | undefined)?.sections?.[OM_SECTION];
}

function seedPublishedMemory(
  session: SessionManager,
  marker = "owner decision: keep the recall boundary explicit",
): { targetId: string } {
  const targetId = append(session, assistantText(`Remembered fact: ${marker}`));
  const chunk: ChunkData = {
    v: 1,
    id: "seed-chunk",
    observations: `Date: Nov 11, 2026\n* 🔴 (10:00) ${marker}`,
    observationTokens: 24,
    messageTokens: 40,
    entryIds: [targetId],
    range: `${targetId}:${targetId}`,
    createdAt: Date.now(),
    model: "openai-codex/gpt-6-luna",
  };
  session.appendCustomEntry(OM_CHUNK, chunk);
  session.appendCustomEntry(OM_ACTIVATION, {
    v: 1,
    chunkIds: [chunk.id],
    trigger: "threshold",
    at: Date.now(),
    messageTokens: 40,
  });
  session.appendContextEdit(targetId, null);
  return { targetId };
}

function boundaryEvent(session: SessionManager, entries: SessionBoundaryDraft[] = []) {
  return {
    type: "agent_before_settle",
    entries,
    continue: false,
    context: {
      contextEntries: session.buildSessionProjection().entries,
      contextMessages: session.buildSessionProjection().messages,
      llmMessages: [],
      pendingMessages: [],
      canContinue: false,
    },
    outcome: "completed",
  };
}

async function requestTurn(h: Harness): Promise<unknown[]> {
  await h.fire("agent_start", { type: "agent_start" });
  await h.fire("context", { type: "context", messages: [] });
  return await h.providerInput();
}

async function settleTurn(h: Harness): Promise<void> {
  const result = (await h.fire("agent_before_settle", boundaryEvent(h.session))) as
    | TurnEndEventResult
    | undefined;
  if (result?.entries?.length) commit(h.session, result.entries);
}

function connectFakeMinions(events: ReturnType<typeof createEventBus>) {
  const contributions: Array<{ source: string; parentOnlyTools?: string[] }> = [];
  const ready = { liveOrchestrated: () => 0 };
  events.on(MINIONS_CONTRIBUTE_EVENT, (data) => {
    contributions.push(data as { source: string; parentOnlyTools?: string[] });
  });
  events.on(MINIONS_HELLO_EVENT, () => events.emit(MINIONS_READY_EVENT, ready));
  events.emit(MINIONS_READY_EVENT, ready);
  return contributions;
}

describe("session control", () => {
  it("starts fresh off, preserves input, and toggles only the named session", async () => {
    const env = tempRoot();
    const sessionA = SessionManager.create(env.cwd, env.sessionDir);
    const sessionB = SessionManager.create(env.cwd, env.sessionDir);
    const a = await start({ session: sessionA, cwd: env.cwd });
    const b = await start({ session: sessionB, cwd: env.cwd });

    append(sessionA, user("fix auth"));
    append(sessionB, user("other work"));
    const beforeA = await a.providerInput();
    const beforeB = await b.providerInput();
    expect(sectionOf(beforeA)).toBeUndefined();
    expect(sectionOf(beforeB)).toBeUndefined();
    expect(a.activeTools()).not.toContain(OM_RECALL_TOOL);
    expect(b.activeTools()).not.toContain(OM_RECALL_TOOL);
    expect(a.entries()).toBe(0);
    expect(b.entries()).toBe(0);

    const refused = await a.recall({ query: "fix" });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).not.toContain("fix auth");

    // Invalid arguments change nothing.
    await a.command("om:toggle", "on");
    expect(a.notices.at(-1)?.message).toContain("takes no arguments");
    expect(a.notices.at(-1)?.message).toContain(sessionA.getSessionId());
    expect(readExplicitChoice(sessionA.getEntries(), sessionA.getSessionId()).enabled).toBe(false);
    expect(a.entries()).toBe(0);

    // /om is read-only and reports the effective mode.
    await a.command("om");
    expect(a.entries()).toBe(0);
    expect(a.notices.at(-1)?.message).toContain("mode: off · fresh");

    await a.command("om:toggle");
    expect(a.notices.at(-1)?.message).toContain(sessionA.getSessionId());
    expect(a.notices.at(-1)?.message).toContain("enabled");
    expect(readExplicitChoice(sessionA.getEntries(), sessionA.getSessionId()).enabled).toBe(true);
    expect(a.entries(OM_CONTROL)).toBe(1);
    expect(a.activeTools()).toContain(OM_RECALL_TOOL);
    expect(b.activeTools()).not.toContain(OM_RECALL_TOOL);
    expect(readExplicitChoice(sessionB.getEntries(), sessionB.getSessionId()).enabled).toBe(false);
    expect(await b.providerInput()).toEqual(beforeB);

    // Toggle once changes only A's persisted choice.
    await a.command("om:toggle");
    expect(readExplicitChoice(sessionA.getEntries(), sessionA.getSessionId()).enabled).toBe(false);
    expect(readExplicitChoice(sessionB.getEntries(), sessionB.getSessionId()).enabled).toBe(false);
    expect(a.notices.at(-1)?.message).toContain("off");
    expect(a.activeTools()).not.toContain(OM_RECALL_TOOL);
    await a.dispose();
    await b.dispose();
  });

  it("activates, reads memory, pauses read-only, and gates recall in both directions", async () => {
    const env = tempRoot();
    const session = SessionManager.create(env.cwd, env.sessionDir);
    const h = await start({ session, cwd: env.cwd });
    append(session, user("fix the auth bug with a careful review"));

    // Before the first response: off leaves input unchanged and writes nothing.
    const before = await h.providerInput();
    expect(sectionOf(before)).toBeUndefined();
    expect(session.getEntries().filter((entry) => entry.type === "custom")).toHaveLength(0);

    await h.command("om:toggle");
    expect(h.activeTools()).toContain(OM_RECALL_TOOL);

    // Drive one deterministic blocking observation through the installed hooks so memory activates.
    await requestTurn(h);
    append(session, assistantToolCall("call-big", "read", { path: "src/call-1.ts" }));
    append(session, toolResult("call-big", "read", textOf(62_000)));
    append(session, assistantToolCall("call-after", "grep", { q: "x" }));
    append(session, toolResult("call-after", "grep", "no matches"));
    const activatedTurn = (await h.fire("turn_end", {
      ...boundaryEvent(session),
      type: "turn_end",
      turnIndex: 0,
      message: assistantText("working"),
      toolResults: [],
      messageEntryId: "",
      toolResultEntryIds: [],
    })) as TurnEndEventResult | undefined;
    if (activatedTurn?.entries?.length) commit(session, activatedTurn.entries);
    expect(replayState(session.getBranch()).activated.length).toBeGreaterThan(0);
    await settleTurn(h);
    const remembered = replayState(session.getBranch());
    expect(remembered.observedEntryIds.size).toBeGreaterThan(0);
    const afterActivation = await h.providerInput();
    expect(sectionOf(afterActivation)).toContain("<observations>");
    expect(session.getEntries().some((e) => e.type === "custom" && e.customType === OM_CHUNK)).toBe(
      true,
    );
    expect(session.getEntries().some((e) => e.type === "context_edit")).toBe(true);

    const rawEntry = session
      .getBranch()
      .find((e) => e.type === "message" && (e.message as { role?: string }).role === "toolResult");
    expect(rawEntry).toBeDefined();
    const recalled = await h.recall({ query: "src/call-1.ts" });
    expect(recalled.isError).not.toBe(true);
    expect(JSON.stringify(recalled.content)).toContain("src/call-1.ts");

    // Pause: durable memory and recall stay readable; nothing new is written or compacted.
    const callsBeforePause = h.registry.calls.length;
    const entriesBeforePause = session.getEntries().map((entry) => entry.id);
    await h.command("om:toggle");
    expect(h.notices.at(-1)?.message).toContain("paused");
    expect(h.notices.at(-1)?.message).toContain(session.getSessionId());
    expect(h.activeTools()).toContain(OM_RECALL_TOOL);
    const pausedInput = await h.providerInput();
    expect(sectionOf(pausedInput)).toContain("<observations>");
    const pausedRecall = await h.recall({ query: "src/call-1.ts" });
    expect(pausedRecall.isError).not.toBe(true);
    expect(JSON.stringify(pausedRecall.content)).toContain("src/call-1.ts");

    append(session, assistantToolCall("paused-1", "read", { path: "src/paused.ts" }));
    append(session, toolResult("paused-1", "read", textOf(8_000)));
    const pausedTurn = (await h.fire("turn_end", {
      ...boundaryEvent(session),
      type: "turn_end",
      turnIndex: 1,
      message: assistantText("paused"),
      toolResults: [],
      messageEntryId: "",
      toolResultEntryIds: [],
    })) as TurnEndEventResult | undefined;
    expect(pausedTurn?.entries ?? []).toEqual([]);
    expect((await h.fire("agent_before_settle", boundaryEvent(session))) ?? {}).toBeDefined();
    const compaction = await h.fire(
      "session_before_compact",
      {
        type: "session_before_compact",
        preparation: { tokensBefore: 100 },
        branchEntries: session.getBranch(),
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      },
      h.ctx,
    );
    expect(compaction).toBeUndefined();
    expect(h.registry.calls.length).toBe(callsBeforePause);
    expect(
      session
        .getEntries()
        .map((entry) => entry.id)
        .slice(0, entriesBeforePause.length),
    ).toEqual(entriesBeforePause);

    await h.command("om");
    expect(h.notices.at(-1)?.message).toContain("mode: paused · read-only");
    expect(h.notices.at(-1)?.message).toContain(session.getSessionId());
    await h.dispose();
  });

  it("invalidates held work on pause, branch, shutdown and disable and never publishes it", async () => {
    const env = tempRoot();
    const previousDisable = process.env.PI_OM_DISABLE;
    try {
      for (const reason of ["pause", "branch", "shutdown", "disable"] as const) {
        delete process.env.PI_OM_DISABLE;
        const session = SessionManager.create(env.cwd, env.sessionDir);
        const h = await start({ session, cwd: env.cwd });
        append(session, user("long task"));
        await h.command("om:toggle");
        await requestTurn(h);
        const held = deferred<string>();
        h.registry.respond = () => held.promise;
        const assistantEntryId = append(
          session,
          assistantToolCall("held", "read", { path: "big.log" }),
        );
        append(session, toolResult("held", "read", textOf(7_000)));
        const turnEnd = {
          ...boundaryEvent(session),
          type: "turn_end",
          turnIndex: 0,
          message: assistantText("held"),
          toolResults: [],
          messageEntryId: "",
          toolResultEntryIds: [],
        };
        await h.fire("turn_end", turnEnd);
        await vi.waitFor(() => expect(h.registry.calls).toHaveLength(1));
        if (reason === "pause") {
          await h.command("om:toggle");
        } else if (reason === "branch") {
          session.branch(assistantEntryId);
          await h.fire("session_tree", {
            type: "session_tree",
            newLeafId: assistantEntryId,
            oldLeafId: session.getLeafId(),
          });
        } else if (reason === "shutdown") {
          await h.dispose();
        } else {
          process.env.PI_OM_DISABLE = "1";
        }
        const countBefore = h.session.getEntries().length;
        held.resolve(OBSERVATION_RESPONSE);
        await new Promise((resolve) => setImmediate(resolve));
        if (reason !== "shutdown") await settleTurn(h);
        expect(h.session.getEntries().length).toBe(countBefore);
        expect(replayState(session.getBranch()).chunks.size).toBe(0);
        expect(sectionOf(await h.providerInput())).toBeUndefined();
        if (reason !== "shutdown") await h.dispose();
      }
    } finally {
      if (previousDisable === undefined) delete process.env.PI_OM_DISABLE;
      else process.env.PI_OM_DISABLE = previousDisable;
    }
  });

  it("resumes, reloads, and survives model changes with the latest explicit choice", async () => {
    const env = tempRoot();
    const session = SessionManager.create(env.cwd, env.sessionDir);
    append(session, user("persistent work"));
    const first = await start({ session, cwd: env.cwd });
    await first.command("om:toggle");
    const file = session.getSessionFile();
    expect(file).toBeDefined();
    await first.dispose();

    // Resume from disk.
    const reopened = SessionManager.open(file!, env.sessionDir, env.cwd);
    const resumed = await start({ session: reopened, cwd: env.cwd }, "resume");
    expect(readExplicitChoice(reopened.getEntries(), reopened.getSessionId()).enabled).toBe(true);
    expect(resumed.activeTools()).toContain(OM_RECALL_TOOL);
    await resumed.command("om");
    expect(resumed.notices.at(-1)?.message).toContain("mode: active");
    const entriesBeforeReload = reopened.getEntries().length;

    // Reload preserves the choice without writing new entries.
    await resumed.dispose();
    const reloaded = await start({ session: reopened, cwd: env.cwd }, "reload");
    expect(reopened.getEntries().length).toBe(entriesBeforeReload);
    expect(reloaded.activeTools()).toContain(OM_RECALL_TOOL);
    await reloaded.command("om");
    expect(reloaded.notices.at(-1)?.message).toContain("mode: active");

    // Model change preserves the choice and does not append control state.
    reloaded.ctx.model = fakeModel("anthropic", "claude-opus-5-5");
    await reloaded.fire("model_select", {
      type: "model_select",
      model: reloaded.ctx.model,
      previousModel: fakeModel("openai-codex", "gpt-6.1-sol"),
      source: "set",
    });
    expect(readExplicitChoice(reopened.getEntries(), reopened.getSessionId()).enabled).toBe(true);
    expect(reopened.getEntries().length).toBe(entriesBeforeReload);
    expect(reloaded.activeTools()).toContain(OM_RECALL_TOOL);
    await reloaded.dispose();
  });

  it("keeps a session-wide choice across /tree and reads memory only from the active branch", async () => {
    const env = tempRoot();
    const session = SessionManager.create(env.cwd, env.sessionDir);
    append(session, user("branch start"));
    const beforeMemoryId = session.getLeafId()!;
    const h = await start({ session, cwd: env.cwd });
    await h.command("om:toggle");
    const { targetId } = seedPublishedMemory(session, "branch memory marker");
    const afterMemoryId = session.getLeafId()!;
    await h.command("om:toggle"); // latest explicit choice is off, placed after the memory
    expect(readExplicitChoice(session.getEntries(), session.getSessionId()).enabled).toBe(false);

    // Navigate to a leaf before the control entries: the latest session-wide off choice still applies.
    session.branch(beforeMemoryId);
    await h.fire("session_tree", {
      type: "session_tree",
      newLeafId: beforeMemoryId,
      oldLeafId: afterMemoryId,
    });
    expect(readExplicitChoice(session.getEntries(), session.getSessionId()).enabled).toBe(false);
    expect(h.activeTools()).not.toContain(OM_RECALL_TOOL);
    expect(sectionOf(await h.providerInput())).toBeUndefined();
    expect((await h.recall({ query: "marker" })).isError).toBe(true);

    // Navigate back to the branch with durable memory: paused read-only, memory and recall readable.
    session.branch(afterMemoryId);
    await h.fire("session_tree", {
      type: "session_tree",
      newLeafId: afterMemoryId,
      oldLeafId: beforeMemoryId,
    });
    expect(h.activeTools()).toContain(OM_RECALL_TOOL);
    const readOnlyInput = await h.providerInput();
    expect(sectionOf(readOnlyInput)).toContain("branch memory marker");
    const recalled = await h.recall({ range: `${targetId}:${targetId}` });
    expect(recalled.isError).not.toBe(true);
    expect(JSON.stringify(recalled.content)).toContain("branch memory marker");
    await h.dispose();
  });

  it("starts /new, fork, clone, and ephemeral sessions off while inherited omissions stay readable", async () => {
    const env = tempRoot();
    const source = SessionManager.create(env.cwd, env.sessionDir);
    append(source, user("source work"));
    const h = await start({ session: source, cwd: env.cwd });
    await h.command("om:toggle");
    const { targetId } = seedPublishedMemory(source, "fork inherited marker");
    const sourceLeaf = source.getLeafId()!;
    const sourceEntriesBefore = source.getEntries().length;

    // Fork at the leaf (and clone, which uses the same branched-session path).
    const sourceCopy = SessionManager.open(source.getSessionFile()!, env.sessionDir, env.cwd);
    const forkedFile = sourceCopy.createBranchedSession(sourceLeaf);
    expect(forkedFile).toBeDefined();
    const forked = SessionManager.open(forkedFile!, env.sessionDir, env.cwd);
    expect(forked.getSessionId()).not.toBe(source.getSessionId());
    const forkHarness = await start({ session: forked, cwd: env.cwd }, "fork");
    expect(readExplicitChoice(forked.getEntries(), forked.getSessionId()).enabled).toBe(false);
    expect(forkHarness.activeTools()).toContain(OM_RECALL_TOOL);
    const forkInput = await forkHarness.providerInput();
    expect(sectionOf(forkInput)).toContain("fork inherited marker");
    const forkRecall = await forkHarness.recall({ range: `${targetId}:${targetId}` });
    expect(forkRecall.isError).not.toBe(true);
    expect(JSON.stringify(forkRecall.content)).toContain("fork inherited marker");
    expect(forkHarness.registry.calls).toHaveLength(0);
    expect(
      await forkHarness.fire("session_before_compact", {
        type: "session_before_compact",
        preparation: { tokensBefore: 10 },
        branchEntries: forked.getBranch(),
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      }),
    ).toBeUndefined();

    // Toggling the fork changes only the fork.
    await forkHarness.command("om:toggle");
    expect(readExplicitChoice(forked.getEntries(), forked.getSessionId()).enabled).toBe(true);
    expect(readExplicitChoice(source.getEntries(), source.getSessionId()).enabled).toBe(true);
    expect(source.getEntries().length).toBe(sourceEntriesBefore);
    expect(
      forked
        .getEntries()
        .filter((entry) => entry.type === "custom" && (entry as any).customType === OM_CONTROL)
        .length,
    ).toBe(2);

    // A new session in the same directory starts off.
    {
      const fresh = SessionManager.create(env.cwd, env.sessionDir);
      expect(fresh.getSessionId()).not.toBe(source.getSessionId());
      const freshHarness = await start({ session: fresh, cwd: env.cwd }, "new");
      expect(freshHarness.activeTools()).not.toContain(OM_RECALL_TOOL);
      expect(sectionOf(await freshHarness.providerInput())).toBeUndefined();
      await freshHarness.dispose();
    }

    // Ephemeral sessions keep their choice in memory, without creating a file.
    const ephemeral = SessionManager.inMemory(env.cwd);
    const ephemeralHarness = await start({ session: ephemeral, cwd: env.cwd });
    append(ephemeral, user("ephemeral work"));
    await ephemeralHarness.command("om:toggle");
    expect(ephemeral.getSessionFile()).toBeUndefined();
    expect(readExplicitChoice(ephemeral.getEntries(), ephemeral.getSessionId()).enabled).toBe(true);
    expect(ephemeralHarness.activeTools()).toContain(OM_RECALL_TOOL);
    await ephemeralHarness.dispose();
    const ephemeralAgain = await start({ session: ephemeral, cwd: env.cwd });
    expect(readExplicitChoice(ephemeral.getEntries(), ephemeral.getSessionId()).enabled).toBe(true);
    expect(ephemeral.getSessionFile()).toBeUndefined();
    await ephemeralAgain.dispose();

    await forkHarness.dispose();
    await h.dispose();
  });

  it("keeps published memory readable with no observer and blocks fresh recall", async () => {
    const env = tempRoot();
    const registry = fakeRegistry([]);
    const fresh = SessionManager.create(env.cwd, env.sessionDir);
    const freshHarness = await start({ session: fresh, registry, cwd: env.cwd });
    append(fresh, user("no observer yet"));
    await freshHarness.command("om:toggle");
    expect(freshHarness.notices.at(-1)?.message).toContain("no observer model");
    expect(freshHarness.activeTools()).not.toContain(OM_RECALL_TOOL);
    expect(registry.calls).toHaveLength(0);
    expect((await freshHarness.recall({ query: "observer" })).isError).toBe(true);

    const published = SessionManager.create(env.cwd, env.sessionDir);
    seedPublishedMemory(published, "remembered without observer");
    const publishedHarness = await start({ session: published, registry, cwd: env.cwd });
    await publishedHarness.command("om:toggle");
    expect(readExplicitChoice(published.getEntries(), published.getSessionId()).enabled).toBe(true);
    expect(publishedHarness.activeTools()).toContain(OM_RECALL_TOOL);
    expect(sectionOf(await publishedHarness.providerInput())).toContain(
      "remembered without observer",
    );
    const recalled = await publishedHarness.recall({ query: "remembered without observer" });
    expect(recalled.isError).not.toBe(true);
    expect(JSON.stringify(recalled.content)).toContain("remembered without observer");
    await publishedHarness.command("om");
    expect(publishedHarness.notices.at(-1)?.message).toContain("paused · no observer model");
    expect(registry.calls).toHaveLength(0);
    await publishedHarness.dispose();
    await freshHarness.dispose();
  });

  it("PI_OM_DISABLE=1 wins even with selected state and ready work, leaving memory readable", async () => {
    const env = tempRoot();
    const previous = process.env.PI_OM_DISABLE;
    process.env.PI_OM_DISABLE = "1";
    try {
      const session = SessionManager.create(env.cwd, env.sessionDir);
      enableOM(session);
      append(session, user("emergency disable"));
      seedPublishedMemory(session, "survives emergency disable");
      const readyEntry = append(session, assistantText(textOf(40_000)));
      const readyChunk: ChunkData = {
        v: 1,
        id: "ready-chunk",
        observations: "* 🔴 (10:01) Ready chunk that must not publish",
        observationTokens: 20,
        messageTokens: 40_000,
        entryIds: [readyEntry],
        range: `${readyEntry}:${readyEntry}`,
        createdAt: Date.now(),
        model: "openai-codex/gpt-6-luna",
      };
      session.appendCustomEntry(OM_CHUNK, readyChunk);
      const h = await start({ session, cwd: env.cwd });
      const entriesBefore = session.getEntries().map((entry) => entry.id);
      await h.fire("agent_start", { type: "agent_start" });
      await h.fire("context", { type: "context", messages: [] });
      const input = await h.providerInput();
      expect(sectionOf(input)).toContain("survives emergency disable");
      expect(h.activeTools()).toContain(OM_RECALL_TOOL);
      const recalled = await h.recall({ query: "survives emergency disable" });
      expect(recalled.isError).not.toBe(true);
      const compaction = await h.fire("session_before_compact", {
        type: "session_before_compact",
        preparation: { tokensBefore: 100 },
        branchEntries: session.getBranch(),
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      });
      expect(compaction).toBeUndefined();
      expect(session.getEntries().map((entry) => entry.id)).toEqual(entriesBefore);
      expect(h.registry.calls).toHaveLength(0);
      await h.command("om");
      expect(h.notices.at(-1)?.message).toContain("disabled by PI_OM_DISABLE");
      await h.command("om:toggle");
      expect(h.notices.at(-1)?.message).toContain("PI_OM_DISABLE");
      await h.dispose();
    } finally {
      if (previous === undefined) delete process.env.PI_OM_DISABLE;
      else process.env.PI_OM_DISABLE = previous;
    }
  });

  it("binds om_recall as parent-only in either load order and isolates parent instances", async () => {
    // OM loads before minions.
    const eventsA = createEventBus();
    const minionsAfter = createHarness({ events: eventsA });
    expect(minionsAfter).toBeDefined();
    const contributionsAfter = connectFakeMinions(eventsA);
    expect(contributionsAfter.at(-1)?.source).toBe("@solvedbydev/pi-om-extension");
    expect(contributionsAfter.at(-1)?.parentOnlyTools).toContain(OM_RECALL_TOOL);

    // Minions loads before OM.
    const eventsB = createEventBus();
    const contributionsBefore = connectFakeMinions(eventsB);
    const minionsBefore = createHarness({ events: eventsB });
    expect(minionsBefore).toBeDefined();
    expect(contributionsBefore.at(-1)?.parentOnlyTools).toContain(OM_RECALL_TOOL);

    // Two extension instances keep independent current parents and branch access.
    const bus1 = createEventBus();
    const bus2 = createEventBus();
    const binding1 = connectMinions({ events: bus1 } as Pick<ExtensionAPI, "events">);
    const binding2 = connectMinions({ events: bus2 } as Pick<ExtensionAPI, "events">);
    const access1 = {
      sessionId: "s1",
      branch: () => [],
      entries: () => [],
    };
    binding1.setParent(access1);
    expect(binding1.currentParent()).toBe(access1);
    expect(binding2.currentParent()).toBeUndefined();

    const invalidations: OMInvalidation[] = [];
    bus1.on(OM_INVALIDATE_EVENT, (event) => invalidations.push(event as OMInvalidation));
    binding1.invalidate("switch");
    expect(binding1.currentParent()).toBeUndefined();
    expect(invalidations.at(-1)).toMatchObject({ reason: "switch", sessionId: "s1" });

    // Recall reads the calling session's own branch, never another session's history.
    const session1 = newSession();
    append(session1, user("alpha session fact"));
    seedPublishedMemory(session1, "alpha memory");
    const session2 = newSession();
    append(session2, user("beta session fact"));
    seedPublishedMemory(session2, "beta memory");
    enableOM(session1);
    enableOM(session2);
    const h1 = await start({ session: session1 });
    const h2 = await start({ session: session2 });
    const r1 = await h1.recall({ query: "session fact" });
    const r2 = await h2.recall({ query: "session fact" });
    expect(JSON.stringify(r1.content)).toContain("alpha session fact");
    expect(JSON.stringify(r1.content)).not.toContain("beta session fact");
    expect(JSON.stringify(r2.content)).toContain("beta session fact");
    expect(JSON.stringify(r2.content)).not.toContain("alpha session fact");
    await h1.dispose();
    await h2.dispose();
  });

  it("requires genuine branch-local OM provenance for published omissions", async () => {
    const session = newSession();
    append(session, user("generic edits"));
    const removed = append(session, assistantText("generic removal target"));
    const replaced = append(session, assistantText("generic replacement target"));
    session.appendContextEdit(removed, null);
    session.appendContextEdit(replaced, { content: [{ type: "text", text: "replaced" }] });
    expect(hasPublishedMemory(session.getBranch())).toBe(false);

    // A buffered OM chunk without activation plus a generic edit is not publication either.
    const buffered = newSession();
    append(buffered, user("buffered only"));
    const bufferedTarget = append(buffered, assistantText("buffered target"));
    buffered.appendCustomEntry(OM_CHUNK, {
      v: 1,
      id: "buffered-only",
      observations: "* 🔴 (10:00) buffered",
      observationTokens: 5,
      messageTokens: 10,
      entryIds: [bufferedTarget],
      range: `${bufferedTarget}:${bufferedTarget}`,
      createdAt: Date.now(),
      model: "openai-codex/gpt-6-luna",
    });
    buffered.appendContextEdit(bufferedTarget, null);
    expect(hasPublishedMemory(buffered.getBranch())).toBe(false);

    const genuine = newSession();
    append(genuine, user("genuine"));
    seedPublishedMemory(genuine, "genuine inherited omission");
    expect(hasPublishedMemory(genuine.getBranch())).toBe(true);

    // Genuine OM omission provenance alone survives a folded empty reflection.
    const omissionOnly = newSession();
    append(omissionOnly, user("omission only"));
    const omittedTarget = append(omissionOnly, assistantText("omitted by OM"));
    omissionOnly.appendCustomEntry(OM_CHUNK, {
      v: 1,
      id: "omission-chunk",
      observations: "",
      observationTokens: 0,
      messageTokens: 10,
      entryIds: [omittedTarget],
      range: `${omittedTarget}:${omittedTarget}`,
      createdAt: Date.now(),
      model: "openai-codex/gpt-6-luna",
    });
    omissionOnly.appendCustomEntry(OM_ACTIVATION, {
      v: 1,
      chunkIds: ["omission-chunk"],
      trigger: "threshold",
      at: Date.now(),
      messageTokens: 10,
    });
    omissionOnly.appendCustomEntry(OM_REFLECTION, {
      v: 1,
      id: "empty-reflection",
      generation: 1,
      observations: "",
      observationTokens: 0,
      foldedChunkIds: ["omission-chunk"],
      at: Date.now(),
      model: "openai-codex/gpt-6-luna",
    });
    omissionOnly.appendContextEdit(omittedTarget, null);
    expect(hasPublishedMemory(omissionOnly.getBranch())).toBe(true);

    const h = await start({ session });
    expect(h.activeTools()).not.toContain(OM_RECALL_TOOL);
    expect(sectionOf(await h.providerInput())).toBeUndefined();
    expect((await h.recall({ query: "generic" })).isError).toBe(true);
    await h.command("om");
    expect(h.notices.at(-1)?.message).toContain("mode: off · fresh");
    await h.dispose();
  });

  it("does not start more blocking calls after pause and retains the operation signal", async () => {
    const env = tempRoot();
    const session = SessionManager.create(env.cwd, env.sessionDir);
    const h = await start({ session, cwd: env.cwd });
    append(session, user("many batches"));
    await h.command("om:toggle");
    for (let index = 0; index < 9; index += 1) {
      append(session, assistantText(textOf(13_000)));
    }
    const held = deferred<string>();
    h.registry.respond = () => held.promise;
    const compaction = h.fire("session_before_compact", {
      type: "session_before_compact",
      preparation: { tokensBefore: 120_000 },
      branchEntries: session.getBranch(),
      reason: "manual",
      willRetry: false,
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(h.registry.calls).toHaveLength(4));
    await h.command("om:toggle");
    const entriesAfterPause = session.getEntries().map((entry) => entry.id);
    held.resolve(OBSERVATION_RESPONSE);
    await compaction;
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.registry.calls).toHaveLength(4);
    expect(session.getEntries().map((entry) => entry.id)).toEqual(entriesAfterPause);
    expect(replayState(session.getBranch()).chunks.size).toBe(0);
    expect(replayState(session.getBranch()).activated).toHaveLength(0);
    await h.dispose();
  });

  it("emits one disable revocation on a hook transition and cancels held blocking calls", async () => {
    const env = tempRoot();
    const previous = process.env.PI_OM_DISABLE;
    try {
      const session = SessionManager.create(env.cwd, env.sessionDir);
      const events = createEventBus();
      const seen: OMInvalidation[] = [];
      events.on(OM_INVALIDATE_EVENT, (event) => seen.push(event as OMInvalidation));
      const h = await start({ session, events, cwd: env.cwd });
      append(session, user("disable held calls"));
      await h.command("om:toggle");
      for (let index = 0; index < 9; index += 1) {
        append(session, assistantText(textOf(13_000)));
      }
      const held = deferred<string>();
      h.registry.respond = () => held.promise;
      const compaction = h.fire("session_before_compact", {
        type: "session_before_compact",
        preparation: { tokensBefore: 120_000 },
        branchEntries: session.getBranch(),
        reason: "manual",
        willRetry: false,
        signal: new AbortController().signal,
      });
      await vi.waitFor(() => expect(h.registry.calls).toHaveLength(4));
      process.env.PI_OM_DISABLE = "1";
      await h.fire("context", { type: "context", messages: [] });
      await h.fire("model_select", {
        type: "model_select",
        model: h.ctx.model,
        previousModel: h.ctx.model,
        source: "set",
      });
      expect(seen.filter((event) => event.reason === "disable")).toHaveLength(1);
      expect(h.activeTools()).not.toContain(OM_RECALL_TOOL);
      const entriesAfterDisable = session.getEntries().map((entry) => entry.id);
      held.resolve(OBSERVATION_RESPONSE);
      await compaction;
      await new Promise((resolve) => setImmediate(resolve));
      expect(h.registry.calls).toHaveLength(4);
      expect(session.getEntries().map((entry) => entry.id)).toEqual(entriesAfterDisable);
      expect(replayState(session.getBranch()).chunks.size).toBe(0);
      await h.dispose();
    } finally {
      if (previous === undefined) delete process.env.PI_OM_DISABLE;
      else process.env.PI_OM_DISABLE = previous;
    }
  });

  it("emits lifecycle invalidations for pause, disable, branch and shutdown", async () => {
    const env = tempRoot();
    const session = SessionManager.create(env.cwd, env.sessionDir);
    const events = createEventBus();
    const seen: OMInvalidation[] = [];
    events.on(OM_INVALIDATE_EVENT, (event) => seen.push(event as OMInvalidation));
    const h = await start({ session, events, cwd: env.cwd });
    append(session, user("lifecycle"));
    await h.command("om:toggle");
    await h.command("om:toggle");
    expect(seen.filter((event) => event.reason === "pause")).toHaveLength(1);
    await h.fire("context", { type: "context", messages: [] });
    expect(seen.filter((event) => event.reason === "pause")).toHaveLength(1);
    await h.command("om:toggle");
    await h.fire("session_tree", {
      type: "session_tree",
      newLeafId: session.getLeafId(),
      oldLeafId: null,
    });
    expect(seen.filter((event) => event.reason === "branch")).toHaveLength(1);
    await h.dispose();
    expect(seen.filter((event) => event.reason === "shutdown")).toHaveLength(1);

    // Session switch through a new session context also revokes once.
    const switchSession = SessionManager.create(env.cwd, env.sessionDir);
    const switchEvents = createEventBus();
    const switchSeen: OMInvalidation[] = [];
    switchEvents.on(OM_INVALIDATE_EVENT, (event) => switchSeen.push(event as OMInvalidation));
    const sh = await start({ session: switchSession, events: switchEvents, cwd: env.cwd });
    await sh.command("om:toggle");
    const nextSession = SessionManager.create(env.cwd, env.sessionDir);
    const nextCtx = { ...sh.ctx, sessionManager: nextSession } as ExtensionContext;
    await sh.fire("session_start", { type: "session_start", reason: "resume" }, nextCtx);
    expect(switchSeen.filter((event) => event.reason === "switch")).toHaveLength(1);
    await sh.dispose();
  });
});
