import { basename } from "node:path";
import { stripVTControlCharacters } from "node:util";

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function line(value: unknown): string {
  if (typeof value !== "string") return "";
  return stripVTControlCharacters(value)
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function category(name: string) {
  switch (name) {
    case "read":
    case "ls":
    case "grep":
    case "find":
    case "web_search":
    case "web_fetch":
      return "explore";
    case "bash":
    case "powershell":
      return "command";
    case "edit":
    case "write":
      return "edit";
    case "codemode":
    case "orchestrate":
      return name;
  }
}

export interface Action {
  name: string;
  subject: string;
  status: "ok" | "running" | "error" | "cancelled";
  error?: string;
  diff?: string;
}

function subject(args: unknown): string {
  const a = record(args);
  return line(a.command ?? a.path ?? a.query ?? a.pattern ?? a.url);
}

function preview(args: unknown): unknown {
  if (typeof args !== "string") return args;
  try {
    return JSON.parse(args);
  } catch {
    // Pi deliberately truncates long JSON arguments in codemode call previews.
    return undefined;
  }
}

/** A codemode update replaces its previous snapshot. Never also count the parent or execution events. */
export function activity(name: string, args: unknown, details?: unknown): Action[] {
  const { calls, diff } = record(details);
  if (name === "codemode" && Array.isArray(calls) && calls.length) {
    return calls.map((item): Action => {
      const call = record(item);
      const status = call.status;
      return {
        name: line(call.name) || "tool",
        subject: subject(preview(call.args)),
        status:
          status === "ok" || status === "running" || status === "cancelled" ? status : "error",
        error: line(call.error),
      };
    });
  }
  return [
    {
      name,
      subject: subject(args),
      status: "ok",
      diff: typeof diff === "string" ? diff : undefined,
    },
  ];
}

function count(n: number, noun: string, plural = `${noun}s`) {
  return `${n} ${n === 1 ? noun : plural}`;
}

function files(actions: Action[], noun: string): string {
  const paths = [...new Set(actions.map((a) => a.subject))];
  if (paths.includes("")) return count(actions.length, noun);
  if ((noun === "read" && actions.length > 1) || paths.length > 2)
    return count(paths.length, "file");
  const names = paths.map((p) => basename(p));
  return (new Set(names).size === paths.length ? names : paths).join(", ");
}

function explore(actions: Action[]): string {
  const reads = actions.filter((a) => a.name === "read");
  const skills = reads.filter((a) => basename(a.subject) === "SKILL.md");
  const regular = reads.filter((a) => basename(a.subject) !== "SKILL.md");
  const listings = actions.filter((a) => a.name === "ls").length;
  const pages = actions.filter((a) => a.name === "web_fetch").length;
  const searches = actions.length - reads.length - listings - pages;
  const parts = [
    regular.length && files(regular, "read"),
    skills.length && count(new Set(skills.map((a) => a.subject)).size, "skill"),
    searches && count(searches, "search", "searches"),
    listings && count(listings, "directory", "directories"),
    pages && count(pages, "page"),
  ];
  return `Explored ${parts.filter(Boolean).join(", ")}`;
}

function edits(actions: Action[]) {
  if (actions.some((a) => !a.subject)) return `Made ${count(actions.length, "edit")}`;
  const label = `Edited ${files(actions, "edit")}`;
  if (!actions.every((a) => a.diff)) return label;
  const diff = actions.map((a) => a.diff).join("\n");
  return `${label} +${diff.match(/^\+/gm)?.length ?? 0} -${diff.match(/^-/gm)?.length ?? 0}`;
}

/** Keep categories in first-use order. Only successful operations get past-tense labels. */
export function summarize(actions: Action[]): string[] {
  const buckets = new Map<string, Action[]>();
  for (const action of actions) {
    if (action.status !== "ok") continue;
    const key = category(action.name) ?? action.name;
    const bucket = buckets.get(key) ?? [];
    bucket.push(action);
    buckets.set(key, bucket);
  }
  return Array.from(buckets, ([kind, items]) => {
    switch (kind) {
      case "explore":
        return explore(items);
      case "edit":
        return edits(items);
      case "command":
        return `Ran ${actions.length === 1 && items[0].subject ? items[0].subject : count(items.length, "command")}`;
      case "codemode":
        return "Ran codemode";
      default:
        return `Used ${kind}${items.length > 1 ? ` ×${items.length}` : ""}`;
    }
  });
}
