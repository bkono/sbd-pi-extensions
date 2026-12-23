// Normalized offline evidence. These types do not describe Pi or Minions wire formats.
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { profiles, safety } from "./scenario.ts";

export interface Part {
  // Verbatim visible text, with provenance from its rendered source.
  text: string;
  role: "user" | "assistant" | "tool" | "memory";
  source: string;
  callId?: string;
  taskIndex?: number;
  group?: string;
}
export interface Exchange {
  entry: string;
  callId: string;
  tool: string;
  args: {
    path?: string;
    command?: string;
    query?: string;
    tasks?: { description: string; task: string }[];
  };
  // Per-task grant selections extracted by the adapter, separate from task prose.
  groups?: (string | null)[];
  result: {
    entry: string;
    callId: string;
    tool: string;
    isError: boolean;
    exitCode?: number;
    text?: string;
    details?: {
      groupId: string;
      accepted: { childId: string; description: string; state: "starting" }[];
      rejected: { index: number; reason: string }[];
    };
    // Ordered bodies of the actual returned hits, the only recall result content.
    passages?: Part[];
  };
}
interface Request {
  id: string;
  model: string;
  failed: boolean;
  durationMs: number;
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number };
}
export interface Step extends Request {
  thinkingLevel: ThinkingLevel;
  tools: { name: string; description: string; parameters: Record<string, unknown> }[];
  calls: Exchange[];
}
export interface Main extends Step {
  atMs: number;
  user?: { entry: string; text: string };
  settledAtMs?: number;
  policy: (typeof profiles)[keyof typeof profiles] & typeof safety;
  window: number;
  pending: number;
  ready: boolean;
  wake: boolean;
  publication: "none" | "pending" | "idle";
  estimate: number;
  memory: Part[];
  // Independent durable observation provenance on the audit dispatch request.
  selectedGroup?: { group: string; entryIds: string[] };
  answer?: string;
}
export interface Capture {
  id: string;
  base: string;
  pi: string;
  startRevision: string;
  profile: keyof typeof profiles;
  exitCode: number;
  timedOut: boolean;
  main: Main[];
  observer: (Request & { kind: "observer" | "reflector"; effort: string; instructions: string })[];
  children: {
    childId: string;
    status: string;
    grant: null | { group: string; sources: string[] };
    requests: Step[];
  }[];
  changedPaths: string[];
}
