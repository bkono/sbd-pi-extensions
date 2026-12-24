import {
  type SessionEntry,
  sessionEntryToContextMessages,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { OMState } from "./state.js";
import { countTokens } from "./tokens.js";
import { messageParts, type Part, truncateByTokens } from "./transcript.js";
import { parseObservationGroups } from "./upstream/observation-groups";

export const RECALL_MAX_TOKENS = 20_000;
const PAGE = 4_000;
const NEIGHBOR_CHARS = 600;
export const recallParams = Type.Object(
  {
    query: Type.Optional(
      Type.String({
        description: "Literal text, case insensitive. Up to five newest original passages.",
      }),
    ),
    range: Type.Optional(
      Type.String({ description: "Inclusive first:last entry IDs, or one entry ID to page." }),
    ),
    part: Type.Optional(Type.Integer({ minimum: 0, description: "Part index from a hit." })),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, description: "Character offset in that part." }),
    ),
  },
  { additionalProperties: false },
);

interface Source extends Part {
  id: string;
  index: number;
  position: number;
  user: boolean;
}

export function sources(branch: readonly SessionEntry[], allowed?: ReadonlySet<string>): Source[] {
  let position = 0;
  return branch.flatMap((entry) => {
    if (entry.type !== "message" && entry.type !== "custom_message") return [];
    position++;
    if (allowed && !allowed.has(entry.id)) return [];
    if (
      entry.type === "message" &&
      entry.message.role === "bashExecution" &&
      entry.message.excludeFromContext
    )
      return [];
    return sessionEntryToContextMessages(entry).flatMap((message) =>
      messageParts(message, { toolResultMaxTokens: 8000, reasoningMaxChars: 4000 }).map(
        (part, index) => ({
          ...part,
          id: entry.id,
          index,
          position,
          user: message.role === "user",
        }),
      ),
    );
  });
}

function page(part: Source, start: number, end: number): string {
  const { id, index, body } = part;
  const before = start > 0 ? ` previous offset=${Math.max(0, start - PAGE)}` : "";
  const after = end < body.length ? ` next offset=${end}` : "";
  return `[entry ${id} part ${index} · ${part.title} · offset=${start}${before}${after}${part.clipped ? " · source clipped" : ""}]\n${body.slice(start, end)}`;
}

function search(parts: Source[], query: string): string {
  const needle = query.toLowerCase();
  const passages: string[] = [];
  // Only user messages can qualify an assignment. Index by original position:
  // filtering a grant, redaction or echo must never join distant messages.
  const users = new Map<number, Source>();
  for (const part of parts) if (part.user) users.set(part.position, part);
  let limited = false;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    if (part.echo) continue;
    const body = part.reasoning
      ? part.body.slice(0, 2000)
      : part.brief
        ? part.body.slice(0, 6000)
        : part.body;
    if (part.clipped || body.length < part.body.length) limited = true;
    if (passages.length === 5) continue;
    const match = body.toLowerCase().lastIndexOf(needle);
    if (match < 0) continue;
    const start = Math.max(0, match - 900);
    const end = Math.min(part.body.length, match + query.length + 1400);
    let passage = page(part, start, end);
    for (const delta of [1, -1]) {
      const neighbor = users.get(part.position + delta);
      if (!neighbor || neighbor.body.toLowerCase().includes(needle)) continue;
      users.delete(neighbor.position);
      const from = delta > 0 ? 0 : Math.max(0, neighbor.body.length - NEIGHBOR_CHARS);
      const to = Math.min(neighbor.body.length, from + NEIGHBOR_CHARS);
      passage += `\n\n${delta > 0 ? "Following" : "Preceding"} message:\n${page(neighbor, from, to)}`;
    }
    passages.push(passage);
  }
  const note = limited
    ? "\n[Some sources clipped or not fully searched. Page a brief with range, part and offset.]"
    : "";
  if (!passages.length) return `No raw history matches.${note}`;
  let result = "";
  for (const passage of passages) {
    if (countTokens(result + passage) > RECALL_MAX_TOKENS - 100) {
      if (!result) result = truncateByTokens(passage, RECALL_MAX_TOKENS - 100);
      return `${result}\n[Additional text omitted.]${note}`;
    }
    result += `${passage}\n\n`;
  }
  return result.trimEnd() + note;
}

export function recall(parts: Source[], params: Static<typeof recallParams>): string {
  const { range, part, offset = 0, query } = params;
  if (!range) return query ? search(parts, query) : "Pass range or query.";
  if (part !== undefined) {
    const item = parts.find((row) => row.id === range && row.index === part);
    if (!item || offset >= item.body.length || offset < 0) return "No such passage.";
    return truncateByTokens(
      page(item, offset, Math.min(item.body.length, offset + PAGE)),
      RECALL_MAX_TOKENS,
    );
  }
  const out: string[] = [];
  for (const segment of range.split(",")) {
    const [first, last = first] = segment.split(":").map((s) => s.trim());
    const start = parts.findIndex((p) => p.id === first);
    let end = parts.length - 1;
    while (end >= 0 && parts[end]?.id !== last) end--;
    if (start < 0 || end < start) return "No entries found for range.";
    for (const row of parts.slice(start, end + 1))
      out.push(page(row, 0, row.brief ? Math.min(6000, row.body.length) : row.body.length));
  }
  return truncateByTokens(out.join("\n\n"), RECALL_MAX_TOKENS);
}

/** Pin only exact members. Reflection ranges may span unrelated messages and
 * inferred headings are not authority. Only accept a provable whole fold. */
export function parentRecall(
  groups: readonly string[],
  state: OMState,
  branch: SessionEntry[],
  live: () => boolean,
): ToolDefinition<typeof recallParams> | undefined {
  if (!groups.length || !live()) return;
  const members = new Set<string>();
  const reflected = state.reflection;
  const foldedGroups = reflected ? parseObservationGroups(reflected.observations) : [];
  for (const id of groups) {
    const active = state.activeChunks.find((chunk) => chunk.id === id);
    const ids = active
      ? [id]
      : foldedGroups.length === 1 && foldedGroups[0]?.id === id && reflected?.wholeFoldGroup === id
        ? reflected.foldedChunkIds
        : [];
    if (!ids.length) return;
    for (const chunkId of ids) {
      const chunk = state.chunks.get(chunkId);
      if (!chunk?.entryIds.length || !state.activated.includes(chunkId)) return;
      for (const entryId of chunk.entryIds) members.add(entryId);
    }
  }
  const entries = branch.filter((entry) => members.has(entry.id));
  if (entries.length !== members.size) return;
  // Only an OM omission authorizes reading behind a context edit.
  for (const e of entries) {
    if (state.independentEdits.has(e.id) || (e.type === "custom_message" && !e.display))
      members.delete(e.id);
  }
  const pinned = sources(branch, members).filter((row) => !row.reasoning && !row.echo);
  if (!pinned.length) return;
  return {
    name: "parent_recall",
    label: "Recall granted evidence",
    description: "Read only evidence explicitly shared for this task. Pass a query or entry range.",
    parameters: recallParams,
    async execute(_id, params, signal) {
      if (!live() || signal?.aborted) throw new Error("Parent grant revoked");
      const text = recall(pinned, params);
      await Promise.resolve();
      if (!live() || signal?.aborted) throw new Error("Parent grant revoked");
      return { content: [{ type: "text", text }], details: undefined };
    },
  };
}
