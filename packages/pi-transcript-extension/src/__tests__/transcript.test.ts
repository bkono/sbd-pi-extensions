import { initTheme, type ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { assistant, call, createTranscriptHarness, result, view } from "./fixture.js";

beforeAll(() => initTheme("dark", false));

const prose = { type: "text", text: "Next step" };

function click(row: ToolExecutionComponent, target: string) {
  const lines = row.render(110);
  const y = lines.findIndex((line) => line.includes(target));
  expect(y, `visible click target: ${target}`).toBeGreaterThan(0);
  row.handleMouse({ type: "click", button: "left", x: 3, y, width: 110, height: lines.length });
}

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
    click(a, "Explored");
    expect(view(a)).toContain("first detail");
    expect(view(a)).toContain("Collapse group");
    emit("message_end", assistant(call("b")));
    const b = row("b");
    b.updateResult(result("second detail"));
    expect(view(a, b)).toContain("second detail");
    expect(view(a)).not.toContain("Collapse group");
    click(b, "Collapse group");
    expect(view(a, b)).not.toContain("detail");
    click(a, "Explored");
    click(b, "second detail");
    expect(view(a, b)).not.toContain("detail");
    click(a, "Explored");
    click(a, "Explored");
    expect(view(a, b)).not.toContain("detail");
  });

  it.each([
    "compact",
    "grouped",
  ])("global expand/collapse clears mouse and keyboard opens in %s", async (density) => {
    const { row, command, ui } = createTranscriptHarness({
      history: [
        assistant(call("a"), call("b")),
        assistant(prose, call("c")),
        assistant(prose, call("d")),
      ],
    });
    await command("density", density);
    const rows = ["a", "b", "c", "d"].map((id) => row(id));
    for (const r of rows) r.updateResult(result("original detail"));
    const folded = view(...rows);
    click(rows[0], "Explored");
    await command("fold");
    expect(view(...rows).match(/original detail/g)).toHaveLength(3);
    ui.getToolsExpanded = () => true;
    for (const r of rows) r.setExpanded(true);
    expect(view(...rows).match(/original detail/g)).toHaveLength(4);
    expect(view(...rows)).not.toContain("Collapse group");
    // Pi lets users toggle a single native tool even while globally expanded.
    click(rows[0], "original detail");
    expect(view(...rows)).not.toContain("Explored");
    ui.getToolsExpanded = () => false;
    for (const r of rows) r.setExpanded(false);
    expect(view(...rows)).toBe(folded);
    click(rows[0], "Explored");
    expect(view(...rows).match(/original detail/g)).toHaveLength(2);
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
