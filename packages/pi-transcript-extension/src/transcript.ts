import type { MessageEndEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { type Action, category, summarize } from "./activity.js";

export const densities = ["compact", "grouped", "native"] as const;
export type Density = (typeof densities)[number];
export type Label = { text: string; tone: "muted" | "success" | "error" | "warning" };

/**
 * Pi only draws custom entries whose type has a registered entry renderer. Within this repo
 * pi-om registers renderers for activation and reflection; its chunk, ready and selection
 * entries, codemode-store, and other custom state entries stay invisible in the transcript.
 */
const visibleCustomTypes = new Set(["om.activation", "om.reflection"]);

function separatesMessages(message: MessageEndEvent["message"]): boolean {
  return (
    message.role !== "assistant" &&
    message.role !== "toolResult" &&
    message.role !== "system" &&
    !(message.role === "custom" && !message.display)
  );
}

/** One boundary decision shared by replay and live inspection. */
export function isBoundary(entry: SessionEntry): boolean {
  if (entry.type === "message") return Boolean(entry.message && separatesMessages(entry.message));
  if (entry.type === "compaction" || entry.type === "branch_summary") return true;
  if (entry.type === "custom_message") return Boolean(entry.display);
  if (entry.type === "usage") return entry.kind === "cache_warm";
  if (entry.type === "custom") return visibleCustomTypes.has(entry.customType);
  return false;
}

export interface EntrySource {
  getLeafEntry?(): SessionEntry | undefined;
  getEntry?(id: string): SessionEntry | undefined;
}

/**
 * Inspect entries appended since the previous assistant message. Tool results stay in the run,
 * so walk through them to catch boundaries added between an assistant message and its results.
 * This keeps live runs aligned with replay without walking the whole session per turn.
 */
export function crossedBoundary(
  source: EntrySource | undefined,
  current?: MessageEndEvent["message"],
): boolean {
  let entry = source?.getLeafEntry?.();
  while (entry) {
    const isCurrent =
      entry.type === "message" && current !== undefined && entry.message === current;
    if (!isCurrent) {
      if (entry.type === "message" && entry.message?.role === "assistant") return false;
      if (isBoundary(entry)) return true;
    }
    entry = entry.parentId ? source?.getEntry?.(entry.parentId) : undefined;
  }
  return false;
}

export interface Row {
  name: string;
  group?: Group;
  invalidate?: () => void;
  actions: Action[];
  notices: Label[];
}

interface Summary {
  activity: Label[];
  outcomes: Label[];
  notices: Label[];
}

export class Group {
  open = false;
  members: Row[] = [];
  private cached?: Summary;

  constructor(private grouped: boolean) {}

  invalidate() {
    this.cached = undefined;
  }

  toggle() {
    this.open = !this.open;
    for (const row of this.members) row.invalidate?.();
  }

  summary(): Summary {
    if (this.cached) return this.cached;
    const actions = this.members.flatMap((row) => row.actions);
    const summaries = summarize(actions);
    const activity: Label[] = [];
    if (summaries.length) {
      for (const text of this.grouped ? summaries : [summaries.join(" · ")]) {
        activity.push({ text, tone: actions.length === 1 ? "success" : "muted" });
      }
    }
    const outcomes: Label[] = [];
    const failed = actions.filter((a) => a.status === "error");
    const cancelled = actions.filter((a) => a.status === "cancelled").length;
    if (failed.length) {
      const name = failed[0].name;
      const subject =
        category(name) === "command"
          ? "Command"
          : name[0].toUpperCase() + name.slice(1).replaceAll("_", " ");
      const text = actions.length === 1 ? `${subject} failed` : `${failed.length} failed`;
      outcomes.push({ tone: "error", text: `✗ ${text}` });
    }
    if (cancelled) outcomes.push({ tone: "warning", text: `⊘ ${cancelled} cancelled` });
    const notices: Label[] = [];
    for (const row of this.members) {
      for (const action of row.actions) {
        if (action.status === "running")
          notices.push({ tone: "warning", text: `Running ${action.subject || action.name}` });
      }
      notices.push(...row.notices);
    }
    this.cached = { activity, outcomes, notices };
    return this.cached;
  }
}

/** Only store display data. Pi owns the tool results, components, and session history. */
export class Transcript {
  density: Density = "compact";
  private rows = new Map<string, Row>();
  private runs: Row[][] = [];
  private current?: Row[];
  groups: Group[] = [];

  restore(entries: SessionEntry[]) {
    this.rows.clear();
    this.runs = [];
    this.groups = [];
    this.current = undefined;
    for (const entry of entries) {
      if (entry.type === "message") this.message(entry.message);
      else if (isBoundary(entry)) this.endRun();
    }
  }

  /** End the current tool run without creating a row, as a visible boundary does. */
  endRun() {
    this.current = undefined;
  }

  message(message: MessageEndEvent["message"]) {
    if (!message) return;
    if (message.role !== "assistant") {
      if (separatesMessages(message)) this.endRun();
      return;
    }
    // Persisted sessions can contain assistant messages with null or missing content.
    const content = Array.isArray(message.content) ? message.content : [];
    if (
      content.some((c) => c?.type === "text" && typeof c.text === "string" && c.text.trim()) ||
      (message.stopReason !== "toolUse" && message.stopReason !== "stop")
    )
      this.endRun();
    for (const call of content) {
      if (call?.type !== "toolCall") continue;
      const kind = category(call.name);
      if (!kind || kind === "orchestrate") this.endRun();
      if (!kind) continue;
      if (!this.current) {
        this.current = [];
        this.runs.push(this.current);
      }
      const row: Row = { name: call.name, actions: [], notices: [] };
      this.rows.set(call.id, row);
      this.join(row, this.current.at(-1));
      this.current.push(row);
      if (kind === "orchestrate") this.endRun();
    }
  }

  private join(row: Row, previous?: Row) {
    let group = previous?.group;
    if (
      !group ||
      (this.density === "grouped" && category(previous?.name ?? "") !== category(row.name))
    ) {
      group = new Group(this.density === "grouped");
      this.groups.push(group);
    }
    group.members.push(row);
    row.group = group;
  }

  row(id: string) {
    return this.rows.get(id);
  }

  setDensity(density: Density) {
    if (density === this.density) return;
    this.density = density;
    this.groups = [];
    for (const run of this.runs) {
      for (const [i, row] of run.entries()) this.join(row, run[i - 1]);
    }
    for (const row of this.rows.values()) row.invalidate?.();
  }
}
