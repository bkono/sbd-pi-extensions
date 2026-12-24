import { afterEach, describe, expect, it } from "vitest";
import { clearContributions, setContribution } from "../contributions.js";
import { ORCHESTRATED_COMM_TOOL_NAMES } from "../orchestration/index.js";
import {
  applyChildToolAllowlist,
  BEADWORK_CHILD_INSPECTION_TOOLS,
  computeChildActiveTools,
  isChildToolSyncCandidate,
} from "../subsessions/manager.js";

const PARENT_CODING = ["read", "bash", "edit", "write", "grep", "spawn", "halt"];
const PARENT_WITH_MUTATIONS = [
  "read",
  "bash",
  "beadwork_show",
  "beadwork_comment_issue",
  "beadwork_create_issue",
  "beadwork_close_issue",
  "beadwork_update_issue",
  "beadwork_label_issue",
  "beadwork_defer_issue",
  "beadwork_undefer_issue",
  "beadwork_add_dependency",
  "beadwork_remove_dependency",
  "beadwork_sync",
];
const ROLE_ALLOWLIST = ["read", "bash", "beadwork_close_issue"];

afterEach(() => {
  clearContributions();
});

describe("child tool allowlist formula", () => {
  it("treats parent coding tools as parent minus all beadwork_*, then unions inspection", () => {
    const names = computeChildActiveTools({ parentCodingTools: PARENT_WITH_MUTATIONS });

    expect(names).toEqual(
      expect.arrayContaining(["read", "bash", ...BEADWORK_CHILD_INSPECTION_TOOLS]),
    );
    expect(names).toContain("beadwork_show");
    expect(names).not.toContain("beadwork_comment_issue");
    expect(names).not.toContain("beadwork_create_issue");
    expect(names).not.toContain("beadwork_close_issue");
    expect(names).not.toContain("beadwork_update_issue");
    expect(names).not.toContain("beadwork_sync");
    expect(names.filter((name) => name.startsWith("beadwork_")).sort()).toEqual(
      [...BEADWORK_CHILD_INSPECTION_TOOLS].sort(),
    );
  });

  it("keeps inspection even when a role allowlist omits it, and still cannot add close", () => {
    const names = computeChildActiveTools({
      roleAllowlist: ROLE_ALLOWLIST,
      parentCodingTools: PARENT_CODING,
    });

    expect(names).toEqual(
      expect.arrayContaining(["read", "bash", ...BEADWORK_CHILD_INSPECTION_TOOLS]),
    );
    expect(names).not.toContain("beadwork_close_issue");
    expect(names).not.toContain("edit");
  });

  it("leaves an extraTools hook so orchestrate can union comm tools without rewriting", () => {
    const names = computeChildActiveTools({
      parentCodingTools: PARENT_WITH_MUTATIONS,
      extraTools: [
        ...ORCHESTRATED_COMM_TOOL_NAMES,
        "beadwork_close_issue",
        "beadwork_comment_issue",
      ],
    });

    expect(names).toEqual(expect.arrayContaining([...ORCHESTRATED_COMM_TOOL_NAMES]));
    expect(names).toContain("beadwork_show");
    expect(names).not.toContain("beadwork_close_issue");
    expect(names).not.toContain("beadwork_comment_issue");
  });

  it("spawn formula omits extraTools so inspection stays and comm/close stay out", () => {
    for (const extraTools of [undefined, [] as string[]]) {
      const names = computeChildActiveTools({
        parentCodingTools: PARENT_WITH_MUTATIONS,
        extraTools,
      });

      expect(names).toEqual(
        expect.arrayContaining(["read", "bash", ...BEADWORK_CHILD_INSPECTION_TOOLS]),
      );
      expect(names).toContain("beadwork_show");
      for (const name of ORCHESTRATED_COMM_TOOL_NAMES) {
        expect(names).not.toContain(name);
      }
      expect(names).not.toContain("beadwork_close_issue");
      expect(names).not.toContain("beadwork_comment_issue");
    }
  });

  it("excludes contributed parent-only tools from base, overrides, extras and applied lists", () => {
    setContribution({
      source: "pi-om-extension",
      parentOnlyTools: ["om_recall", "beadwork_show"],
    });

    for (const input of [
      { parentCodingTools: ["read", "om_recall", "beadwork_show"] },
      { roleAllowlist: ["read", "om_recall", "beadwork_show"] },
      { currentActiveTools: ["read", "om_recall", "beadwork_show"] },
      { parentCodingTools: ["read"], extraTools: ["om_recall", "agent_tool"] },
    ]) {
      const names = computeChildActiveTools(input);
      expect(names).not.toContain("om_recall");
      expect(names).not.toContain("beadwork_show");
    }
    expect(
      computeChildActiveTools({
        parentCodingTools: ["read"],
        extraTools: ["om_recall", "agent_tool"],
      }),
    ).toContain("agent_tool");

    const registered = new Set(["read", "bash", "om_recall", "beadwork_show", "agent_tool"]);
    const session = {
      active: [] as string[],
      setActiveToolsByName(names: string[]) {
        this.active = names.filter((name) => registered.has(name));
      },
      getActiveToolNames() {
        return [...this.active];
      },
    };
    applyChildToolAllowlist(session, {
      roleAllowlist: ["read", "om_recall", "beadwork_show"],
      parentCodingTools: ["read", "om_recall", "beadwork_show"],
      extraTools: ["om_recall", "beadwork_show", "agent_tool"],
      currentActiveTools: ["om_recall", "read"],
    });
    expect(session.getActiveToolNames()).toContain("read");
    expect(session.getActiveToolNames()).toContain("agent_tool");
    expect(session.getActiveToolNames()).not.toContain("om_recall");
    expect(session.getActiveToolNames()).not.toContain("beadwork_show");
  });

  it("selects only child-loaded extension tools for tool sync", () => {
    const parentOnly = new Set(["om_recall"]);

    expect(
      isChildToolSyncCandidate(
        {
          name: "delayed_tool",
          sourceInfo: { path: "/tmp/ext/delayed.ts", source: "local", scope: "user" },
        },
        parentOnly,
      ),
    ).toBe(true);
    expect(
      isChildToolSyncCandidate(
        {
          name: "package_tool",
          sourceInfo: {
            path: "/tmp/g1/packages/pi-files-extension/index.ts",
            source: "/tmp/g1",
            scope: "user",
          },
        },
        parentOnly,
      ),
    ).toBe(true);

    for (const tool of [
      {
        name: "read",
        sourceInfo: { path: "builtin:read", source: "builtin", scope: "user" },
      },
      {
        name: "codemode",
        sourceInfo: { path: "builtin:codemode", source: "builtin", scope: "user" },
      },
      {
        name: "tool_search",
        sourceInfo: { path: "builtin:tool-search", source: "builtin", scope: "user" },
      },
      {
        name: "sdk_tool",
        sourceInfo: { path: "<sdk:sdk_tool>", source: "sdk", scope: "temporary" },
      },
      {
        name: "cli_tool",
        sourceInfo: { path: "/tmp/ext/cli.ts", source: "./ext.ts", scope: "temporary" },
      },
      {
        name: "spawn",
        sourceInfo: {
          path: "/tmp/g1/packages/pi-minions/index.ts",
          source: "/tmp/g1",
          scope: "user",
        },
      },
      {
        name: "other_om_tool",
        sourceInfo: {
          path: "/tmp/g1/packages/pi-om-extension/index.ts",
          source: "/tmp/g1",
          scope: "user",
        },
      },
      {
        name: "om_recall",
        sourceInfo: { path: "/tmp/ext/probe.ts", source: "local", scope: "user" },
      },
    ]) {
      expect(isChildToolSyncCandidate(tool, parentOnly)).toBe(false);
    }
  });

  it("keeps name-only fallback for built-ins and genuine delayed tools", () => {
    expect(isChildToolSyncCandidate("read", new Set())).toBe(false);
    expect(isChildToolSyncCandidate("spawn", new Set())).toBe(false);
    expect(isChildToolSyncCandidate({ name: "halt" }, new Set())).toBe(false);
    expect(isChildToolSyncCandidate("codemode", new Set())).toBe(false);
    expect(isChildToolSyncCandidate("tool_search", new Set())).toBe(false);
    expect(isChildToolSyncCandidate("delayed_tool", new Set())).toBe(true);
  });

  it("strips late-registered beadwork mutations on re-apply", () => {
    const registered = new Set([
      "read",
      "bash",
      "beadwork_show",
      "beadwork_list_issues",
      "beadwork_issue_history",
      "beadwork_ready",
      "beadwork_blocked",
      "beadwork_status",
      "beadwork_prime",
    ]);
    const session = {
      active: [] as string[],
      setActiveToolsByName(names: string[]) {
        this.active = names.filter((name) => registered.has(name));
      },
      getActiveToolNames() {
        return [...this.active];
      },
    };

    applyChildToolAllowlist(session, { parentCodingTools: PARENT_WITH_MUTATIONS });
    expect(session.getActiveToolNames()).toContain("beadwork_show");
    expect(session.getActiveToolNames()).not.toContain("beadwork_close_issue");
    expect(session.getActiveToolNames()).not.toContain("beadwork_comment_issue");
    expect(session.getActiveToolNames()).not.toContain("beadwork_create_issue");

    registered.add("beadwork_close_issue");
    registered.add("beadwork_comment_issue");
    registered.add("beadwork_create_issue");
    session.active.push("beadwork_close_issue", "beadwork_comment_issue", "beadwork_create_issue");
    expect(session.getActiveToolNames()).toContain("beadwork_comment_issue");

    applyChildToolAllowlist(session, { parentCodingTools: PARENT_WITH_MUTATIONS });
    expect(session.getActiveToolNames()).toContain("beadwork_show");
    expect(session.getActiveToolNames()).not.toContain("beadwork_close_issue");
    expect(session.getActiveToolNames()).not.toContain("beadwork_comment_issue");
    expect(session.getActiveToolNames()).not.toContain("beadwork_create_issue");
  });
});
