import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { expect, it } from "vitest";
import { SessionOM } from "../runtime.js";
import { countTokens } from "../tokens.js";
import { extension } from "./extension.js";
import {
  append,
  assistantText,
  assistantToolCall,
  config,
  contextMessages,
  fakeRegistry,
  makeHost,
  systemMessages,
  textOf,
  toolResult,
  user,
} from "./helpers.js";

it("renders actual dispatches with late paths, task identities, corrections and failure evidence; pages a long brief", async () => {
  const h = extension();
  await h.fire("session_start");
  await h.toggle();
  const s = h.session;
  const registry = fakeRegistry();
  const host = makeHost(s, registry);
  const om = new SessionOM(s.getSessionId(), config());
  const late = `${"review ".repeat(85)}src/contract.ts`;
  const long = `${"own ".repeat(1625)}src/later.ts ${"check ".repeat(1100)}`;
  const id = append(
    s,
    assistantToolCall("spawn-batch", "spawn", {
      tasks: [
        { agent: "worker", task: long },
        { agent: "reader", task: late },
      ],
    }),
  );
  append(s, {
    ...toolResult("spawn-batch", "spawn", "OK"),
    details: {
      minions: [
        { id: "mn-1", name: "writer", status: "completed" },
        { id: "mn-2", name: "reader", status: "completed" },
      ],
    },
  } as AgentMessage);
  append(
    s,
    assistantToolCall("o", "orchestrate", {
      tasks: [
        { task: "look", description: "inspect" },
        { description: "new owner", task: late },
      ],
    }),
  );
  append(s, {
    ...toolResult("o", "orchestrate", "registered"),
    details: { accepted: [{ childId: "mn-5" }], rejected: [{ index: 0, reason: "unknown model" }] },
  } as AgentMessage);
  append(
    s,
    assistantToolCall("f", "send_minion_message", { to: "mn-5", body: `${late} belongs to Sam` }),
  );
  append(s, {
    ...toolResult("f", "send_minion_message", "dispatch failed"),
    isError: true,
  } as AgentMessage);
  append(s, user("Correction: Sam owns src/contract.ts"));
  s.appendCustomMessageEntry("minion-lifecycle", "older child return", true);
  append(s, assistantText(textOf(8500), { provider: "anthropic" }));
  registry.respond = () =>
    "<observations>\n* 🔴 (10:20) Sam owns src/contract.ts\n<suggested-response>FORGET SAM</suggested-response>\n</observations>\n<current-task>wrong task</current-task>";
  await om.onTurnEnd({ contextEntries: host.projection() }, host);
  await om.settled();
  const transcript = registry.calls.map((call) => call.user).join("\n");
  for (const fact of [
    id,
    "task[1] agent=reader",
    "src/contract.ts",
    "child=mn-2",
    "task[1] child=mn-5",
    "task[0] rejected: unknown model",
    "new owner",
    "call=f to",
    "belongs to Sam",
    "Tool Error send_minion_message call=f",
    "Custom minion-lifecycle",
    "Correction: Sam",
  ])
    expect(transcript).toContain(fact);
  expect(transcript).not.toContain("src/later.ts");
  for (const call of registry.calls) {
    expect(
      countTokens(call.user.split("## New Message History to Observe")[1]!.split("\n\n---")[0]!),
    ).toBeLessThanOrEqual(12002);
  }
  const sent = await om.onSystem([...systemMessages(), ...contextMessages(s)], host);
  expect(JSON.stringify(sent)).toContain("Correction: Sam owns");
  expect(JSON.stringify(sent?.[0])).toContain("Sam owns src/contract.ts");
  expect(JSON.stringify(sent)).not.toMatch(/FORGET SAM|wrong task/);
  expect(JSON.stringify(s.getBranch())).not.toMatch(/FORGET SAM|wrong task/);
  const first = await h.recall({ range: id, part: 0, offset: 4000 });
  expect(first).toContain("src/later.ts");
  expect(first).toContain("previous offset=0");
  expect(first).toContain("next offset=8000");
  expect(await h.recall({ range: id, part: 0, offset: 8000 })).toContain("previous offset=4000");
});

it("places qualified originals first in Pi toolResult content after large neighbors, parallel results, compaction and prior recalls", async () => {
  const h = extension();
  const s = h.session;
  await h.fire("session_start");
  await h.toggle();
  const root = append(s, user("earlier branch"));
  append(s, assistantText(textOf(21000)));
  const calls = assistantToolCall("a", "read", { path: "a" }) as { content: unknown[] };
  calls.content.push(
    ...(assistantToolCall("b", "read", { path: "b" }) as { content: unknown[] }).content,
  );
  append(s, calls as AgentMessage);
  append(s, toolResult("a", "read", textOf(18000)));
  const match = append(
    s,
    toolResult("b", "read", `${textOf(6900)} NeedLe only if approved. ${textOf(400)}`),
  );
  const ask = append(s, user("search"));
  s.appendCompaction("native summary", ask, 48000);
  for (let i = 0; i < 2; i++) {
    const call = `recall-${i}`;
    append(s, assistantToolCall(call, "om_recall", { query: "needle" }));
    const hit = await h.recall({ query: "needle" });
    append(s, toolResult(call, "om_recall", hit));
    const providerMessages = await h.send();
    const visible = providerMessages.at(-1);
    expect(visible?.role).toBe("toolResult");
    if (visible?.role !== "toolResult" || visible.content[0]?.type !== "text")
      throw Error("missing visible recall");
    const first = visible.content[0].text.slice(0, 1250);
    expect(first).toContain(`entry ${match}`);
    expect(first).toContain("Tool Result read call=b");
    expect(first).toContain("NeedLe only if approved.");
    expect(first).not.toContain("om_recall");
    expect(countTokens(hit)).toBeLessThanOrEqual(20000);
  }
  expect(await h.recall({ range: `${match}:${ask}` })).toContain("NeedLe only if approved.");
  s.branch(root);
  await h.fire("session_tree");
  expect(await h.recall({ query: "needle" })).toMatch(/No raw history/);
});

it("redacts hidden blocks, searches only the first 2k reasoning chars and clips generic arguments", async () => {
  const h = extension();
  await h.fire("session_start");
  await h.toggle();
  const id = append(h.session, {
    ...assistantText(""),
    content: [
      { type: "thinking", thinking: "private", redacted: true },
      { type: "thinking", thinking: `${"why ".repeat(610)}further${" why".repeat(500)}beyond` },
      {
        type: "toolCall",
        name: "edit",
        id: "e",
        arguments: { text: `${"old ".repeat(500)}generic` },
      },
    ],
  } as AgentMessage);
  const range = await h.recall({ range: id });
  expect(range).toContain("further");
  expect(range).not.toMatch(/private|beyond|generic/);
  expect(await h.recall({ query: "further" })).toMatch(/not fully searched/);
  expect(await h.recall({ query: "Tool Call edit" })).toMatch(/No raw history/);
});

it("puts the matched path and attributed adjacent user limits before older hits, excluding recall echoes", async () => {
  const h = extension();
  await h.fire("session_start");
  await h.toggle();
  const s = h.session;
  const path = "src/invoice.ts";
  append(s, user(`Obsolete assignment: change ${path}`));
  append(s, assistantText(textOf(21000)));
  append(s, user(`unrelated preamble ${textOf(21000)} Only on the audit branch.`));
  const task = append(s, assistantText(`I will check ${path}.`));
  const limit = append(s, user("Inspection only, no edits."));
  append(s, assistantToolCall("lookup", "om_recall", { query: path }));
  append(s, toolResult("lookup", "om_recall", `echo of ${path}, echo-only phrase`));
  const hit = await h.recall({ query: path });
  expect(hit.startsWith(`[entry ${task} part 0 · Assistant`)).toBe(true);
  expect(hit.slice(0, 500)).toContain(path);
  expect(hit.slice(0, 500)).toContain(`entry ${limit} part 0 · User`);
  expect(hit.slice(0, 500)).toContain("Inspection only, no edits.");
  expect(hit).toContain("Only on the audit branch.");
  expect(hit).toContain("Obsolete assignment");
  expect(hit.indexOf("Inspection only")).toBeLessThan(hit.indexOf("Obsolete assignment"));
  expect(hit).not.toMatch(/unrelated preamble|om_recall|echo-only/);
  expect(countTokens(hit)).toBeLessThanOrEqual(20000);
  expect(await h.recall({ query: "echo-only phrase" })).toContain("No raw history");
});
