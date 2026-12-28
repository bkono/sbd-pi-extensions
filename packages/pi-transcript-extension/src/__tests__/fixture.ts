import { stripVTControlCharacters } from "node:util";
import {
  createBashToolDefinition,
  createReadToolDefinition,
  type ExtensionAPI,
  type MessageRenderer,
  ToolExecutionComponent,
  type ToolRendererResolver,
} from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import extension from "../index.js";

export const call = (id: string, name = "read") => ({ type: "toolCall", id, name });

export function assistant(...content: unknown[]) {
  return { type: "message", message: { role: "assistant", stopReason: "toolUse", content } };
}

export const result = (text: string, details?: unknown, isError = false) => ({
  content: [{ type: "text", text }],
  isError,
  details,
});

export function view(...rows: ToolExecutionComponent[]) {
  return stripVTControlCharacters(rows.flatMap((row) => row.render(110)).join("\n"));
}

type SessionManager = {
  buildContextEntries: () => unknown[];
  getLeafEntry?: () => unknown;
  getEntry?: (id: string) => unknown;
};

export function createTranscriptHarness(
  options: { history?: unknown[]; sessionManager?: SessionManager } = {},
) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  let resolve!: ToolRendererResolver;
  let lifecycle!: MessageRenderer;
  extension({
    on: (name, handler) => handlers.set(name, handler),
    registerCommand: (name, command) => commands.set(name, command),
    registerToolRenderer: (resolver) => {
      resolve = resolver;
    },
    registerMessageRenderer: (_, renderer) => {
      lifecycle = renderer;
    },
    registerShortcut() {},
  } as unknown as ExtensionAPI);
  const ui = {
    setHiddenThinkingLabel: vi.fn(),
    notify: vi.fn(),
    getToolsExpanded: () => false,
    select: vi.fn(async (_: unknown, choices: string[]) => choices[0]),
    requestRender: vi.fn(),
  };
  const sessionManager = options.sessionManager ?? {
    buildContextEntries: () => options.history ?? [],
  };
  const ctx = { mode: "tui", ui, sessionManager };
  const emit = (type: string, event: unknown = {}) => handlers.get(type)?.(event, ctx);
  emit("session_start");
  const command = (name: string, arg = "") => commands.get(name)!.handler(arg, ctx);
  function row(id: string, name = "read", args: unknown = { path: `${id}.ts` }) {
    const native = name === "read" ? createReadToolDefinition(".") : createBashToolDefinition(".");
    const renderer = resolve(name, () => native);
    return new ToolExecutionComponent(name, id, args, {}, renderer, ui, process.cwd());
  }
  return { row, command, emit, ui, resolve, lifecycle };
}
