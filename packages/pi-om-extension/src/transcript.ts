import type { AgentMessage } from "@earendil-works/pi-agent-core";

import {
  type EvidenceRenderOptions,
  isVisibleEvidenceValue,
  renderEvidence,
} from "./evidence-parts.js";

export {
  formatToolArguments,
  messageEndTime,
  temporalGapText,
  truncateByChars,
  truncateByTokens,
} from "./evidence-parts.js";

/**
 * Renders Pi messages as the observer transcript, in Mastra's observer format:
 * a `Mon D YYYY:` header per day, then `Role (h:mm AM): body` lines, with tool calls and
 * results on their own timed lines. The shared evidence renderer supplies attribution,
 * redaction, budgeted briefs and source pages.
 */
export type TranscriptOptions = EvidenceRenderOptions;

/** Whether a message is something the observer should see. */
export function isObservableMessage(message: AgentMessage): boolean {
  const role = (message as { role?: string }).role;
  if (role === "bashExecution")
    return !(message as { excludeFromContext?: boolean }).excludeFromContext;
  return (
    role === "user" ||
    role === "assistant" ||
    role === "toolResult" ||
    role === "custom" ||
    role === "bashExecution"
  );
}

export function formatTranscript(
  messages: readonly AgentMessage[],
  options: TranscriptOptions,
): string {
  return renderEvidence(messages, options).text;
}

export interface TranscriptImage {
  type: "image";
  data: string;
  mimeType: string;
}

/**
 * Images in transcript order, matching the `[Image #n]` placeholders. Mastra forwards
 * attachments to observers that accept them (observeAttachments 'auto').
 */
export function collectImages(messages: readonly AgentMessage[], limit: number): TranscriptImage[] {
  const out: TranscriptImage[] = [];
  for (const message of messages) {
    if (!isVisibleEvidenceValue(message)) continue;
    const m = message as { role?: string; content?: unknown };
    if (m.role !== "user" && m.role !== "toolResult" && m.role !== "custom") continue;
    if (!Array.isArray(m.content)) continue;
    for (const raw of m.content) {
      if (!isVisibleEvidenceValue(raw)) continue;
      const block = raw as { type?: string; data?: unknown; mimeType?: unknown };
      if (block?.type !== "image" || typeof block.data !== "string") continue;
      if (out.length >= limit) return out;
      out.push({
        type: "image",
        data: block.data,
        mimeType: String(block.mimeType ?? "image/png"),
      });
    }
  }
  return out;
}
