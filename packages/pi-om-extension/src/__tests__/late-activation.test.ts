import { expect, it, vi } from "vitest";
import { replayState } from "../state.js";
import { extension } from "./extension.js";
import { append, assistantText, deferred, OBSERVATION_RESPONSE, textOf, user } from "./helpers.js";

async function lateActivation(batches: number) {
  const h = extension();
  await h.fire("session_start");
  const ids = Array.from({ length: batches }, (_, i) =>
    append(h.session, assistantText(`evidence-${i} ${textOf(10_000)}`)),
  );
  await h.toggle();
  return { ...h, ids, state: () => replayState(h.session.getBranch()) };
}

it("accepts the next input while catching up, then publishes ordered idle work on a qualifying wake", async () => {
  const h = await lateActivation(11);
  const held = deferred<string>();
  h.registry.respond = () => held.promise;
  append(h.session, user("continue"));
  await h.send();
  expect(h.registry.calls).toHaveLength(1);
  append(h.session, assistantText("done"));
  await h.fire("turn_end", h.boundary());
  await h.fire("agent_before_settle", h.boundary());
  await h.fire("agent_settled");
  const latest = user("next assignment");
  append(h.session, latest);
  expect(await h.send()).toContainEqual(latest);
  expect(h.registry.calls).toHaveLength(1);
  expect(h.state().chunks.size).toBe(0);

  append(h.session, assistantText("ok"));
  await h.fire("turn_end", h.boundary());
  await h.fire("agent_before_settle", h.boundary());
  await h.fire("agent_settled");
  held.resolve(OBSERVATION_RESPONSE);
  await vi.waitFor(() => expect(h.state().bufferedEntryIds.has(h.ids.at(-1)!)).toBe(true));
  const covered = h.state().buffered.flatMap((chunk) => chunk.entryIds);
  expect(covered.slice(0, h.ids.length)).toEqual(h.ids);
  expect(new Set(covered).size).toBe(covered.length);
  expect(h.state().activated).toHaveLength(0);
  const sent = await h.send();
  expect(sent).toContainEqual(latest);
  expect(JSON.stringify(sent[0])).toContain("fix auth bug");
  expect(JSON.stringify(sent)).not.toContain("evidence-0");
  expect(await h.recall({ query: "evidence-0" })).toContain("evidence-0");
});

it("stops eager background work on abort without restarting it at turn end", async () => {
  const h = await lateActivation(7);
  const held = deferred<string>();
  h.registry.respond = () => held.promise;
  const run = new AbortController();
  h.ctx.signal = run.signal;
  await h.send();
  expect(h.registry.calls).toHaveLength(1);
  run.abort();
  await h.fire("turn_end", { ...h.boundary(), outcome: "aborted" });
  await h.fire("agent_settled", { aborted: true });
  held.resolve(OBSERVATION_RESPONSE);
  await new Promise((resolve) => setImmediate(resolve));
  expect(h.registry.calls[0]?.signal?.aborted).toBe(true);
  expect(h.registry.calls).toHaveLength(1);
  expect(h.state().chunks.size).toBe(0);
});

it("shows pressure progress, cancels a stuck second batch and resumes from the first durable chunk", async () => {
  const h = await lateActivation(4);
  h.ctx.model!.contextWindow = 32_000;
  const run = new AbortController();
  h.ctx.signal = run.signal;
  const held = deferred<string>();
  const first = deferred<string>();
  h.registry.respond = () => (h.registry.calls.length === 1 ? first.promise : held.promise);
  const request = h.send();
  const status = () => vi.mocked(h.ctx.ui.setStatus).mock.lastCall?.[1];
  const initial = status();
  expect(initial).toMatch(/pressure.*unprepared/);
  first.resolve(OBSERVATION_RESPONSE);
  await vi.waitFor(() => expect(h.registry.calls).toHaveLength(2));
  expect(status()).toMatch(/pressure.*unprepared/);
  expect(status()).not.toEqual(initial);
  run.abort();
  await request;
  expect(h.registry.calls[1]?.signal?.aborted).toBe(true);
  expect(status()).not.toContain("pressure");
  await h.fire("turn_end", { ...h.boundary(), outcome: "aborted" });
  await h.fire("agent_settled", { aborted: true });
  held.resolve(`${OBSERVATION_RESPONSE}\n<thread-title>Stale name</thread-title>`);
  await new Promise((resolve) => setImmediate(resolve));
  expect(h.pi.setSessionName).not.toHaveBeenCalled();
  expect(h.registry.calls).toHaveLength(2);
  expect(h.state().bufferedEntryIds).toEqual(new Set(h.ids.slice(0, 1)));
  expect(h.state().activated).toHaveLength(0);

  h.ctx.signal = new AbortController().signal;
  h.registry.respond = () => OBSERVATION_RESPONSE;
  const sent = await h.send();
  expect(JSON.stringify(sent)).not.toContain("evidence-0");
  expect(h.state().observedEntryIds).toEqual(new Set(h.ids.slice(0, 3)));
  expect(h.registry.calls).toHaveLength(4);
});

it.each([
  "release",
  "abort",
])("rechecks pressure after one pending idle batch: %s", async (action) => {
  const h = await lateActivation(4);
  const held = deferred<string>();
  h.registry.respond = () => held.promise;
  await h.fire("agent_before_settle", h.boundary());
  await h.fire("agent_settled");
  expect(h.registry.calls).toHaveLength(1);
  // One 10k batch suffices for a 34k input budget. The remaining history can wait.
  h.ctx.model!.contextWindow = 50_000;
  const run = new AbortController();
  h.ctx.signal = run.signal;
  const request = h.send();
  expect(h.ctx.ui.setStatus).toHaveBeenLastCalledWith("om", expect.stringContaining("pressure"));
  if (action === "abort") run.abort();
  else held.resolve(OBSERVATION_RESPONSE);
  await request;
  expect(h.registry.calls[0]?.signal?.aborted).toBe(action === "abort");
  held.resolve(OBSERVATION_RESPONSE);
  await new Promise((resolve) => setImmediate(resolve));
  expect(h.registry.calls).toHaveLength(1);
  expect(h.state().chunks.size).toBe(action === "abort" ? 0 : 1);
  expect(h.state().activated).toHaveLength(action === "abort" ? 0 : 1);
});
