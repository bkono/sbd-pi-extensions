import { initTheme } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { assistant, call, createTranscriptHarness, result, view } from "./fixture.js";

beforeAll(() => initTheme("dark", false));

const prose = { type: "text", text: "Next step" };

describe("transcript in Pi", () => {
  it("folds across turns, separates prose and Minions, and lets a single group open without touching neighbors", async () => {
    const { row, command } = createTranscriptHarness({
      history: [
        assistant(prose, call("a")),
        assistant(call("b", "bash")),
        assistant(prose, call("c")),
        assistant(call("d", "spawn"), call("e")),
      ],
    });
    const a = row("a"),
      b = row("b", "bash", { command: "make" }),
      c = row("c"),
      e = row("e");
    for (const r of [a, b, c, e]) r.updateResult(result("original output"));
    expect(view(a, b, c, e)).toBe(
      "\n ◈ Explored a.ts · Ran 1 command\n\n ◆ Explored c.ts\n\n ◆ Explored e.ts",
    );
    expect(b.render(80)).toEqual([]);
    await command("fold");
    expect(view(a, b, c, e).match(/original output/g)).toHaveLength(1);
    expect(view(e)).toContain("original output");
    await command("fold");
    await command("density", "grouped");
    expect(view(b)).toContain("Ran make");
    await command("density", "native");
    expect(view(b)).toContain("$ make");
    expect(view(b)).toContain("original output");
    await command("density", "compact");
    expect(b.render(80)).toEqual([]);
    for (const r of [a, b, c, e]) r.setExpanded(true);
    expect(view(a, b, c, e).match(/original output/g)).toHaveLength(4);
    for (const r of [a, b, c, e]) r.setExpanded(false);
    expect(b.render(80)).toEqual([]);
  });

  it("keeps live source order, partial script snapshots, caught errors, and cancellation through redraws", () => {
    const { row, emit } = createTranscriptHarness();
    const a = row("a"),
      b = row("b", "codemode", { code: "sensitive body" });
    expect(view(b)).not.toContain("sensitive body");
    emit("message_end", assistant(call("a"), call("b", "codemode")));
    a.markExecutionStarted();
    b.markExecutionStarted();
    const nested = { name: "read", args: '{"path":"b.ts"}', status: "ok" };
    const command = { name: "bash", args: '{"command":"make"}', status: "running" };
    b.updateResult(result("preview", { calls: [nested, command] }), true);
    expect(view(a, b)).toContain("Running make");
    b.updateResult(
      result("caught", {
        calls: [
          nested,
          { ...command, status: "error", error: "exit 42" },
          { name: "edit", status: "cancelled" },
        ],
      }),
    );
    a.updateResult(result("done"));
    expect(view(a, b)).toContain("Explored 2 files");
    expect(view(a, b)).toContain("Failed make · exit 42");
    expect(view(a, b)).toContain("Cancelled edit");
    expect(view(a, b)).not.toContain("Ran");
    expect(a.render(12).every((l) => visibleWidth(l) <= 12)).toBe(true);
  });

  it("leaves a group open when a later tool joins it and toggles it with the mouse", () => {
    const { row, emit } = createTranscriptHarness({ history: [assistant(call("a"))] });
    const a = row("a");
    a.updateResult(result("first detail"));
    view(a);
    const click = () =>
      a.handleMouse({ type: "click", button: "left", x: 2, y: 1, width: 110, height: 10 });
    click();
    expect(view(a)).toContain("first detail");
    emit("message_end", assistant(call("b")));
    const b = row("b");
    b.updateResult(result("second detail"));
    expect(view(a, b)).toContain("second detail");
    click();
    expect(view(a, b)).not.toContain("detail");
  });

  it.each(["session_tree", "session_compact"])("discards old groups on %s", async (event) => {
    const history = [assistant(call("a"))];
    const { row, emit, command, ui } = createTranscriptHarness({ history });
    row("a").updateResult(result("old"));
    history.splice(0, 1, assistant(call("b")));
    emit(event);
    row("b").updateResult(result("new"));
    await command("fold");
    expect(ui.select.mock.calls[0][1]).toEqual(["1 ▸ Explored b.ts"]);
  });

  it("keeps partial registration failures, exposes completion, and defers mail and expanded packets to Pi", () => {
    const { row, resolve, lifecycle } = createTranscriptHarness({
      history: [assistant(call("s", "orchestrate"))],
    });
    const s = row("s", "orchestrate", {});
    s.updateResult(
      result("registered", {
        accepted: [{ childId: "a", description: "Review changes" }],
        rejected: [{ reason: "no agent" }],
      }),
    );
    expect(view(s)).toContain("Started Review changes");
    expect(view(s)).toContain("Rejected no agent");
    const packet = {
      details: {
        changed: [{ eventClass: "settled", description: "Review changes" }],
        changedCount: 1,
        overlaps: [],
      },
    };
    const theme = { fg: (_: string, text: string) => text };
    const options = { expanded: false, outputPad: 1 };
    expect(lifecycle(packet, options, theme)?.render(80).join("")).toContain(
      "Completed Review changes",
    );
    expect(lifecycle(packet, { ...options, expanded: true }, theme)).toBeUndefined();
    packet.details.changed[0].eventClass = "parentMessage";
    expect(lifecycle(packet, options, theme)).toBeUndefined();
    const native = { renderCall: () => new Text("native") };
    for (const name of ["spawn", "unknown", "show_minion"])
      expect(resolve(name, () => native)).toBe(native);
  });
});
