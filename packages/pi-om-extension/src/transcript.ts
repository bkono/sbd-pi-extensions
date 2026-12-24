import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { countTokens } from "./tokens.js";
import { formatTemporalGap, formatTemporalTimestamp } from "./upstream/date-utils";

/**
 * Renders Pi messages as the observer transcript, in Mastra's observer format:
 * a `Mon D YYYY:` header per day, then `Role (h:mm AM): body` lines, with tool calls and
 * results on their own timed lines. Tool arguments are always included (the 0.3 bug was
 * dropping them); tool results are capped at a token budget.
 */
export interface TranscriptOptions {
  toolResultMaxTokens: number;
  entryIds?: string[];
  /** Cap for one reasoning block, in characters. */
  reasoningMaxChars?: number;
  timeZone?: string;
  /** Message before the first one, so a gap at the batch start is still rendered. */
  previousMessage?: AgentMessage;
}

const TOOL_ARG_STRING_PREVIEW = 400;
const TOOL_ARGS_MAX_CHARS = 2_000;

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

/** Truncates `text` to at most `maxTokens`, keeping the head (Mastra truncateStringByTokens). */
export function truncateByTokens(text: string, maxTokens: number): string {
  if (!text || maxTokens <= 0) return "";
  // A token is at least one character, so a prefix of `maxTokens * 8` characters bounds the
  // search without encoding a huge tool result on every probe.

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

function previewArgs(value: unknown, depth = 0): unknown {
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

export function formatToolArguments(args: unknown): string {
  if (args === undefined) return "[arguments unavailable]";
  let rendered: string;
  try {
    rendered = JSON.stringify(previewArgs(args));
  } catch {
    rendered = String(args);
  }
  if (rendered.length <= TOOL_ARGS_MAX_CHARS) return rendered;
  return `${rendered.slice(0, TOOL_ARGS_MAX_CHARS)}… [${rendered.length} chars]`;
}

type Block = {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  arguments?: unknown;
  redacted?: boolean;
  hidden?: boolean;
  id?: string;
};

function textOf(content: unknown, imagePlaceholder: () => string): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content as Block[]) {
    if (block?.redacted || block?.hidden) continue;
    if (block?.type === "text" && block.text) parts.push(block.text);
    else if (block?.type === "image") parts.push(imagePlaceholder());
  }
  return parts.join("\n");
}

/** Only the body is searchable. Never index renderer headings or provider metadata. */
export interface Part {
  title: string;
  body: string;
  echo?: boolean;
  brief?: boolean;
  reasoning?: boolean;
  clipped?: boolean;
}

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return value && typeof value === "object" ? (value as Fields) : {};
}

function delegation(name: string, args: Fields): Part[] {
  const briefs: Part[] = [];
  const add = (label: string, value: unknown) => {
    if (typeof value === "string" && value) briefs.push({ title: label, body: value, brief: true });
  };
  if (name === "send_minion_message") {
    add("to", args.to);
    add("body", args.body);
  } else if (name === "spawn" || name === "orchestrate") {
    const tasks = Array.isArray(args.tasks) ? args.tasks : [args];
    tasks.forEach((task, i) => {
      const row = fields(task);
      const label = `task[${i}]${typeof row.agent === "string" ? ` agent=${row.agent}` : ""}${typeof row.model === "string" ? ` model=${row.model}` : ""}`;
      if (name === "orchestrate") add(`${label} description`, row.description);
      add(label, row.task);
    });
  }
  return briefs;
}

/** Pair task indexes with Pi Minions' actual result shapes, including partial rejection. */
function assignments(name: string, details: Fields): string {
  if (name === "spawn" && Array.isArray(details.minions))
    return details.minions
      .map((item, i) => {
        const row = fields(item);
        return `task[${i}] child=${row.id} ${row.name} ${row.status} ${row.model ?? ""}`;
      })
      .join("\n");
  if (
    name === "orchestrate" &&
    Array.isArray(details.accepted) &&
    Array.isArray(details.rejected)
  ) {
    const rejected = new Map(
      details.rejected.map((item) => [fields(item).index, fields(item).reason]),
    );
    const accepted = [...details.accepted];
    return Array.from(
      { length: accepted.length + rejected.size },
      (_, i) =>
        `task[${i}] ${rejected.has(i) ? `rejected: ${rejected.get(i)}` : `child=${fields(accepted.shift()).childId}`}`,
    ).join("\n");
  }
  return "";
}
function isEcho(name: string) {
  return name === "om_recall" || name === "parent_recall";
}

export function messageParts(
  message: AgentMessage,
  options: TranscriptOptions,
  images = { n: 1 },
): Part[] {
  const m = message as unknown as Fields;
  const parts: Part[] = [];
  const image = () => `[Image #${images.n++}]`;
  const text = textOf(m.content, image);
  switch (m.role) {
    case "user":
      if (text) parts.push({ title: "User", body: text });
      break;
    case "custom":
      if (text) parts.push({ title: `Custom ${m.customType} (extension evidence)`, body: text });
      break;
    case "assistant":
      for (const block of (Array.isArray(m.content) ? m.content : []) as Block[]) {
        if (!block || block.redacted || block.hidden) continue;
        if (block.type === "text" && block.text)
          parts.push({ title: "Assistant", body: block.text });
        if (block.type === "thinking" && block.thinking) {
          const body = block.thinking.slice(0, options.reasoningMaxChars ?? 2000);
          parts.push({
            title: "Reasoning",
            body,
            reasoning: true,
            clipped: body.length < block.thinking.length,
          });
        }
        if (block.type === "toolCall") {
          const name = block.name ?? "unknown";
          const title = `Tool Call ${name} call=${block.id}`;
          const briefs = delegation(name, fields(block.arguments));
          if (briefs.length)
            for (const brief of briefs) parts.push({ ...brief, title: `${title} ${brief.title}` });
          else {
            const body = formatToolArguments(block.arguments);
            parts.push({
              title,
              body,
              echo: isEcho(name),
              clipped: /… \[\d+ chars\]|\{…\}|\[array\(/.test(body),
            });
          }
        }
      }
      break;
    case "toolResult":
    case "bashExecution": {
      const name = String(m.toolName ?? "");
      const shell = m.role === "bashExecution";
      const title = shell
        ? "User Shell"
        : `${m.isError ? "Tool Error" : "Tool Result"} ${name} call=${m.toolCallId}`;
      const full = shell
        ? `$ ${m.command}\n${m.output}`
        : [assignments(name, fields(m.details)), text || "[empty result]"]
            .filter(Boolean)
            .join("\n");
      const body = truncateByTokens(full, options.toolResultMaxTokens);
      parts.push({ title, body, echo: isEcho(name), clipped: body !== full });
      break;
    }
  }
  return parts;
}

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

export function formatTranscript(
  messages: readonly AgentMessage[],
  options: TranscriptOptions,
): string {
  const images = { n: 1 };
  let previous = options.previousMessage;
  let date = "";
  const lines: { head: string; body: string }[] = [];
  messages.forEach((message, i) => {
    const gap = temporalGapText(previous, message);
    previous = message;
    const ts = (message as { timestamp?: number }).timestamp ?? Date.now();
    const day = formatDate(ts, options.timeZone);
    const time = formatTime(ts, options.timeZone);
    const id = options.entryIds?.[i];
    messageParts(message, options, images).forEach((part, index) => {
      const source = id ? `[entry ${id} part ${index}] ` : "";
      const head = `${!index && gap ? `${gap}\n` : ""}${day !== date ? `${day}:\n` : ""}${source}${part.title} (${time}): `;
      date = day;
      const body =
        part.brief && part.body.length > 6000
          ? `${part.body.slice(0, 6000)}… [truncated; page source]`
          : part.body + (part.reasoning && part.clipped ? "… [truncated]" : "");
      lines.push({ head, body });
    });
  });
  // Share the remaining budget across bodies, returning spare space from short
  // lines first. A large early read must never crowd out the last assignment.
  const budget = 12_000;
  const ordered = lines
    .map((line) => ({ line, cost: countTokens(line.body) }))
    .sort((a, b) => a.cost - b.cost);
  let left = budget - countTokens(lines.map((l) => l.head).join("\n"));
  for (const [i, { line, cost }] of ordered.entries()) {
    const share = Math.floor(left / (ordered.length - i));
    if (cost > share) line.body = truncateByTokens(line.body, Math.max(24, share));
    left -= Math.min(cost, Math.max(24, share));
  }
  return truncateByTokens(lines.map((line) => line.head + line.body).join("\n"), budget);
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
    const m = message as { role?: string; content?: unknown };
    if (m.role !== "user" && m.role !== "toolResult" && m.role !== "custom") continue;
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content as (Block & { data?: unknown; mimeType?: unknown })[]) {
      if (
        block?.hidden ||
        block?.redacted ||
        block?.type !== "image" ||
        typeof block.data !== "string"
      )
        continue;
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
