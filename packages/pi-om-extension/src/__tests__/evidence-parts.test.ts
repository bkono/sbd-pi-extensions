import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";

import {
  BRIEF_MAX_CHARS,
  collectEvidenceParts,
  findEvidencePart,
  readEvidencePage,
  renderEvidence,
} from "../evidence-parts.js";
import { collectImages, formatTranscript } from "../transcript.js";

const BASE_TS = Date.UTC(2026, 11, 23, 10, 0, 0);

function pad(chars: number, fill = "x"): string {
  return fill.repeat(chars);
}

function assistant(content: unknown[], timestamp: number): AgentMessage {
  return {
    role: "assistant",
    content,
    api: "openai-responses",
    provider: "openai-codex",
    model: "gpt-6.1-sol",
    stopReason: "toolUse",
    timestamp,
  } as unknown as AgentMessage;
}

function toolResult(
  toolCallId: string,
  toolName: string,
  content: unknown,
  timestamp: number,
  options: { isError?: boolean; details?: unknown } = {},
): AgentMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: typeof content === "string" ? [{ type: "text", text: content }] : content,
    isError: options.isError ?? false,
    details: options.details,
    timestamp,
  } as unknown as AgentMessage;
}

function custom(
  customType: string,
  content: unknown,
  timestamp: number,
  details?: unknown,
): AgentMessage {
  return {
    role: "custom",
    customType,
    content: typeof content === "string" ? [{ type: "text", text: content }] : content,
    display: true,
    details,
    timestamp,
  } as unknown as AgentMessage;
}

function pointerSelectors(text: string): string[] {
  return [...text.matchAll(/part=([A-Za-z0-9_.%-]+)/g)].map((match) => match[1]!);
}

function pointerLine(text: string, selector: string): string {
  const index = text.indexOf(`part=${selector}`);
  expect(index, `missing pointer for ${selector}`).toBeGreaterThanOrEqual(0);
  const start = text.lastIndexOf("\n", index) + 1;
  const next = text.indexOf("\n", index);
  return text.slice(start, next < 0 ? undefined : next);
}

function pageText(
  parts: ReturnType<typeof collectEvidenceParts>,
  selector: string,
  limit = 777,
): string {
  let offset = 0;
  let out = "";
  for (let guard = 0; guard < 100; guard += 1) {
    const page = readEvidencePage(parts, selector, { offset, limit });
    expect(page).toBeDefined();
    out += page!.text;
    if (!page!.hasMore) return out;
    offset = page!.nextOffset!;
  }
  throw new Error(`too many pages for ${selector}`);
}

describe("shared evidence renderer", () => {
  const hugeJson = {
    path: "src/generated/matrix.json",
    changes: Array.from({ length: 400 }, (_, index) => ({
      index,
      value: index === 399 ? "GENERIC_JSON_TAIL_MARKER" : `row-${index}-${pad(20)}`,
    })),
  };
  const spawnTask = `${pad(480)} PATH-SPAWN-AFTER-400 src/modules/spawn-target.ts`;
  const spawnBatchTask0 = `${pad(460)} PATH-SPAWN-BATCH-AFTER-400`;
  const spawnBatchTask1 = `${pad(2_400)} PATH-SPAWN-BATCH-FINAL-AFTER-2000`;
  const orchestrateTask0 = `${pad(450)} PATH-ORCH-T0-AFTER-400`;
  const orchestrateTask1 = `${pad(2_500)} PATH-ORCH-T1-AFTER-2000`;
  const orchestrateTask2 = `${pad(6_400)} PATH-ORCH-T2-BEYOND-6000-END`;
  const sendBody = `${pad(500)} PATH-SEND-BODY-AFTER-400`;
  const failTask = `${pad(450)} PATH-FAIL-BRIEF-AFTER-400`;

  const messages: AgentMessage[] = [
    {
      role: "user",
      content: "Coordinate the release verification.",
      timestamp: BASE_TS,
    } as AgentMessage,
    assistant(
      [
        { type: "text", text: "Delegating the release checks." },
        { type: "thinking", thinking: "VISIBLE_REASONING_KEEP" },
        { type: "thinking", thinking: "SECRET_REDACTED_REASONING", redacted: true },
        { type: "text", text: "SECRET_REDACTED_TEXT", redacted: true },
        {
          type: "toolCall",
          id: "call-spawn",
          name: "spawn",
          arguments: { task: spawnTask, agent: "worker" },
        },
        {
          type: "toolCall",
          id: "call-spawn-batch",
          name: "spawn",
          arguments: {
            tasks: [
              { task: spawnBatchTask0, agent: "worker" },
              { task: spawnBatchTask1, agent: "worker" },
            ],
          },
        },
        {
          type: "toolCall",
          id: "call-orch",
          name: "orchestrate",
          arguments: {
            tasks: [
              { task: orchestrateTask0, description: "desc zero", agent: "worker" },
              { task: orchestrateTask1, description: "desc one", agent: "worker" },
              {
                task: orchestrateTask2,
                description: "Tiny short description",
                domain: { source: "sbd", title: "release" },
              },
            ],
          },
        },
        {
          type: "toolCall",
          id: "call-send",
          name: "send_minion_message",
          arguments: { to: "mn-target-1", body: sendBody },
        },
        {
          type: "toolCall",
          id: "call-huge",
          name: "write",
          arguments: hugeJson,
        },
        {
          type: "toolCall",
          id: "call-not-delegation",
          name: "read",
          arguments: { path: "src/a.ts", task: "N".repeat(5_000) },
        },
        {
          type: "toolCall",
          id: "call-fail",
          name: "spawn",
          arguments: { task: failTask },
        },
      ],
      BASE_TS + 1_000,
    ),
    // Results are deliberately in reverse order relative to the calls.
    toolResult(
      "call-fail",
      "spawn",
      "Minion fail-minion (deadbeef) failed: permission denied",
      BASE_TS + 2_000,
      { isError: true },
    ),
    toolResult(
      "call-orch",
      "orchestrate",
      [
        "Orchestrated group grp-123: 3 starting, 1 rejected.",
        "Accepted:",
        "- c0ffee01 starting: desc zero",
        "- c0ffee02 starting: desc one",
        "- c0ffee03 starting: Tiny short description",
        "Rejected:",
        "- [3] unknown agent (x)",
      ].join("\n"),
      BASE_TS + 3_000,
      {
        details: {
          groupId: "grp-123",
          accepted: [
            { childId: "c0ffee01", description: "desc zero", state: "starting" },
            { childId: "c0ffee02", description: "desc one", state: "starting" },
            { childId: "c0ffee03", description: "Tiny short description", state: "starting" },
          ],
          rejected: [{ index: 3, reason: "unknown agent", value: "x" }],
        },
      },
    ),
    toolResult(
      "call-spawn-batch",
      "spawn",
      "Batch complete: 2 completed\n\n=== one ===\nok\n\n=== two ===\nok",
      BASE_TS + 4_000,
      {
        details: {
          isBatch: true,
          minions: [
            { id: "badc0de2", task: spawnBatchTask0, name: "one", status: "completed" },
            { id: "badc0de3", task: spawnBatchTask1, name: "two", status: "completed" },
          ],
        },
      },
    ),
    toolResult(
      "call-spawn",
      "spawn",
      "Minion minion-one (badc0de1) completed.\n\nDone.",
      BASE_TS + 5_000,
      {
        details: {
          id: "badc0de1",
          name: "minion-one",
          status: "completed",
          isBatch: false,
        },
      },
    ),
    toolResult("call-send", "send_minion_message", "Sent to mn-target-1.", BASE_TS + 6_000, {
      details: { status: "queued", to: "mn-target-1", from: "parent", groupId: "grp-123" },
    }),
    toolResult(
      "call-huge",
      "write",
      [
        { type: "text", text: "SECRET_REDACTED_RESULT_BLOCK", redacted: true },
        { type: "text", text: "safe result body" },
      ],
      BASE_TS + 7_000,
    ),
    toolResult("call-not-delegation", "read", "generic read result", BASE_TS + 8_000),
    custom(
      "minion-lifecycle",
      [
        "Orchestration update",
        "",
        "Changed:",
        "Count: 2",
        "- c0ffee01 completed",
        "  name: worker-one",
        "  description: desc zero",
        "- deadbeef failed",
        "  name: fail-minion",
        "",
        "Still running:",
        "- c0ffee02 running",
      ].join("\n"),
      BASE_TS + 9_000,
      {
        seq: 2,
        changed: [
          { childId: "c0ffee01", eventClass: "completed" },
          { childId: "deadbeef", eventClass: "failed" },
        ],
        stillRunning: [{ childId: "c0ffee02" }],
      },
    ),
  ];

  const entryIds = [
    "entry-user",
    "entry-assistant",
    "entry-result-fail",
    "entry-result-orch",
    "entry-result-batch",
    "entry-result-spawn",
    "entry-result-send",
    "entry-result-huge",
    "entry-result-read",
    "entry-lifecycle",
  ];
  const options = {
    toolResultMaxTokens: 5_000,
    entryIds,
    briefMaxChars: BRIEF_MAX_CHARS,
  };

  it("renders attributed delegation briefs, child ids, failures and lifecycle packets", () => {
    const text = formatTranscript(messages, options);
    const parts = collectEvidenceParts(messages, options);

    expect(text).toContain("PATH-SPAWN-AFTER-400");
    expect(text).toContain("PATH-SPAWN-BATCH-AFTER-400");
    expect(text).toContain("PATH-SPAWN-BATCH-FINAL-AFTER-2000");
    expect(text).toContain("PATH-ORCH-T0-AFTER-400");
    expect(text).toContain("PATH-ORCH-T1-AFTER-2000");
    expect(text).toContain("Tiny short description");
    expect(text).toContain("PATH-SEND-BODY-AFTER-400");
    expect(text).toContain("PATH-FAIL-BRIEF-AFTER-400");
    expect(text).toContain("VISIBLE_REASONING_KEEP");
    expect(text).toContain("Tool Error spawn");
    expect(text).toContain("Custom minion-lifecycle");

    // One orchestrate brief exceeds 6,000 chars and must be clipped and marked.
    expect(text).not.toContain("PATH-ORCH-T2-BEYOND-6000-END");
    const hugeSelector = "entry-assistant.m0.b6.toolCall.orchestrate.tasks.2.task";
    const hugePart = findEvidencePart(parts, hugeSelector);
    expect(hugePart).toBeDefined();
    expect(hugePart!.pageable).toBe(true);
    expect(hugePart!.omittedChars).toBeGreaterThan(0);
    expect(hugePart!.rendered).toContain("chars omitted");
    expect(hugePart!.original).toBe(orchestrateTask2);

    // Every pointer rendered in the transcript resolves to a stable part.
    const pointers = [...text.matchAll(/part=([A-Za-z0-9_.%-]+)/g)].map((match) => match[1]!);
    expect(pointers.length).toBeGreaterThan(10);
    for (const selector of pointers) {
      expect(findEvidencePart(parts, selector), `unresolved pointer ${selector}`).toBeDefined();
      expect(readEvidencePage(parts, selector)).toBeDefined();
    }

    // Reversed results still pair by call id, task index and actual child id.
    const orch0 = pointerLine(text, "entry-assistant.m0.b6.toolCall.orchestrate.tasks.0.task");
    expect(orch0).toContain("call=call-orch");
    expect(orch0).toContain("task=0");
    expect(orch0).toContain("child=c0ffee01");
    expect(orch0).toContain("role=assistant");
    expect(orch0).toContain("tool=orchestrate");
    expect(orch0).toContain("source=entry-assistant");

    const orch1 = pointerLine(text, "entry-assistant.m0.b6.toolCall.orchestrate.tasks.1.task");
    expect(orch1).toContain("child=c0ffee02");
    const orch2 = pointerLine(text, "entry-assistant.m0.b6.toolCall.orchestrate.tasks.2.task");
    expect(orch2).toContain("task=2");
    expect(orch2).toContain("child=c0ffee03");

    const desc2 = pointerLine(
      text,
      "entry-assistant.m0.b6.toolCall.orchestrate.tasks.2.description",
    );
    expect(desc2).toContain("Tiny short description");
    expect(desc2).toContain("call=call-orch");
    expect(desc2).toContain("task=2");

    expect(pointerLine(text, "entry-assistant.m0.b4.toolCall.spawn.task")).toContain(
      "child=badc0de1",
    );
    expect(pointerLine(text, "entry-assistant.m0.b5.toolCall.spawn.tasks.0.task")).toContain(
      "child=badc0de2",
    );
    expect(pointerLine(text, "entry-assistant.m0.b5.toolCall.spawn.tasks.1.task")).toContain(
      "child=badc0de3",
    );
    expect(pointerLine(text, "entry-assistant.m0.b7.toolCall.send_minion_message.to")).toContain(
      "call=call-send",
    );
    expect(pointerLine(text, "entry-assistant.m0.b7.toolCall.send_minion_message.body")).toContain(
      "PATH-SEND-BODY-AFTER-400",
    );

    const failResult = pointerLine(text, "entry-result-fail.m0.result");
    expect(failResult).toContain("role=toolResult");
    expect(failResult).toContain("call=call-fail");
    expect(failResult).toContain("isError=true");
    expect(failResult).toContain("child=deadbeef");
    expect(pointerLine(text, "entry-assistant.m0.b10.toolCall.spawn.task")).toContain(
      "child=deadbeef",
    );

    const orchResult = pointerLine(text, "entry-result-orch.m0.result");
    expect(orchResult).toContain("child=c0ffee01,c0ffee02,c0ffee03");

    const lifecycle = pointerLine(text, "entry-lifecycle.m0.content");
    expect(lifecycle).toContain("custom=minion-lifecycle");
    expect(lifecycle).toContain("c0ffee01");
    expect(lifecycle).toContain("deadbeef");
    expect(lifecycle).toContain("c0ffee02");
  });

  it("keeps redactions out of rendering, catalogs and pages", () => {
    const text = formatTranscript(messages, options);
    const parts = collectEvidenceParts(messages, options);
    for (const secret of [
      "SECRET_REDACTED_REASONING",
      "SECRET_REDACTED_TEXT",
      "SECRET_REDACTED_RESULT_BLOCK",
    ]) {
      expect(text).not.toContain(secret);
      expect(
        parts.some((part) => part.original.includes(secret) || part.rendered.includes(secret)),
      ).toBe(false);
    }
    expect(readEvidencePage(parts, "entry-assistant.m0.b2.thinking")).toBeUndefined();
    expect(readEvidencePage(parts, "entry-assistant.m0.b3.text")).toBeUndefined();
    expect(pointerLine(text, "entry-assistant.m0.b1.thinking")).toContain("VISIBLE_REASONING_KEEP");
    expect(pointerLine(text, "entry-result-huge.m0.result")).toContain("safe result body");
  });

  it("preserves generic caps and does not expose longer pages for unrelated fields", () => {
    const text = formatTranscript(messages, options);
    const parts = collectEvidenceParts(messages, options);

    const hugeArgs = parts.find((part) => part.tool === "write" && part.field === "arguments");
    expect(hugeArgs).toBeDefined();
    expect(hugeArgs!.pageable).toBe(false);
    expect(hugeArgs!.original).toBe(hugeArgs!.rendered);
    expect(hugeArgs!.rendered.length).toBeLessThan(2_100);
    expect(hugeArgs!.rendered).toContain("… [");
    expect(text).not.toContain("GENERIC_JSON_TAIL_MARKER");
    expect(
      readEvidencePage(parts, hugeArgs!.selector, { offset: 2_000, limit: 2_000 })!.text,
    ).not.toContain("GENERIC_JSON_TAIL_MARKER");

    const notDelegation = parts.find((part) => part.tool === "read" && part.field === "arguments");
    expect(notDelegation).toBeDefined();
    expect(notDelegation!.pageable).toBe(false);
    expect(notDelegation!.rendered).toContain("[5000 chars]");
    expect(notDelegation!.rendered).not.toContain("N".repeat(1_000));
    expect(notDelegation!.original).toBe(notDelegation!.rendered);

    const genericResult = findEvidencePart(parts, "entry-result-read.m0.result")!;
    expect(genericResult.pageable).toBe(false);
    expect(genericResult.original).toBe(genericResult.rendered);

    const sendTarget = findEvidencePart(
      parts,
      "entry-assistant.m0.b7.toolCall.send_minion_message.to",
    )!;
    expect(sendTarget.pageable).toBe(true);
  });

  it("pages original briefs with stable selectors and metadata while clipping output", () => {
    const parts = collectEvidenceParts(messages, options);
    const partsAgain = collectEvidenceParts(messages, { ...options, briefBudgetChars: 1_200 });
    const hugeSelector = "entry-assistant.m0.b6.toolCall.orchestrate.tasks.2.task";

    const sameSelector = findEvidencePart(partsAgain, hugeSelector);
    expect(sameSelector).toBeDefined();
    expect(sameSelector!.rendered).not.toBe(findEvidencePart(parts, hugeSelector)!.rendered);

    expect(pageText(parts, hugeSelector)).toBe(orchestrateTask2);
    expect(pageText(parts, "entry-assistant.m0.b4.toolCall.spawn.task")).toBe(spawnTask);

    const first = readEvidencePage(parts, hugeSelector, { offset: 6_000, limit: 1_500 })!;
    expect(first.pageable).toBe(true);
    expect(first.entryId).toBe("entry-assistant");
    expect(first.role).toBe("assistant");
    expect(first.tool).toBe("orchestrate");
    expect(first.toolCallId).toBe("call-orch");
    expect(first.taskIndex).toBe(2);
    expect(first.totalChars).toBe(orchestrateTask2.length);
    expect(first.text).toContain("PATH-ORCH-T2-BEYOND-6000-END");
    expect(first.hasMore).toBe(orchestrateTask2.length > 7_500);
    if (orchestrateTask2.length > 7_500) expect(first.nextOffset).toBe(7_500);

    const backwards = readEvidencePage(parts, hugeSelector, { offset: 1_000, limit: 50 })!;
    expect(backwards.text).toBe(orchestrateTask2.slice(1_000, 1_050));
    expect(backwards.offset).toBe(1_000);

    const beyond = readEvidencePage(parts, hugeSelector, { offset: 99_999, limit: 50 })!;
    expect(beyond.text).toBe("");
    expect(beyond.hasMore).toBe(false);
    expect(beyond.offset).toBe(orchestrateTask2.length);
    expect(readEvidencePage(parts, "missing.selector")).toBeUndefined();
  });

  it("allocates brief budget across tasks before clipping", () => {
    const tasks = [0, 1, 2].map((index) => ({
      task: `${String.fromCharCode(65 + index).repeat(4_800)}TAIL-${index}`,
      description: `fair desc ${index}`,
    }));
    const fairMessages = [
      assistant(
        [{ type: "toolCall", id: "call-fair", name: "orchestrate", arguments: { tasks } }],
        BASE_TS + 20_000,
      ),
    ];
    const fairOptions = {
      toolResultMaxTokens: 5_000,
      entryIds: ["entry-fair"],
      briefMaxChars: BRIEF_MAX_CHARS,
      briefBudgetChars: 6_000,
    };
    const fairParts = collectEvidenceParts(fairMessages, fairOptions);
    const selectors = [0, 1, 2].map(
      (index) => `entry-fair.m0.b0.toolCall.orchestrate.tasks.${index}.task`,
    );
    const renderedLengths = selectors.map((selector) => {
      const part = findEvidencePart(fairParts, selector)!;
      expect(part.rendered).toContain("chars omitted");
      expect(part.rendered).not.toContain("TAIL-");
      expect(part.omittedChars).toBe(tasks[selectors.indexOf(selector)]!.task.length - 2_000);
      expect(pageText(fairParts, selector)).toBe(tasks[selectors.indexOf(selector)]!.task);
      return part.rendered.indexOf("… [");
    });
    expect(renderedLengths).toEqual([2_000, 2_000, 2_000]);

    const text = formatTranscript(fairMessages, fairOptions);
    expect(text).toContain("fair desc 0");
    expect(text).toContain("fair desc 1");
    expect(text).toContain("fair desc 2");
    expect(text).not.toContain("TAIL-0");
    expect(text).not.toContain("TAIL-1");
    expect(text).not.toContain("TAIL-2");
  });

  it("honors the overall caller character budget and bounds an oversized exchange", () => {
    const tasks = [0, 1, 2].map((index) => ({
      task: `${String.fromCharCode(97 + index).repeat(5_000)}END-${index}`,
      description: `budget desc ${index}`,
    }));
    const budgetMessages = [
      assistant(
        [{ type: "toolCall", id: "call-budget", name: "orchestrate", arguments: { tasks } }],
        BASE_TS + 30_000,
      ),
    ];
    const maxChars = 9_000;
    const budgetOptions = {
      toolResultMaxTokens: 5_000,
      entryIds: ["entry-budget"],
      maxChars,
    };
    const budgetText = formatTranscript(budgetMessages, budgetOptions);
    const budgetParts = collectEvidenceParts(budgetMessages, budgetOptions);
    expect(budgetText.length).toBeLessThanOrEqual(maxChars);
    const budgetLengths = [0, 1, 2].map((index) => {
      const selector = `entry-budget.m0.b0.toolCall.orchestrate.tasks.${index}.task`;
      const part = findEvidencePart(budgetParts, selector)!;
      expect(part.omittedChars).toBeGreaterThan(0);
      expect(pageText(budgetParts, selector)).toBe(tasks[index]!.task);
      return part.rendered.indexOf("… [");
    });
    expect(Math.max(...budgetLengths) - Math.min(...budgetLengths)).toBeLessThanOrEqual(2);
    expect(budgetLengths.every((length) => length > 1_500)).toBe(true);

    const hugeOutput = Array.from(
      { length: 2_500 },
      (_, index) => `oversized output row ${index}`,
    ).join(" ");
    const oversized = [
      assistant(
        [
          {
            type: "toolCall",
            id: "call-big-read",
            name: "read",
            arguments: { path: "src/big.ts" },
          },
        ],
        BASE_TS + 40_000,
      ),
      toolResult("call-big-read", "read", hugeOutput, BASE_TS + 41_000),
      custom(
        "huge-note",
        Array.from({ length: 800 }, (_, index) => `note row ${index}`).join(" "),
        BASE_TS + 42_000,
      ),
    ];
    const boundedText = formatTranscript(oversized, {
      toolResultMaxTokens: 5_000,
      entryIds: ["entry-big-call", "entry-big-result", "entry-big-custom"],
      maxChars: 3_000,
    });
    expect(boundedText.length).toBeLessThanOrEqual(3_000);
    expect(boundedText).toContain("chars omitted");
    const boundedParts = collectEvidenceParts(oversized, {
      toolResultMaxTokens: 5_000,
      entryIds: ["entry-big-call", "entry-big-result", "entry-big-custom"],
    });
    const bigResult = findEvidencePart(boundedParts, "entry-big-result.m0.result")!;
    expect(bigResult.pageable).toBe(false);
    expect(bigResult.original.length).toBeLessThan(hugeOutput.length);
    expect(readEvidencePage(boundedParts, bigResult.selector, { offset: 100_000 })!.text).toBe("");
  });

  it("keeps existing formatTranscript consumers working with and without identities", () => {
    const messages = [
      {
        role: "user",
        content: "plain question",
        timestamp: BASE_TS + 50_000,
      } as AgentMessage,
      assistant(
        [
          {
            type: "toolCall",
            id: "call-read",
            name: "read",
            arguments: { path: "src/auth.ts", offset: 1, limit: 200 },
          },
        ],
        BASE_TS + 50_001,
      ),
      toolResult("call-read", "read", "export function auth() {}", BASE_TS + 50_002),
    ];
    const text = formatTranscript(messages, { toolResultMaxTokens: 5_000 });
    expect(text).toContain("Tool Call read");
    expect(text).toContain('"path":"src/auth.ts"');
    expect(text).toContain("Tool Result read");
    expect(text).not.toContain("input={}");
    expect(renderEvidence(messages, { toolResultMaxTokens: 5_000 }).lines.length).toBeGreaterThan(
      0,
    );
  });
});

describe("evidence visibility and final transcript budgets", () => {
  it("applies one visibility decision to images, messages, details, arguments and lifecycle", () => {
    const imageVisible = { type: "image", data: "dmlzaWJsZQ==", mimeType: "image/png" };
    const imageHiddenBlock = {
      type: "image",
      data: "aGlkZGVuQmxvY2s=",
      mimeType: "image/png",
      redacted: true,
    };
    const imageHiddenMessage = {
      type: "image",
      data: "aGlkZGVuTWVzc2FnZQ==",
      mimeType: "image/png",
    };
    const secrets = [
      "SECRET_REDACTED_MESSAGE_TEXT",
      "SECRET_REDACTED_MESSAGE_TASK",
      "SECRET_REDACTED_ARGS_TASK",
      "SECRET_REDACTED_ARGS_DESC",
      "SECRET_NESTED_ARG",
      "SECRET_REDACTED_RESULT",
      "SECRET_REDACTED_DETAILS_CHILD",
      "SECRET_REDACTED_DETAILS_NAME",
      "SECRET_REDACTED_LIFECYCLE_CHILD",
      "SECRET_REDACTED_LIFECYCLE_DETAIL",
      "SECRET_HIDDEN_ITEM_CHILD",
    ];
    const visibilityMessages: AgentMessage[] = [
      {
        role: "user",
        content: [imageVisible, imageHiddenBlock],
        timestamp: BASE_TS + 60_000,
      } as AgentMessage,
      {
        role: "user",
        content: [imageHiddenMessage],
        redacted: true,
        timestamp: BASE_TS + 61_000,
      } as unknown as AgentMessage,
      {
        role: "assistant",
        redacted: true,
        content: [
          { type: "text", text: "SECRET_REDACTED_MESSAGE_TEXT" },
          {
            type: "toolCall",
            id: "call-hidden-message",
            name: "spawn",
            arguments: { task: "SECRET_REDACTED_MESSAGE_TASK" },
          },
        ],
        timestamp: BASE_TS + 62_000,
      } as unknown as AgentMessage,
      assistant(
        [
          {
            type: "toolCall",
            id: "call-visible",
            name: "spawn",
            arguments: { task: "VISIBLE BODY" },
          },
          {
            type: "toolCall",
            id: "call-redacted-args",
            name: "orchestrate",
            arguments: {
              redacted: true,
              tasks: [
                {
                  task: "SECRET_REDACTED_ARGS_TASK",
                  description: "SECRET_REDACTED_ARGS_DESC",
                },
              ],
            },
          },
          {
            type: "toolCall",
            id: "call-generic",
            name: "read",
            arguments: {
              path: "ok.ts",
              nested: { redacted: true, value: "SECRET_NESTED_ARG" },
            },
          },
        ],
        BASE_TS + 63_000,
      ),
      toolResult(
        "call-visible",
        "spawn",
        "Minion visible (visiblechild) completed.",
        BASE_TS + 64_000,
        { details: { id: "visiblechild", name: "visible", status: "completed", isBatch: false } },
      ),
      {
        role: "toolResult",
        toolCallId: "call-visible",
        toolName: "spawn",
        content: [{ type: "text", text: "SECRET_REDACTED_RESULT" }],
        details: {
          id: "SECRET_REDACTED_DETAILS_CHILD",
          name: "SECRET_REDACTED_DETAILS_NAME",
        },
        isError: false,
        redacted: true,
        timestamp: BASE_TS + 65_000,
      } as unknown as AgentMessage,
      {
        role: "custom",
        customType: "minion-lifecycle",
        content: [
          {
            type: "text",
            text: "Orchestration update\n- SECRET_REDACTED_LIFECYCLE_CHILD completed",
          },
        ],
        details: { changed: [{ childId: "SECRET_REDACTED_LIFECYCLE_DETAIL" }] },
        display: true,
        redacted: true,
        timestamp: BASE_TS + 66_000,
      } as unknown as AgentMessage,
      custom("minion-lifecycle", "Orchestration update", BASE_TS + 67_000, {
        changed: [{ childId: "SECRET_HIDDEN_ITEM_CHILD", redacted: true }],
      }),
    ];
    const entryIds = [
      "entry-user-visible",
      "entry-user-hidden",
      "entry-assistant-hidden",
      "entry-assistant-visible",
      "entry-result-visible",
      "entry-result-hidden",
      "entry-lifecycle-hidden",
      "entry-lifecycle-detail-hidden",
    ];
    const options = { toolResultMaxTokens: 5_000, entryIds };

    expect(collectImages(visibilityMessages, 10).map((image) => image.data)).toEqual([
      "dmlzaWJsZQ==",
    ]);

    const text = formatTranscript(visibilityMessages, options);
    const parts = collectEvidenceParts(visibilityMessages, options);

    for (const secret of secrets) {
      expect(text, secret).not.toContain(secret);
      for (const part of parts) {
        expect(part.original, `${secret} in original ${part.selector}`).not.toContain(secret);
        expect(part.rendered, `${secret} in rendered ${part.selector}`).not.toContain(secret);
        const page = readEvidencePage(parts, part.selector, { offset: 0, limit: 100_000 })!;
        expect(page.text, `${secret} in page ${part.selector}`).not.toContain(secret);
      }
    }

    const visibleTask = pointerLine(text, "entry-assistant-visible.m0.b0.toolCall.spawn.task");
    expect(visibleTask).toContain("VISIBLE BODY");
    expect(visibleTask).toContain("child=visiblechild");

    const redactedArgs = findEvidencePart(
      parts,
      "entry-assistant-visible.m0.b1.toolCall.arguments",
    )!;
    expect(redactedArgs.pageable).toBe(false);
    expect(redactedArgs.rendered).toContain("[redacted]");
    expect(readEvidencePage(parts, redactedArgs.selector)!.text).not.toContain("SECRET");

    const hiddenResult = pointerLine(text, "entry-result-hidden.m0.result");
    expect(hiddenResult).toContain("[redacted]");
    expect(hiddenResult).not.toContain("child=");

    const hiddenLifecycle = pointerLine(text, "entry-lifecycle-hidden.m0.content");
    expect(hiddenLifecycle).toContain("[redacted]");
    expect(hiddenLifecycle).not.toContain("child=");
    expect(findEvidencePart(parts, "entry-lifecycle-hidden.m0.content")!.childIds).toBeUndefined();

    const detailHidden = findEvidencePart(parts, "entry-lifecycle-detail-hidden.m0.content")!;
    expect(detailHidden.childIds).toBeUndefined();
    expect(pointerLine(text, "entry-lifecycle-detail-hidden.m0.content")).not.toContain(
      "SECRET_HIDDEN_ITEM_CHILD",
    );

    expect(findEvidencePart(parts, "entry-user-hidden.m0.content")).toBeUndefined();
    expect(
      findEvidencePart(parts, "entry-assistant-hidden.m0.b0.toolCall.spawn.task"),
    ).toBeUndefined();
  });

  it("maps orchestrate accepted children only to producer-ordered non-rejected tasks", () => {
    const sameDescription = "duplicate description";
    const messages: AgentMessage[] = [
      assistant(
        [
          {
            type: "toolCall",
            id: "call-dup",
            name: "orchestrate",
            arguments: {
              tasks: [
                { task: "first task", description: sameDescription },
                { task: "second task", description: sameDescription },
              ],
            },
          },
          {
            type: "toolCall",
            id: "call-dup-open",
            name: "orchestrate",
            arguments: {
              tasks: [
                { task: "open first", description: sameDescription },
                { task: "open second", description: sameDescription },
              ],
            },
          },
        ],
        BASE_TS + 70_000,
      ),
      toolResult(
        "call-dup",
        "orchestrate",
        "Orchestrated group g: 1 starting, 1 rejected.\nAccepted:\n- right-child starting: duplicate description\nRejected:\n- [0] rejected",
        BASE_TS + 71_000,
        {
          details: {
            groupId: "g",
            accepted: [{ childId: "right-child", description: sameDescription }],
            rejected: [{ index: 0, reason: "rejected" }],
          },
        },
      ),
      toolResult(
        "call-dup-open",
        "orchestrate",
        "Orchestrated group g: 2 starting, 0 rejected.",
        BASE_TS + 72_000,
        {
          details: {
            groupId: "g",
            accepted: [
              { childId: "open-child-0", description: sameDescription },
              { childId: "open-child-1", description: sameDescription },
            ],
            rejected: [],
          },
        },
      ),
    ];
    const options = {
      toolResultMaxTokens: 5_000,
      entryIds: ["entry-dup-assistant", "entry-dup-result", "entry-dup-open-result"],
    };
    const text = formatTranscript(messages, options);

    const rejectedLine = pointerLine(
      text,
      "entry-dup-assistant.m0.b0.toolCall.orchestrate.tasks.0.task",
    );
    expect(rejectedLine).not.toContain("right-child");
    expect(rejectedLine).not.toContain("child=");
    const acceptedLine = pointerLine(
      text,
      "entry-dup-assistant.m0.b0.toolCall.orchestrate.tasks.1.task",
    );
    expect(acceptedLine).toContain("child=right-child");
    expect(
      pointerLine(text, "entry-dup-assistant.m0.b1.toolCall.orchestrate.tasks.0.task"),
    ).toContain("child=open-child-0");
    expect(
      pointerLine(text, "entry-dup-assistant.m0.b1.toolCall.orchestrate.tasks.1.task"),
    ).toContain("child=open-child-1");
  });

  it("keeps complete attributed pointers in final formatTranscript output", () => {
    const tasksFor = (count: number, length = 5_000) =>
      Array.from({ length: count }, (_, index) => ({
        task: `${String.fromCharCode(97 + (index % 26)).repeat(length)}TAIL-${index}`,
        description: `short desc ${index}`,
      }));
    const orchestrate = (count: number, id = "call-budget") =>
      assistant(
        [
          {
            type: "toolCall",
            id,
            name: "orchestrate",
            arguments: { tasks: tasksFor(count) },
          },
        ],
        BASE_TS + 80_000,
      );
    const expectedSelectors = (count: number, entry: string) =>
      Array.from({ length: count }, (_, index) => [
        `${entry}.m0.b0.toolCall.orchestrate.tasks.${index}.description`,
        `${entry}.m0.b0.toolCall.orchestrate.tasks.${index}.task`,
      ]).flat();

    const checkFinal = (
      messages: AgentMessage[],
      options: { toolResultMaxTokens: number; entryIds: string[]; maxChars: number },
      expected: string[],
    ) => {
      const text = formatTranscript(messages, options);
      const parts = collectEvidenceParts(messages, options);
      expect(text.length).toBeLessThanOrEqual(options.maxChars);
      for (const selector of pointerSelectors(text)) {
        expect(findEvidencePart(parts, selector), `unresolved pointer ${selector}`).toBeDefined();
      }
      for (const selector of expected) {
        expect(text, `missing pointer ${selector}`).toContain(`part=${selector}`);
        expect(findEvidencePart(parts, selector)).toBeDefined();
      }
      return { text, parts };
    };

    const four = checkFinal(
      [orchestrate(4)],
      { toolResultMaxTokens: 5_000, entryIds: ["entry-four"], maxChars: 9_000 },
      expectedSelectors(4, "entry-four"),
    );
    const fourTasks = four.parts.filter(
      (part) =>
        part.tool === "orchestrate" &&
        part.field.endsWith(" task") &&
        part.entryId === "entry-four",
    );
    expect(fourTasks).toHaveLength(4);
    for (const part of fourTasks) {
      expect(part.omittedChars).toBeGreaterThan(0);
      expect(part.rendered.length).toBeGreaterThan(1_000);
    }

    const thirty = checkFinal(
      [orchestrate(30)],
      { toolResultMaxTokens: 5_000, entryIds: ["entry-thirty"], maxChars: 15_000 },
      expectedSelectors(30, "entry-thirty"),
    );
    expect(thirty.text).toContain("part=entry-thirty.m0.b0.toolCall.orchestrate.tasks.29.task");
    for (const part of thirty.parts.filter(
      (entry) => entry.tool === "orchestrate" && entry.field.endsWith(" task"),
    )) {
      expect(part.omittedChars).toBeGreaterThan(0);
    }

    const withUser = checkFinal(
      [
        { role: "user", content: "u".repeat(12_000), timestamp: BASE_TS + 79_000 } as AgentMessage,
        orchestrate(4, "call-user"),
      ],
      { toolResultMaxTokens: 5_000, entryIds: ["entry-user", "entry-four-user"], maxChars: 9_000 },
      ["entry-user.m0.content", ...expectedSelectors(4, "entry-four-user")],
    );
    const userPart = findEvidencePart(withUser.parts, "entry-user.m0.content")!;
    expect(userPart.omittedChars).toBeGreaterThan(0);
    expect(userPart.rendered).toContain("chars omitted");
  });

  it("marks impossible omissions without cutting pointers", () => {
    const tasks = Array.from({ length: 30 }, (_, index) => ({
      task: `${String.fromCharCode(97 + (index % 26)).repeat(5_000)}TAIL-${index}`,
      description: `short desc ${index}`,
    }));
    const messages = [
      assistant(
        [{ type: "toolCall", id: "call-impossible", name: "orchestrate", arguments: { tasks } }],
        BASE_TS + 90_000,
      ),
    ];
    const options = {
      toolResultMaxTokens: 5_000,
      entryIds: ["entry-impossible"],
      maxChars: 9_000,
    };
    const text = formatTranscript(messages, options);
    const parts = collectEvidenceParts(messages, options);
    expect(text.length).toBeLessThanOrEqual(9_000);
    expect(text).toContain("evidence units omitted: budget");
    expect(text.split("\n").every((line) => !/\[[^\]]*$/.test(line))).toBe(true);
    for (const selector of pointerSelectors(text)) {
      expect(findEvidencePart(parts, selector), `unresolved ${selector}`).toBeDefined();
    }
    const allSelectors = Array.from({ length: 30 }, (_, index) => [
      `entry-impossible.m0.b0.toolCall.orchestrate.tasks.${index}.description`,
      `entry-impossible.m0.b0.toolCall.orchestrate.tasks.${index}.task`,
    ]).flat();
    const present = new Set(pointerSelectors(text));
    const missing = allSelectors.filter((selector) => !present.has(selector));
    expect(missing.length).toBeGreaterThan(0);
    for (const selector of missing) {
      const part = findEvidencePart(parts, selector)!;
      expect(part.pageable).toBe(true);
      expect(readEvidencePage(parts, selector, { offset: 0, limit: 100_000 })!.text).toBe(
        part.original,
      );
    }
  });
});

describe("spawn outer envelope attribution", () => {
  it("uses only the producer outer envelope and preserves structured details priority", () => {
    const messages: AgentMessage[] = [
      assistant(
        [
          {
            type: "toolCall",
            id: "call-outer-fail",
            name: "spawn",
            arguments: { task: "outer failure task" },
          },
          {
            type: "toolCall",
            id: "call-outer-success",
            name: "spawn",
            arguments: { task: "outer success task" },
          },
          {
            type: "toolCall",
            id: "call-structured",
            name: "spawn",
            arguments: { task: "structured details task" },
          },
          {
            type: "toolCall",
            id: "call-batch-nested",
            name: "spawn",
            arguments: { tasks: [{ task: "batch one" }, { task: "batch two" }] },
          },
        ],
        BASE_TS + 100_000,
      ),
      toolResult(
        "call-outer-fail",
        "spawn",
        "Minion outer-name (outer123) failed: child output:\nMinion nested-name (nested456) failed: nested boom",
        BASE_TS + 101_000,
        { isError: true },
      ),
      toolResult(
        "call-outer-success",
        "spawn",
        "Minion success-name (success789) completed.\n\nDetails:\nMinion nested-success (nested000) failed: nested failure",
        BASE_TS + 102_000,
      ),
      toolResult(
        "call-structured",
        "spawn",
        "Minion text-name (text999) failed: output mentions text child\nMinion nested-detail (nested111) failed: nested",
        BASE_TS + 103_000,
        {
          isError: true,
          details: {
            id: "detail222",
            name: "details-name",
            status: "failed",
            isBatch: false,
          },
        },
      ),
      toolResult(
        "call-batch-nested",
        "spawn",
        "Batch complete: 2 completed\n\n=== one ===\noutput includes nested failure:\nMinion nested-batch (nestedbatch) failed: child blew up",
        BASE_TS + 104_000,
      ),
    ];
    const options = {
      toolResultMaxTokens: 5_000,
      entryIds: [
        "entry-spawn-calls",
        "entry-outer-fail-result",
        "entry-outer-success-result",
        "entry-structured-result",
        "entry-batch-result",
      ],
    };
    const text = formatTranscript(messages, options);
    const parts = collectEvidenceParts(messages, options);

    const failTask = pointerLine(text, "entry-spawn-calls.m0.b0.toolCall.spawn.task");
    expect(failTask).toContain("child=outer123");
    expect(failTask).not.toContain("nested456");
    expect(findEvidencePart(parts, "entry-outer-fail-result.m0.result")!.childIds).toEqual([
      "outer123",
    ]);
    expect(text).not.toContain("child=nested456");

    const successTask = pointerLine(text, "entry-spawn-calls.m0.b1.toolCall.spawn.task");
    expect(successTask).toContain("child=success789");
    expect(successTask).not.toContain("nested000");
    expect(findEvidencePart(parts, "entry-outer-success-result.m0.result")!.childIds).toEqual([
      "success789",
    ]);
    expect(text).not.toContain("child=nested000");

    const structuredTask = pointerLine(text, "entry-spawn-calls.m0.b2.toolCall.spawn.task");
    expect(structuredTask).toContain("child=detail222");
    expect(structuredTask).not.toContain("text999");
    expect(structuredTask).not.toContain("nested111");
    expect(findEvidencePart(parts, "entry-structured-result.m0.result")!.childIds).toEqual([
      "detail222",
    ]);
    expect(text).not.toContain("child=text999");
    expect(text).not.toContain("child=nested111");

    const batchTask0 = pointerLine(text, "entry-spawn-calls.m0.b3.toolCall.spawn.tasks.0.task");
    const batchTask1 = pointerLine(text, "entry-spawn-calls.m0.b3.toolCall.spawn.tasks.1.task");
    expect(batchTask0).not.toContain("child=");
    expect(batchTask1).not.toContain("child=");
    expect(text).not.toContain("child=nestedbatch");
    expect(findEvidencePart(parts, "entry-batch-result.m0.result")!.childIds).toBeUndefined();
  });

  it("recognizes [HALTED] spawn envelopes and never binds a stopped batch id to task 0", () => {
    const messages: AgentMessage[] = [
      assistant(
        [
          {
            type: "toolCall",
            id: "call-halt-single",
            name: "spawn",
            arguments: { task: "single halted task" },
          },
          {
            type: "toolCall",
            id: "call-halt-batch",
            name: "spawn",
            arguments: { tasks: [{ task: "halt batch one" }, { task: "halt batch two" }] },
          },
        ],
        BASE_TS + 110_000,
      ),
      toolResult(
        "call-halt-single",
        "spawn",
        "[HALTED] Minion single-stop (halt111) was stopped by the user. This is intentional — do NOT retry or re-spawn.",
        BASE_TS + 111_000,
        { isError: true },
      ),
      toolResult(
        "call-halt-batch",
        "spawn",
        "[HALTED] Minion batch-stop (halt222) was stopped by the user. This is intentional — do NOT retry or re-spawn.",
        BASE_TS + 112_000,
        { isError: true },
      ),
    ];
    const options = {
      toolResultMaxTokens: 5_000,
      entryIds: ["entry-halt-calls", "entry-halt-single-result", "entry-halt-batch-result"],
    };
    const text = formatTranscript(messages, options);
    const parts = collectEvidenceParts(messages, options);

    const singleTask = pointerLine(text, "entry-halt-calls.m0.b0.toolCall.spawn.task");
    expect(singleTask).toContain("child=halt111");
    expect(findEvidencePart(parts, "entry-halt-single-result.m0.result")!.childIds).toEqual([
      "halt111",
    ]);
    expect(pointerLine(text, "entry-halt-single-result.m0.result")).toContain("child=halt111");

    const haltedBatch = findEvidencePart(parts, "entry-halt-batch-result.m0.result")!;
    expect(haltedBatch.childIds).toEqual(["halt222"]);
    expect(pointerLine(text, "entry-halt-batch-result.m0.result")).toContain("child=halt222");
    const batchTask0 = pointerLine(text, "entry-halt-calls.m0.b1.toolCall.spawn.tasks.0.task");
    const batchTask1 = pointerLine(text, "entry-halt-calls.m0.b1.toolCall.spawn.tasks.1.task");
    expect(batchTask0).not.toContain("child=");
    expect(batchTask0).not.toContain("halt222");
    expect(batchTask1).not.toContain("child=");
    expect(batchTask1).not.toContain("halt222");
  });
});
