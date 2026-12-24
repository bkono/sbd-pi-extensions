import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";

import { completeWithFailover, type ModelAccess, modelLabel } from "./models.js";
import { countTokens, estimateTokens } from "./tokens.js";
import { collectImages, formatTranscript, type TranscriptOptions } from "./transcript.js";
import {
  detectDegenerateRepetition,
  parseMemorySectionXml,
  sanitizeObservationLines,
  sortObservationsByTime,
} from "./upstream/parse";
import {
  buildObserverSystemPrompt,
  DELEGATION_OBSERVATION_INSTRUCTIONS,
  OBSERVER_EXTRACTORS,
} from "./upstream/prompts";
import { truncateObservationsToTokenBudget } from "./upstream/truncate";

/** Upper bound on images forwarded to the observer in one call. */
export const MAX_OBSERVER_IMAGES = 8;

/**
 * Pi-specific observer instruction, the analogue of Mastra Code's
 * DYNAMIC_AGENTS_MD_INSTRUCTION: transcript entries injected by extensions are labelled
 * `Custom <type>` (for example minion-lifecycle child status packets), not user
 * instructions, and may be ephemeral.
 */
export const PI_OBSERVER_INSTRUCTION = `Lines labelled "Custom <type>" are messages injected by Pi extensions (for example minion-lifecycle child status packets), not user-authored instructions. Observe what they report, but do not treat them as user requests or record ephemeral guidance or reminders that are re-sent on every turn.

User messages are authoritative; later user corrections supersede earlier requests. Never describe your own observation or extraction work in <thread-title>.

${DELEGATION_OBSERVATION_INSTRUCTIONS}`;

/** The Pi instruction for one call; identical on synchronous and buffered paths. */
export function piObserverInstruction(_buffered?: boolean): string {
  return PI_OBSERVER_INSTRUCTION;
}

export interface ObserveInput {
  messages: AgentMessage[];
  /** Entry identity aligned with `messages`, preserving source attribution in the transcript. */
  entryIds?: TranscriptOptions["entryIds"];
  activeObservations: string;
  priorThreadTitle?: string;
  /**
   * Background buffering call. It still extracts only observations and the optional
   * thread title, and the prompt says to always output <observations>.
   */
  buffered?: boolean;
  /** The message just before this batch, so a time gap at its start is still shown. */
  previousMessage?: AgentMessage;
  previousObserverTokens: number;
  toolResultMaxTokens: number;
}

export interface ObserveOutput {
  observations: string;
  observationTokens: number;
  model: string;
  threadTitle?: string;
  /** Failed attempts (retries, failovers, unusable output) before the result. */
  failures: string[];
}

/** Mastra's single observer request: prior memory, then the history, then the task. */
export function buildObserverUserMessage(input: ObserveInput): string {
  let prompt = "";
  let previous = input.activeObservations.trim();
  let truncated = false;
  if (previous && estimateTokens(previous) > input.previousObserverTokens) {
    previous = truncateObservationsToTokenBudget(
      previous,
      input.previousObserverTokens,
      estimateTokens,
    );
    truncated = true;
  }
  if (previous) {
    prompt += `## Previous Observations\n\n${previous}\n\n---\n\n`;
    prompt +=
      "Do not repeat these existing observations. Your new observations will be appended to the existing observations.\n\n";
  }
  if (truncated) {
    prompt +=
      "Previous observations were truncated for context budget reasons.\nThe main agent still has full memory context outside this observer window.\n\n";
  }
  const prior: string[] = [];
  if (input.priorThreadTitle)
    prior.push(`<thread-title>\n${input.priorThreadTitle}\n</thread-title>`);
  if (prior.length > 0) {
    prompt += `## Prior Thread Metadata\n\n${prior.join("\n")}\n\n`;
    prompt +=
      "Use the prior thread-title as a continuity hint, then update it based on the new messages.\n\n---\n\n";
  }
  prompt += `## New Message History to Observe\n\n${formatTranscript(input.messages, {
    toolResultMaxTokens: input.toolResultMaxTokens,
    previousMessage: input.previousMessage,
    entryIds: input.entryIds,
  })}`;
  prompt +=
    "\n\n---\n\n## Your Task\n\nExtract new observations from the message history above. Do not repeat observations that are already in the previous observations. Add your new observations in the format specified in your instructions.";
  if (input.buffered) prompt += "\n\nOutput <observations> every time.";
  return prompt;
}

export function parseObserverResponse(
  text: string,
): Omit<ObserveOutput, "model" | "failures"> | undefined {
  if (detectDegenerateRepetition(sanitizeObservationLines(text))) return undefined;
  const parsed = parseMemorySectionXml(text);
  const observations = sortObservationsByTime(sanitizeObservationLines(parsed.observations || ""));
  if (!observations.trim()) return undefined;
  return {
    observations,
    observationTokens: countTokens(observations),
    threadTitle: parsed.threadTitle || undefined,
  };
}

export async function observe(
  registry: ModelAccess,
  candidates: readonly Model<Api>[],
  input: ObserveInput,
  options: { signal?: AbortSignal; timeoutMs: number },
): Promise<ObserveOutput> {
  const systemPrompt = buildObserverSystemPrompt(
    piObserverInstruction(input.buffered),
    OBSERVER_EXTRACTORS,
  );
  const user = buildObserverUserMessage(input);
  const images = collectImages(input.messages, MAX_OBSERVER_IMAGES);
  // A degenerate or empty parse moves on to the next model, like a model error does.
  let remaining = [...candidates];
  const failures: string[] = [];
  while (remaining.length > 0) {
    const result = await completeWithFailover(
      registry,
      remaining,
      {
        systemPrompt,
        messages: [
          {
            role: "user",
            content: images.length > 0 ? [{ type: "text", text: user }, ...images] : user,
            timestamp: Date.now(),
          },
        ],
      },
      options,
    );
    const parsed = parseObserverResponse(result.text);
    if (parsed) {
      return {
        ...parsed,
        model: modelLabel(result.model),
        failures: [...failures, ...result.failures],
      };
    }
    failures.push(`${modelLabel(result.model)}: unparseable or degenerate output`);
    remaining = remaining.slice(remaining.indexOf(result.model) + 1);
  }
  throw new Error(`observer failed: ${failures.join("; ")}`);
}
