import { homedir } from "node:os";
import { resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { MessageTokenCache } from "./tokens.js";

export interface DiscoveredSkill {
  name: string;
  filePath: string;
}
type User = Extract<AgentMessage, { role: "user" }>;
type Assistant = Extract<AgentMessage, { role: "assistant" }>;
type Result = Extract<AgentMessage, { role: "toolResult" }>;
interface Load {
  name: string;
  entryId: string;
  message: Result | User;
  call?: Assistant;
}

function complete(message: Result): boolean {
  const details = message.details as
    | {
        truncation?: { truncated?: boolean };
        ptcValue?: { continuation?: unknown; truncation?: unknown; error?: unknown };
      }
    | undefined;
  if (
    message.isError ||
    details?.truncation?.truncated ||
    details?.ptcValue?.continuation ||
    details?.ptcValue?.truncation ||
    details?.ptcValue?.error
  )
    return false;
  return (
    message.content.length > 0 &&
    message.content.every(
      (b) =>
        b.type === "text" &&
        b.text &&
        !/\[(?:Showing lines |Output truncated:|\d+ more lines in file\. Use offset=|Line \d+ is .* exceeds )/.test(
          b.text,
        ),
    )
  );
}

/** Read only session evidence. Never replace the text with today's file contents. */
export function retainSkills(
  branch: SessionEntry[],
  visible: Set<string>,
  skills: readonly DiscoveredSkill[],
  cwd: string,
  tokens: MessageTokenCache,
) {
  const paths = new Map(skills.map((skill) => [resolve(cwd, skill.filePath), skill.name]));
  const calls = new Map<string, { name: string; call: Assistant }>();
  const latest = new Map<string, Load>();
  const add = (load: Load) => {
    latest.delete(load.name);
    latest.set(load.name, load);
  };
  for (const entry of branch) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "user") {
      const first =
        typeof message.content === "string"
          ? message.content
          : message.content.find((block) => block.type === "text")?.text;
      const match = first?.match(
        /^(<skill name="([^"]+)" location="([^"]+)">\nReferences are relative to .+?\.\n\n[\s\S]+?\n<\/skill>)(?:\n\n[\s\S]+)?$/,
      );
      if (match && paths.get(resolve(cwd, match[3]!)) === match[2])
        add({ name: match[2]!, entryId: entry.id, message: { ...message, content: match[1]! } });
    }
    if (message.role === "assistant") {
      calls.clear();
      if (message.stopReason === "aborted" || message.stopReason === "error") continue;
      for (const block of message.content) {
        if (block.type !== "toolCall" || block.name !== "read") continue;
        const { path, offset, symbol } = block.arguments;
        if (
          typeof path !== "string" ||
          (offset !== undefined && Number(offset) !== 1) ||
          symbol !== undefined
        )
          continue;
        const name = paths.get(
          resolve(cwd, path.replace(/^@/, "").replace(/^~\//, `${homedir()}/`)),
        );
        if (name) calls.set(block.id, { name, call: message });
      }
    }
    if (message.role === "toolResult" && message.toolName === "read") {
      const read = calls.get(message.toolCallId);
      calls.delete(message.toolCallId);
      if (read && complete(message)) add({ ...read, entryId: entry.id, message });
    }
  }
  let remaining = 24_000;
  const missing: string[] = [];
  const copies: Load[] = [];
  for (const load of [...latest.values()].reverse()) {
    remaining -= tokens.count([load.message]);
    if (visible.has(load.entryId)) continue;
    if (remaining < 0) missing.push(load.name);
    else copies.unshift(load);
  }
  // Rebuild a parallel read as a single call message with only retained
  // calls. Replaying its other blocks would reintroduce unrelated history.
  const messages: AgentMessage[] = [];
  const emitted = new Set<Assistant>();
  for (const load of copies) {
    if (!load.call) {
      messages.push(load.message);
      continue;
    }
    if (emitted.has(load.call)) continue;
    emitted.add(load.call);
    const results = copies
      .filter((other) => other.call === load.call)
      .map((other) => other.message as Result);
    const ids = new Set(results.map((r) => r.toolCallId));
    messages.push(
      {
        ...load.call,
        content: load.call.content.filter(
          (block) => block.type === "toolCall" && ids.has(block.id),
        ),
      },
      ...results,
    );
  }
  return { messages, missing, retained: latest.size - missing.length };
}
