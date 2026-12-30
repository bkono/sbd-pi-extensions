import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  ProjectedSessionEntry,
  SessionBoundaryDraft,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";

import type { ResolvedOMConfig } from "./config.js";
import { buildOMSection, OM_SECTION } from "./context.js";
import {
  activatableChunks,
  type ContextUnit,
  computeStatus,
  decideReflection,
  describeUnit,
  liveBufferedChunks,
  type OMStatus,
  selectActivationCount,
  selectReflectionSlice,
  selectSafePrefix,
  shouldBuffer,
} from "./engine.js";
import { type ModelAccess, resolveModelCandidates } from "./models.js";
import { observe } from "./observer.js";
import { reflect } from "./reflector.js";
import { type DiscoveredSkill, retainSkills } from "./skills.js";
import {
  type ActivationTrigger,
  type ChunkData,
  type CompactionDetails,
  hasActiveMemory,
  OM_ACTIVATION,
  OM_CHUNK,
  OM_READY,
  OM_REFLECTION,
  type OMEntryDraft,
  type OMState,
  type ReflectionData,
  renderActiveObservations,
  renderObserverContext,
  replayState,
} from "./state.js";
import { MessageTokenCache } from "./tokens.js";
import { temporalGapText } from "./transcript.js";
import { resolveActivationTTL } from "./upstream/activation-ttl";

/** What the runtime needs from Pi for one hook invocation. */
export interface Host {
  /** Pi run at hook entry. Idle callbacks may have no active run. */
  signal?: AbortSignal;
  selected(): boolean;
  skills?: readonly DiscoveredSkill[];
  cwd?: string;
  registry: ModelAccess;
  model: Model<Api> | undefined;
  branch(): SessionEntry[];
  projection(): ProjectedSessionEntry[];
  appendEntry(customType: string, data: unknown): void;
  setStatus(text: string | undefined): void;
  getSessionName?(): string | undefined;
  setSessionName?(name: string): void;
  now(): number;
  env?: NodeJS.ProcessEnv;
}

export type OMEventKind =
  | "context"
  | "turn_end"
  | "settle"
  | "buffer"
  | "activate"
  | "block-start"
  | "block"
  | "reflect-buffer"
  | "reflect-activate"
  | "reflect-sync"
  | "compaction"
  | "tree"
  | "dropped"
  | "failover"
  | "error";

export interface OMEvent {
  kind: OMEventKind;
  at: number;
  ms?: number;
  detail?: string;
}

type BackoffKind = "buffer" | "block" | "reflect";

/**
 * `pi.events` channel for the cached-prompt-prefix contract (see {@link SessionOM.prefixSignal}).
 * pi-hashline-readmap declares the same literal; both sides test it.
 */
export const PREFIX_SIGNAL_CHANNEL = "context:prefix";

const MAX_EVENTS = 200;
const BLOCKING_BATCH_FACTOR = 2;

const BACKOFF_START_MS = 60_000;
const BACKOFF_MAX_MS = 15 * 60_000;

function newId(): string {
  return randomBytes(8).toString("hex");
}

function messageKey(message: AgentMessage): string {
  const m = message as {
    role?: string;
    timestamp?: number;
    toolCallId?: string;
    responseId?: string;
    customType?: string;
  };
  return `${m.role}|${m.timestamp}|${m.toolCallId ?? ""}|${m.responseId ?? ""}|${m.customType ?? ""}`;
}

/**
 * Mastra temporalMarkers, derived instead of persisted: for every user message that follows
 * a gap of 10 minutes or more in the branch's full history, the reminder text. Deterministic
 * from timestamps, so the request prefix stays cache-stable and pruning a predecessor never
 * fakes a gap.
 */
function temporalGaps(branch: readonly SessionEntry[]): Map<string, string> {
  const gaps = new Map<string, string>();
  let previous: AgentMessage | undefined;
  for (const entry of branch) {
    if (entry.type !== "message" && entry.type !== "custom_message") continue;
    const message =
      entry.type === "message"
        ? (entry.message as AgentMessage)
        : ({ role: "custom", timestamp: Date.parse(entry.timestamp) } as AgentMessage);
    const gap = temporalGapText(previous, message);
    if (gap) gaps.set(entry.id, gap);
    previous = message;
  }
  return gaps;
}

/**
 * The user message that started the current (or last) run. It stays raw in context while
 * newer work happens, even once observed: with it pruned mid-task the model only has the
 * continuation hint ("respond to the latest message") and a tool result, and it stops.
 * Measured in a live A/B: both this port and Mastra Code stopped right after activation
 * on a 43-step task that completes with OM off.
 */
export function protectedRequestId(entries: readonly ProjectedSessionEntry[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.messages.some((message) => (message as { role?: string }).role === "user")) {
      return entry.sourceEntry.id;
    }
  }
  return undefined;
}

function formatK(tokens: number): string {
  return tokens < 1_000 ? `${tokens}` : `${(tokens / 1_000).toFixed(1)}k`;
}

type CatchUpReason = "pressure" | "compaction";
type BlockingReason = CatchUpReason | "reflection";

// A foreground wait may adopt work started on an earlier turn. Forward
// cancellation only while it is waiting, without invalidating the session.
class Preparation {
  readonly done: Promise<void>;
  waiting = false;
  private readonly cancel = new AbortController();

  constructor(signal: AbortSignal, work: (signal: AbortSignal) => Promise<void>) {
    this.done = work(AbortSignal.any([signal, this.cancel.signal]));
  }

  async wait(signal: AbortSignal, ms: number) {
    const cancel = () => this.cancel.abort();
    if (signal.aborted) return;
    this.waiting = true;
    signal.addEventListener("abort", cancel, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]);
    } finally {
      this.waiting = false;
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
  }
}

/** One branch-relative engine. Preparation can finish anywhere; publication
 * requires a real outgoing request or a landed Pi checkpoint. */
export class SessionOM {
  private readonly tokens = new MessageTokenCache();
  private bufferOp?: Preparation;
  private reflectionOp?: Preparation;
  private wake = true;
  private abort = new AbortController();
  private disposed = false;
  private lastHost?: Host;
  private lastError?: string;
  private lastFailover?: string;
  private blocking?: { reason: BlockingReason };
  private retained?: { key: string; value: ReturnType<typeof retainSkills> };
  private sectionCache?: { key: string; section: string | undefined };
  private lastPrefixKey?: string;
  private prefixReset = false;
  private readonly backoff = new Map<BackoffKind, { until: number; ms: number }>();
  readonly events: OMEvent[] = [];

  constructor(
    readonly sessionId: string,
    private readonly config: ResolvedOMConfig,
  ) {}

  private invalidate() {
    this.abort.abort();
    this.abort = new AbortController();
    this.bufferOp = undefined;
    this.reflectionOp = undefined;
    this.blocking = undefined;
    this.backoff.clear();
    this.sectionCache = undefined;
    this.retained = undefined;
  }
  dispose() {
    this.disposed = true;
    this.invalidate();
  }
  async settled() {
    while (this.bufferOp || this.reflectionOp)
      await Promise.allSettled([this.bufferOp?.done, this.reflectionOp?.done]);
  }

  private workSignal(cancel?: AbortSignal) {
    return cancel ? AbortSignal.any([cancel, this.abort.signal]) : this.abort.signal;
  }

  onModelSelect(host: Host) {
    this.lastHost = host;
    if (!this.enabled(host)) this.invalidate();
    this.refreshStatus();
  }
  onTreeChange(host: Host) {
    this.invalidate();
    this.lastHost = host;
    this.record("tree", host.now(), host);
    this.refreshStatus();
  }
  onIdle() {
    this.wake = true;
  }
  enabled(host: Host) {
    return !this.disposed && !this.disabledReason(host);
  }
  canRead(host: Host) {
    return !this.disposed && (this.enabled(host) || hasActiveMemory(this.state(host)));
  }
  grantLifetime(host: Host) {
    const signal = this.abort.signal;
    const leaf = host.branch().at(-1)?.id;
    return () =>
      !signal.aborted &&
      this.enabled(host) &&
      !!leaf &&
      host.branch().some((entry) => entry.id === leaf);
  }

  /** Build from the effective request, preserving earlier hooks and mid-stream system patches. */
  private project(
    messages: AgentMessage[],
    host: Host,
    state: OMState,
    projection: ProjectedSessionEntry[],
    proposed = false,
  ) {
    const branch = host.branch();
    const ids = new Map<string, { id: string; message: AgentMessage }[]>();
    for (const entry of projection)
      for (const message of entry.messages) {
        const key = messageKey(message);
        const list = ids.get(key) ?? [];
        list.push({ id: entry.sourceEntry.id, message });
        ids.set(key, list);
      }
    const gaps = temporalGaps(branch);
    const visible = new Set<string>();
    const rest: AgentMessage[] = [];
    let changed = false;
    for (const message of messages.slice(1)) {
      // Pi clones the transcript, and a previous hook may have removed one
      // of several messages stamped in the same millisecond.
      const matches = ids.get(messageKey(message));
      const id =
        matches && matches.length > 1
          ? matches.splice(
              Math.max(
                0,
                matches.findIndex((m) => isDeepStrictEqual(m.message, message)),
              ),
              1,
            )[0]?.id
          : matches?.shift()?.id;
      if (id && message.role !== "system") {
        if (state.missingEdits.has(id)) {
          changed = true;
          continue;
        }
        visible.add(id);
        const gap = gaps.get(id);
        if (gap) {
          changed = true;
          rest.push({
            role: "user",
            content: `<system-reminder>${gap}</system-reminder>`,
            timestamp: message.timestamp - 1,
          });
        }
      }
      rest.push(message);
    }
    let section = this.section(state, host);
    let retained = 0;
    let missing: string[] = [];
    const prefix: AgentMessage[] = [];
    if (state.replacementId || proposed) {
      // Freeze the evidence at the replacement boundary. New reads append normally.
      const history = proposed
        ? branch
        : branch.slice(
            0,
            branch.findIndex((e) => e.id === state.replacementId),
          );
      const request = [...history]
        .reverse()
        .find((e) => e.type === "message" && e.message.role === "user");
      if (
        request?.type === "message" &&
        !visible.has(request.id) &&
        !state.independentEdits.has(request.id)
      ) {
        visible.add(request.id);
        prefix.push(request.message);
      }
      const key = proposed
        ? undefined
        : [
            state.replacementId,
            new Date(host.now()).toDateString(),
            ...history.filter((e) => visible.has(e.id)).map((e) => e.id),
            "edited",
            ...state.independentEdits,
          ].join("|");
      const skills =
        key && this.retained?.key === key
          ? this.retained.value
          : retainSkills(
              history.filter((e) => !state.independentEdits.has(e.id)),
              visible,
              host.skills ?? [],
              host.cwd ?? ".",
              this.tokens,
            );
      if (key) this.retained = { key, value: skills };
      prefix.unshift(...skills.messages);
      retained = skills.retained;
      missing = skills.missing;
      if (missing.length)
        section = `${section ?? ""}\nReload missing skills before relying on them: ${missing.join(", ")}.`;
    }
    const lead = messages[0]!;
    const head = section
      ? {
          ...lead,
          sections: { ...(lead.role === "system" ? lead.sections : {}), [OM_SECTION]: section },
        }
      : lead;
    if (prefix[0]?.role === "assistant")
      prefix.unshift({
        role: "user",
        content: "<system-reminder>Earlier skill reads from this session follow.</system-reminder>",
        timestamp: 0,
      });
    const output = changed || section || prefix.length ? [head, ...prefix, ...rest] : messages;
    return { output, retained, missing, tokens: this.tokens.visible(output) };
  }

  async onSystem(messages: AgentMessage[], host: Host): Promise<AgentMessage[] | undefined> {
    if (this.disposed || messages[0]?.role !== "system") return;
    this.lastHost = host;
    const wake = this.wake;
    this.wake = false;
    const started = host.now();
    let state = this.state(host);
    const enabled = this.enabled(host);
    if (!enabled && !hasActiveMemory(state)) {
      this.refreshStatus();
      return;
    }
    const signal = this.workSignal(host.signal);
    const projection = host.projection();
    const units = this.units(projection);
    const status = computeStatus(units, state, this.config);
    let view = this.project(messages, host, state, projection);
    if (signal.aborted) return view.output === messages ? undefined : view.output;
    const before = view.tokens;
    const window = host.model?.contextWindow;
    const budget =
      window && window > 0
        ? Math.min(200000, Math.floor(window - Math.min(window / 2, Math.max(16000, window / 5))))
        : 200000;
    const pressure = before >= budget;
    const reason = wake ? this.runStartTrigger(status, host) : undefined;
    const planned = () => {
      const current = this.state(host);
      return this.planPublication(current, units, projection, pressure ? "block" : reason, host);
    };
    if (enabled && (pressure || wake)) {
      let plan = planned();
      const preview = () => {
        if (!plan) return;
        const projected = replayState(host.branch(), [plan]);
        view = this.project(messages, host, projected, projection, true);
      };
      if (pressure) preview();
      if (pressure && view.tokens >= budget) {
        await this.catchUp(host, "pressure", signal, () => {
          plan = planned();
          preview();
          return view.tokens < budget;
        });
        if (signal.aborted || !this.enabled(host))
          return hasActiveMemory(state)
            ? this.project(messages, host, state, projection).output
            : undefined;
        plan = planned();
      }
      if (plan) {
        host.appendEntry(plan.customType, plan.data);
        state = this.state(host);
        if (plan.customType === OM_ACTIVATION)
          this.record(
            "activate",
            started,
            host,
            `${plan.data.trigger} · ${plan.data.chunkIds.length} chunks`,
          );
        if (
          plan.customType === OM_REFLECTION ||
          (plan.customType === OM_ACTIVATION && plan.data.reflection)
        )
          this.record("reflect-activate", started, host);
        view = this.project(messages, host, state, projection);
      }
    }
    if (enabled && !pressure && status.shouldCatchUp) this.startBuffer(host, signal);
    this.updateStatus(host, projection, state);
    this.record(
      "context",
      started,
      host,
      `${enabled ? "on" : "read-only"} wake=${wake} reason=${reason ?? (pressure ? "pressure" : "none")} pending=${status.pendingTokens} backlog=${status.unbufferedTokens} pressure=${pressure} input=${before}->${view.tokens} limit=${budget} headroom=${window ? `${window - before}->${window - view.tokens}` : "unknown"} skills=${view.retained} missing=${view.missing.join(",")}`,
    );
    return view.output === messages ? undefined : view.output;
  }

  private planPublication(
    state: OMState,
    units: ContextUnit[],
    entries: ProjectedSessionEntry[],
    trigger: ActivationTrigger | undefined,
    host: Host,
  ): OMEntryDraft | undefined {
    const ready = trigger ? activatableChunks(state, units) : [];
    const count =
      trigger === "block"
        ? ready.length
        : selectActivationCount(
            ready,
            computeStatus(units, state, this.config).pendingTokens,
            this.config.retentionFloor,
          );
    const chunks = ready.slice(0, count);
    const at = host.now();
    const buffered = state.prepared;
    const reflection: ReflectionData | undefined =
      buffered &&
      state.observationTokens + chunks.reduce((n, c) => n + c.observationTokens, 0) >=
        this.config.reflectionTokens
        ? {
            v: 1,
            id: newId(),
            at,
            model: buffered.model,
            generation: state.generation + 1,
            observations: buffered.observations,
            observationTokens: buffered.observationTokens,
            foldedChunkIds: [...(state.reflection?.foldedChunkIds ?? []), ...buffered.chunkIds],
            wholeFoldGroup: buffered.wholeFoldGroup,
          }
        : undefined;
    if (!chunks.length && !reflection && trigger !== "compaction") return;
    const covered = new Set([...state.observedEntryIds, ...chunks.flatMap((c) => c.entryIds)]);
    const request = protectedRequestId(entries);
    // Preserve an independently edited exchange as a unit, including parallel results.
    const edited = new Set(state.independentEdits);
    let exchange: ContextUnit[] = [];
    for (const unit of units) {
      if (unit.role === "assistant") exchange = [unit];
      else if (unit.role === "toolResult") exchange.push(unit);
      else continue;
      if (exchange.some((u) => edited.has(u.entryId)))
        for (const u of exchange) edited.add(u.entryId);
    }
    const omitIds =
      trigger === "compaction"
        ? []
        : units
            .filter(
              (u) =>
                u.observable &&
                u.entryId !== request &&
                covered.has(u.entryId) &&
                !edited.has(u.entryId) &&
                !state.missingEdits.has(u.entryId),
            )
            .map((u) => u.entryId);
    if (!chunks.length && reflection && trigger !== "compaction")
      return { customType: OM_REFLECTION, data: { ...reflection, omitIds } };
    if (!trigger) return;
    return {
      customType: OM_ACTIVATION,
      data: {
        v: 1,
        at,
        trigger,
        chunkIds: chunks.map((c) => c.id),
        messageTokens: chunks.reduce((n, c) => n + c.messageTokens, 0),
        omitIds,
        reflection,
      },
    };
  }

  private edits(entries: ProjectedSessionEntry[], host: Host): SessionBoundaryDraft[] {
    if (!this.enabled(host)) return [];
    const { missingEdits } = this.state(host);
    return entries
      .filter((e) => e.messages.length && missingEdits.has(e.sourceEntry.id))
      .map((e) => ({ type: "context_edit", targetId: e.sourceEntry.id, replacement: null }));
  }
  async onTurnEnd(
    input: { contextEntries: ProjectedSessionEntry[]; usage?: unknown },
    host: Host,
  ): Promise<SessionBoundaryDraft[]> {
    if (!this.enabled(host)) return [];
    this.lastHost = host;
    const started = host.now();
    const signal = this.workSignal(host.signal);
    if (signal.aborted) return [];
    const status = computeStatus(this.units(input.contextEntries), this.state(host), this.config);
    this.startBuffer(host, signal);
    const reflection = this.prepareReflection(host, signal);
    if (reflection) await this.whileBlocking(host, "reflection", signal, reflection);
    if (signal.aborted) return [];
    this.refreshStatus();
    this.record(
      "turn_end",
      started,
      host,
      `pending=${status.pendingTokens} backlog=${status.unbufferedTokens}${input.usage ? ` usage=${JSON.stringify(input.usage)}` : ""}`,
    );
    return this.edits(input.contextEntries, host);
  }

  onSettle(input: { contextEntries: ProjectedSessionEntry[] }, host: Host): SessionBoundaryDraft[] {
    if (!this.enabled(host)) return [];
    this.lastHost = host;
    const signal = this.workSignal(host.signal);
    if (signal.aborted) return [];
    this.startBuffer(host, signal);
    this.prepareReflection(host, signal);
    this.refreshStatus();
    return this.edits(input.contextEntries, host);
  }

  /** A proposal leaves only durable preparation. Its activation is replayed
   * exclusively from the landed compaction, even if Pi never notifies us. */
  async onCompact(host: Host, signal?: AbortSignal) {
    if (!this.enabled(host) || signal?.aborted) return;
    this.lastHost = host;
    const lifetime = this.workSignal(signal);
    const started = host.now();
    await this.catchUp(host, "compaction", lifetime);
    if (lifetime.aborted || !this.enabled(host)) return;
    const projection = host.projection();
    const units = this.units(projection);
    const plan = this.planPublication(this.state(host), units, projection, "compaction", host);
    if (plan?.customType !== OM_ACTIVATION) return;
    const branch = host.branch();
    const state = replayState(branch, [plan]);
    if (!hasActiveMemory(state)) return;
    const history = units.filter((u) => u.role !== "system" && u.role !== "compactionSummary");
    // Pi's checkpoint cuts the raw prefix itself. Never issue additional edits
    // against the kept tail, even when a large prepared chunk straddles it.
    const prefix = this.withoutRetainedTail(history, this.config);
    const stop = prefix.findIndex(
      (u) => !state.observedEntryIds.has(u.entryId) || state.independentEdits.has(u.entryId),
    );
    const cut = selectSafePrefix(stop < 0 ? prefix : prefix.slice(0, stop)).length;
    const keep = history[cut];
    if (!cut || !keep || keep.role === "toolResult") return;
    const prior = [...branch].reverse().find((e) => e.type === "compaction");
    const details: CompactionDetails = {
      observationalMemory: true,
      activation: plan.data,
    };
    if (prior?.type === "compaction") {
      const previous = prior.details as CompactionDetails | undefined;
      details.nativeSummaryId = previous?.observationalMemory ? previous.nativeSummaryId : prior.id;
    }
    const native = branch.find((e) => e.id === details.nativeSummaryId);
    if (details.nativeSummaryId && native?.type !== "compaction") return;
    this.record("compaction", started, host);
    return {
      firstKeptEntryId: keep.entryId,
      details,
      summary: `Earlier conversation is preserved in observational memory. Use om_recall for sources. Checkpoint ${newId()}.${native?.type === "compaction" ? `\n\nPrior Pi summary:\n${native.summary}` : ""}`,
    };
  }

  onCompacted(host: Host) {
    this.prefixReset = true;
    this.lastHost = host;
    this.refreshStatus();
  }
  /** Report movement after the final outgoing request decision. */
  prefixSignal(host: Host): { moved: boolean } | undefined {
    if (this.disposed) return undefined;
    const model = host.model ? `${host.model.provider}/${host.model.id}` : "";
    const key = `${this.section(this.state(host), host) ?? ""}\u0000${model}`;
    const moved =
      this.prefixReset || (this.lastPrefixKey !== undefined && key !== this.lastPrefixKey);
    this.prefixReset = false;
    this.lastPrefixKey = key;
    if (this.disabledReason(host)) return undefined;
    return { moved };
  }

  // ---------------------------------------------------------------------------
  // Status for UI, tools and tests
  // ---------------------------------------------------------------------------

  snapshot(host: Host): {
    state: OMState;
    status: OMStatus & {
      /** @deprecated Use shouldCatchUp. Backlog alone no longer blocks. */
      mustBlock: boolean;
    };
    bufferInFlight: boolean;
    reflectionInFlight: boolean;
    bufferedReflectionTokens?: number;
    models: string[];
    disabledReason?: string;
    lastError?: string;
    lastFailover?: string;
  } {
    const state = this.state(host);
    const status = computeStatus(this.units(host.projection()), state, this.config);
    return {
      state,
      status: { ...status, mustBlock: status.shouldCatchUp },
      bufferInFlight: Boolean(this.bufferOp),
      reflectionInFlight: Boolean(this.reflectionOp),
      bufferedReflectionTokens: state.prepared?.observationTokens,
      models: this.models(host).map((model) => `${model.provider}/${model.id}`),
      disabledReason: this.disabledReason(host),
      lastError: this.lastError,
      lastFailover: this.lastFailover,
    };
  }

  /** Lifetime of the cache the main model writes (Pi getPromptCacheTtlMs, then Mastra's table). */
  cacheTtlMs(host: Host): number | undefined {
    const model = host.model;
    if (!model) return undefined;
    const env = host.env ?? process.env;
    const retention = env.PI_CACHE_RETENTION === "long" ? "long" : "short";
    const seconds = (model as { promptCache?: Partial<Record<"short" | "long", number>> })
      .promptCache?.[retention];
    if (seconds !== undefined) return seconds * 1_000;
    return resolveActivationTTL("auto", { provider: model.provider, modelId: model.id });
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private disabledReason(host: Host): string | undefined {
    if (!host.selected()) return "off for this session";
    if (this.config.disabled || (host.env ?? process.env).PI_OM_DISABLE === "1")
      return "disabled by PI_OM_DISABLE";
    if (resolveModelCandidates(host.registry, this.config.modelOverride).length === 0) {
      return "no observer model: sign in to Codex or Anthropic, or set PI_OM_MODEL=provider/model";
    }
    return undefined;
  }

  /** Observer/reflector models; empty when OM may not start new model work. */
  private models(host: Host): Model<Api>[] {
    if (!host.selected() || this.config.disabled || (host.env ?? process.env).PI_OM_DISABLE === "1")
      return [];
    return resolveModelCandidates(host.registry, this.config.modelOverride);
  }

  private state(host: Host): OMState {
    return replayState(host.branch());
  }

  /**
   * Context units in order. An entry counts as read once the model has produced a response
   * after it: everything before the newest assistant message, plus assistant output itself.
   * This is structural, so it survives restarts and aborted runs.
   */
  private units(entries: readonly ProjectedSessionEntry[]): ContextUnit[] {
    const visible = entries.filter((entry) => entry.messages.length > 0);
    let lastAssistant = -1;
    visible.forEach((entry, index) => {
      if (entry.messages.some((m) => (m as { role?: string }).role === "assistant")) {
        lastAssistant = index;
      }
    });
    return visible.map((entry, index) => {
      const role = (entry.messages[0] as { role?: string }).role;
      return describeUnit(
        entry.sourceEntry.id,
        entry.sourceEntry.type,
        entry.messages,
        this.tokens.count(entry.messages),
        role === "assistant" || index < lastAssistant,
      );
    });
  }

  /** Everything the OM section renders from; the section is byte-stable while it holds. */
  private sectionKey(state: OMState, now: Date): string {
    return [state.activated.join(","), state.reflection?.id ?? "", now.toDateString()].join("|");
  }

  private section(state: OMState, host: Host): string | undefined {
    const now = new Date(host.now());
    const key = this.sectionKey(state, now);
    if (this.sectionCache?.key === key) return this.sectionCache.section;
    const section = buildOMSection(state, now);
    this.sectionCache = { key, section };
    return section;
  }

  private backedOff(kind: BackoffKind, host: Host): boolean {
    const entry = this.backoff.get(kind);
    return entry !== undefined && host.now() < entry.until;
  }

  private bumpBackoff(kind: BackoffKind, host: Host): void {
    const previous = this.backoff.get(kind);
    const ms = previous ? Math.min(previous.ms * 2, BACKOFF_MAX_MS) : BACKOFF_START_MS;
    this.backoff.set(kind, { until: host.now() + ms, ms });
  }

  /** Mastra `activate({ checkThreshold: true })`: provider change, cache TTL, or threshold. */
  private runStartTrigger(status: OMStatus, host: Host): ActivationTrigger | undefined {
    const branch = host.branch();
    let lastAssistant: { provider?: string; timestamp?: number } | undefined;
    let lastWarm = 0;
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index]!;
      if (!lastAssistant && entry.type === "message") {
        const message = entry.message as { role?: string; provider?: string; timestamp?: number };
        if (message.role === "assistant") lastAssistant = message;
      }
      if (
        !lastWarm &&
        entry.type === "usage" &&
        (entry as { kind?: string }).kind === "cache_warm"
      ) {
        lastWarm = Date.parse(entry.timestamp);
      }
      if (lastAssistant && lastWarm) break;
    }
    if (
      this.config.activateOnProviderChange &&
      lastAssistant?.provider &&
      host.model?.provider &&
      lastAssistant.provider !== host.model.provider
    ) {
      return "provider_change";
    }
    const lastActivityAt = Math.max(lastAssistant?.timestamp ?? 0, lastWarm);
    const ttl = this.cacheTtlMs(host);
    if (lastActivityAt > 0 && ttl !== undefined && host.now() - lastActivityAt >= ttl) return "ttl";
    if (status.shouldObserve) return "threshold";
    return undefined;
  }

  private async observeChunk(
    units: readonly ContextUnit[],
    state: OMState,
    host: Host,
    candidates: Model<Api>[],
    options: { buffered: boolean; signal: AbortSignal },
  ): Promise<ChunkData> {
    const result = await observe(
      host.registry,
      candidates,
      {
        entryIds: units.flatMap((unit) => unit.messages.map(() => unit.entryId)),
        messages: units.flatMap((unit) => unit.messages),
        activeObservations: renderObserverContext(
          state,
          liveBufferedChunks(state, this.units(host.projection())),
        ),
        priorThreadTitle: host.getSessionName?.(),
        buffered: options.buffered,
        previousMessage: this.predecessor(host, units[0]?.entryId),
        previousObserverTokens: this.config.previousObserverTokens,
        toolResultMaxTokens: this.config.observerToolResultMaxTokens,
      },
      {
        signal: options.signal,
        timeoutMs: this.config.modelCallTimeoutMs,
      },
    );
    options.signal.throwIfAborted();
    if (result.failures.length > 0) this.recordFailover(host, result.failures, result.model);
    else this.lastFailover = undefined;
    const entryIds = units.map((unit) => unit.entryId);
    return {
      v: 1,
      id: newId(),
      observations: result.observations,
      observationTokens: result.observationTokens,
      messageTokens: units.reduce((total, unit) => total + unit.tokens, 0),
      entryIds,
      range: `${entryIds[0]}:${entryIds.at(-1)}`,
      createdAt: host.now(),
      model: result.model,
      threadTitle: result.threadTitle,
    };
  }

  /**
   * Mastra Code threadTitle: apply the observer's title as the session name, unless the
   * session has a name OM did not set (the user named it, which pins it).
   */
  private maybeApplyTitle(host: Host, chunk: ChunkData): void {
    const title = chunk.threadTitle?.trim();
    if (!title || title.length < 3 || !host.setSessionName) return;
    const current = host.getSessionName?.()?.trim();
    if (current === title) return;
    if (current) {
      const omTitles = new Set(
        [...this.state(host).chunks.values()].map((c) => c.threadTitle?.trim()).filter(Boolean),
      );
      if (!omTitles.has(current)) return;
    }
    host.setSessionName(title);
  }

  private startBuffer(host: Host, signal: AbortSignal) {
    if (this.bufferOp || this.backedOff("buffer", host) || this.backedOff("block", host)) return;
    this.startDrain(host, "background", signal);
  }

  private startDrain(
    host: Host,
    kind: "background" | CatchUpReason,
    signal: AbortSignal,
    relieved?: () => boolean,
  ) {
    const op = new Preparation(signal, (active) =>
      this.drain(host, kind, active, relieved).finally(() => {
        if (this.bufferOp === op) this.bufferOp = undefined;
        this.refreshStatus();
      }),
    );
    this.bufferOp = op;
    return op.done;
  }

  private async whileBlocking(
    host: Host,
    reason: BlockingReason,
    signal: AbortSignal,
    work: () => Promise<void>,
  ) {
    const started = host.now();
    const wait = { reason };
    this.blocking = wait;
    this.record("block-start", started, host, reason);
    this.refreshStatus();
    try {
      await work();
    } finally {
      if (this.blocking === wait) this.blocking = undefined;
      this.refreshStatus();
      this.record("block", started, host, signal.aborted ? `${reason} cancelled` : reason);
    }
  }

  private async catchUp(
    host: Host,
    kind: CatchUpReason,
    signal: AbortSignal,
    relieved?: () => boolean,
  ) {
    if (this.backedOff("block", host) || signal.aborted) return;
    await this.whileBlocking(host, kind, signal, async () => {
      // The background writer yields after its current batch. Remeasure
      // before spending another call or waiting for unrelated history.
      if (this.bufferOp) {
        await this.bufferOp.wait(signal, this.config.bufferWaitMs);
        if (signal.aborted || this.bufferOp || relieved?.()) return;
      }
      if (this.enabled(host)) await this.startDrain(host, kind, signal, relieved);
    });
  }

  /** One ordered writer. Each iteration must cover at least one more live
   * entry. A late result can never extend a different branch or selection. */
  private async drain(
    host: Host,
    kind: "background" | CatchUpReason,
    signal: AbortSignal,
    relieved?: () => boolean,
  ) {
    const background = kind === "background";
    const key = background ? "buffer" : "block";
    try {
      while (!signal.aborted && this.enabled(host)) {
        const state = this.state(host);
        const units = this.units(host.projection());
        const status = computeStatus(units, state, this.config);
        if (background && !shouldBuffer(status, this.config)) break;
        let remaining = background ? status.unbuffered : status.unbuffered.filter((u) => u.read);
        if (kind === "compaction") remaining = this.withoutRetainedTail(remaining, this.config);
        const batch = this.nextBatch(selectSafePrefix(remaining));
        if (!batch?.length) break;
        const started = host.now();
        const chunk = await this.observeChunk(batch, state, host, this.models(host), {
          buffered: background,
          signal,
        });
        if (signal.aborted || !this.enabled(host)) {
          this.record("dropped", started, host, "stale preparation");
          break;
        }
        const available = new Set(
          computeStatus(
            this.units(host.projection()),
            this.state(host),
            this.config,
          ).unbuffered.map((u) => u.entryId),
        );
        if (!chunk.entryIds.every((id) => available.has(id))) break;
        host.appendEntry(OM_CHUNK, chunk);
        if (!this.state(host).chunks.has(chunk.id)) break;
        this.maybeApplyTitle(host, chunk);
        this.lastError = undefined;
        this.backoff.delete(key);
        this.record(
          "buffer",
          started,
          host,
          `${kind} ${formatK(chunk.messageTokens)} → ${formatK(chunk.observationTokens)}`,
        );
        if (this.blocking) this.refreshStatus();
        if (relieved?.() || (background && this.bufferOp?.waiting)) break;
      }
    } catch (error) {
      if (signal.aborted) this.record("dropped", host.now(), host, "cancelled preparation");
      else if (this.enabled(host)) {
        this.bumpBackoff(key, host);
        this.fail(host, error);
      }
    }
  }

  /** Start preparation at either boundary. Only turn_end may invoke the returned wait. */
  private prepareReflection(host: Host, lifetime: AbortSignal) {
    if (!this.enabled(host) || this.backedOff("reflect", host)) return;
    const state = this.state(host);
    const decision = decideReflection({
      observationTokens: state.observationTokens,
      hasBufferedReflection: !!state.prepared,
      reflectionInFlight: !!this.reflectionOp,
      config: this.config,
    });
    if (decision.kind === "activate-buffer" || decision.kind === "none") return;
    const sync = decision.kind === "sync";
    const pending = this.reflectionOp;
    if (pending) return sync ? () => pending.wait(lifetime, this.config.bufferWaitMs) : undefined;
    const slice = selectReflectionSlice(state, sync ? Infinity : this.config.reflectionBufferAt);
    const activeChunks = state.activeChunks.filter((c) => slice.chunkIds.includes(c.id));
    const started = host.now();
    const op = new Preparation(lifetime, (signal) =>
      reflect(
        host.registry,
        this.models(host),
        renderActiveObservations({ ...state, activeChunks }),
        sync ? this.config.reflectionTokens : Math.round(slice.tokens * 0.75),
        { buffered: !sync, signal, timeoutMs: this.config.modelCallTimeoutMs },
      )
        .then((result) => {
          if (signal.aborted || !this.enabled(host)) return;
          const now = this.state(host);
          if (
            now.reflection?.id !== state.reflection?.id ||
            !slice.chunkIds.every((id) => now.activeChunks.some((c) => c.id === id))
          )
            return;
          if (result.failures.length) this.recordFailover(host, result.failures, result.model);
          host.appendEntry(OM_READY, {
            v: 1,
            baseReflectionId: state.reflection?.id,
            chunkIds: slice.chunkIds,
            inputTokens: slice.tokens,
            model: result.model,
            observations: result.observations,
            observationTokens: result.observationTokens,
            wholeFoldGroup: result.wholeFoldGroup,
          });
          this.backoff.delete("reflect");
          this.record(sync ? "reflect-sync" : "reflect-buffer", started, host, "prepared");
        })
        .catch((error) => {
          if (signal.aborted || !this.enabled(host)) return;
          this.bumpBackoff("reflect", host);
          this.fail(host, error);
        })
        .finally(() => {
          if (this.reflectionOp === op) this.reflectionOp = undefined;
          this.refreshStatus();
        }),
    );
    this.reflectionOp = op;
    return sync ? () => op.done : undefined;
  }

  /** Drops the newest units holding the retention floor, so compaction keeps a raw tail. */
  private withoutRetainedTail(
    units: readonly ContextUnit[],
    config: ResolvedOMConfig,
  ): ContextUnit[] {
    let kept = 0;
    let cut = units.length;
    while (cut > 0 && kept < config.retentionFloor) {
      cut -= 1;
      kept += units[cut]!.tokens;
    }
    return units.slice(0, cut);
  }

  /** Stop at the last complete exchange within the target, or take just
   * the first oversized exchange. The renderer bounds the transcript. */
  private nextBatch(units: ContextUnit[]): ContextUnit[] {
    const limit = this.config.bufferTokens * BLOCKING_BATCH_FACTOR;
    let total = 0;
    for (let i = 0; i < units.length; i++) {
      total += units[i]!.tokens;
      if (total <= limit) continue;
      const prefix = selectSafePrefix(units.slice(0, i));
      if (prefix.length) return prefix;
      while (i < units.length - 1 && units[i + 1]!.role === "toolResult") i++;
      return selectSafePrefix(units.slice(0, i + 1));
    }
    return units;
  }

  /** The branch message right before `entryId`, for the observer's gap line. */
  private predecessor(host: Host, entryId: string | undefined): AgentMessage | undefined {
    if (!entryId) return undefined;
    let previous: AgentMessage | undefined;
    for (const entry of host.branch()) {
      if (entry.id === entryId) return previous;
      if (entry.type === "message") previous = entry.message as AgentMessage;
      else if (entry.type === "custom_message") {
        previous = { role: "custom", timestamp: Date.parse(entry.timestamp) } as AgentMessage;
      }
    }
    return undefined;
  }

  /** A call succeeded only after retries or another model: make that visible, not silent. */
  private recordFailover(host: Host, failures: readonly string[], model: string): void {
    this.lastFailover = `${failures.join("; ")} → ${model}`;
    this.record("failover", host.now(), host, this.lastFailover);
  }

  private fail(host: Host, error: unknown): void {
    this.lastError = error instanceof Error ? error.message : String(error);
    this.record("error", host.now(), host, this.lastError);
  }

  private record(kind: OMEventKind, startedAt: number, host: Host, detail?: string): void {
    const event: OMEvent = { kind, at: startedAt, ms: host.now() - startedAt, detail };
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    if (this.config.tracePath) {
      try {
        appendFileSync(
          this.config.tracePath,
          `${JSON.stringify({ session: this.sessionId, ...event })}\n`,
        );
      } catch {
        // Tracing is diagnostic only.
      }
    }
  }

  private refreshStatus(): void {
    const host = this.lastHost;
    if (!host || this.disposed) return;
    try {
      this.updateStatus(host, host.projection(), this.state(host));
    } catch {
      // Status is best-effort; a stale host must never break background work.
    }
  }

  private updateStatus(
    host: Host,
    entries: readonly ProjectedSessionEntry[],
    state: OMState,
  ): void {
    if (!host.selected() && !hasActiveMemory(state)) {
      host.setStatus(undefined);
      return;
    }
    const status = computeStatus(this.units(entries), state, this.config);
    const parts = [
      `OM ${formatK(status.pendingTokens)}/${formatK(status.threshold)}`,
      `mem ${formatK(state.observationTokens)}/${formatK(this.config.reflectionTokens)}`,
    ];
    const off = this.disabledReason(host);
    if (off) parts.push(`paused · ${off}`);
    else if (this.blocking) {
      const reason = this.blocking.reason;
      parts.push(
        reason === "reflection"
          ? "⏳ reflecting"
          : `⏳ ${reason === "pressure" ? "context pressure" : reason} · ${formatK(status.unbufferedTokens)} unprepared`,
      );
    } else {
      if (this.bufferOp) parts.push("observing…");
      if (this.reflectionOp) parts.push("reflecting…");
    }
    if (this.lastError) parts.push("⚠ last OM call failed (/om)");
    else if (this.lastFailover) parts.push("⚠ OM call retried or fell back (/om)");
    host.setStatus(parts.join(" · "));
  }
}
