import {
  createBashToolDefinition,
  initTheme,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { beforeAll, describe, expect, it } from "vitest";
import { assistant, call, createTranscriptHarness, result, view } from "./fixture.js";

interface HtmlToolRenderer {
  renderCall(toolCallId: string, toolName: string, args: unknown): string | undefined;
  renderResult(
    toolCallId: string,
    toolName: string,
    result: Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
    details: unknown,
    isError: boolean,
  ): { collapsed?: string; expanded?: string } | undefined;
}

const packageEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
const [{ createToolHtmlRenderer }, { getThemeByName }] = await Promise.all([
  import(new URL("./core/export-html/tool-renderer.js", packageEntry).href) as Promise<{
    createToolHtmlRenderer(deps: {
      getToolRenderers: (name: string) => ToolRenderers | undefined;
      theme: Theme;
      cwd: string;
      width?: number;
    }): HtmlToolRenderer;
  }>,
  import(new URL("./modes/interactive/theme/theme.js", packageEntry).href) as Promise<{
    getThemeByName: (name: string) => Theme | undefined;
  }>,
]);

beforeAll(() => initTheme("dark", false));

describe("HTML export renderer", () => {
  it("exports a folded live row's tool id with the native renderer without mutating the live row", async () => {
    const { row, command, resolve } = createTranscriptHarness({
      history: [assistant(call("shared", "bash"))],
    });
    const native = createBashToolDefinition(process.cwd());
    const live = row("shared", "bash", { command: "make" });
    live.updateResult(result("live output"));
    const folded = view(live);
    expect(folded).toContain("Ran make");
    expect(folded).not.toContain("live output");

    const html = createToolHtmlRenderer({
      getToolRenderers: (name) => resolve(name, () => (name === "bash" ? native : undefined)),
      theme: getThemeByName("dark")!,
      cwd: process.cwd(),
      width: 100,
    });
    const callHtml = html.renderCall("shared", "bash", { command: "make" });
    const exported = Array.from({ length: 8 }, (_, i) => `exported detail ${i + 1}`).join("\n");
    const resultHtml = html.renderResult(
      "shared",
      "bash",
      [{ type: "text", text: exported }],
      undefined,
      false,
    );

    expect(callHtml).toContain("$ make");
    expect(resultHtml).toBeDefined();
    expect(resultHtml?.collapsed).toContain("exported detail 8");
    expect(resultHtml?.collapsed).not.toContain("exported detail 1");
    expect(resultHtml?.expanded).toContain("exported detail 1");
    expect(resultHtml?.expanded).toContain("exported detail 8");
    expect(view(live)).toBe(folded);
    await command("fold");
    expect(view(live)).toContain("live output");
  });

  it("delegates fresh-state and standalone HTML slots to the native renderer", () => {
    const { resolve } = createTranscriptHarness();
    const native = createBashToolDefinition(process.cwd());
    const wrapped = resolve("bash", () => native)!;
    expect(wrapped).not.toBe(native);
    const html = createToolHtmlRenderer({
      getToolRenderers: () => wrapped,
      theme: getThemeByName("dark")!,
      cwd: process.cwd(),
    });

    expect(html.renderCall("fresh", "bash", { command: "echo hi" })).toContain("$ echo hi");
    const fresh = html.renderResult(
      "fresh",
      "bash",
      [{ type: "text", text: "fresh detail" }],
      undefined,
      false,
    );
    expect(fresh).toBeDefined();
    expect(fresh?.expanded).toContain("fresh detail");

    const standalone = html.renderResult(
      "standalone",
      "bash",
      [{ type: "text", text: "solo detail" }],
      undefined,
      false,
    );
    expect(standalone).toBeDefined();
    expect(standalone?.expanded).toContain("solo detail");
  });
});
