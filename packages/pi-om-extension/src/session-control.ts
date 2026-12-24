import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import type { ResolvedOMConfig } from "./config.js";
import { type ModelAccess, resolveModelCandidates } from "./models.js";
import { hasActiveMemory, replayState } from "./state.js";

export type OMInvalidationReason = "pause" | "disable" | "switch" | "shutdown" | "branch";

/** Persisted operator choice for one Pi session. State-only; never part of model context. */
export const OM_CONTROL = "om.control";

export interface OMControlData {
  v: 1;
  sessionId: string;
  enabled: boolean;
}

export interface ExplicitOMChoice {
  enabled: boolean;
  entryId?: string;
}

export function controlEntry(sessionId: string, enabled: boolean): OMControlData {
  return { v: 1, sessionId, enabled };
}

/**
 * The latest explicit choice matching this session ID, across all session entries.
 * A fork or clone gets a new session ID, so copied control entries do not enable it.
 * Reading all entries preserves the choice when /tree moves to an earlier leaf.
 */
export function readExplicitChoice(
  entries: readonly SessionEntry[],
  sessionId: string,
): ExplicitOMChoice {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.type !== "custom" || entry.customType !== OM_CONTROL) continue;
    const data = entry.data as Partial<OMControlData> | undefined;
    if (
      !data ||
      data.v !== 1 ||
      data.sessionId !== sessionId ||
      typeof data.enabled !== "boolean"
    ) {
      continue;
    }
    return { enabled: data.enabled, entryId: entry.id };
  }
  return { enabled: false };
}

/**
 * Published memory or genuine branch-local OM omission evidence. A generic context edit
 * from another extension or the user is not OM publication: removal/replacement must target
 * an entry covered by an activated OM chunk, using the null omission OM itself writes.
 */
export function hasPublishedMemory(branch: readonly SessionEntry[]): boolean {
  let hasOMEntry = false;
  for (const entry of branch) {
    if (entry.type !== "custom") continue;
    if (
      entry.customType === "om.chunk" ||
      entry.customType === "om.activation" ||
      entry.customType === "om.reflection"
    ) {
      hasOMEntry = true;
      break;
    }
  }
  if (!hasOMEntry) return false;
  const state = replayState(branch);
  if (hasActiveMemory(state)) return true;
  return branch.some(
    (entry) =>
      entry.type === "context_edit" &&
      entry.replacement === null &&
      state.observedEntryIds.has(entry.targetId),
  );
}

export type OMModeKind = "off" | "paused" | "active";
export type OMModeReason = "active" | "fresh" | "paused" | "disabled" | "no-observer";

export function isOMDisabled(
  config: Pick<ResolvedOMConfig, "disabled">,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return config.disabled || env.PI_OM_DISABLE === "1";
}

export interface EffectiveModeInputs {
  sessionId: string;
  entries: readonly SessionEntry[];
  branch: readonly SessionEntry[];
  config: Pick<ResolvedOMConfig, "disabled" | "modelOverride">;
  registry: ModelAccess;
  env?: NodeJS.ProcessEnv;
}

/** Shared effective-mode derivation for the runtime, recall tool and lifecycle hook. */
export function effectiveModeFromSession(input: EffectiveModeInputs): EffectiveOM {
  const disabled = isOMDisabled(input.config, input.env ?? process.env);
  const choice = readExplicitChoice(input.entries, input.sessionId);
  return deriveEffectiveMode({
    desired: choice.enabled,
    published: hasPublishedMemory(input.branch),
    disabled,
    observerAvailable:
      !disabled && resolveModelCandidates(input.registry, input.config.modelOverride).length > 0,
  });
}

export interface EffectiveOM {
  kind: OMModeKind;
  desired: boolean;
  published: boolean;
  disabled: boolean;
  observerAvailable: boolean;
  /** Recall tool may be exposed and executed. */
  recall: boolean;
  /** OM may run observers, reflections, activations, edits and compaction. */
  canWork: boolean;
  reason: OMModeReason;
}

export function deriveEffectiveMode(input: {
  desired: boolean;
  published: boolean;
  disabled: boolean;
  observerAvailable: boolean;
}): EffectiveOM {
  const { desired, published, disabled, observerAvailable } = input;
  const canWork = desired && !disabled && observerAvailable;
  if (canWork) {
    return {
      kind: "active",
      desired,
      published,
      disabled,
      observerAvailable,
      recall: true,
      canWork: true,
      reason: "active",
    };
  }
  const kind: OMModeKind = published ? "paused" : "off";
  const reason: OMModeReason = disabled
    ? "disabled"
    : desired && !observerAvailable
      ? "no-observer"
      : kind === "paused"
        ? "paused"
        : "fresh";
  return {
    kind,
    desired,
    published,
    disabled,
    observerAvailable,
    recall: published,
    canWork: false,
    reason,
  };
}

export function modeLabel(mode: EffectiveOM): string {
  if (mode.kind === "active") return "active";
  const suffix = mode.disabled
    ? "disabled by PI_OM_DISABLE"
    : mode.reason === "no-observer"
      ? "no observer model"
      : mode.kind === "paused"
        ? "read-only"
        : "fresh";
  return `${mode.kind} · ${suffix}`;
}

export function recallUnavailableReason(mode: EffectiveOM): string {
  if (mode.kind === "off") {
    if (mode.disabled) return "disabled by PI_OM_DISABLE";
    if (mode.reason === "no-observer") return "no observer model is available";
    return "observational memory is off for this session";
  }
  return "observational memory is unavailable";
}
