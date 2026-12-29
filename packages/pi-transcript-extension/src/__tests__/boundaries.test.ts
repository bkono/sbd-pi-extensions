import { initTheme, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { beforeAll, describe, expect, it } from "vitest";
import { Transcript } from "../transcript.js";
import { assistant, call, createTranscriptHarness, result } from "./fixture.js";

beforeAll(() => initTheme("dark", false));

type RawEntry = Record<string, unknown>;

function session(initial: RawEntry[] = []) {
  const entries: RawEntry[] = [];
  const byId = new Map<string, RawEntry>();
  let leaf: string | null = null;
  const manager = {
    buildContextEntries: () => entries,
    getLeafEntry: () => (leaf ? byId.get(leaf) : undefined),
    getEntry: (id: string) => byId.get(id),
  };
  function push(entry: RawEntry) {
    const id = `e${entries.length + 1}`;
    const full = {
      id,
      parentId: leaf,
      timestamp: `2026-01-01T00:00:${String(entries.length).padStart(2, "0")}.000Z`,
      ...entry,
    };
    entries.push(full);
    byId.set(id, full);
    leaf = id;
    return full;
  }
  for (const entry of initial) push(entry);
  return { entries, manager, push };
}

function harness(s = session()) {
  const h = createTranscriptHarness({ sessionManager: s.manager });
  function row(id: string) {
    const component = h.row(id);
    component.updateResult(result(`${id} done`));
    return component;
  }
  return { ...h, row, session: s };
}

async function foldChoices(h: ReturnType<typeof harness>) {
  await h.command("fold");
  return h.ui.select.mock.calls.at(-1)?.[1] as string[] | undefined;
}

function liveAssistant(h: ReturnType<typeof harness>, id: string, ...before: RawEntry[]) {
  for (const entry of before) h.session.push(entry);
  const event = assistant(call(id));
  h.emit("message_end", event);
  h.session.push({ type: "message", message: (event as RawEntry).message });
  return h.row(id);
}

const custom = (customType: string) => ({ type: "custom", customType });

describe("transcript run boundaries", () => {
  it.each([
    ["om.activation", true],
    ["om.reflection", true],
    ["om.chunk", false],
    ["om.reflection.ready", false],
    ["codemode-store", false],
    ["om.selection", false],
    ["sbd-goal", false],
  ])("replay treats %s as a boundary: %s", (customType, split) => {
    const transcript = new Transcript();
    transcript.restore([
      assistant(call("a")),
      custom(customType),
      assistant(call("b")),
    ] as unknown as SessionEntry[]);
    const a = transcript.row("a");
    const b = transcript.row("b");
    expect(a?.group).toBeDefined();
    expect(b?.group).toBeDefined();
    expect(b?.group === a?.group).toBe(!split);
    expect(transcript.groups).toHaveLength(split ? 2 : 1);
  });

  it.each([
    [{ type: "compaction" }, true],
    [{ type: "branch_summary" }, true],
    [{ type: "custom_message", display: true }, true],
    [{ type: "custom_message", display: false }, false],
    [{ type: "usage", kind: "cache_warm" }, true],
    [{ type: "usage", kind: "other" }, false],
  ])("replay keeps entry boundary policy for %o: %s", (entry, split) => {
    const transcript = new Transcript();
    transcript.restore([
      assistant(call("a")),
      entry,
      assistant(call("b")),
    ] as unknown as SessionEntry[]);
    expect(transcript.row("b")?.group === transcript.row("a")?.group).toBe(!split);
  });

  it.each([
    ["om.activation", true],
    ["om.reflection", true],
    ["om.chunk", false],
    ["om.reflection.ready", false],
    ["codemode-store", false],
  ])("live treats %s as a boundary: %s", async (customType, split) => {
    const h = harness();
    liveAssistant(h, "a");
    liveAssistant(h, "b", custom(customType));
    expect(await foldChoices(h)).toEqual(
      split ? ["2 ▸ Explored b.ts", "1 ▸ Explored a.ts"] : ["1 ▸ Explored 2 files"],
    );
  });

  it("matches replay when visible and invisible OM entries arrive between live tool runs", async () => {
    const h = harness();
    liveAssistant(h, "a");
    liveAssistant(
      h,
      "b",
      custom("om.chunk"),
      custom("om.reflection.ready"),
      custom("codemode-store"),
    );
    liveAssistant(h, "c", custom("om.activation"));
    liveAssistant(h, "d", custom("om.reflection"));
    expect(await foldChoices(h)).toEqual([
      "3 ▸ Explored d.ts",
      "2 ▸ Explored c.ts",
      "1 ▸ Explored 2 files",
    ]);
  });

  it("ignores old boundaries behind the previous assistant message", async () => {
    const h = harness(
      session([
        custom("om.activation"),
        assistant(call("a")),
        { type: "message", message: { role: "toolResult", toolCallId: "a", content: [] } },
      ]),
    );
    h.row("a");
    liveAssistant(h, "b");
    expect(await foldChoices(h)).toEqual(["1 ▸ Explored 2 files"]);
  });

  it("still finds a boundary when the current assistant message is already persisted", async () => {
    const h = harness();
    liveAssistant(h, "a");
    h.session.push(custom("om.activation"));
    const event = assistant(call("b"));
    h.session.push({ type: "message", message: (event as RawEntry).message });
    h.emit("message_end", event);
    h.row("b");
    expect(await foldChoices(h)).toEqual(["2 ▸ Explored b.ts", "1 ▸ Explored a.ts"]);
  });

  it("replays malformed assistant messages with missing or null content without throwing", () => {
    const transcript = new Transcript();
    expect(() =>
      transcript.restore([
        { type: "message", message: { role: "assistant", stopReason: "toolUse", content: null } },
        { type: "message", message: { role: "assistant", stopReason: "toolUse" } },
        custom("om.activation"),
        assistant(call("a")),
      ] as unknown as SessionEntry[]),
    ).not.toThrow();
    expect(transcript.row("a")).toBeDefined();
    expect(transcript.groups).toHaveLength(1);
  });
});
