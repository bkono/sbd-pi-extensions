import {
  createEventBus,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import piObservationalMemory from "../index.js";
import { contextMessages, fakeModel, fakeRegistry, newSession, systemMessages } from "./helpers.js";

export function extension(initial = newSession(), connect?: (pi: ExtensionAPI) => void) {
  let session = initial;
  const registry = fakeRegistry();
  const hooks = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const commands = new Map<string, (args: string, ctx: ExtensionCommandContext) => Promise<void>>();
  const tools = new Map<string, ToolDefinition>();
  const renderers = new Map<string, unknown>();
  let active = ["read"];
  const pi = {
    events: createEventBus(),
    on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
      hooks.set(name, handler),
    registerCommand: (
      name: string,
      cmd: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
    ) => commands.set(name, cmd.handler),
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    registerEntryRenderer: (type: string, fn: unknown) => renderers.set(type, fn),
    getCommands: () => [
      { name: "skill:proof", source: "skill", sourceInfo: { path: "/skills/proof/SKILL.md" } },
    ],
    getActiveTools: () => active,
    getAllTools: () => [...tools.values()],
    setActiveTools: (names: string[]) => {
      active = names;
    },
    getSessionName: () => undefined,
    setSessionName: vi.fn(),
    appendEntry: (type: string, data: unknown) => session.appendCustomEntry(type, data),
  } as unknown as ExtensionAPI;
  connect?.(pi);
  piObservationalMemory(pi);
  const ctx = {
    get sessionManager() {
      return session;
    },
    cwd: "/tmp/pi-om-test",
    modelRegistry: registry,
    model: fakeModel("openai-codex", "gpt-6.1-sol"),
    mode: "rpc",
    isIdle: () => true,
    ui: { setStatus: vi.fn(), notify: vi.fn() },
  } as unknown as ExtensionCommandContext;
  const fire = async (name: string, event: unknown = {}) => hooks.get(name)?.(event, ctx);
  const toggle = () => commands.get("om:toggle")!("", ctx);
  const send = async (messages = [...systemMessages(), ...contextMessages(session)]) => {
    const result = (await fire("context_with_system", { messages })) as
      | { messages?: typeof messages }
      | undefined;
    return result?.messages ?? messages;
  };
  const boundary = () => ({
    context: { contextEntries: session.buildSessionProjection().entries },
    entries: [],
  });
  const recall = async (params: Record<string, unknown>) => {
    const result = await tools
      .get("om_recall")!
      .execute("lookup", params, undefined, undefined, ctx as never);
    return result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
  };
  return {
    pi,
    ctx,
    registry,
    tools,
    commands,
    renderers,
    fire,
    toggle,
    send,
    recall,
    boundary,
    get session() {
      return session;
    },
    switchTo: (next: SessionManager) => {
      session = next;
      return fire("session_start");
    },
  };
}
