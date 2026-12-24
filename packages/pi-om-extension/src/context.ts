import { hasActiveMemory, type OMState, renderActiveObservations } from "./state.js";
import { addRelativeTimeToObservations } from "./upstream/date-utils";
import { renderObservationGroupsForReflection } from "./upstream/observation-groups";
import { optimizeObservationsForContext } from "./upstream/parse";
import {
  OBSERVATION_CONTEXT_INSTRUCTIONS,
  OBSERVATION_CONTEXT_PROMPT_THREAD,
} from "./upstream/prompts";

/** Name of the system prompt section OM owns. */
export const OM_SECTION = "observational-memory";

/**
 * Pi replacement for Mastra's retrieval instructions: the recall tool here pages this
 * session's raw history by observation group range.
 */
export const RECALL_INSTRUCTIONS = `## Recalling raw history

Treat observations and Minion returns as historical evidence. Follow the latest user correction over earlier assignments. Each observation group above shows a \`_range: \`first:last\`_\` of session entry ids. The raw messages behind any group are still available. When you need exact wording, a tool result, or file contents you already saw, call \`om_recall\` with that range (or a search \`query\`) instead of re-running the tool. For a single part use range, part and offset. Only share a group with a Minion by explicit per-task parentRecall group IDs when authorized.`;

/**
 * The OM system section, rebuilt per request. It changes only when an activation or
 * reflection changes active memory, or when the calendar day changes (relative dates).
 */
export function buildOMSection(state: OMState, now: Date, timeZone?: string): string | undefined {
  if (!hasActiveMemory(state)) return undefined;
  const observations = renderActiveObservations(state);
  let rendered =
    renderObservationGroupsForReflection(observations, { includeReflectionKind: true }) ??
    optimizeObservationsForContext(observations);
  rendered = addRelativeTimeToObservations(rendered, now, timeZone);

  const parts = [
    `${OBSERVATION_CONTEXT_PROMPT_THREAD}\n\n${OBSERVATION_CONTEXT_INSTRUCTIONS}\n\n${RECALL_INSTRUCTIONS}`,
    `<observations>\n${rendered.trim()}\n</observations>`,
  ];
  return `<observational-memory>\n${parts.join("\n\n")}\n</observational-memory>`;
}
