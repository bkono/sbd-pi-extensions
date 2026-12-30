/** Pi wake-only observation profile. All thresholds use local o200k counts. */
export interface ResolvedOMConfig {
  /** Observe threshold: pending message tokens at which buffered chunks activate. */
  messageTokens: number;
  /** Background observation interval in message tokens. */
  bufferTokens: number;
  /** Raw message tokens kept when buffered chunks activate. */
  retentionFloor: number;
  /** Legacy name: unprepared tokens that start background work at request time. */
  observationBlockAfter: number;
  /** Prior observation tokens the observer sees. */
  previousObserverTokens: number;
  /** Per-tool-result token cap in the observer transcript. */
  observerToolResultMaxTokens: number;
  /** Reflection threshold in observation tokens. */
  reflectionTokens: number;
  /** Observation tokens at which background reflection starts. */
  reflectionBufferAt: number;
  /** Observation tokens that trigger synchronous preparation. */
  reflectionBlockAfter: number;
  activateOnProviderChange: boolean;
  /** Upper bound on waiting for in-flight buffering before a blocking observation. */
  bufferWaitMs: number;
  /** Timeout for one observer or reflector model call. */
  modelCallTimeoutMs: number;
  /** Explicit `provider/model` from `PI_OM_MODEL`, tried before the automatic chain. */
  modelOverride?: string;
  disabled: boolean;
  /** Append every OM event as a JSON line to this file (`PI_OM_TRACE`). */
  tracePath?: string;
}

export function resolveConfig(env: NodeJS.ProcessEnv = process.env): ResolvedOMConfig {
  return {
    messageTokens: 100_000,
    bufferTokens: 6_000,
    retentionFloor: 2_000,
    observationBlockAfter: 60_000,
    previousObserverTokens: 1_000,
    observerToolResultMaxTokens: 5_000,
    reflectionTokens: 40_000,
    reflectionBufferAt: 20_000,
    reflectionBlockAfter: 44_000,
    activateOnProviderChange: true,
    bufferWaitMs: 60_000,
    modelCallTimeoutMs: 120_000,
    modelOverride: env.PI_OM_MODEL?.trim() || undefined,
    disabled: env.PI_OM_DISABLE === "1",
    tracePath: env.PI_OM_TRACE?.trim() || undefined,
  };
}
