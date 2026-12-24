import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSkillBlock, type SessionEntry } from "@earendil-works/pi-coding-agent";

import { countTokens } from "./tokens.js";

/**
 * One skill file Pi advertised to the model. This is the shape of Pi's `Skill`
 * (name, absolute filePath, baseDir); callers supply the discovered list so a
 * branch read is only trusted when it names a file Pi actually advertised.
 */
export interface DiscoveredSkill {
  readonly name: string;
  readonly filePath: string;
  readonly baseDir?: string;
}

export type SkillLoadKind = "read" | "skill-command";

/** The Pi message role that originally carried the loaded text. */
export type SkillLoadAuthority = "user" | "toolResult";

export interface SkillLoadSource {
  /** Branch entry that carried the load: the read result or the expanded user message. */
  readonly entryId: string;
  readonly kind: SkillLoadKind;
  readonly authority: SkillLoadAuthority;
  readonly filePath: string;
  readonly baseDir: string;
  /** Pi tool call id for a read load. */
  readonly toolCallId?: string;
  /** User arguments after a `/skill:name` expansion, kept out of the skill text. */
  readonly arguments?: string;
}

export interface RetainedSkill {
  readonly name: string;
  /** Verbatim loaded text from the source entry. */
  readonly text: string;
  /** o200k tokens of `text`. */
  readonly tokens: number;
  readonly source: SkillLoadSource;
}

export interface SkillRetentionInput {
  /** Active Pi branch, root to leaf, as returned by `session.getBranch()`. */
  readonly branch: readonly SessionEntry[];
  /** Skills Pi discovered for this session. */
  readonly skills: readonly DiscoveredSkill[];
  /**
   * Source entry ids whose original messages are still visible raw in Pi's
   * projection (not omitted or replaced by a context edit or compaction).
   */
  readonly rawEntryIds: ReadonlySet<string>;
  /** Supplied o200k budget (for example 24000, or 0 to turn retention off). */
  readonly budgetTokens: number;
  /** Working directory for resolving relative read paths. Defaults to process.cwd(). */
  readonly cwd?: string;
}

export interface SkillRetentionResult {
  /** Omitted loads kept as one copy per skill, ordered by their latest load, oldest first. */
  readonly retained: readonly RetainedSkill[];
  /**
   * Omitted over-budget loads whose text is not visible raw elsewhere, ordered
   * oldest first. A dropped raw load is never named.
   */
  readonly evicted: readonly string[];
  /** Reload advice, present only when there are evicted skills to reload. */
  readonly reloadGuidance?: string;
  /** o200k tokens stored in `retained` (the copies added to model input). */
  readonly retainedTokens: number;
  /** o200k tokens of newest loads counted against the budget, including raw loads. */
  readonly accountedTokens: number;
  readonly budgetTokens: number;
}

interface RecognizedLoad {
  readonly name: string;
  readonly text: string;
  readonly tokens: number;
  readonly source: SkillLoadSource;
}

interface ReadCall {
  readonly path?: unknown;
  readonly offset?: unknown;
  readonly limit?: unknown;
}

const READ_CONTINUATION =
  /\n\n\[(?:\d+ more lines in file\. Use offset=\d+ to continue\.|Showing lines \d+-\d+ of \d+(?: \([^)]* limit\))?\. Use offset=\d+ to continue\.|Output truncated: showing \d+ of \d+ lines .*\. Use offset=\d+ to continue\.)\]$/;

interface ReadTruncation {
  readonly truncated?: boolean;
  readonly firstLineExceedsLimit?: boolean;
}

function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content as { type?: string; text?: unknown }[]) {
    if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function baseDirOf(skill: DiscoveredSkill): string {
  return skill.baseDir ?? dirname(skill.filePath);
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Matches Pi's read path resolution with its read options (unicode spaces + @ prefix). */
function resolveReadPath(input: string, cwd: string): string | undefined {
  let normalized = input.replace(UNICODE_SPACES, " ");
  if (normalized.startsWith("@")) normalized = normalized.slice(1);
  if (process.platform === "win32" && normalized.startsWith("/") && !normalized.startsWith("//")) {
    const match = normalized.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (match && !normalized.includes("\\")) {
      normalized = `${match[1]!.toUpperCase()}:\\${match[2]?.replaceAll("/", "\\") ?? ""}`;
    }
  }
  if (normalized === "~") {
    normalized = homedir();
  } else if (
    normalized.startsWith("~/") ||
    (process.platform === "win32" && normalized.startsWith("~\\"))
  ) {
    normalized = join(homedir(), normalized.slice(2));
  }
  if (/^file:\/\//.test(normalized)) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      return undefined;
    }
  }
  return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}

function isCompleteReadText(message: Record<string, unknown>, text: string): boolean {
  const details = message.details as { truncation?: ReadTruncation } | undefined;
  const truncation = details?.truncation;
  if (truncation && (truncation.truncated !== false || truncation.firstLineExceedsLimit === true)) {
    return false;
  }
  if (READ_CONTINUATION.test(text)) return false;
  if (/^\[Line \d+ is .* exceeds .* limit\. Use bash: /.test(text)) return false;
  return true;
}

function recognizeRead(
  entryId: string,
  message: Record<string, unknown>,
  args: ReadCall,
  cwd: string,
  discoveredByPath: ReadonlyMap<string, DiscoveredSkill>,
): RecognizedLoad | undefined {
  if (message.isError === true) return undefined;
  if (typeof args.path !== "string" || args.path.length === 0) return undefined;
  // A read starting after line 1 cannot have loaded the whole file. A limit is
  // only accepted when the result carries every line (no continuation notice).
  if (args.offset !== undefined && args.offset !== null && args.offset !== 1) return undefined;
  const text = messageText(message.content);
  if (!text || !isCompleteReadText(message, text)) return undefined;
  const path = resolveReadPath(args.path, cwd);
  const skill = path ? discoveredByPath.get(path) : undefined;
  if (!skill) return undefined;
  const toolCallId =
    typeof message.toolCallId === "string" && message.toolCallId.length > 0
      ? message.toolCallId
      : undefined;
  return {
    name: skill.name,
    text,
    tokens: countTokens(text),
    source: {
      entryId,
      kind: "read",
      authority: "toolResult",
      filePath: skill.filePath,
      baseDir: baseDirOf(skill),
      ...(toolCallId ? { toolCallId } : {}),
    },
  };
}

const EXPANSION_BLOCK =
  /^(<skill name="([^"]+)" location="([^"]+)">\n[\s\S]*?\n<\/skill>)(?:\n\n([\s\S]+))?$/;

function recognizeExpansion(
  entryId: string,
  text: string,
  discoveredByPath: ReadonlyMap<string, DiscoveredSkill>,
): RecognizedLoad | undefined {
  const parsed = parseSkillBlock(text);
  if (!parsed) return undefined;
  const match = EXPANSION_BLOCK.exec(text);
  if (!match) return undefined;
  const [, block, name, location, args] = match;
  if (!block || name !== parsed.name || location !== parsed.location) return undefined;
  const skill = discoveredByPath.get(resolve(parsed.location));
  if (!skill || skill.name !== parsed.name) return undefined;
  const baseDir = baseDirOf(skill);
  // Pi's expansion always starts the content with this exact relative-path header.
  // Requiring it, plus the advertised name and path, rejects an unrelated or
  // hand-written block without rereading the skill file from disk.
  if (!parsed.content.startsWith(`References are relative to ${baseDir}.\n\n`)) return undefined;
  return {
    name: skill.name,
    text: block,
    tokens: countTokens(block),
    source: {
      entryId,
      kind: "skill-command",
      authority: "user",
      filePath: skill.filePath,
      baseDir,
      ...(args !== undefined ? { arguments: args } : {}),
    },
  };
}

function normalizeBudget(budgetTokens: number): number {
  if (!Number.isFinite(budgetTokens) || budgetTokens <= 0) return 0;
  return Math.floor(budgetTokens);
}

function reloadGuidanceFor(evicted: readonly string[]): string | undefined {
  if (evicted.length === 0) return undefined;
  const names = evicted.map((name) => `\`${name}\``).join(", ");
  return `These skills were loaded earlier but their text is not kept here: ${names}. Load each one again before applying it.`;
}

/**
 * Reconstruct loaded skill instructions from the active Pi branch, without a second
 * store and without rereading skill files from disk. Each skill's newest recognized
 * load wins. The supplied o200k budget runs over every newest load, raw or omitted,
 * newest first. Only the newest omitted loads that fit are returned as retained
 * copies; raw loads stay where the model already sees them, and evicted names are
 * reported only when the skill's text is not visible raw elsewhere on the branch.
 */
export function retainSkills(input: SkillRetentionInput): SkillRetentionResult {
  const budget = normalizeBudget(input.budgetTokens);
  if (budget === 0) {
    return {
      retained: [],
      evicted: [],
      retainedTokens: 0,
      accountedTokens: 0,
      budgetTokens: 0,
    };
  }

  const cwd = resolve(input.cwd ?? process.cwd());
  const discoveredByPath = new Map<string, DiscoveredSkill>();
  for (const skill of input.skills) {
    const path = resolve(skill.filePath);
    if (!discoveredByPath.has(path)) discoveredByPath.set(path, skill);
  }

  const readCalls = new Map<string, ReadCall>();
  const latest = new Map<string, { readonly load: RecognizedLoad; readonly raw: boolean }>();
  const visibleRawNames = new Set<string>();

  for (const entry of input.branch) {
    if (entry.type !== "message") continue;
    const message = entry.message as unknown as Record<string, unknown>;
    const role = message.role;
    if (role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content as {
        type?: string;
        id?: unknown;
        name?: unknown;
        arguments?: unknown;
      }[]) {
        if (
          block?.type !== "toolCall" ||
          block.name !== "read" ||
          typeof block.id !== "string" ||
          block.id.length === 0
        ) {
          continue;
        }
        const args =
          block.arguments && typeof block.arguments === "object"
            ? (block.arguments as ReadCall)
            : {};
        readCalls.set(block.id, args);
      }
      continue;
    }

    if (role === "toolResult" && message.toolName === "read") {
      const callId = typeof message.toolCallId === "string" ? message.toolCallId : "";
      const args = callId ? readCalls.get(callId) : undefined;
      if (!args) continue;
      const load = recognizeRead(entry.id, message, args, cwd, discoveredByPath);
      if (!load) continue;
      recordLoad(load, input.rawEntryIds.has(entry.id), latest, visibleRawNames);
      continue;
    }

    if (role === "user") {
      const text = messageText(message.content);
      if (!text) continue;
      const load = recognizeExpansion(entry.id, text, discoveredByPath);
      if (!load) continue;
      recordLoad(load, input.rawEntryIds.has(entry.id), latest, visibleRawNames);
    }
  }

  const ordered = [...latest.values()].map(({ load, raw }) => ({ ...load, raw }));
  let cutoff = ordered.length;
  let accountedTokens = 0;
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const load = ordered[index]!;
    if (accountedTokens + load.tokens > budget) break;
    accountedTokens += load.tokens;
    cutoff = index;
  }

  const retained = ordered
    .slice(cutoff)
    .filter((load) => !load.raw)
    .map(
      (load): RetainedSkill => ({
        name: load.name,
        text: load.text,
        tokens: load.tokens,
        source: load.source,
      }),
    );
  const evicted = ordered
    .slice(0, cutoff)
    .filter((load) => !load.raw && !visibleRawNames.has(load.name))
    .map((load) => load.name);
  const reloadGuidance = reloadGuidanceFor(evicted);
  const retainedTokens = retained.reduce((total, skill) => total + skill.tokens, 0);

  return {
    retained,
    evicted,
    ...(reloadGuidance !== undefined ? { reloadGuidance } : {}),
    retainedTokens,
    accountedTokens,
    budgetTokens: budget,
  };
}

function recordLoad(
  load: RecognizedLoad,
  raw: boolean,
  latest: Map<string, { readonly load: RecognizedLoad; readonly raw: boolean }>,
  visibleRawNames: Set<string>,
): void {
  latest.delete(load.name);
  latest.set(load.name, { load, raw });
  if (raw) visibleRawNames.add(load.name);
}
