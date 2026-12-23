import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import type { OMEvent, SessionOM } from "./runtime.js";
import { modeLabel } from "./session-control.js";
import {
  type ActivationData,
  type ChunkData,
  OM_ACTIVATION,
  OM_REFLECTION,
  type ReflectionData,
} from "./state.js";

function k(tokens: number): string {
  return tokens < 1_000 ? `${tokens}` : `${(tokens / 1_000).toFixed(1)}k`;
}

function activationTokens(tokens: number): string {
  if (tokens === 0) return "0";
  const thousands = tokens / 1_000;
  return thousands % 1 === 0 ? `${thousands}k` : `${thousands.toFixed(1)}k`;
}

const COLLAPSED_LINES = 10;

/**
 * Transcript rendering for memory changes, after Mastra Code's om-output block: one line
 * collapsed, the observations when expanded. Chunks only render through the activation
 * that swaps them in, so background buffering never adds transcript noise.
 */
export function registerRenderers(
  pi: ExtensionAPI,
  lookupChunk: (id: string) => ChunkData | undefined,
): void {
  pi.registerEntryRenderer<ActivationData>(OM_ACTIVATION, (entry, { expanded }, theme) => {
    const data = entry.data;
    if (!data) return undefined;
    const chunks = data.chunkIds
      .map(lookupChunk)
      .filter((chunk): chunk is ChunkData => Boolean(chunk));
    const observed = chunks.reduce((total, chunk) => total + chunk.observationTokens, 0);
    const label =
      data.chunkIds.length > 1 ? `${data.chunkIds.length} observations` : "observations";
    const header = theme.fg(
      "success",
      `✓ Activated ${label}: -${activationTokens(data.messageTokens)} msg tokens, +${activationTokens(observed)} obs tokens`,
    );
    if (!expanded) return new Text(header, 0, 0);
    const body = chunks.map((chunk) => chunk.observations).join("\n\n");
    return new Text(`${header}\n${theme.fg("dim", body)}`, 0, 0);
  });

  pi.registerEntryRenderer<ReflectionData>(OM_REFLECTION, (entry, { expanded }, theme) => {
    const data = entry.data;
    if (!data) return undefined;
    const header = `${theme.fg("error", "◆ reflection")} ${theme.fg("dim", `generation ${data.generation} · ${k(data.observationTokens)} obs`)}`;
    if (!expanded) return new Text(header, 0, 0);
    const lines = data.observations.split("\n");
    const shown =
      lines.length > COLLAPSED_LINES * 4 ? [...lines.slice(0, COLLAPSED_LINES * 4), "…"] : lines;
    return new Text(`${header}\n${theme.fg("dim", shown.join("\n"))}`, 0, 0);
  });
}

function eventLine(event: OMEvent): string {
  const time = new Date(event.at).toLocaleTimeString("en-US", { hour12: false });
  const ms = event.ms !== undefined ? ` ${event.ms}ms` : "";
  return `${time} ${event.kind}${ms}${event.detail ? ` · ${event.detail}` : ""}`;
}

export function formatStatusReport(
  snapshot: ReturnType<SessionOM["snapshot"]>,
  events: readonly OMEvent[],
  ttlMs: number | undefined,
): string {
  const { state, status } = snapshot;
  const lines = [
    "Observational memory",
    `  session: ${snapshot.sessionId}`,
    `  mode: ${modeLabel(snapshot.mode)}`,
    snapshot.models.length > 0 ? `  models: ${snapshot.models.join(" → ")}` : "  models: none",
    ...(snapshot.disabledReason ? [`  blocked: ${snapshot.disabledReason}`] : []),
    `  messages: ${k(status.pendingTokens)} pending / ${k(status.threshold)} threshold / ${k(status.blockAfter)} block`,
    `  unbuffered: ${k(status.unbufferedTokens)} · buffered chunks: ${state.buffered.length}${snapshot.bufferInFlight ? " · observing…" : ""}`,
    `  memory: ${k(state.observationTokens)} obs · generation ${state.generation} · ${state.activeChunks.length} active chunks${snapshot.reflectionInFlight ? " · reflecting…" : ""}${snapshot.bufferedReflectionTokens !== undefined ? ` · reflection ready (${k(snapshot.bufferedReflectionTokens)})` : ""}`,
    `  cache TTL for activation: ${ttlMs === undefined ? "unknown" : `${Math.round(ttlMs / 60_000)}m`}`,
  ];
  if (snapshot.lastError) lines.push(`  last error: ${snapshot.lastError}`);
  if (snapshot.lastFailover) lines.push(`  last fallback: ${snapshot.lastFailover}`);
  const recent = events.slice(-12);
  if (recent.length > 0)
    lines.push("  recent:", ...recent.map((event) => `    ${eventLine(event)}`));
  return lines.join("\n");
}
