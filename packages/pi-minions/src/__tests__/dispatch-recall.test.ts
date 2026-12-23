import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearContributions,
  connectContributions,
  MINIONS_CONTRIBUTE_EVENT,
  type MinionsContributions,
  type ParentRecallDispatch,
  type ParentRecallGrant,
} from "../contributions.js";
import registerMinions from "../index.js";
import { OrchestrationGroupState } from "../orchestration/index.js";
import { SubsessionManager } from "../subsessions/manager.js";
import type {
  ChildSession,
  ChildSessionEvent,
  ChildTerminalEvent,
  CreateChildRuntimeInput,
  CreateMinionSessionOptions,
  MinionSessionHandle,
} from "../subsessions/types.js";
import { runHalt } from "../tools/halt.js";
import { orchestrate } from "../tools/orchestrate.js";
import { SpawnToolParams, spawn } from "../tools/spawn.js";
import { AgentTree } from "../tree.js";
import { OrchestratedTaskDescriptorSchema, type OrchestrateResult } from "../types.js";

const dirs: string[] = [];

afterEach(() => {
  clearContributions();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempCwd(prefix = "pi-minions-recall-"): string {
  const cwd = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(cwd);
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(
    join(cwd, ".pi", "settings.json"),
    JSON.stringify({ "pi-minions": { allowEphemeral: true, toolSync: { enabled: false } } }),
    "utf-8",
  );
  return cwd;
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

class FakeChildSession implements ChildSession {
  tools = new Map<string, { name: string }>();
  active = new Set<string>();
  listeners = new Set<(event: ChildSessionEvent) => void>();
  disposed = false;
  aborted = false;
  isStreaming = false;
  disposeCount = 0;
  promptDeferred = createDeferred<void>();
  idleDeferred = createDeferred<void>();
  state = { messages: [] as unknown[] };

  constructor(toolNames: string[]) {
    for (const name of toolNames) this.tools.set(name, { name });
    this.active = new Set(toolNames);
  }

  async bindExtensions(): Promise<void> {}
  setThinkingLevel(): void {}
  setActiveToolsByName(names: string[]): void {
    this.active = new Set(names.filter((name) => this.tools.has(name)));
  }
  getAllTools(): Array<{ name: string }> {
    return [...this.tools.values()];
  }
  getActiveToolNames(): string[] {
    return [...this.active];
  }
  subscribe(listener: (event: ChildSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  registerTool(name: string): void {
    this.tools.set(name, { name });
  }
  prompt(): Promise<void> {
    this.isStreaming = true;
    return this.promptDeferred.promise.finally(() => {
      this.isStreaming = false;
    });
  }
  resolvePrompt(): void {
    this.idleDeferred.resolve();
    this.promptDeferred.resolve();
  }
  abort(): void {
    this.aborted = true;
    this.idleDeferred.resolve();
    this.promptDeferred.resolve();
  }
  abortBash(): void {}
  async steer(): Promise<void> {}
  async followUp(): Promise<void> {}
  waitForIdle(): Promise<void> {
    return this.idleDeferred.promise;
  }
  dispose(): void {
    this.disposeCount++;
    this.disposed = true;
    this.idleDeferred.resolve();
    this.promptDeferred.resolve();
  }
  getSessionStats() {
    return { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 };
  }
}

interface DispatchRecord {
  token: string;
  parent: ExtensionContext;
  parentSessionId: string;
  child: ParentRecallDispatch["child"];
  observationGroups: string[];
  revoked: boolean;
  disposeCount: number;
  calls: number;
  tool: ToolDefinition;
}

interface SyntheticContributorOptions {
  source?: string;
  parentOnlyTools?: string[];
  agentTools?: Record<string, ToolDefinition[]>;
  omitFactory?: boolean;
  returnUndefined?: boolean;
  grantOverride?: (dispatch: ParentRecallDispatch) => ParentRecallGrant;
  holdExecute?: () => Promise<void>;
}

function makeContributor(token: string, options: SyntheticContributorOptions = {}) {
  const records: DispatchRecord[] = [];
  const factory = vi.fn((dispatch: ParentRecallDispatch) => {
    if (options.returnUndefined) return undefined;
    if (options.grantOverride) return options.grantOverride(dispatch);
    const parentSessionId = dispatch.parent.sessionManager.getSessionId();
    const record: DispatchRecord = {
      token,
      parent: dispatch.parent,
      parentSessionId,
      child: dispatch.child,
      observationGroups: [...dispatch.observationGroups],
      revoked: false,
      disposeCount: 0,
      calls: 0,
      tool: undefined as unknown as ToolDefinition,
    };
    const tool = {
      name: "parent_recall",
      label: "Parent recall",
      description: "Synthetic task-bound parent recall.",
      parameters: Type.Object({
        query: Type.Optional(Type.String()),
        range: Type.Optional(Type.String()),
      }),
      execute: async (_toolCallId: string, params: unknown) => {
        await options.holdExecute?.();
        if (record.revoked) {
          return {
            content: [{ type: "text" as const, text: `${token}:revoked` }],
            details: undefined,
            isError: true,
          };
        }
        record.calls++;
        return {
          content: [
            {
              type: "text" as const,
              text: `${token}|${record.parentSessionId}|${record.child.id}|${record.observationGroups.join(",")}|${JSON.stringify(params ?? {})}`,
            },
          ],
          details: undefined,
        };
      },
    } as unknown as ToolDefinition;
    record.tool = tool;
    records.push(record);
    return {
      tool,
      dispose: () => {
        record.disposeCount++;
        record.revoked = true;
      },
    };
  });
  const emit = (events: ReturnType<typeof createEventBus>) => {
    const contribution: Record<string, unknown> = {
      source: options.source ?? "pi-om-extension",
      parentOnlyTools: options.parentOnlyTools ?? ["om_recall"],
    };
    if (options.agentTools) contribution.agentTools = options.agentTools;
    if (!options.omitFactory) contribution.parentRecall = factory;
    events.emit(MINIONS_CONTRIBUTE_EVENT, contribution);
  };
  return { token, records, factory, emit };
}

function connectBus(api = { liveOrchestrated: () => 0 }) {
  const events = createEventBus();
  const contributions = connectContributions({ events } as Pick<ExtensionAPI, "events">, api);
  return { events, contributions };
}

function parentCtx(cwd: string, sessionId: string): ExtensionContext {
  return {
    cwd,
    mode: "rpc",
    model: undefined,
    modelRegistry: { getAll: () => [], find: () => undefined },
    sessionManager: {
      getSessionFile: () => join(cwd, `${sessionId}.jsonl`),
      getSessionId: () => sessionId,
      getBranch: () => [],
      getEntries: () => [],
    },
    getSystemPrompt: () => "",
    ui: { setStatus: () => {}, setFooter: () => {} },
  } as unknown as ExtensionContext;
}

function piStub(parentTools = ["read", "bash", "om_recall"]): Pick<ExtensionAPI, "getAllTools"> {
  return { getAllTools: () => parentTools.map((name) => ({ name })) };
}

async function invokeTool(tool: ToolDefinition, params: Record<string, unknown> = {}) {
  const execute = (
    tool as unknown as {
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal: unknown,
        onUpdate: unknown,
        ctx: ExtensionContext,
      ) => Promise<{ content: Array<{ text?: string }>; isError?: boolean }>;
    }
  ).execute;
  return execute("call", params, undefined, undefined, {} as ExtensionContext);
}

function makeRealHarness(
  contributions: MinionsContributions,
  failIds?: Set<string>,
  failAll = false,
) {
  const cwd = tempCwd();
  const sessions = new Map<string, FakeChildSession>();
  const customToolsByChild = new Map<string, ToolDefinition[]>();
  const runtimeInputs = new Map<string, CreateChildRuntimeInput>();
  const manager = new SubsessionManager(cwd, join(cwd, "parent.jsonl"), undefined, {
    contributions,
    createChildRuntime: async (input) => {
      runtimeInputs.set(input.id, input);
      if (failAll || failIds?.has(input.id)) throw new Error(`launch failed for ${input.id}`);
      const names = ["read", "bash", ...(input.customTools ?? []).map((tool) => tool.name)];
      const session = new FakeChildSession(names);
      sessions.set(input.id, session);
      customToolsByChild.set(input.id, input.customTools ?? []);
      return {
        sessionPath: join(cwd, `${input.id}.jsonl`),
        runtime: {
          session,
          dispose: () => {
            session.dispose();
          },
        },
      };
    },
  });
  return { cwd, manager, sessions, customToolsByChild, runtimeInputs };
}

function customNamesFor(h: ReturnType<typeof makeRealHarness>, id: string): string[] {
  return (h.customToolsByChild.get(id) ?? []).map((tool) => tool.name);
}

describe("dispatch observationGroups schema", () => {
  it("accepts explicit group references on spawn single/batch and orchestrate descriptors", () => {
    expect(Check(SpawnToolParams, { task: "t", observationGroups: ["group-1", "10:12"] })).toBe(
      true,
    );
    expect(
      Check(SpawnToolParams, {
        tasks: [{ task: "a", agent: "worker", observationGroups: ["group-1"] }],
      }),
    ).toBe(true);
    expect(
      Check(OrchestratedTaskDescriptorSchema, {
        task: "t",
        description: "d",
        observationGroups: ["group-1"],
      }),
    ).toBe(true);
    expect(Check(SpawnToolParams, { task: "t", observationGroups: [""] })).toBe(false);
    expect(Check(SpawnToolParams, { task: "t", observationGroups: ["  "] })).toBe(false);
    expect(Check(SpawnToolParams, { task: "t", observationGroups: "group-1" })).toBe(false);
  });
});

describe("spawn dispatch parent recall", () => {
  it("binds a single ephemeral grant to its parent, child and lifetime", async () => {
    const contributor = makeContributor("P1");
    const { events, contributions } = connectBus();
    contributor.emit(events);
    const h = makeRealHarness(contributions);
    const tree = new AgentTree();
    const ctx = parentCtx(h.cwd, "parent-single");
    const params = { task: "single work", observationGroups: ["g-single"] };

    const pending = spawn(tree, piStub(), h.manager, contributions)(
      "call-single",
      params,
      undefined,
      undefined,
      ctx,
    );
    params.observationGroups.push("mutated-after-dispatch");
    expect(contributor.records).toHaveLength(1);
    const record = contributor.records[0]!;
    expect(record.parent).toBe(ctx);
    expect(record.parentSessionId).toBe("parent-single");
    expect(record.child.agent).toBeUndefined();
    expect(record.child.kind).toBe("spawn");
    expect(record.observationGroups).toEqual(["g-single"]);

    const root = tree.getRoots()[0]!;
    expect(record.child.id).toBe(root.id);
    await vi.waitFor(() => expect(h.sessions.has(root.id)).toBe(true));
    const session = h.sessions.get(root.id)!;
    expect(customNamesFor(h, root.id)).toEqual(["parent_recall"]);
    expect(session.getActiveToolNames()).toContain("parent_recall");
    expect(session.getActiveToolNames()).not.toContain("om_recall");

    const before = await invokeTool(record.tool, { query: "decision" });
    expect(before.content[0]?.text).toBe(
      `P1|parent-single|${root.id}|g-single|{"query":"decision"}`,
    );
    expect(record.calls).toBe(1);

    session.resolvePrompt();
    await pending;
    await vi.waitFor(() => expect(record.disposeCount).toBe(1));
    const after = await invokeTool(record.tool, { query: "decision" });
    expect(after.isError).toBe(true);
    expect(after.content[0]?.text).toBe("P1:revoked");
    expect(record.disposeCount).toBe(1);
  });

  it("keeps same-agent batch siblings isolated and never reuses a finished grant", async () => {
    const contributor = makeContributor("P2");
    const { events, contributions } = connectBus();
    contributor.emit(events);
    const h = makeRealHarness(contributions);
    const tree = new AgentTree();
    const ctx = parentCtx(h.cwd, "parent-batch");
    const pending = spawn(tree, piStub(), h.manager, contributions)(
      "call-batch",
      {
        tasks: [
          { task: "work-a", agent: "worker", observationGroups: ["g-a"] },
          { task: "work-b", agent: "worker", observationGroups: ["g-b"] },
          { task: "work-c", agent: "worker" },
        ],
      },
      undefined,
      undefined,
      ctx,
    );

    await vi.waitFor(() => expect(h.sessions.size).toBe(3));
    expect(contributor.records).toHaveLength(2);
    const byTask = new Map(contributor.records.map((rec) => [rec.child.task, rec]));
    const recA = byTask.get("work-a")!;
    const recB = byTask.get("work-b")!;
    expect(recA.child.agent).toBe("worker");
    expect(recB.child.agent).toBe("worker");
    expect(recA.child.id).not.toBe(recB.child.id);
    expect(recA.observationGroups).toEqual(["g-a"]);
    expect(recB.observationGroups).toEqual(["g-b"]);
    expect(recA.tool).not.toBe(recB.tool);

    const ids = new Map(tree.getRoots().map((root) => [root.task, root.id]));
    const idA = ids.get("work-a")!;
    const idB = ids.get("work-b")!;
    const idC = ids.get("work-c")!;
    expect(customNamesFor(h, idA)).toEqual(["parent_recall"]);
    expect(customNamesFor(h, idB)).toEqual(["parent_recall"]);
    expect(customNamesFor(h, idC)).toEqual([]);
    expect(h.sessions.get(idA)!.getActiveToolNames()).toContain("parent_recall");
    expect(h.sessions.get(idB)!.getActiveToolNames()).toContain("parent_recall");
    expect(h.sessions.get(idC)!.getActiveToolNames()).not.toContain("parent_recall");
    for (const id of [idA, idB, idC]) {
      expect(h.sessions.get(id)!.getActiveToolNames()).not.toContain("om_recall");
    }

    const outA = await invokeTool(recA.tool, { range: "1:2" });
    const outB = await invokeTool(recB.tool, { range: "1:2" });
    expect(outA.content[0]?.text).toBe(`P2|parent-batch|${idA}|g-a|{"range":"1:2"}`);
    expect(outB.content[0]?.text).toBe(`P2|parent-batch|${idB}|g-b|{"range":"1:2"}`);

    for (const id of [idA, idB, idC]) h.sessions.get(id)!.resolvePrompt();
    await pending;
    await vi.waitFor(() => {
      expect(recA.disposeCount).toBe(1);
      expect(recB.disposeCount).toBe(1);
    });

    const later = spawn(tree, piStub(), h.manager, contributions)(
      "call-later",
      { task: "later-ungranted", agent: "worker" },
      undefined,
      undefined,
      ctx,
    );
    await vi.waitFor(() => expect(h.sessions.size).toBe(4));
    const laterUngranted = tree.getRoots().find((root) => root.task === "later-ungranted")!;
    expect(customNamesFor(h, laterUngranted.id)).toEqual([]);
    expect(contributor.records).toHaveLength(2);
    h.sessions.get(laterUngranted.id)!.resolvePrompt();
    await later;

    const laterGranted = spawn(tree, piStub(), h.manager, contributions)(
      "call-later-granted",
      { task: "later-granted", agent: "worker", observationGroups: ["g-later"] },
      undefined,
      undefined,
      ctx,
    );
    await vi.waitFor(() => expect(h.sessions.size).toBe(5));
    expect(contributor.records).toHaveLength(3);
    const laterRec = contributor.records[2]!;
    expect(laterRec.tool).not.toBe(recA.tool);
    expect(laterRec.observationGroups).toEqual(["g-later"]);
    expect((await invokeTool(recA.tool)).isError).toBe(true);
    const laterOut = await invokeTool(laterRec.tool);
    expect(laterOut.content[0]?.text).toContain(`|${laterRec.child.id}|g-later|`);
    h.sessions.get(laterRec.child.id)!.resolvePrompt();
    await laterGranted;
    await vi.waitFor(() => expect(laterRec.disposeCount).toBe(1));
  });

  it("disposes a failed spawn launch grant once and rejects bad spawn input before dispatch", async () => {
    const contributor = makeContributor("FAIL");
    const { events, contributions } = connectBus();
    contributor.emit(events);
    const h = makeRealHarness(contributions, undefined, true);
    const tree = new AgentTree();
    const ctx = parentCtx(h.cwd, "parent-fail");
    await expect(
      spawn(tree, piStub(), h.manager, contributions)(
        "call-fail",
        { task: "failed spawn", observationGroups: ["g-fail"] },
        undefined,
        undefined,
        ctx,
      ),
    ).rejects.toThrow(/failed/);
    expect(contributor.records).toHaveLength(1);
    expect(contributor.records[0]!.disposeCount).toBe(1);
    expect((await invokeTool(contributor.records[0]!.tool)).isError).toBe(true);

    const badTree = new AgentTree();
    await expect(
      spawn(badTree, piStub(), h.manager, contributions)(
        "call-bad-input",
        { tasks: [{ task: "x" }], observationGroups: ["g1"] },
        undefined,
        undefined,
        ctx,
      ),
    ).rejects.toThrow(/observationGroups/);
    await expect(
      spawn(badTree, piStub(), h.manager, contributions)(
        "call-bad-input-2",
        { task: "x", observationGroups: [""] },
        undefined,
        undefined,
        ctx,
      ),
    ).rejects.toThrow(/observationGroups/);
    expect(contributor.records).toHaveLength(1);
  });

  it("fails closed for absent contributors, bad grants, selectors and global agent grants", async () => {
    const cwd = tempCwd();

    const none = connectBus();
    const hNone = makeRealHarness(none.contributions);
    const treeNone = new AgentTree();
    const pendingNone = spawn(
      treeNone,
      piStub(["read", "bash"]),
      hNone.manager,
      none.contributions,
    )(
      "call-none",
      { task: "no contributor", observationGroups: ["g1"] },
      undefined,
      undefined,
      parentCtx(cwd, "parent-none"),
    );
    await vi.waitFor(() => expect(hNone.sessions.size).toBe(1));
    const noneId = treeNone.getRoots()[0]!.id;
    expect(customNamesFor(hNone, noneId)).toEqual([]);
    expect(hNone.sessions.get(noneId)!.getActiveToolNames()).not.toContain("parent_recall");
    hNone.sessions.get(noneId)!.resolvePrompt();
    await pendingNone;

    const parentOnly = makeContributor("NOFACTORY", { omitFactory: true });
    const only = connectBus();
    parentOnly.emit(only.events);
    const hOnly = makeRealHarness(only.contributions);
    const treeOnly = new AgentTree();
    const pendingOnly = spawn(treeOnly, piStub(), hOnly.manager, only.contributions)(
      "call-only",
      { task: "no factory", observationGroups: ["g1"] },
      undefined,
      undefined,
      parentCtx(cwd, "parent-only"),
    );
    await vi.waitFor(() => expect(hOnly.sessions.size).toBe(1));
    const onlyId = treeOnly.getRoots()[0]!.id;
    expect(customNamesFor(hOnly, onlyId)).toEqual([]);
    const onlyActive = hOnly.sessions.get(onlyId)!.getActiveToolNames();
    expect(onlyActive).not.toContain("parent_recall");
    expect(onlyActive).not.toContain("om_recall");
    hOnly.sessions.get(onlyId)!.resolvePrompt();
    await pendingOnly;

    const undefinedContrib = makeContributor("UNDEF", { returnUndefined: true });
    const undef = connectBus();
    undefinedContrib.emit(undef.events);
    const hUndef = makeRealHarness(undef.contributions);
    const treeUndef = new AgentTree();
    const pendingUndef = spawn(treeUndef, piStub(), hUndef.manager, undef.contributions)(
      "call-undef",
      { task: "undefined grant", observationGroups: ["g1"] },
      undefined,
      undefined,
      parentCtx(cwd, "parent-undef"),
    );
    await vi.waitFor(() => expect(hUndef.sessions.size).toBe(1));
    const undefId = treeUndef.getRoots()[0]!.id;
    expect(customNamesFor(hUndef, undefId)).toEqual([]);
    expect(hUndef.sessions.get(undefId)!.getActiveToolNames()).not.toContain("om_recall");
    hUndef.sessions.get(undefId)!.resolvePrompt();
    await pendingUndef;

    const badDispose = vi.fn();
    const badContrib = makeContributor("BAD", {
      grantOverride: () =>
        ({
          tool: { name: "om_recall", parameters: Type.Object({}) } as unknown as ToolDefinition,
          dispose: badDispose,
        }) as ParentRecallGrant,
    });
    const bad = connectBus();
    badContrib.emit(bad.events);
    const hBad = makeRealHarness(bad.contributions);
    const treeBad = new AgentTree();
    const pendingBad = spawn(treeBad, piStub(), hBad.manager, bad.contributions)(
      "call-bad",
      { task: "bad grant", observationGroups: ["g1"] },
      undefined,
      undefined,
      parentCtx(cwd, "parent-bad"),
    );
    await vi.waitFor(() => expect(hBad.sessions.size).toBe(1));
    const badId = treeBad.getRoots()[0]!.id;
    expect(customNamesFor(hBad, badId)).toEqual([]);
    expect(hBad.sessions.get(badId)!.getActiveToolNames()).not.toContain("parent_recall");
    expect(badDispose).toHaveBeenCalledTimes(1);
    hBad.sessions.get(badId)!.resolvePrompt();
    await pendingBad;

    const selectorDispose = vi.fn();
    const selectorContrib = makeContributor("SELECTOR", {
      grantOverride: () =>
        ({
          tool: {
            name: "parent_recall",
            parameters: Type.Object({ sessionPath: Type.Optional(Type.String()) }),
          } as unknown as ToolDefinition,
          dispose: selectorDispose,
        }) as ParentRecallGrant,
    });
    const selector = connectBus();
    selectorContrib.emit(selector.events);
    const hSelector = makeRealHarness(selector.contributions);
    const treeSelector = new AgentTree();
    const pendingSelector = spawn(
      treeSelector,
      piStub(),
      hSelector.manager,
      selector.contributions,
    )(
      "call-selector",
      { task: "selector grant", observationGroups: ["g1"] },
      undefined,
      undefined,
      parentCtx(cwd, "parent-selector"),
    );
    await vi.waitFor(() => expect(hSelector.sessions.size).toBe(1));
    const selectorId = treeSelector.getRoots()[0]!.id;
    expect(customNamesFor(hSelector, selectorId)).toEqual([]);
    expect(selectorDispose).toHaveBeenCalledTimes(1);
    hSelector.sessions.get(selectorId)!.resolvePrompt();
    await pendingSelector;

    const globalTool = { name: "parent_recall", parameters: Type.Object({}) } as ToolDefinition;
    const globalContrib = makeContributor("GLOBAL", {
      omitFactory: true,
      agentTools: { worker: [globalTool] },
    });
    const globalBus = connectBus();
    globalContrib.emit(globalBus.events);
    const hGlobal = makeRealHarness(globalBus.contributions);
    const treeGlobal = new AgentTree();
    const pendingGlobal = spawn(treeGlobal, piStub(), hGlobal.manager, globalBus.contributions)(
      "call-global",
      { task: "global agent grant", agent: "worker", observationGroups: ["g1"] },
      undefined,
      undefined,
      parentCtx(cwd, "parent-global"),
    );
    await vi.waitFor(() => expect(hGlobal.sessions.size).toBe(1));
    const globalId = treeGlobal.getRoots()[0]!.id;
    expect(customNamesFor(hGlobal, globalId)).toEqual([]);
    expect(hGlobal.sessions.get(globalId)!.getActiveToolNames()).not.toContain("parent_recall");
    hGlobal.sessions.get(globalId)!.resolvePrompt();
    await pendingGlobal;
  });
});

function orchestrateHarness(
  cwd: string,
  contributions: MinionsContributions,
  manager: SubsessionManager,
  options: { generateId?: () => string } = {},
) {
  const tree = new AgentTree();
  const groups = new OrchestrationGroupState();
  const events: unknown[] = [];
  const execute = orchestrate({
    tree,
    pi: piStub(),
    subsessionManager: manager,
    groups,
    contributions,
    generateId: options.generateId,
    onLifecycle: (event) => events.push(event),
  });
  const ctx = parentCtx(cwd, "parent-orch");
  return { tree, groups, events, execute, ctx };
}

describe("orchestrate dispatch parent recall", () => {
  it("grants only selected same-agent siblings and disposes on normal completion", async () => {
    const contributor = makeContributor("O1");
    const { events, contributions } = connectBus();
    contributor.emit(events);
    const h = makeRealHarness(contributions);
    const fixture = orchestrateHarness(h.cwd, contributions, h.manager);

    const result = await fixture.execute(
      "call-orch",
      {
        tasks: [
          { task: "orch-a", description: "a", agent: "worker", observationGroups: ["g-orch-a"] },
          { task: "orch-b", description: "b", agent: "worker" },
          { task: "orch-c", description: "c", observationGroups: ["g-orch-c"] },
        ],
      },
      undefined,
      undefined,
      fixture.ctx,
    );
    const details = result.details as OrchestrateResult;
    expect(details.rejected).toEqual([]);
    const accepted = new Map(details.accepted.map((item) => [item.description, item.childId]));
    const idA = accepted.get("a")!;
    const idB = accepted.get("b")!;
    const idC = accepted.get("c")!;
    await vi.waitFor(() => expect(h.sessions.size).toBe(3));
    expect(contributor.records).toHaveLength(2);
    const byTask = new Map(contributor.records.map((rec) => [rec.child.task, rec]));
    const recA = byTask.get("orch-a")!;
    const recC = byTask.get("orch-c")!;
    expect(recA.child).toMatchObject({
      id: idA,
      name: expect.any(String),
      task: "orch-a",
      agent: "worker",
      kind: "orchestrated",
      groupId: details.groupId,
    });
    expect(recC.child).toMatchObject({
      id: idC,
      task: "orch-c",
      kind: "orchestrated",
      groupId: details.groupId,
    });
    expect(recC.child.agent).toBeUndefined();
    expect(recA.parent).toBe(fixture.ctx);
    expect(recA.observationGroups).toEqual(["g-orch-a"]);
    expect(recC.observationGroups).toEqual(["g-orch-c"]);
    expect(byTask.has("orch-b")).toBe(false);

    expect(customNamesFor(h, idA).filter((name) => name === "parent_recall")).toEqual([
      "parent_recall",
    ]);
    expect(customNamesFor(h, idB)).not.toContain("parent_recall");
    expect(customNamesFor(h, idC).filter((name) => name === "parent_recall")).toEqual([
      "parent_recall",
    ]);
    expect(h.sessions.get(idA)!.getActiveToolNames()).toContain("parent_recall");
    expect(h.sessions.get(idB)!.getActiveToolNames()).not.toContain("parent_recall");
    expect(h.sessions.get(idC)!.getActiveToolNames()).toContain("parent_recall");
    for (const id of [idA, idB, idC]) {
      expect(h.sessions.get(id)!.getActiveToolNames()).not.toContain("om_recall");
    }
    const outA = await invokeTool(recA.tool, { query: "a" });
    expect(outA.content[0]?.text).toBe(`O1|parent-orch|${idA}|g-orch-a|{"query":"a"}`);

    for (const id of [idA, idB, idC]) h.sessions.get(id)!.resolvePrompt();
    await vi.waitFor(() => {
      expect(recA.disposeCount).toBe(1);
      expect(recC.disposeCount).toBe(1);
    });
    await vi.waitFor(() => {
      expect(fixture.tree.get(idA)?.status).toBe("completed");
      expect(fixture.tree.get(idB)?.status).toBe("completed");
      expect(fixture.tree.get(idC)?.status).toBe("completed");
    });
  });

  it("rejects malformed group references and disposes a failed launch grant once", async () => {
    const contributor = makeContributor("O2");
    const { events, contributions } = connectBus();
    contributor.emit(events);
    const h = makeRealHarness(contributions, new Set(["fail001"]));
    const candidates = ["fail001", "ok00002", "ok00003"];
    const fixture = orchestrateHarness(h.cwd, contributions, h.manager, {
      generateId: () => candidates.shift() ?? "extra001",
    });
    const result = await fixture.execute(
      "call-orch-fail",
      {
        tasks: [
          {
            task: "bad-groups",
            description: "bad",
            observationGroups: ["  "] as unknown as string[],
          },
          { task: "failed-launch", description: "fail", observationGroups: ["g-fail"] },
          { task: "ok-launch", description: "ok", observationGroups: ["g-ok"] },
        ],
      },
      undefined,
      undefined,
      fixture.ctx,
    );
    const details = result.details as OrchestrateResult;
    expect(details.rejected).toEqual([
      expect.objectContaining({ index: 0, reason: "invalid observationGroups" }),
    ]);
    expect(details.accepted.map((item) => item.childId)).toEqual(["fail001", "ok00002"]);
    await vi.waitFor(() => {
      expect(contributor.records).toHaveLength(2);
    });
    const failed = contributor.records.find((rec) => rec.child.id === "fail001")!;
    const ok = contributor.records.find((rec) => rec.child.id === "ok00002")!;
    await vi.waitFor(() => expect(failed.disposeCount).toBe(1));
    expect(ok.disposeCount).toBe(0);
    await vi.waitFor(() => expect(h.sessions.has("ok00002")).toBe(true));
    const okOut = await invokeTool(ok.tool);
    expect(okOut.content[0]?.text).toContain(`|${ok.child.id}|g-ok|`);
    h.sessions.get("ok00002")!.resolvePrompt();
    await vi.waitFor(() => expect(ok.disposeCount).toBe(1));
    expect(failed.disposeCount).toBe(1);
  });

  it("fails closed for bad orchestrate input before granting", async () => {
    const contributor = makeContributor("O3");
    const { events, contributions } = connectBus();
    contributor.emit(events);
    const h = makeRealHarness(contributions);
    const fixture = orchestrateHarness(h.cwd, contributions, h.manager);
    const result = await fixture.execute(
      "call-orch-bad",
      {
        tasks: [
          {
            task: "invalid",
            description: "invalid",
            observationGroups: "g1" as unknown as string[],
          },
          { task: "valid", description: "valid", observationGroups: ["g1"] },
        ],
      },
      undefined,
      undefined,
      fixture.ctx,
    );
    const details = result.details as OrchestrateResult;
    expect(details.rejected).toEqual([
      expect.objectContaining({ index: 0, reason: "invalid observationGroups" }),
    ]);
    expect(details.accepted).toHaveLength(1);
    await vi.waitFor(() => expect(contributor.records).toHaveLength(1));
    expect(contributor.records[0]!.child.task).toBe("valid");
    await vi.waitFor(() => expect(h.sessions.size).toBe(1));
    const id = details.accepted[0]!.childId;
    h.sessions.get(id)!.resolvePrompt();
    await vi.waitFor(() => expect(contributor.records[0]!.disposeCount).toBe(1));
  });
});

describe("dispatch grant lifecycle", () => {
  it("halts one task grant while a sibling remains active, including an in-flight call", async () => {
    const gate = createDeferred<void>();
    const callStarted = createDeferred<void>();
    const contributor = makeContributor("L1", {
      holdExecute: async () => {
        callStarted.resolve();
        await gate.promise;
      },
    });
    const { events, contributions } = connectBus();
    contributor.emit(events);
    const h = makeRealHarness(contributions);
    const tree = new AgentTree();
    const groups = new OrchestrationGroupState();
    const ctx = parentCtx(h.cwd, "parent-halt");
    const pending = spawn(tree, piStub(), h.manager, contributions)(
      "call-halt",
      {
        tasks: [
          { task: "halt-a", agent: "worker", observationGroups: ["g-a"] },
          { task: "halt-b", agent: "worker", observationGroups: ["g-b"] },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    await vi.waitFor(() => expect(h.sessions.size).toBe(2));
    const recA = contributor.records.find((rec) => rec.child.task === "halt-a")!;
    const recB = contributor.records.find((rec) => rec.child.task === "halt-b")!;
    const inFlight = invokeTool(recA.tool, { query: "pending" });
    await callStarted.promise;

    const cancelled = { discardGroup: () => {} };
    const halted = await runHalt(recA.child.id, tree, h.manager, groups, cancelled);
    expect(halted.halted.map((item) => item.id)).toEqual([recA.child.id]);
    await vi.waitFor(() => expect(recA.disposeCount).toBe(1));
    expect(recB.disposeCount).toBe(0);
    gate.resolve();
    const inFlightResult = await inFlight;
    expect(inFlightResult.isError).toBe(true);
    expect(inFlightResult.content[0]?.text).toBe("L1:revoked");
    expect(recA.disposeCount).toBe(1);

    const stillOk = await invokeTool(recB.tool, { query: "active" });
    expect(stillOk.isError).not.toBe(true);
    expect(stillOk.content[0]?.text).toContain(`|${recB.child.id}|g-b|`);
    h.sessions.get(recB.child.id)!.resolvePrompt();
    await expect(pending).rejects.toThrow(/\[HALTED\]/);
    await vi.waitFor(() => expect(recB.disposeCount).toBe(1));
    expect(recA.disposeCount).toBe(1);
  });

  it("keeps two simultaneous parents with the same contributor source separate and disposes on replacement", async () => {
    const contributorA = makeContributor("A");
    const contributorB = makeContributor("B");
    const busA = connectBus();
    const busB = connectBus();
    contributorA.emit(busA.events);
    contributorB.emit(busB.events);
    expect(contributorA.records).toHaveLength(0);
    expect(contributorB.records).toHaveLength(0);

    const hA = makeRealHarness(busA.contributions);
    const hB = makeRealHarness(busB.contributions);
    const treeA = new AgentTree();
    const treeB = new AgentTree();
    const ctxA = parentCtx(hA.cwd, "parent-A");
    const ctxB = parentCtx(hB.cwd, "parent-B");
    const pendingA = spawn(treeA, piStub(), hA.manager, busA.contributions)(
      "call-A",
      { task: "task-a", agent: "worker", observationGroups: ["g-a"] },
      undefined,
      undefined,
      ctxA,
    );
    const pendingB = spawn(treeB, piStub(), hB.manager, busB.contributions)(
      "call-B",
      { task: "task-b", agent: "worker", observationGroups: ["g-b"] },
      undefined,
      undefined,
      ctxB,
    );
    await vi.waitFor(() => {
      expect(contributorA.records).toHaveLength(1);
      expect(contributorB.records).toHaveLength(1);
      expect(hA.sessions.size).toBe(1);
      expect(hB.sessions.size).toBe(1);
    });
    const recA = contributorA.records[0]!;
    const recB = contributorB.records[0]!;
    expect(recA.parent).toBe(ctxA);
    expect(recB.parent).toBe(ctxB);
    expect(recA.parentSessionId).toBe("parent-A");
    expect(recB.parentSessionId).toBe("parent-B");
    expect(recA.observationGroups).toEqual(["g-a"]);
    expect(recB.observationGroups).toEqual(["g-b"]);
    const outA = await invokeTool(recA.tool);
    const outB = await invokeTool(recB.tool);
    expect(outA.content[0]?.text).toContain(`A|parent-A|${recA.child.id}|g-a|`);
    expect(outB.content[0]?.text).toContain(`B|parent-B|${recB.child.id}|g-b|`);

    await hA.manager.disposeAll();
    await vi.waitFor(() => expect(recA.disposeCount).toBe(1));
    expect(recB.disposeCount).toBe(0);
    const outBStill = await invokeTool(recB.tool);
    expect(outBStill.isError).not.toBe(true);
    expect(outBStill.content[0]?.text).toContain(`B|parent-B|${recB.child.id}|g-b|`);
    await expect(pendingA).rejects.toThrow(/\[HALTED\]/);
    hB.sessions.get(recB.child.id)!.resolvePrompt();
    await pendingB;
    await vi.waitFor(() => expect(recB.disposeCount).toBe(1));
    expect(recA.disposeCount).toBe(1);
  });
});

describe("extension wiring for simultaneous parents", () => {
  it("uses per-parent contributions and injects only each task's parent_recall", async () => {
    const started: CreateMinionSessionOptions[] = [];
    const waiters: Array<ReturnType<typeof createDeferred<ChildTerminalEvent>>> = [];
    vi.spyOn(SubsessionManager.prototype, "startChild").mockImplementation(
      async (options: CreateMinionSessionOptions) => {
        started.push(options);
        const waiter = createDeferred<ChildTerminalEvent>();
        waiters.push(waiter);
        return {
          id: options.id,
          path: join(options.cwd, `${options.id}.jsonl`),
          steer: async () => {},
          followUp: async () => {},
          abort: () => {},
          wait: () => waiter.promise,
        } as MinionSessionHandle;
      },
    );

    function host(cwd: string) {
      const tools = new Map<string, ToolDefinition>();
      const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
      const events = createEventBus();
      const pi = {
        events,
        registerTool: (tool: ToolDefinition) => {
          tools.set(tool.name, tool);
        },
        registerCommand: () => {},
        registerMessageRenderer: () => {},
        on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
          const list = handlers.get(event) ?? [];
          list.push(handler);
          handlers.set(event, list);
        },
        getThinkingLevel: () => "off",
        getAllTools: () => [...tools.values()],
        sendMessage: vi.fn(),
      };
      registerMinions(pi as unknown as ExtensionAPI);
      const ctx = {
        ...parentCtx(cwd, `session-${cwd.slice(-4)}`),
        hasUI: false,
        mode: "rpc",
        ui: {
          setStatus: vi.fn(),
          setFooter: vi.fn(),
          theme: { fg: (_color: string, text: string) => text },
        },
        sessionManager: {
          getSessionFile: () => join(cwd, "parent.jsonl"),
          getSessionId: () => `session-${cwd.slice(-4)}`,
          getEntries: () => [],
          getCwd: () => cwd,
          getSessionName: () => undefined,
        },
      } as unknown as ExtensionContext;
      return { events, tools, handlers, ctx };
    }

    const cwdA = tempCwd("pi-minions-parent-a-");
    const cwdB = tempCwd("pi-minions-parent-b-");
    const hostA = host(cwdA);
    const hostB = host(cwdB);
    for (const h of [hostA, hostB]) {
      for (const handler of h.handlers.get("session_start") ?? []) {
        await handler({ type: "session_start", reason: "startup" }, h.ctx);
      }
    }
    const contributorA = makeContributor("EXT-A");
    const contributorB = makeContributor("EXT-B");
    contributorA.emit(hostA.events);
    contributorB.emit(hostB.events);

    const spawnA = hostA.tools.get("spawn")!;
    const spawnB = hostB.tools.get("spawn")!;
    const pendingA = (
      spawnA as unknown as {
        execute: (
          id: string,
          params: unknown,
          signal: unknown,
          onUpdate: unknown,
          ctx: ExtensionContext,
        ) => Promise<unknown>;
      }
    ).execute(
      "call-ext-a",
      { task: "ext-task-a", agent: "worker", observationGroups: ["g-ext-a"] },
      undefined,
      undefined,
      hostA.ctx,
    );
    const pendingB = (
      spawnB as unknown as {
        execute: (
          id: string,
          params: unknown,
          signal: unknown,
          onUpdate: unknown,
          ctx: ExtensionContext,
        ) => Promise<unknown>;
      }
    ).execute(
      "call-ext-b",
      { task: "ext-task-b", agent: "worker", observationGroups: ["g-ext-b"] },
      undefined,
      undefined,
      hostB.ctx,
    );
    await vi.waitFor(() => expect(started).toHaveLength(2));
    const optionA = started.find((item) => item.task === "ext-task-a")!;
    const optionB = started.find((item) => item.task === "ext-task-b")!;
    expect(contributorA.records).toHaveLength(1);
    expect(contributorB.records).toHaveLength(1);
    expect(contributorA.records[0]!.parent).toBe(hostA.ctx);
    expect(contributorB.records[0]!.parent).toBe(hostB.ctx);
    expect(contributorA.records[0]!.observationGroups).toEqual(["g-ext-a"]);
    expect(contributorB.records[0]!.observationGroups).toEqual(["g-ext-b"]);
    expect((optionA.customTools ?? []).map((tool) => tool.name)).toEqual(["parent_recall"]);
    expect((optionB.customTools ?? []).map((tool) => tool.name)).toEqual(["parent_recall"]);
    expect(optionA.extraTools).toContain("parent_recall");
    expect(optionB.extraTools).toContain("parent_recall");
    const outA = await invokeTool(optionA.customTools![0]!);
    const outB = await invokeTool(optionB.customTools![0]!);
    expect(outA.content[0]?.text).toContain(`EXT-A|`);
    expect(outA.content[0]?.text).toContain(`|g-ext-a|`);
    expect(outB.content[0]?.text).toContain(`EXT-B|`);
    expect(outB.content[0]?.text).toContain(`|g-ext-b|`);
    expect(contributorA.records[0]!.disposeCount).toBe(0);
    expect(contributorB.records[0]!.disposeCount).toBe(0);

    for (const waiter of waiters) {
      waiter.resolve({ class: "settled", exitCode: 0, output: "done" });
    }
    await Promise.all([pendingA, pendingB]);
    await vi.waitFor(() => {
      expect(contributorA.records[0]!.disposeCount).toBe(1);
      expect(contributorB.records[0]!.disposeCount).toBe(1);
    });
    for (const h of [hostA, hostB]) {
      for (const handler of h.handlers.get("session_shutdown") ?? []) {
        await handler({ type: "session_shutdown", reason: "quit" }, h.ctx);
      }
    }
  });
});
