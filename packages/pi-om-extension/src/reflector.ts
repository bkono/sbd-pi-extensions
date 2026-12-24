import type { Api, Model } from "@earendil-works/pi-ai";

import { completeWithFailover, type ModelAccess, modelLabel } from "./models.js";
import { countTokens } from "./tokens.js";
import {
  neutralizeObservationGroupDelimiters,
  reconcileObservationGroupsFromReflection,
  renderObservationGroupsForReflection,
  stripObservationGroups,
} from "./upstream/observation-groups";
import {
  detectDegenerateRepetition,
  parseReflectorSectionXml,
  sanitizeObservationLines,
  validateCompression,
} from "./upstream/parse";
import {
  buildReflectorSystemPrompt,
  COMPRESSION_GUIDANCE,
  type CompressionLevel,
  MAX_COMPRESSION_LEVEL,
  REFLECTION_DELEGATION_INSTRUCTIONS,
} from "./upstream/prompts";

/** Mastra starts non-Gemini reflectors at compression level 1 (getCompressionStartLevel). */
export const REFLECTION_START_LEVEL: CompressionLevel = 1;

/** Pi-specific reflector instruction; shares responsibility and group-heading rules across folds. */
export const PI_REFLECTOR_INSTRUCTION = REFLECTION_DELEGATION_INSTRUCTIONS;

export interface ReflectOutput {
  observations: string;
  observationTokens: number;
  model: string;
  level: CompressionLevel;
  failures: string[];
}

/** Mastra buildReflectorPrompt with only the observations and compression guidance. */
export function buildReflectorUserMessage(
  observations: string,
  level: CompressionLevel,
  options: { buffered?: boolean } = {},
): string {
  const rendered =
    renderObservationGroupsForReflection(observations, { includeReflectionKind: true }) ??
    stripObservationGroups(observations);
  let prompt = `## OBSERVATIONS TO REFLECT ON

${rendered}

---

Please analyze these observations and produce a refined, condensed version that will become the assistant's entire memory going forward.`;
  const guidance = COMPRESSION_GUIDANCE[level];
  if (guidance) prompt += `\n\n${guidance}`;
  if (options.buffered) prompt += "\n\nOutput <observations> every time.";
  return prompt;
}

/**
 * Reflect until the result is below `targetTokens`, escalating compression up to three
 * levels past the start (Mastra reflector-runner `call`). The last attempt is accepted
 * even if it misses the target.
 */
export async function reflect(
  registry: ModelAccess,
  candidates: readonly Model<Api>[],
  observations: string,
  targetTokens: number,
  options: {
    signal?: AbortSignal;
    timeoutMs: number;
    buffered?: boolean;
  },
): Promise<ReflectOutput> {
  const systemPrompt = buildReflectorSystemPrompt(PI_REFLECTOR_INSTRUCTION);
  const maxLevel = Math.min(MAX_COMPRESSION_LEVEL, REFLECTION_START_LEVEL + 3) as CompressionLevel;
  let best: ReflectOutput | undefined;
  for (let level = REFLECTION_START_LEVEL; level <= maxLevel; level += 1) {
    const result = await completeWithFailover(
      registry,
      candidates,
      {
        systemPrompt,
        messages: [
          {
            role: "user",
            content: buildReflectorUserMessage(observations, level as CompressionLevel, options),
            timestamp: Date.now(),
          },
        ],
      },
      options,
    );
    if (detectDegenerateRepetition(sanitizeObservationLines(result.text))) continue;
    const parsed = parseReflectorSectionXml(result.text);
    const sanitized = sanitizeObservationLines(parsed.observations || "");
    // Mastra parseReflectorOutput: keep observation-group provenance (ids and source
    // ranges) so recall still reaches the raw messages behind reflected memory.
    const reflected =
      reconcileObservationGroupsFromReflection(sanitized, observations) ??
      neutralizeObservationGroupDelimiters(sanitized);
    if (!reflected.trim()) continue;
    const output: ReflectOutput = {
      observations: reflected,
      observationTokens: countTokens(reflected),
      model: modelLabel(result.model),
      level: level as CompressionLevel,
      failures: result.failures,
    };
    if (!best || output.observationTokens < best.observationTokens) best = output;
    if (validateCompression(output.observationTokens, targetTokens)) return output;
  }
  if (best) return best;
  throw new Error("reflector produced no usable output");
}
