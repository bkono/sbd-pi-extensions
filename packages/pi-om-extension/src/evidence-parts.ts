import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { countTokens } from "./tokens.js";
import { formatTemporalGap, formatTemporalTimestamp } from "./upstream/date-utils";

/** Generic string preview cap, unchanged from the original transcript renderer. */
export const TOOL_ARG_STRING_PREVIEW = 400;
/** Generic tool-argument JSON preview cap, unchanged from the original renderer. */
export const TOOL_ARGS_MAX_CHARS = 2_000;
/** Default per-brief cap for recognized delegation fields. */
export const BRIEF_MAX_CHARS = 6_000;
/** Default cap for one reasoning block, in characters. */
export const DEFAULT_REASONING_MAX_CHARS = 2_000;

const DELEGATION_TOOLS = new Set(["spawn", "orchestrate", "send_minion_message"]);
const TOOL_RESULT_PLACEHOLDER = "[empty result]";
const REDACTED_PLACEHOLDER = "[redacted]";

export type EvidenceMessageIdentity =
  | string
  | {
      entryId: string;
      /** Position of this message within the entry. Defaults to occurrence order. */
      messageIndex?: number;
    };

export interface EvidenceRenderOptions {
  /** Token budget for each tool result. */
  toolResultMaxTokens: number;
  /** Character cap for one reasoning block. */
  reasoningMaxChars?: number;
  /** Entry identity aligned with `messages`. */
  entryIds?: readonly (EvidenceMessageIdentity | undefined)[];
  /** Resolve entry identity per message, used when `entryIds` is not supplied. */
  entryIdFor?: (message: AgentMessage, index: number) => EvidenceMessageIdentity | undefined;
  /** Per-brief cap in characters. Defaults to {@link BRIEF_MAX_CHARS}. */
  briefMaxChars?: number;
  /**
   * Total characters shared by recognized task/message briefs in this render.
   * With `maxChars`, previews share the remaining overall budget fairly.
   */
  briefBudgetChars?: number;
  /** Overall transcript cap in characters. Complete attributed units are kept intact. */
  maxChars?: number;
  /** Time zone for transcript date and time headers. */
  timeZone?: string;
  /** Message before the first one, so a gap at the batch start is still rendered. */
  previousMessage?: AgentMessage;
}

export type EvidencePartKind =
  | "text"
  | "reasoning"
  | "tool-call"
  | "tool-result"
  | "bash"
  | "custom";

export interface EvidencePart {
  /** Stable selector for this part within the source entries. */
  selector: string;
  /** Entry id when supplied; otherwise a synthetic message identity. */
  sourceId: string;
  entryId?: string;
  messageIndex: number;
  role: string;
  tool?: string;
  toolCallId?: string;
  taskIndex?: number;
  description?: string;
  field: string;
  kind: EvidencePartKind;
  /** The text actually rendered inline in the transcript (clipped). */
  rendered: string;
  /**
   * Pageable source text. For recognized delegation fields this is the full redacted
   * original; for every other part it equals `rendered`, so paging never bypasses a
   * generic cap. Redacted values never become parts.
   */
  original: string;
  /** True only for recognized delegation fields with original source pages. */
  pageable: boolean;
  /** Characters present in `original` but omitted from `rendered`. */
  omittedChars: number;
  childIds?: string[];
  isError?: boolean;
  customType?: string;
}

export interface EvidenceLine {
  messageIndex: number;
  timestamp: number;
  title: string;
  body: string;
  alwaysShowTime: boolean;
}

export interface EvidenceRenderResult {
  text: string;
  lines: EvidenceLine[];
  parts: EvidencePart[];
}

export interface EvidencePageOptions {
  offset?: number;
  limit?: number;
}

export interface EvidencePage {
  selector: string;
  sourceId: string;
  entryId?: string;
  role: string;
  tool?: string;
  toolCallId?: string;
  taskIndex?: number;
  pageable: boolean;
  offset: number;
  limit: number;
  totalChars: number;
  omittedChars: number;
  text: string;
  nextOffset?: number;
  hasMore: boolean;
  childIds?: string[];
}

interface Identity {
  sourceId: string;
  entryId?: string;
  localIndex: number;
}

interface ToolCallInfo {
  id: string;
  toolName: string;
  /** Undefined when the arguments carried a redaction marker; never read hidden args. */
  args?: Record<string, unknown>;
}

interface ToolResultInfo {
  callId?: string;
  toolName: string;
  isError: boolean;
  childIds: string[];
  byTask: Map<number, string>;
}

type TaskFields = { visible: boolean; task?: string; description?: string };

type PreviewCategory = "shared" | "recognized" | "text";

interface PreviewUnit {
  part: EvidencePart;
  category: PreviewCategory;
  sourceText: string;
  demand: number;
  minimalText: string;
  allocation: number;
  finalText: string;
}

type BodySegment = string | { preview: PreviewUnit };

interface DraftUnit {
  kind: "header" | "field" | "arguments" | "text";
  segments: BodySegment[];
  preview?: PreviewUnit;
}

interface DraftLine {
  messageIndex: number;
  timestamp: number;
  title: string;
  alwaysShowTime: boolean;
  dispatch: boolean;
  units: DraftUnit[];
}

interface BuildContext {
  options: EvidenceRenderOptions;
  parts: EvidencePart[];
  drafts: DraftLine[];
  previews: PreviewUnit[];
  results: Map<string, ToolResultInfo>;
  imageCount: { n: number };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function uniqueStrings(values: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * The one visibility decision used before any content, image, argument, details or
 * lifecycle extraction. Redacted values are never read, listed or pageable.
 */
export function isVisibleEvidenceValue(value: unknown): boolean {
  const record = asRecord(value);
  if (!record) return true;
  if (record.redacted === true) return false;
  if (record.type === "redacted" || record.type === "redacted_thinking") return false;
  return true;
}

/** Truncates `text` to at most `maxTokens`, keeping the head (Mastra truncateStringByTokens). */
export function truncateByTokens(text: string, maxTokens: number): string {
  if (!text || maxTokens <= 0) return "";
  // A token is at least one character, so a prefix of `maxTokens * 8` characters bounds the
  // search without encoding a huge tool result on every probe.
  if (text.length <= maxTokens) return text;
  const total = countTokens(text);
  if (total <= maxTokens) return text;
  let low = 0;
  let high = Math.min(text.length, maxTokens * 8);
  let best = "";
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const visible = text.slice(0, mid);
    const candidate = `${visible}\n... [truncated ~${total - countTokens(visible)} tokens]`;
    if (countTokens(candidate) <= maxTokens) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/** Truncates rendered text to at most `maxChars`, marking omitted content. */
export function truncateByChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const marker = (omitted: number) => `\n… [${omitted} chars omitted from transcript]`;
  let prefixLength = Math.max(0, maxChars);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const next = marker(text.length - prefixLength);
    if (prefixLength + next.length <= maxChars) {
      return `${text.slice(0, prefixLength)}${next}`;
    }
    prefixLength = Math.max(0, maxChars - next.length);
  }
  return text.slice(0, maxChars);
}

function previewArgs(value: unknown, depth = 0): unknown {
  if (!isVisibleEvidenceValue(value)) return REDACTED_PLACEHOLDER;
  if (typeof value === "string") {
    if (value.length <= TOOL_ARG_STRING_PREVIEW) return value;
    return `${value.slice(0, TOOL_ARG_STRING_PREVIEW)}… [${value.length} chars]`;
  }
  if (Array.isArray(value)) {
    if (depth > 4) return `[array(${value.length})]`;
    return value.map((item) => previewArgs(item, depth + 1));
  }
  if (value && typeof value === "object") {
    if (depth > 4) return "{…}";
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = previewArgs(entry, depth + 1);
    return out;
  }
  return value;
}

/** Generic tool-argument preview with the original 400/2,000-character caps. */
export function formatToolArguments(args: unknown): string {
  if (args === undefined) return "[arguments unavailable]";
  if (!isVisibleEvidenceValue(args)) return REDACTED_PLACEHOLDER;
  let rendered: string;
  try {
    rendered = JSON.stringify(previewArgs(args));
  } catch {
    rendered = String(args);
  }
  if (rendered.length <= TOOL_ARGS_MAX_CHARS) return rendered;
  return `${rendered.slice(0, TOOL_ARGS_MAX_CHARS)}… [${rendered.length} chars]`;
}

function contentText(content: unknown, imagePlaceholder: () => string): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const raw of content) {
    if (!isVisibleEvidenceValue(raw)) continue;
    const block = raw as { type?: string; text?: string };
    if (block?.type === "text" && block.text) parts.push(block.text);
    else if (block?.type === "image") parts.push(imagePlaceholder());
  }
  return parts.join("\n");
}

function plainContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const raw of content) {
    if (!isVisibleEvidenceValue(raw)) continue;
    const block = raw as { type?: string; text?: string };
    if (block?.type === "text" && block.text) parts.push(block.text);
  }
  return parts.join("\n");
}

function formatDate(ts: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "short",
    day: "numeric",
  }).formatToParts(new Date(ts));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value;
  return `${part("month")} ${part("day")} ${part("year")}`;
}

function formatTime(ts: number, timeZone?: string): string {
  return new Date(ts).toLocaleTimeString("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

/** End time of a message: when the response finished, else when it started. */
export function messageEndTime(message: AgentMessage): number | undefined {
  const m = message as { timestamp?: unknown; durationMs?: unknown };
  if (typeof m.timestamp !== "number" || m.timestamp <= 0) return undefined;
  return m.timestamp + (typeof m.durationMs === "number" ? m.durationMs : 0);
}

/**
 * Mastra temporalMarkers: a user message that arrives at least 10 minutes after the
 * previous message gets a `<system-reminder>` naming the gap. Returns the reminder text,
 * or undefined when there is no qualifying gap.
 */
export function temporalGapText(
  previous: AgentMessage | undefined,
  current: AgentMessage,
): string | undefined {
  if ((current as { role?: string }).role !== "user" || !previous) return undefined;
  const start = (current as { timestamp?: unknown }).timestamp;
  const end = messageEndTime(previous);
  if (typeof start !== "number" || end === undefined) return undefined;
  const gap = formatTemporalGap(start - end);
  return gap ? `${gap} — ${formatTemporalTimestamp(new Date(start))}` : undefined;
}

function identitiesFor(
  messages: readonly AgentMessage[],
  options: EvidenceRenderOptions,
): Identity[] {
  const seen = new Map<string, number>();
  return messages.map((message, index) => {
    const raw = options.entryIdFor?.(message, index) ?? options.entryIds?.[index];
    if (typeof raw === "string" && raw.length > 0) {
      const localIndex = seen.get(raw) ?? 0;
      seen.set(raw, localIndex + 1);
      return {
        sourceId: raw,
        entryId: raw,
        localIndex,
      };
    }
    if (raw && typeof raw === "object" && raw.entryId) {
      const entryId = raw.entryId;
      const fallback = seen.get(entryId) ?? 0;
      const localIndex = raw.messageIndex ?? fallback;
      seen.set(entryId, Math.max(fallback, localIndex) + 1);
      return { sourceId: entryId, entryId, localIndex };
    }
    return {
      sourceId: `message-${index}`,
      localIndex: index,
    };
  });
}

function selectorBase(identity: Identity): string {
  const source = identity.entryId
    ? encodeURIComponent(identity.entryId)
    : identity.sourceId.replace(/[^A-Za-z0-9_-]/g, "_");
  return `${source}.m${identity.localIndex}`;
}

function taskFields(toolName: string, args: unknown): TaskFields[] {
  if (!isVisibleEvidenceValue(args)) return [];
  const record = asRecord(args);
  if (!record) return [];
  if (toolName === "spawn") {
    if (Array.isArray(record.tasks)) {
      return record.tasks.map((item) => {
        if (!isVisibleEvidenceValue(item)) return { visible: false };
        const task = asRecord(item);
        return {
          visible: true,
          task: asString(task?.task),
        };
      });
    }
    if (!isVisibleEvidenceValue(record.task)) return [];
    const task = asString(record.task);
    return task !== undefined ? [{ visible: true, task }] : [];
  }
  if (toolName === "orchestrate") {
    if (!Array.isArray(record.tasks)) return [];
    return record.tasks.map((item) => {
      if (!isVisibleEvidenceValue(item)) return { visible: false };
      const task = asRecord(item);
      return {
        visible: true,
        task: asString(task?.task),
        description: asString(task?.description),
      };
    });
  }
  return [];
}

function mapAcceptedChildren(
  accepted: readonly { visible: boolean; childId?: string }[],
  tasks: readonly TaskFields[],
  rejected: ReadonlySet<number>,
): Map<number, string> {
  const byTask = new Map<number, string>();
  const nonRejected: number[] = [];
  for (let index = 0; index < tasks.length; index += 1) {
    if (!rejected.has(index)) nonRejected.push(index);
  }
  // Orchestrate emits accepted items in producer order, skipping rejected indices only.
  // Never match by description or otherwise guess around a rejected task.
  for (let index = 0; index < accepted.length && index < nonRejected.length; index += 1) {
    const item = accepted[index]!;
    const taskIndex = nonRejected[index]!;
    if (!item.visible || !item.childId || tasks[taskIndex]?.visible !== true) continue;
    byTask.set(taskIndex, item.childId);
  }
  return byTask;
}

function parseOrchestrateResultText(text: string): {
  accepted: { visible: boolean; childId?: string }[];
  rejected: Set<number>;
} {
  const accepted: { visible: boolean; childId?: string }[] = [];
  const rejected = new Set<number>();
  for (const line of text.split(/\r?\n/)) {
    const acceptedMatch = /^- (\S+) starting:\s*(.*)$/.exec(line);
    if (acceptedMatch) {
      accepted.push({ visible: true, childId: acceptedMatch[1] });
      continue;
    }
    const rejectedMatch = /^- \[(\d+)\]/.exec(line);
    if (rejectedMatch) rejected.add(Number(rejectedMatch[1]));
  }
  return { accepted, rejected };
}

function parseSpawnResultText(
  text: string,
): { kind: "single" | "stopped"; id: string } | undefined {
  const start = text.trimStart();
  const single = /^Minion\s+.*?\s+\(([^)\s]+)\)\s+(?:completed|failed|aborted)[.:]/.exec(start);
  if (single?.[1]) return { kind: "single", id: single[1] };
  const stopped = /^\[HALTED\] Minion\s+.*?\s+\(([^)\s]+)\)\s+was stopped by the user\./.exec(
    start,
  );
  if (stopped?.[1]) return { kind: "stopped", id: stopped[1] };
  return undefined;
}

function resolveResultChildren(
  toolName: string,
  text: string,
  details: unknown,
  call: ToolCallInfo | undefined,
): { childIds: string[]; byTask: Map<number, string> } {
  const visibleDetails = isVisibleEvidenceValue(details) ? details : undefined;
  const tasks = call ? taskFields(call.toolName, call.args) : [];
  const detailRecord = asRecord(visibleDetails);
  if (toolName === "spawn" && detailRecord) {
    const byTask = new Map<number, string>();
    const ids: string[] = [];
    const rawMinions = Array.isArray(detailRecord.minions) ? detailRecord.minions : [];
    if (rawMinions.length > 0) {
      for (let index = 0; index < rawMinions.length; index += 1) {
        const raw = rawMinions[index];
        if (!isVisibleEvidenceValue(raw)) continue;
        const minion = asRecord(raw);
        if (!minion) continue;
        const id = asString(minion.id);
        if (!id) continue;
        ids.push(id);
        const target =
          tasks.length > 0
            ? index < tasks.length
              ? index
              : -1
            : detailRecord.isBatch === true
              ? -1
              : 0;
        if (target >= 0 && tasks[target]?.visible !== false) {
          if (tasks.length === 0 || tasks[target]?.visible === true) byTask.set(target, id);
        }
      }
      return { childIds: uniqueStrings(ids), byTask };
    }
    const id = asString(detailRecord.id);
    if (id && detailRecord.isBatch !== true) {
      ids.push(id);
      if (tasks.length <= 1 && tasks[0]?.visible !== false) byTask.set(0, id);
    }
    if (ids.length > 0) return { childIds: uniqueStrings(ids), byTask };
  }
  if (toolName === "orchestrate" && detailRecord) {
    const rawAccepted = Array.isArray(detailRecord.accepted) ? detailRecord.accepted : [];
    const accepted = rawAccepted.map((raw) => {
      if (!isVisibleEvidenceValue(raw)) return { visible: false };
      const item = asRecord(raw);
      if (!item) return { visible: false };
      return { visible: true, childId: asString(item.childId) };
    });
    const rejected = new Set<number>();
    let rejectedUnknown = false;
    if (Array.isArray(detailRecord.rejected)) {
      for (const raw of detailRecord.rejected) {
        if (!isVisibleEvidenceValue(raw)) {
          rejectedUnknown = true;
          continue;
        }
        const index = asRecord(raw)?.index;
        if (typeof index === "number" && Number.isInteger(index)) rejected.add(index);
        else rejectedUnknown = true;
      }
    }
    if (accepted.length > 0) {
      const childIds = uniqueStrings(accepted.map((item) => item.childId));
      return {
        childIds,
        byTask: rejectedUnknown ? new Map() : mapAcceptedChildren(accepted, tasks, rejected),
      };
    }
  }
  if (toolName === "orchestrate") {
    const parsed = parseOrchestrateResultText(text);
    if (parsed.accepted.length > 0) {
      return {
        childIds: uniqueStrings(parsed.accepted.map((item) => item.childId)),
        byTask: mapAcceptedChildren(parsed.accepted, tasks, parsed.rejected),
      };
    }
  }
  if (toolName === "spawn") {
    const parsed = parseSpawnResultText(text);
    if (parsed) {
      const byTask = new Map<number, string>();
      if (parsed.kind === "single") {
        if (tasks.length <= 1 && tasks[0]?.visible !== false) byTask.set(0, parsed.id);
      } else if (tasks.length === 1 && tasks[0]?.visible === true) {
        byTask.set(0, parsed.id);
      }
      return { childIds: [parsed.id], byTask };
    }
  }
  return { childIds: [], byTask: new Map() };
}

function collectResults(
  messages: readonly AgentMessage[],
  calls: Map<string, ToolCallInfo>,
): Map<string, ToolResultInfo> {
  const results = new Map<string, ToolResultInfo>();
  for (const message of messages) {
    const m = message as {
      role?: string;
      toolCallId?: string;
      toolName?: string;
      isError?: boolean;
      content?: unknown;
      details?: unknown;
    };
    if (!isVisibleEvidenceValue(message)) continue;
    if (m.role !== "toolResult" || typeof m.toolCallId !== "string") continue;
    const toolName = asString(m.toolName) ?? "unknown";
    const text = plainContentText(m.content);
    const details = isVisibleEvidenceValue(m.details) ? m.details : undefined;
    const call = calls.get(m.toolCallId);
    const children = resolveResultChildren(toolName, text, details, call);
    results.set(m.toolCallId, {
      callId: m.toolCallId,
      toolName,
      isError: m.isError === true,
      childIds: children.childIds,
      byTask: children.byTask,
    });
  }
  return results;
}

function collectCalls(messages: readonly AgentMessage[]): Map<string, ToolCallInfo> {
  const calls = new Map<string, ToolCallInfo>();
  for (const message of messages) {
    if (!isVisibleEvidenceValue(message)) continue;
    const m = message as { role?: string; content?: unknown };
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const raw of m.content) {
      if (!isVisibleEvidenceValue(raw)) continue;
      const block = raw as { type?: string; id?: string; name?: string; arguments?: unknown };
      if (block.type !== "toolCall" || typeof block.id !== "string") continue;
      calls.set(block.id, {
        id: block.id,
        toolName: asString(block.name) ?? "unknown",
        args: isVisibleEvidenceValue(block.arguments)
          ? (asRecord(block.arguments) ?? {})
          : undefined,
      });
    }
  }
  return calls;
}

function extractLifecycleChildIds(message: { content?: unknown; details?: unknown }): string[] {
  if (!isVisibleEvidenceValue(message)) return [];
  const ids: string[] = [];
  const details = isVisibleEvidenceValue(message.details) ? asRecord(message.details) : undefined;
  if (details) {
    for (const key of ["changed", "stillRunning", "overlaps"] as const) {
      const list = details[key];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!isVisibleEvidenceValue(item)) continue;
        const record = asRecord(item);
        if (!record) continue;
        for (const field of ["childId", "otherId"] as const) {
          const value = asString(record[field]);
          if (value) ids.push(value);
        }
      }
    }
  }
  const text =
    typeof message.content === "string" ? message.content : plainContentText(message.content);
  for (const match of text.matchAll(/^- ([A-Za-z0-9_-]+)\b/gm)) {
    const candidate = match[1];
    if (candidate && candidate !== "none") ids.push(candidate);
  }
  return uniqueStrings(ids);
}

function pointerFor(part: EvidencePart, extra: string[] = []): string {
  const bits = [`role=${part.role}`];
  if (part.tool) bits.push(`tool=${part.tool}`);
  if (part.toolCallId) bits.push(`call=${part.toolCallId}`);
  if (part.taskIndex !== undefined) bits.push(`task=${part.taskIndex}`);
  if (part.childIds && part.childIds.length > 0) bits.push(`child=${part.childIds.join(",")}`);
  if (part.isError) bits.push("isError=true");
  if (part.customType) bits.push(`custom=${part.customType}`);
  bits.push(`source=${part.sourceId}`);
  bits.push(`part=${part.selector}`);
  bits.push(...extra);
  return `[${bits.join(" ")}]`;
}

function draftPart(
  ctx: BuildContext,
  input: Omit<EvidencePart, "rendered" | "original" | "pageable" | "omittedChars"> & {
    rendered: string;
    original?: string;
    pageable?: boolean;
    omittedChars?: number;
  },
): EvidencePart {
  const part: EvidencePart = {
    ...input,
    original: input.original ?? input.rendered,
    rendered: input.rendered,
    pageable: input.pageable ?? false,
    omittedChars: input.omittedChars ?? 0,
  };
  ctx.parts.push(part);
  return part;
}

function clipPreviewText(text: string, budget: number): { rendered: string; omittedChars: number } {
  const allowed = Math.max(0, Math.min(text.length, Math.floor(budget)));
  if (allowed >= text.length) return { rendered: text, omittedChars: 0 };
  const omitted = text.length - allowed;
  const marker = `… [${omitted} chars omitted]`;
  return {
    rendered: allowed > 0 ? `${text.slice(0, allowed)}${marker}` : marker,
    omittedChars: omitted,
  };
}

function createPreviewPart(
  ctx: BuildContext,
  base: Omit<EvidencePart, "rendered" | "original" | "pageable" | "omittedChars">,
  sourceText: string,
  category: PreviewCategory,
): PreviewUnit {
  const perBrief = ctx.options.briefMaxChars ?? BRIEF_MAX_CHARS;
  const pageable = category !== "text";
  const part = draftPart(ctx, {
    ...base,
    rendered: pageable ? "" : sourceText,
    original: sourceText,
    pageable,
    omittedChars: 0,
  });
  const demand = category === "text" ? sourceText.length : Math.min(sourceText.length, perBrief);
  const minimalText = clipPreviewText(sourceText, 0).rendered;
  const preview: PreviewUnit = {
    part,
    category,
    sourceText,
    demand,
    minimalText,
    allocation: 0,
    finalText: "",
  };
  ctx.previews.push(preview);
  return preview;
}

function otherArguments(
  args: Record<string, unknown>,
  recognized: Set<string>,
  taskKeys: Set<string>,
): Record<string, unknown> | undefined {
  if (!isVisibleEvidenceValue(args)) return undefined;
  const other: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (!recognized.has(key)) other[key] = value;
  }
  if (Array.isArray(args.tasks)) {
    const extras: Record<string, unknown>[] = [];
    for (let index = 0; index < args.tasks.length; index += 1) {
      const raw = args.tasks[index];
      if (!isVisibleEvidenceValue(raw)) continue;
      const record = asRecord(raw);
      if (!record) continue;
      const extra: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record)) {
        if (!taskKeys.has(key)) extra[key] = value;
      }
      if (Object.keys(extra).length > 0) extras.push({ index, ...extra });
    }
    if (extras.length > 0) other.tasks = extras;
  }
  return Object.keys(other).length > 0 ? other : undefined;
}

function pushLine(
  ctx: BuildContext,
  messageIndex: number,
  timestamp: number,
  title: string,
  units: DraftUnit[],
  alwaysShowTime: boolean,
  dispatch = false,
): void {
  if (units.length === 0) return;
  ctx.drafts.push({
    messageIndex,
    timestamp,
    title,
    units,
    alwaysShowTime,
    dispatch,
  });
}

function addTextPartLine(
  ctx: BuildContext,
  identity: Identity,
  messageIndex: number,
  timestamp: number,
  title: string,
  body: string,
  partInput: Omit<
    EvidencePart,
    "rendered" | "original" | "pageable" | "omittedChars" | "sourceId" | "entryId" | "messageIndex"
  >,
  alwaysShowTime = false,
  extra: string[] = [],
): void {
  if (!body) return;
  const preview = createPreviewPart(
    ctx,
    {
      ...partInput,
      sourceId: identity.sourceId,
      entryId: identity.entryId,
      messageIndex,
    },
    body,
    "text",
  );
  const unit: DraftUnit = {
    kind: "text",
    preview,
    segments: [{ preview }, " ", pointerFor(preview.part, extra)],
  };
  pushLine(ctx, messageIndex, timestamp, title, [unit], alwaysShowTime);
}

function renderDispatchCall(
  ctx: BuildContext,
  identity: Identity,
  messageIndex: number,
  timestamp: number,
  blockIndex: number,
  callId: string,
  toolName: string,
  args: Record<string, unknown>,
  result: ToolResultInfo | undefined,
): boolean {
  const base = selectorBase(identity);
  const callSelectorBase = `${base}.b${blockIndex}.toolCall.${toolName}`;
  const units: DraftUnit[] = [
    {
      kind: "header",
      segments: [`call=${callId} role=assistant tool=${toolName}`],
    },
  ];
  let recognizedCount = 0;
  const childFor = (taskIndex: number | undefined): string[] => {
    if (!result || taskIndex === undefined) return result?.childIds ?? [];
    const id = result.byTask.get(taskIndex);
    return id ? [id] : [];
  };
  const addFieldUnit = (
    label: string,
    selector: string,
    text: string,
    taskIndex: number | undefined,
    category: "shared" | "recognized",
    description?: string,
  ) => {
    const preview = createPreviewPart(
      ctx,
      {
        selector,
        sourceId: identity.sourceId,
        entryId: identity.entryId,
        messageIndex,
        role: "assistant",
        tool: toolName,
        toolCallId: callId,
        taskIndex,
        description,
        field: label,
        kind: "tool-call",
        childIds: childFor(taskIndex),
      },
      text,
      category,
    );
    recognizedCount += 1;
    units.push({
      kind: "field",
      preview,
      segments: [`${label}: `, { preview }, " ", pointerFor(preview.part)],
    });
  };

  if (toolName === "spawn") {
    if (
      isVisibleEvidenceValue(args.task) &&
      typeof args.task === "string" &&
      args.task.length > 0
    ) {
      addFieldUnit("task.0 task", `${callSelectorBase}.task`, args.task, 0, "shared");
    }
    if (Array.isArray(args.tasks)) {
      for (let index = 0; index < args.tasks.length; index += 1) {
        const raw = args.tasks[index];
        if (!isVisibleEvidenceValue(raw)) continue;
        const task = asRecord(raw);
        const text = asString(task?.task);
        if (!text) continue;
        addFieldUnit(
          `task.${index} task`,
          `${callSelectorBase}.tasks.${index}.task`,
          text,
          index,
          "shared",
        );
      }
    }
  } else if (toolName === "orchestrate") {
    if (Array.isArray(args.tasks)) {
      for (let index = 0; index < args.tasks.length; index += 1) {
        const raw = args.tasks[index];
        if (!isVisibleEvidenceValue(raw)) continue;
        const task = asRecord(raw);
        const description = asString(task?.description);
        if (description !== undefined && description.length > 0) {
          addFieldUnit(
            `task.${index} description`,
            `${callSelectorBase}.tasks.${index}.description`,
            description,
            index,
            "recognized",
            description,
          );
        }
        const text = asString(task?.task);
        if (text && text.length > 0) {
          addFieldUnit(
            `task.${index} task`,
            `${callSelectorBase}.tasks.${index}.task`,
            text,
            index,
            "shared",
            description,
          );
        }
      }
    }
  } else if (toolName === "send_minion_message") {
    const to = asString(args.to);
    if (to !== undefined && to.length > 0) {
      addFieldUnit("to", `${callSelectorBase}.to`, to, undefined, "recognized");
    }
    const body = asString(args.body);
    if (body !== undefined && body.length > 0) {
      addFieldUnit("body", `${callSelectorBase}.body`, body, undefined, "shared");
    }
  }

  if (recognizedCount === 0) return false;

  const recognizedKeys = new Set(
    toolName === "send_minion_message" ? ["to", "body"] : ["task", "tasks"],
  );
  const taskKeys =
    toolName === "orchestrate" ? new Set(["task", "description"]) : new Set(["task"]);
  const other = otherArguments(args, recognizedKeys, taskKeys);
  if (other) {
    const rendered = formatToolArguments(other);
    const preview = createPreviewPart(
      ctx,
      {
        selector: `${base}.b${blockIndex}.toolCall.arguments`,
        sourceId: identity.sourceId,
        entryId: identity.entryId,
        messageIndex,
        role: "assistant",
        tool: toolName,
        toolCallId: callId,
        field: "arguments",
        kind: "tool-call",
      },
      rendered,
      "text",
    );
    units.push({
      kind: "arguments",
      preview,
      segments: ["arguments: ", { preview }, " ", pointerFor(preview.part)],
    });
  }

  pushLine(ctx, messageIndex, timestamp, `Tool Call ${toolName}`, units, true, true);
  return true;
}

function renderGenericToolCall(
  ctx: BuildContext,
  identity: Identity,
  messageIndex: number,
  timestamp: number,
  blockIndex: number,
  callId: string,
  toolName: string,
  args: unknown,
): void {
  const rendered = formatToolArguments(args);
  const base = selectorBase(identity);
  const preview = createPreviewPart(
    ctx,
    {
      selector: `${base}.b${blockIndex}.toolCall.arguments`,
      sourceId: identity.sourceId,
      entryId: identity.entryId,
      messageIndex,
      role: "assistant",
      tool: toolName,
      toolCallId: callId,
      field: "arguments",
      kind: "tool-call",
    },
    rendered,
    "text",
  );
  pushLine(
    ctx,
    messageIndex,
    timestamp,
    `Tool Call ${toolName}`,
    [
      {
        kind: "text",
        preview,
        segments: [{ preview }, " ", pointerFor(preview.part)],
      },
    ],
    true,
  );
}

function renderRedactedToolCall(
  ctx: BuildContext,
  identity: Identity,
  messageIndex: number,
  timestamp: number,
  blockIndex: number,
  callId: string,
  toolName: string,
): void {
  const base = selectorBase(identity);
  const preview = createPreviewPart(
    ctx,
    {
      selector: `${base}.b${blockIndex}.toolCall.arguments`,
      sourceId: identity.sourceId,
      entryId: identity.entryId,
      messageIndex,
      role: "assistant",
      tool: toolName,
      toolCallId: callId,
      field: "arguments",
      kind: "tool-call",
    },
    `${REDACTED_PLACEHOLDER} arguments`,
    "text",
  );
  pushLine(
    ctx,
    messageIndex,
    timestamp,
    `Tool Call ${toolName}`,
    [
      {
        kind: "text",
        preview,
        segments: [{ preview }, " ", pointerFor(preview.part)],
      },
    ],
    true,
  );
}

function renderMessages(
  messages: readonly AgentMessage[],
  options: EvidenceRenderOptions,
): BuildContext {
  const calls = collectCalls(messages);
  const results = collectResults(messages, calls);
  const identities = identitiesFor(messages, options);
  const ctx: BuildContext = {
    options,
    parts: [],
    drafts: [],
    previews: [],
    results,
    imageCount: { n: 1 },
  };
  const reasoningMax = options.reasoningMaxChars ?? DEFAULT_REASONING_MAX_CHARS;

  for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex]!;
    const identity = identities[messageIndex]!;
    const base = selectorBase(identity);
    const m = message as {
      role?: string;
      timestamp?: number;
      content?: unknown;
      toolCallId?: unknown;
      toolName?: unknown;
      isError?: unknown;
      customType?: unknown;
      details?: unknown;
      command?: unknown;
      output?: unknown;
    };
    const visibleMessage = isVisibleEvidenceValue(message);
    const timestamp = typeof m.timestamp === "number" ? m.timestamp : Date.now();
    const image = () => `[Image #${ctx.imageCount.n++}]`;

    switch (m.role) {
      case "user": {
        if (!visibleMessage) break;
        const text = contentText(m.content, image);
        if (!text) break;
        addTextPartLine(ctx, identity, messageIndex, timestamp, "User", text, {
          selector: `${base}.content`,
          role: "user",
          field: "content",
          kind: "text",
        });
        break;
      }
      case "assistant": {
        if (!visibleMessage) break;
        const blocks = Array.isArray(m.content) ? m.content : [];
        for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
          const raw = blocks[blockIndex];
          if (!isVisibleEvidenceValue(raw)) continue;
          const block = raw as {
            type?: string;
            text?: string;
            thinking?: string;
            id?: string;
            name?: string;
            arguments?: unknown;
          };
          if (block.type === "text") {
            const text = block.text ?? "";
            if (!text) continue;
            addTextPartLine(ctx, identity, messageIndex, timestamp, "Assistant", text, {
              selector: `${base}.b${blockIndex}.text`,
              role: "assistant",
              field: "text",
              kind: "text",
            });
          } else if (block.type === "thinking") {
            const thinking = block.thinking ?? "";
            if (!thinking) continue;
            const clipped =
              thinking.length > reasoningMax
                ? `${thinking.slice(0, reasoningMax)}… [truncated]`
                : thinking;
            addTextPartLine(ctx, identity, messageIndex, timestamp, "Reasoning", clipped, {
              selector: `${base}.b${blockIndex}.thinking`,
              role: "assistant",
              field: "thinking",
              kind: "reasoning",
            });
          } else if (block.type === "toolCall") {
            const callId = asString(block.id) ?? "unknown";
            const toolName = asString(block.name) ?? "unknown";
            const args = block.arguments;
            if (!isVisibleEvidenceValue(args)) {
              renderRedactedToolCall(
                ctx,
                identity,
                messageIndex,
                timestamp,
                blockIndex,
                callId,
                toolName,
              );
              continue;
            }
            const argRecord = asRecord(args);
            const recognized = DELEGATION_TOOLS.has(toolName) && argRecord !== undefined;
            if (
              recognized &&
              renderDispatchCall(
                ctx,
                identity,
                messageIndex,
                timestamp,
                blockIndex,
                callId,
                toolName,
                argRecord,
                results.get(callId),
              )
            ) {
              continue;
            }
            renderGenericToolCall(
              ctx,
              identity,
              messageIndex,
              timestamp,
              blockIndex,
              callId,
              toolName,
              args,
            );
          }
        }
        break;
      }
      case "toolResult": {
        const result = visibleMessage ? results.get(asString(m.toolCallId) ?? "") : undefined;
        const rawText = visibleMessage ? contentText(m.content, image) : REDACTED_PLACEHOLDER;
        const capped = visibleMessage
          ? truncateByTokens(rawText || TOOL_RESULT_PLACEHOLDER, options.toolResultMaxTokens)
          : rawText;
        const toolName = asString(m.toolName) ?? "";
        const title = `${m.isError === true ? "Tool Error" : "Tool Result"} ${toolName}`;
        const preview = createPreviewPart(
          ctx,
          {
            selector: `${base}.result`,
            sourceId: identity.sourceId,
            entryId: identity.entryId,
            messageIndex,
            role: "toolResult",
            tool: toolName || undefined,
            toolCallId: asString(m.toolCallId),
            field: "result",
            kind: "tool-result",
            childIds: result?.childIds && result.childIds.length > 0 ? result.childIds : undefined,
            isError: m.isError === true,
          },
          capped,
          "text",
        );
        pushLine(
          ctx,
          messageIndex,
          timestamp,
          title,
          [
            {
              kind: "text",
              preview,
              segments: [{ preview }, " ", pointerFor(preview.part)],
            },
          ],
          true,
        );
        break;
      }
      case "bashExecution": {
        if (!visibleMessage) break;
        const output = truncateByTokens(asString(m.output) ?? "", options.toolResultMaxTokens);
        const body = `$ ${asString(m.command) ?? ""}\n${output}`.trim();
        if (!body) break;
        addTextPartLine(
          ctx,
          identity,
          messageIndex,
          timestamp,
          "User Shell",
          body,
          {
            selector: `${base}.output`,
            role: "bashExecution",
            field: "output",
            kind: "bash",
          },
          true,
        );
        break;
      }
      case "custom": {
        const customType = asString(m.customType) ?? "message";
        const text = visibleMessage ? contentText(m.content, image) : REDACTED_PLACEHOLDER;
        if (!text) break;
        const extractedChildIds =
          visibleMessage && customType === "minion-lifecycle"
            ? extractLifecycleChildIds({ content: m.content, details: m.details })
            : undefined;
        const childIds =
          extractedChildIds && extractedChildIds.length > 0 ? extractedChildIds : undefined;
        const preview = createPreviewPart(
          ctx,
          {
            selector: `${base}.content`,
            sourceId: identity.sourceId,
            entryId: identity.entryId,
            messageIndex,
            role: "custom",
            field: "content",
            kind: "custom",
            customType,
            childIds,
          },
          text,
          "text",
        );
        pushLine(
          ctx,
          messageIndex,
          timestamp,
          `Custom ${customType}`,
          [
            {
              kind: "text",
              preview,
              segments: [{ preview }, " ", pointerFor(preview.part)],
            },
          ],
          false,
        );
        break;
      }
      default:
        // Compaction and branch summaries are already summaries.
        break;
    }
  }
  return ctx;
}

function allocatePreviewBudgets(demands: readonly number[], total: number): number[] {
  const budgets = new Array<number>(demands.length).fill(0);
  let remaining = Math.max(0, Math.floor(total));
  if (remaining === 0) return budgets;
  const order = demands
    .map((demand, index) => ({ demand: Math.max(0, Math.floor(demand)), index }))
    .filter((item) => item.demand > 0)
    .sort((a, b) => a.demand - b.demand || a.index - b.index);
  for (let position = 0; position < order.length && remaining > 0; position += 1) {
    const item = order[position]!;
    const active = order.length - position;
    const share = Math.floor(remaining / active);
    const give = Math.min(item.demand, share);
    budgets[item.index] = give;
    remaining -= give;
  }
  let progressed = true;
  while (remaining > 0 && progressed) {
    progressed = false;
    for (const item of order) {
      if (budgets[item.index]! >= item.demand) continue;
      budgets[item.index] = budgets[item.index]! + 1;
      remaining -= 1;
      progressed = true;
      if (remaining === 0) break;
    }
  }
  return budgets;
}

function unitText(unit: DraftUnit, mode: "skeleton" | "final"): string {
  return unit.segments
    .map((segment) =>
      typeof segment === "string"
        ? segment
        : mode === "skeleton"
          ? segment.preview.minimalText
          : segment.preview.finalText,
    )
    .join("");
}

function assembleTranscript(
  messages: readonly AgentMessage[],
  options: EvidenceRenderOptions,
  drafts: readonly DraftLine[],
  activeUnits: readonly DraftUnit[][],
  omittedUnits: number,
  mode: "skeleton" | "final",
): string {
  const linesByMessage = new Map<number, number[]>();
  for (let index = 0; index < drafts.length; index += 1) {
    if (activeUnits[index]!.length === 0) continue;
    const messageIndex = drafts[index]!.messageIndex;
    const list = linesByMessage.get(messageIndex);
    if (list) list.push(index);
    else linesByMessage.set(messageIndex, [index]);
  }
  const out: string[] = [];
  let previousDate: string | undefined;
  let previousTime: string | undefined;
  let previousMessage: AgentMessage | undefined = options.previousMessage;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    const lineIndices = linesByMessage.get(index) ?? [];
    if (lineIndices.length > 0) {
      const gap = temporalGapText(previousMessage, message);
      if (gap) out.push(gap);
      for (const lineIndex of lineIndices) {
        const line = drafts[lineIndex]!;
        const body = activeUnits[lineIndex]!.map((unit) => unitText(unit, mode)).join("\n");
        const date = formatDate(line.timestamp, options.timeZone);
        const time = formatTime(line.timestamp, options.timeZone);
        if (date !== previousDate) {
          out.push(`${date}:`);
          previousDate = date;
          previousTime = undefined;
        }
        const showTime = line.alwaysShowTime || time !== previousTime;
        out.push(`${line.title}${showTime ? ` (${time})` : ""}: ${body}`);
        previousTime = time;
      }
    }
    previousMessage = message;
  }
  if (omittedUnits > 0) out.push(`… [${omittedUnits} evidence units omitted: budget]`);
  return out.join("\n");
}

function removeOneUnit(
  activeUnits: DraftUnit[][],
  drafts: readonly DraftLine[],
): number | undefined {
  for (let index = activeUnits.length - 1; index >= 0; index -= 1) {
    const line = drafts[index]!;
    const units = activeUnits[index]!;
    if (units.length === 0 || line.dispatch) continue;
    const unit = units.pop();
    return unit ? 1 : 0;
  }
  for (let index = activeUnits.length - 1; index >= 0; index -= 1) {
    const line = drafts[index]!;
    const units = activeUnits[index]!;
    if (!line.dispatch || units.length === 0) continue;
    let unitIndex = -1;
    for (let cursor = units.length - 1; cursor >= 0; cursor -= 1) {
      if (units[cursor]!.kind !== "header") {
        unitIndex = cursor;
        break;
      }
    }
    if (unitIndex < 0) {
      activeUnits[index] = [];
      return 0;
    }
    const [removed] = units.splice(unitIndex, 1);
    if (!units.some((unit) => unit.kind !== "header")) activeUnits[index] = [];
    return removed ? 1 : 0;
  }
  return undefined;
}

function activePreviewSet(activeUnits: readonly DraftUnit[][]): Set<PreviewUnit> {
  const active = new Set<PreviewUnit>();
  for (const units of activeUnits) {
    for (const unit of units) {
      if (unit.preview) active.add(unit.preview);
    }
  }
  return active;
}

function finalizeRender(
  ctx: BuildContext,
  messages: readonly AgentMessage[],
): EvidenceRenderResult {
  const activeUnits = ctx.drafts.map((draft) => [...draft.units]);
  let omittedUnits = 0;
  let extraBudget: number | undefined;

  if (ctx.options.maxChars !== undefined) {
    const maxChars = Math.max(0, Math.floor(ctx.options.maxChars));
    let skeleton = assembleTranscript(
      messages,
      ctx.options,
      ctx.drafts,
      activeUnits,
      omittedUnits,
      "skeleton",
    );
    while (skeleton.length > maxChars) {
      const removed = removeOneUnit(activeUnits, ctx.drafts);
      if (removed === undefined) break;
      omittedUnits += removed;
      skeleton = assembleTranscript(
        messages,
        ctx.options,
        ctx.drafts,
        activeUnits,
        omittedUnits,
        "skeleton",
      );
    }
    extraBudget = Math.max(0, maxChars - skeleton.length);
  }

  const activePreviews = activePreviewSet(activeUnits);
  const activeList = ctx.previews.filter((preview) => activePreviews.has(preview));
  const allocations = new Map<PreviewUnit, number>();

  if (ctx.options.maxChars === undefined) {
    const shared = activeList.filter((preview) => preview.category === "shared");
    const sharedDemands = shared.map((preview) => preview.demand);
    const sharedTotal = sharedDemands.reduce((total, demand) => total + demand, 0);
    const sharedBudget =
      ctx.options.briefBudgetChars === undefined
        ? sharedTotal
        : Math.min(sharedTotal, ctx.options.briefBudgetChars);
    const sharedAllocations = allocatePreviewBudgets(sharedDemands, sharedBudget);
    shared.forEach((preview, index) => {
      allocations.set(preview, sharedAllocations[index] ?? 0);
    });
    for (const preview of activeList) {
      if (preview.category !== "shared") allocations.set(preview, preview.demand);
    }
  } else {
    const extra = extraBudget ?? 0;
    if (ctx.options.briefBudgetChars !== undefined) {
      const shared = activeList.filter((preview) => preview.category === "shared");
      const others = activeList.filter((preview) => preview.category !== "shared");
      const sharedAllocations = allocatePreviewBudgets(
        shared.map((preview) => preview.demand),
        Math.min(extra, ctx.options.briefBudgetChars),
      );
      let consumed = 0;
      shared.forEach((preview, index) => {
        const value = sharedAllocations[index] ?? 0;
        allocations.set(preview, value);
        consumed += value;
      });
      const otherAllocations = allocatePreviewBudgets(
        others.map((preview) => preview.demand),
        Math.max(0, extra - consumed),
      );
      others.forEach((preview, index) => {
        allocations.set(preview, otherAllocations[index] ?? 0);
      });
    } else {
      const values = allocatePreviewBudgets(
        activeList.map((preview) => preview.demand),
        extra,
      );
      activeList.forEach((preview, index) => {
        allocations.set(preview, values[index] ?? 0);
      });
    }
  }

  for (const preview of ctx.previews) {
    if (!activePreviews.has(preview)) {
      const marker = `… [${preview.sourceText.length} chars omitted: budget]`;
      preview.allocation = 0;
      preview.finalText = marker;
      preview.part.rendered = marker;
      preview.part.omittedChars = preview.sourceText.length;
      if (!preview.part.pageable) preview.part.original = marker;
      continue;
    }
    const allocation = allocations.get(preview) ?? 0;
    const clipped = clipPreviewText(preview.sourceText, allocation);
    preview.allocation = allocation;
    preview.finalText = clipped.rendered;
    preview.part.rendered = clipped.rendered;
    preview.part.omittedChars = clipped.omittedChars;
    if (!preview.part.pageable) preview.part.original = clipped.rendered;
  }

  let text = assembleTranscript(
    messages,
    ctx.options,
    ctx.drafts,
    activeUnits,
    omittedUnits,
    "final",
  );
  if (ctx.options.maxChars !== undefined && text.length > ctx.options.maxChars) {
    // Defensive last resort for a tiny budget that cannot hold even omitted-unit markers.
    const maxChars = Math.max(0, Math.floor(ctx.options.maxChars));
    const activeNow = activePreviewSet(activeUnits);
    const hasPointer = activeUnits.some((units) =>
      units.some((unit) =>
        unit.segments.some((segment) => typeof segment === "string" && segment.includes("part=")),
      ),
    );
    if (!hasPointer) {
      text = truncateByChars(text, maxChars);
    } else {
      while (text.length > maxChars) {
        const removed = removeOneUnit(activeUnits, ctx.drafts);
        if (removed === undefined) break;
        omittedUnits += removed;
        const updatedActive = activePreviewSet(activeUnits);
        for (const preview of activeNow) {
          if (updatedActive.has(preview)) continue;
          const marker = `… [${preview.sourceText.length} chars omitted: budget]`;
          preview.finalText = marker;
          preview.part.rendered = marker;
          preview.part.omittedChars = preview.sourceText.length;
          if (!preview.part.pageable) preview.part.original = marker;
        }
        text = assembleTranscript(
          messages,
          ctx.options,
          ctx.drafts,
          activeUnits,
          omittedUnits,
          "final",
        );
      }
      if (text.length > maxChars) text = truncateByChars(text, maxChars);
    }
  }

  const lines: EvidenceLine[] = [];
  ctx.drafts.forEach((draft, index) => {
    const units = activeUnits[index]!;
    if (units.length === 0) return;
    lines.push({
      messageIndex: draft.messageIndex,
      timestamp: draft.timestamp,
      title: draft.title,
      body: units.map((unit) => unitText(unit, "final")).join("\n"),
      alwaysShowTime: draft.alwaysShowTime,
    });
  });
  return { text, lines, parts: ctx.parts };
}

/**
 * Renders attributed evidence and returns the final transcript text, formatted lines and
 * stable part catalog. Complete attributed units are budgeted before preview clipping.
 */
export function renderEvidence(
  messages: readonly AgentMessage[],
  options: EvidenceRenderOptions,
): EvidenceRenderResult {
  const ctx = renderMessages(messages, options);
  return finalizeRender(ctx, messages);
}

/** Returns the stable evidence parts for `messages`. */
export function collectEvidenceParts(
  messages: readonly AgentMessage[],
  options: EvidenceRenderOptions,
): EvidencePart[] {
  return renderEvidence(messages, options).parts;
}

/** Finds one part by its stable selector. */
export function findEvidencePart(
  parts: readonly EvidencePart[],
  selector: string,
): EvidencePart | undefined {
  return parts.find((part) => part.selector === selector);
}

/**
 * Pages one evidence part by offset. Recognized delegation fields page their full original
 * brief; every other part pages only its already-clipped rendered text.
 */
export function readEvidencePage(
  parts: readonly EvidencePart[],
  selector: string,
  options: EvidencePageOptions = {},
): EvidencePage | undefined {
  const part = findEvidencePart(parts, selector);
  if (!part) return undefined;
  const totalChars = part.original.length;
  const offset = Math.min(Math.max(0, Math.floor(options.offset ?? 0)), totalChars);
  const limit = Math.max(1, Math.floor(options.limit ?? BRIEF_MAX_CHARS));
  const end = Math.min(totalChars, offset + limit);
  const text = part.original.slice(offset, end);
  const hasMore = end < totalChars;
  return {
    selector: part.selector,
    sourceId: part.sourceId,
    entryId: part.entryId,
    role: part.role,
    tool: part.tool,
    toolCallId: part.toolCallId,
    taskIndex: part.taskIndex,
    pageable: part.pageable,
    offset,
    limit,
    totalChars,
    omittedChars: part.omittedChars,
    text,
    nextOffset: hasMore ? end : undefined,
    hasMore,
    childIds: part.childIds,
  };
}
