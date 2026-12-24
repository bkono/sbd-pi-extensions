import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { extension } from "../../../pi-om-extension/src/__tests__/extension.js";
import {
  append,
  assistantText,
  assistantToolCall,
  deferred,
  newSession,
  toolResult,
  user,
} from "../../../pi-om-extension/src/__tests__/helpers.js";
import { clearContributions, connectContributions, taskTools } from "../contributions.js";
import { OrchestrationGroupState } from "../orchestration/index.js";
import {
  computeChildActiveTools,
  type SubsessionManager,
  shouldLoadExtensionInMinion,
} from "../subsessions/manager.js";
import type { ChildTerminalEvent, CreateMinionSessionOptions } from "../subsessions/types.js";
import { orchestrate } from "../tools/orchestrate.js";
import { spawn } from "../tools/spawn.js";
import { AgentTree } from "../tree.js";

const connect = (pi: ExtensionAPI) => connectContributions(pi, { liveOrchestrated: () => 0 });
afterEach(() => {
  clearContributions();
  vi.unstubAllEnvs();
});

async function selected(early: boolean, withLimits = false) {
  const h = extension(newSession(), early ? connect : undefined);
  if (!early) connect(h.pi);
  await h.fire("session_start");
  await h.toggle();
  const s = h.session;
  const correction = append(s, user("Correction: Ana owns a.ts only until Friday."));
  const limit = withLimits ? [append(s, user("Inspection only, no edits."))] : [];
  const gap = append(s, user("unshared gap"));
  const separate = withLimits ? [append(s, user("Another assignment across the gap"))] : [];
  const reasoning = append(s, {
    ...assistantText(""),
    content: [
      { type: "thinking", thinking: "reasoning" },
      { type: "text", text: "hidden", redacted: true },
    ],
  } as never);
  const echo = append(s, assistantToolCall("r", "om_recall", { query: "echo" }));
  const result = append(s, toolResult("r", "om_recall", "echo"));
  const end = append(s, assistantText("accepted"));
  const entryIds = [correction, ...limit, ...separate, reasoning, echo, result, end];
  s.appendCustomEntry("om.chunk", {
    v: 1,
    id: "group",
    entryIds,
    range: `${correction}:${end}`,
    observations: "* 🔴 (10:00) Assigned Ana",
    observationTokens: 8,
    messageTokens: 5000,
  });
  s.appendCustomEntry("om.activation", {
    v: 1,
    chunkIds: ["group"],
    omitIds: entryIds,
    at: 1,
    messageTokens: 5000,
  });
  expect(JSON.stringify((await h.send())[0])).toContain("group");
  return { h, s, correction, gap, end };
}

it.each([
  "spawn",
  "orchestrate",
])("%s only shares exact pinned parts with one sibling and revokes at terminal", async (kind) => {
  const { h, s, correction, gap, end } = await selected(kind === "spawn", true);
  const cwd = mkdtempSync(join(tmpdir(), "pi-om-child-"));
  h.ctx.cwd = cwd;
  Object.assign(h.registry, { getAll: () => [h.ctx.model], getAvailable: () => [h.ctx.model] });
  const started: CreateMinionSessionOptions[] = [];
  const finished = deferred<ChildTerminalEvent>();
  const manager = {
    startChild: async (options: CreateMinionSessionOptions) => {
      started.push(options);
      return {
        id: options.id,
        path: "child",
        wait: () => finished.promise,
        steer: async () => {},
        abort: () => {},
      };
    },
  } as unknown as SubsessionManager;
  const tree = new AgentTree();
  const tasks = [
    { task: "inspect", description: "reader", parentRecall: ["group"] },
    { task: "inspect", description: "sibling" },
  ];
  const execute =
    kind === "spawn"
      ? spawn(tree, h.pi, manager)
      : orchestrate({
          pi: h.pi,
          tree,
          subsessionManager: manager,
          groups: new OrchestrationGroupState(),
        });
  const pending = execute("dispatch", { tasks }, undefined, undefined, h.ctx);
  try {
    if (kind === "orchestrate") await pending;
    expect(started).toHaveLength(2);
    const [child, sibling] = started;
    expect(shouldLoadExtensionInMinion("/bundle/packages/pi-om-extension/index.ts")).toBe(false);
    for (const opts of started) {
      expect(opts.parentSystemPrompt).toBeUndefined();
      const names = computeChildActiveTools({
        parentCodingTools: opts.parentToolNames,
        extraTools: [...(opts.extraTools ?? []), "om_recall"],
      });
      expect(names).not.toContain("om_recall");
      expect(names.includes("parent_recall")).toBe(opts === child);
    }
    expect(sibling?.customTools?.some((t) => t.name === "parent_recall")).toBe(false);
    const granted = child?.customTools?.find((t) => t.name === "parent_recall");
    expect(granted).toBeDefined();
    append(s, user("later assignment"));
    const read = async (params: Record<string, unknown>) =>
      JSON.stringify(
        (await granted!.execute("lookup", params, undefined, undefined, h.ctx as never)).content,
      );
    const hit = await read({ query: "Ana" });
    expect(hit).toContain(correction);
    expect(hit).toContain("until Friday");
    expect(hit).toContain("Inspection only, no edits.");
    expect(hit).not.toMatch(/unshared gap|later assignment|echo|reasoning|hidden/);
    const scoped = await read({ query: "Inspection only" });
    expect(scoped).toContain("Inspection only");
    expect(scoped).not.toMatch(/unshared gap|Another assignment/);
    const range = await read({ range: `${correction}:${end}` });
    expect(range).not.toMatch(/echo|reasoning|hidden|unshared gap|later assignment/);
    expect(await read({ range: gap })).toContain("No entries");
    expect(await read({ query: "later assignment" })).toContain("No raw history");
    const inflight = read({ query: "Ana" });
    child!.onComplete?.({ status: "completed", exitCode: 0, output: "done" });
    await expect(inflight).rejects.toThrow(/revoked/);
    expect(h.registry.calls).toHaveLength(0);
  } finally {
    finished.resolve({ class: "settled", exitCode: 0, output: "done" });
    await pending;
    rmSync(cwd, { recursive: true, force: true });
  }
});

it.each([
  "pause",
  "branch",
  "disable",
  "session",
])("revokes before returning across %s", async (reason) => {
  const { h, s, correction } = await selected(true);
  const lookup = () => taskTools(h.pi, h.ctx, ["group"], () => true);
  const granted = lookup()[0]!;
  const pause = reason === "pause" ? h.toggle() : undefined;
  const pending = granted.execute("read", { query: "Ana" }, undefined, undefined, h.ctx as never);
  if (reason === "session") await h.switchTo(newSession());
  if (reason === "disable") vi.stubEnv("PI_OM_DISABLE", "1");
  if (reason === "branch") {
    s.branch(correction);
    await h.fire("session_tree");
  }
  await pause;
  await expect(pending).rejects.toThrow(/revoked/);
  expect(lookup()).toEqual([]);
});
it("denies a guessed reflected group ID even with a plausible range", async () => {
  const { h, s, correction, end } = await selected(false);
  s.appendCustomEntry("om.reflection", {
    v: 1,
    id: "reflection",
    generation: 1,
    foldedChunkIds: ["group"],
    observations: `<observation-group id="guessed" range="${correction}:${end}">\n* reflected\n</observation-group>`,
    observationTokens: 10,
  });
  for (const group of ["group", "guessed", "not-here"])
    expect(taskTools(h.pi, h.ctx, [group], () => true)).toEqual([]);
});

it("pins OM omissions but excludes entries hidden or replaced independently", async () => {
  const { h, s, correction, end } = await selected(false);
  s.appendContextEdit(correction, null);
  s.appendContextEdit(end, null);
  const get = () => taskTools(h.pi, h.ctx, ["group"], () => true)[0];
  expect(get()).toBeDefined();
  s.appendContextEdit(end, null);
  const tool = get()!;
  const read = async (query: string) =>
    JSON.stringify(
      (await tool.execute("read", { query }, undefined, undefined, h.ctx as never)).content,
    );
  expect(await read("accepted")).toContain("No raw history");
  expect(await read("Ana")).toContain("until Friday");
  s.appendContextEdit(correction, { content: "redacted" });
  expect(get()).toBeUndefined();
});
