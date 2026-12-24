import type { AgentMessage } from "@earendil-works/pi-agent-core";

export const BASE_TS = Date.UTC(2026, 11, 23, 10, 0, 0);

export function padChars(chars: number, fill = "x"): string {
  return fill.repeat(chars);
}

export const PATH_SINGLE = `${padChars(480)} PATH-SINGLE-OWNED src/release/single.ts`;
export const PATH_BATCH_0 = `${padChars(460)} PATH-BATCH-0-OWNED src/release/batch0.ts`;
export const PATH_BATCH_1 = `${padChars(2_400)} PATH-BATCH-1-OWNED src/release/batch1.ts`;
export const PATH_FAIL = `${padChars(450)} PATH-FAIL-OWNED src/release/fail.ts`;
export const PATH_FOLLOWUP = `${padChars(500)} PATH-FOLLOWUP-ONLY src/release/batch1.ts`;

export const SHARED_MODEL = "gpt-6.1-sol";
export const SHARED_EXCLUSION = "src/secrets/**";
export const SHARED_PERMISSION = "read+edit within owned paths only";
export const SHARED_CHECK = "npm run test -w @solvedbydev/pi-om-extension";
export const SHARED_CONTRACT = "parent-visible observation-group refs only";

export const CORRECTION =
  "CORRECTION: keep the billing migration read-only and never edit src/billing/**";

export function briefSingle(): string {
  return `Writer owns ${PATH_SINGLE}. Shared model=${SHARED_MODEL}; exclusion=${SHARED_EXCLUSION}; permission=${SHARED_PERMISSION}; check=${SHARED_CHECK}; contract=${SHARED_CONTRACT}.`;
}

export function briefBatch0(): string {
  return `Writer owns ${PATH_BATCH_0}. Reader asks revision r2; do not edit ${SHARED_EXCLUSION}.`;
}

export function briefBatch1(): string {
  return `Writer owns ${PATH_BATCH_1}. Reader question: is revision r7 ready?`;
}

export function briefFail(): string {
  return `Writer owns ${PATH_FAIL}.`;
}

export function followUpBody(): string {
  return `Follow-up only change: stop editing the old path and own ${PATH_FOLLOWUP}.`;
}

export function lifecycleText(): string {
  return [
    "Orchestration update",
    "",
    "Changed:",
    "- badc0de2 completed",
    "  name: worker-two",
    "- badc0de3 failed",
    "  name: worker-three",
    "",
    "Still running:",
    "- badc0de1 running",
  ].join("\n");
}

export function lifecycleDetails(): unknown {
  return {
    seq: 1,
    changed: [
      { childId: "badc0de2", eventClass: "completed" },
      { childId: "badc0de3", eventClass: "failed" },
    ],
    stillRunning: [{ childId: "badc0de1" }],
  };
}

export function fixtureAssistant(content: unknown[], timestamp: number): AgentMessage {
  return {
    role: "assistant",
    content,
    api: "openai-responses",
    provider: "openai-codex",
    model: SHARED_MODEL,
    stopReason: "toolUse",
    timestamp,
  } as unknown as AgentMessage;
}

export function fixtureToolResult(
  toolCallId: string,
  toolName: string,
  content: string,
  timestamp: number,
  options: { isError?: boolean; details?: unknown } = {},
): AgentMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text: content }],
    isError: options.isError ?? false,
    details: options.details,
    timestamp,
  } as unknown as AgentMessage;
}

export function fixtureCustom(
  customType: string,
  content: string,
  timestamp: number,
  details?: unknown,
): AgentMessage {
  return {
    role: "custom",
    customType,
    content: [{ type: "text", text: content }],
    display: true,
    details,
    timestamp,
  } as unknown as AgentMessage;
}

export function delegationAssistantMessage(timestamp = BASE_TS + 1_000): AgentMessage {
  return fixtureAssistant(
    [
      { type: "text", text: "Dispatching release ownership with explicit shared contracts." },
      {
        type: "toolCall",
        id: "call-single",
        name: "spawn",
        arguments: { task: briefSingle(), agent: "worker" },
      },
      {
        type: "toolCall",
        id: "call-batch",
        name: "spawn",
        arguments: {
          tasks: [
            { task: briefBatch0(), agent: "worker" },
            { task: briefBatch1(), agent: "worker" },
          ],
        },
      },
      {
        type: "toolCall",
        id: "call-fail",
        name: "spawn",
        arguments: { task: briefFail(), agent: "worker" },
      },
      {
        type: "toolCall",
        id: "call-send",
        name: "send_minion_message",
        arguments: { to: "badc0de1", body: followUpBody() },
      },
    ],
    timestamp,
  );
}

/** Results are intentionally out of order relative to their calls. */
export function delegationResultMessages(): AgentMessage[] {
  return [
    fixtureToolResult(
      "call-fail",
      "spawn",
      "Minion fail-minion (deadbeef) failed: permission denied",
      BASE_TS + 2_000,
      {
        isError: true,
        details: { id: "deadbeef", name: "fail-minion", status: "failed", isBatch: false },
      },
    ),
    fixtureToolResult(
      "call-batch",
      "spawn",
      "Batch complete: 1 completed, 1 failed",
      BASE_TS + 3_000,
      {
        details: {
          isBatch: true,
          minions: [
            { id: "badc0de2", task: briefBatch0(), name: "one", status: "completed" },
            { id: "badc0de3", task: briefBatch1(), name: "two", status: "failed" },
          ],
        },
      },
    ),
    fixtureToolResult(
      "call-single",
      "spawn",
      "Minion minion-one (badc0de1) completed.\n\nDone.",
      BASE_TS + 4_000,
      {
        details: { id: "badc0de1", name: "minion-one", status: "completed", isBatch: false },
      },
    ),
    fixtureToolResult("call-send", "send_minion_message", "Sent to badc0de1.", BASE_TS + 5_000, {
      details: { status: "queued", to: "badc0de1", from: "parent" },
    }),
  ];
}

export function attributedDelegationFixture(): {
  messages: AgentMessage[];
  entryIds: string[];
} {
  return {
    messages: [
      {
        role: "user",
        content: "Coordinate release verification and respect shared exclusions.",
        timestamp: BASE_TS,
      } as AgentMessage,
      delegationAssistantMessage(),
      ...delegationResultMessages(),
      fixtureCustom("minion-lifecycle", lifecycleText(), BASE_TS + 6_000, lifecycleDetails()),
    ],
    entryIds: [
      "entry-user",
      "entry-calls",
      "entry-result-fail",
      "entry-result-batch",
      "entry-result-single",
      "entry-result-send",
      "entry-lifecycle",
    ],
  };
}

/** Deterministic observer output with concise ownership and lifecycle attribution. */
export function delegationObservationText(index = 0): string {
  return `<observations>
Date: Dec 23, 2026
* 🔴 (10:00) Coordination batch ${index}: writer badc0de1 owns PATH-SINGLE-OWNED src/release/single.ts; writer badc0de2 owns PATH-BATCH-0-OWNED src/release/batch0.ts; writer badc0de3 owns PATH-BATCH-1-OWNED src/release/batch1.ts.
* 🔴 (10:01) Shared contract: model ${SHARED_MODEL}; exclusion ${SHARED_EXCLUSION}; permission ${SHARED_PERMISSION}; check ${SHARED_CHECK}; contract ${SHARED_CONTRACT}; owner parent.
* 🟡 (10:02) Follow-up only change to badc0de1: PATH-FOLLOWUP-ONLY src/release/batch1.ts.
* 🟡 (10:03) Failed dispatch deadbeef (permission denied) owns PATH-FAIL-OWNED; lifecycle reports badc0de2 completed, badc0de3 failed, badc0de1 running (not a user instruction).
</observations>`;
}

const GROUP_HEADING = /^## Group `([^`\s"<>,]+)`(?:\n_kind: reflection_)?\n_range: `([^`]*)`_\n?/gm;

/**
 * Deterministic reflector fixture: preserves every input group heading exactly once,
 * reorders only when asked, and keeps concise ownership/responsibility lines.
 */
export function reflectionResponseForPrompt(
  prompt: string,
  options: { reorder?: boolean; mergeFirstTwo?: boolean; forgeId?: string; omitIds?: boolean } = {},
): string {
  const sections: { id: string; range: string; body: string }[] = [];
  const matches = [...prompt.matchAll(GROUP_HEADING)];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index]!;
    const start = (match.index ?? 0) + match[0].length;
    const end =
      index + 1 < matches.length ? (matches[index + 1]!.index ?? prompt.length) : prompt.length;
    const rawBody = prompt.slice(start, end).split(/\n---\n/)[0] ?? "";
    const kept = rawBody
      .split("\n")
      .map((line) => line.trim())
      .filter((line) =>
        /PATH-|CORRECTION|Shared contract|lifecycle|Failed dispatch|Follow-up only change/.test(
          line,
        ),
      )
      .map((line) => (line.startsWith("*") ? line : `* 🔴 (10:00) ${line}`));
    const body =
      kept.length > 0 ? kept.join("\n") : `* 🟡 (10:00) Condensed observation group ${match[1]}`;
    sections.push({ id: match[1]!, range: match[2]!, body });
  }
  let output = sections.map(
    (section) => `## Group \`${section.id}\`\n_range: \`${section.range}\`_\n\n${section.body}`,
  );
  if (options.mergeFirstTwo && output.length >= 2) {
    const mergedId = `${sections[0]!.id},${sections[1]!.id}`;
    output = [
      `## Group \`${mergedId}\`\n_range: \`${sections[0]!.range}\`_\n\n${sections[0]!.body}\n${sections[1]!.body}`,
      ...output.slice(2),
    ];
  }
  if (options.forgeId) {
    output = [
      `## Group \`${options.forgeId}\`\n_range: \`fake:fake\`_\n\n* 🔴 (10:00) Invented provenance`,
      ...output,
    ];
  }
  if (options.reorder) output = [...output].reverse();
  if (options.omitIds) {
    return `<observations>\n${sections
      .map((section) => section.body.replace(/^/gm, ""))
      .join("\n")}\n</observations>`;
  }
  return `<observations>\n${output.join("\n\n")}\n</observations>`;
}
