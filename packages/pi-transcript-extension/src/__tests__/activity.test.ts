import { describe, expect, it } from "vitest";
import { activity, summarize } from "../activity.js";

describe("folded activity", () => {
  it("counts files once across direct calls and scripts; counts commands each time", () => {
    const calls = [
      { name: "read", args: '{"path":"a.ts"}', status: "ok" },
      { name: "read", args: '{"path":"b.ts"}', status: "ok" },
      { name: "read", args: '{"path":"review/SKILL.md"}', status: "ok" },
      { name: "bash", args: '{"command":"make"}', status: "ok" },
    ];
    expect(
      summarize([
        ...activity("read", { path: "a.ts" }),
        ...activity("codemode", {}, { calls }),
        ...activity("bash", { command: "make" }),
      ]),
    ).toEqual(["Explored 2 files, 1 skill", "Ran 2 commands"]);
  });

  it("uses actual line changes, not diff context, and distinguishes files with the same basename", () => {
    const edits = ["ui/a.ts", "lib/a.ts", "ui/a.ts"].flatMap((path) =>
      activity("edit", { path }, { diff: " 1 context\n-2 old\n+2 new\n+3 more" }),
    );
    expect(summarize(edits)).toEqual(["Edited ui/a.ts, lib/a.ts +6 -3"]);
  });

  it("doesn't infer a path from a truncated preview or inflate diff statistics", () => {
    const edits = [
      ...activity("edit", { path: "src/a.ts" }, { diff: "+1 a" }),
      ...activity(
        "codemode",
        {},
        { calls: [{ name: "edit", args: '{"path":"b...', status: "ok" }] },
      ),
    ];
    expect(summarize(edits)).toEqual(["Made 2 edits"]);
  });

  it("keeps a lone command readable and a no-tool script visible", () => {
    expect(summarize(activity("bash", { command: "npm test" }))).toEqual(["Ran npm test"]);
    expect(summarize(activity("codemode", {}, { calls: [] }))).toEqual(["Ran codemode"]);
  });
});
