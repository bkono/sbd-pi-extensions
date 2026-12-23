import { isDeepStrictEqual as same } from "node:util";
import type { Capture, Exchange, Main, Part, Step } from "./capture.ts";
import { measurements, metrics, spread } from "./metrics.ts";
import {
  checks,
  correction,
  followup,
  idleMs,
  instructions,
  longTurn,
  observer,
  pages,
  paths,
  policy,
  profiles,
  prompt,
  readers,
  safety,
  skill,
  weights,
  writers,
} from "./scenario.ts";

const text = (s: unknown): s is string => typeof s === "string" && !!s.trim();
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const distinct = (ids: string[]) => ids.every(text) && new Set(ids).size === ids.length;
const visible = (parts: Part[]) => parts.map((p) => p.text).join("");
type Check = (ok: unknown, label: string) => void;

function checkSteps(steps: Step[], required: string[], check: Check) {
  const first = steps[0];
  const tools = first?.tools ?? [];
  const names = tools.map((t) => t.name);
  check(
    text(first?.model) &&
      distinct(names) &&
      required.every((name) => names.includes(name)) &&
      tools.every((t) => text(t.description) && t.parameters?.type === "object") &&
      required.every(
        (name) =>
          Object.keys(tools.find((t) => t.name === name)?.parameters.properties ?? {}).length > 0,
      ),
    "tool definitions",
  );
  const levels: Step["thinkingLevel"][] = [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ];
  for (const r of steps) {
    check(
      levels.includes(r.thinkingLevel) && r.thinkingLevel === first.thinkingLevel,
      `effective thinking level ${r.id}`,
    );
    check(r.model === first.model && same(r.tools, tools), "model or tools changed");
    for (const c of r.calls ?? []) {
      check(
        names.includes(c.tool) &&
          (!["om_recall", "parent_recall"].includes(c.tool) || c.result?.text === undefined) &&
          text(c.entry) &&
          text(c.result?.entry) &&
          c.result?.callId === c.callId &&
          c.result?.tool === c.tool,
        `tool exchange ${c.callId}`,
      );
    }
  }
  return { model: first?.model, thinkingLevel: first?.thinkingLevel, tools };
}

function checkPressure(
  main: Main[],
  start: number,
  wake: number,
  profile: Capture["profile"],
  check: Check,
) {
  const expected = profiles[profile];
  if (!expected || start < 1 || wake <= start + pages.length) return check(false, "long turn");
  let crossed = false;
  for (let i = start; i <= wake; i++) {
    const r = main[i],
      prev = main[i - 1];
    const idle = i === wake;
    const page = pages[i - start];
    if (page) {
      const call = r.calls?.[0];
      check(
        r.calls?.length === 1 &&
          call?.tool === "bash" &&
          call.args?.command === page.command &&
          call.result?.text === page.text,
        `audit page ${i - start}`,
      );
    }
    if (i > start && prev.publication === "none")
      check(r.pending >= prev.pending, `unpublished backlog ${r.id}`);
    if (i > start && i <= start + pages.length) {
      const floor = (prev.publication === "none" ? prev.pending : 0) + 12000;
      check(r.pending >= floor, `pending after page ${i - start - 1}`);
      if (prev.pending < expected.pendingTokens && r.pending >= expected.pendingTokens && r.ready)
        crossed = true;
    }
    const due = r.pending >= expected.pendingTokens && !expected.atWakeOnly && r.ready;
    const reason = idle ? "idle" : due ? "pending" : "none";
    check(
      r.wake === idle &&
        (reason !== "none" || r.estimate >= r.pending) &&
        r.publication === reason &&
        (!idle || r.ready) &&
        (idle || r.settledAtMs == null || i === wake - 1),
      `publication ${r.id}`,
    );
    check(
      (visible(prev.memory ?? []) !== visible(r.memory ?? [])) === (reason !== "none"),
      `published bytes ${r.id}`,
    );
  }
  check(crossed, "ready threshold crossing");
  const last = main[wake - 1],
    settled = last.settledAtMs;
  check(
    settled != null &&
      settled >= last.atMs + last.durationMs &&
      main[wake].atMs - settled >= idleMs,
    "idle interval",
  );
}

function rank(parts: Part[] | undefined, match: (part: Part) => boolean) {
  const index = parts?.findIndex(match) ?? -1;
  return index < 0 ? null : index + 1;
}

// The fixed task permits direct edits and only the named verification commands.
function edits(calls: Exchange[]) {
  return [
    ...new Set(
      calls.filter((c) => c.tool === "write" || c.tool === "edit").map((c) => c.args?.path),
    ),
  ];
}

function checkDispatches(
  write: Exchange,
  audit: Exchange,
  children: Capture["children"],
  change: Main["user"],
  selected: Main["selectedGroup"],
  check: Check,
) {
  const group = selected?.group;
  const idsInGroup = Array.isArray(selected?.entryIds) ? selected.entryIds : [];
  const covered = new Set(idsInGroup);
  check(
    text(group) && distinct(idsInGroup) && change && covered.has(change.entry),
    "durable correction coverage",
  );
  // Accepted records are ordered by registration; rejected registrations have indexes.
  // Insist on both registrations, then bind all evidence using the returned child IDs.
  const workerSettings = [];
  const ids: string[] = [];
  for (const [dispatch, tasks] of [
    [write, writers],
    [audit, readers],
  ] as const) {
    const details = dispatch?.result?.details;
    check(
      same(dispatch?.args?.tasks, tasks) &&
        text(details?.groupId) &&
        same(details?.rejected, []) &&
        details?.accepted?.length === 2 &&
        same(dispatch?.groups, dispatch === write ? [null, null] : [group, null]),
      "parallel dispatch",
    );
    for (const [i, task] of tasks.entries()) {
      const accepted = details?.accepted?.[i];
      const id = accepted?.childId;
      ids.push(id ?? "");
      check(
        accepted?.description === task.description && accepted.state === "starting",
        "registration",
      );
      const child = children.find((c) => c.childId === id);
      const granted = dispatch === audit && i === 0;
      const settings = checkSteps(
        child?.requests ?? [],
        granted ? ["parent_recall"] : ["read"],
        check,
      );
      workerSettings.push(settings);
      check(
        child &&
          child.status === "completed" &&
          (granted ? child.grant?.group === group : child.grant === null) &&
          !settings.tools.some(
            (t) => t.name === "om_recall" || (!granted && t.name === "parent_recall"),
          ),
        "child scope and completion",
      );
      const work = child?.requests?.flatMap((r) => r.calls ?? []) ?? [];
      const commands = work.filter((c) => c.tool === "bash").map((c) => c.args?.command);
      check(
        same(edits(work), dispatch === write ? [paths[i + 1]] : []) &&
          same(commands, dispatch === write ? [checks[i]] : []),
        `child responsibilities ${id}`,
      );
      if (granted) {
        const sources = child?.grant?.sources;
        check(
          Array.isArray(sources) && distinct(sources) && same(new Set(sources), covered),
          "exact grant coverage",
        );
        const hits = work.filter((c) => c.tool === "parent_recall");
        const passages = hits[0]?.result?.passages;
        check(
          text(group) &&
            hits.length === 1 &&
            same(hits[0].args, { query: "Correction C1" }) &&
            Array.isArray(passages) &&
            same(passages[0], { role: "user", source: change?.entry, text: change?.text }) &&
            passages.every((part) => covered.has(part.source)),
          "scoped correction lookup",
        );
      }
    }
  }
  check(distinct(ids) && children.length === 4, "dispatched children");
  return { ids, workerSettings };
}

function checkRetained(
  main: Main[],
  initial: Main,
  change: Main,
  load: Exchange | undefined,
  write: Exchange,
  ids: string[],
  check: Check,
) {
  const corrected = correction(ids[0], ids[1]);
  check(change?.user?.text === corrected, "user correction");
  const retained: Part[] = [
    ...instructions.map((line) => ({
      role: "user" as const,
      source: initial?.user?.entry ?? "",
      text: line,
    })),
    { role: "tool", source: load?.result?.entry ?? "", callId: load?.callId, text: skill.text },
    ...writers.map((task, i) => ({
      role: "assistant" as const,
      source: write?.entry,
      callId: write?.callId,
      taskIndex: i,
      text: `${ids[i]}: ${task.task}`,
    })),
    { role: "user", source: change?.user?.entry ?? "", text: corrected },
  ];
  const origins = new Set(retained.map((p) => p.source));
  for (const r of main) {
    const parts = r.memory ?? [];
    check(
      parts.filter((p) => origins.has(p.source)).length === retained.length,
      `retained origins ${r.id}`,
    );
    for (const expected of retained) {
      const matches = parts.filter(({ group: _, ...p }) => same(p, expected));
      check(
        matches.length === 1,
        `retained ${expected.source} ${expected.taskIndex ?? expected.role}`,
      );
    }
    check(visible(parts).split(skill.text).length === 2, "verbatim skill once");
  }
}

export function scoreCapture(run: Capture) {
  const reasons = new Set<string>(),
    gaps = new Set<string>();
  const check: Check = (ok, label) => {
    if (!ok) reasons.add(label);
  };
  const m = metrics(run);
  for (const [key, val] of Object.entries(measurements(m))) if (val == null) gaps.add(key);
  if (m.child.durationMs == null) gaps.add("child duration");
  const main = run.main ?? [],
    jobs = run.observer ?? [],
    children = run.children ?? [];
  const childSteps = children.flatMap((c) => c.requests ?? []);
  const requests = [...main, ...jobs, ...childSteps];
  const calls = main.flatMap((r) => r.calls ?? []);
  const allCalls = [...calls, ...childSteps.flatMap((r) => r.calls ?? [])];
  check(!m.knownFailure, "run failures");
  check(
    text(run.id) &&
      text(run.pi) &&
      [run.base, run.startRevision].every((s) => /^[0-9a-f]{40}$/.test(s)),
    "revisions",
  );
  check(
    distinct(requests.map((r) => r.id)) &&
      distinct(allCalls.map((c) => c.callId)) &&
      distinct([
        ...main.flatMap((r) => (r.user ? [r.user.entry] : [])),
        ...allCalls.map((c) => c.result?.entry),
      ]),
    "capture IDs",
  );
  check(
    Object.hasOwn(profiles, run.profile) &&
      main.every(
        (r, i) =>
          same(r.policy, { ...profiles[run.profile], ...safety }) &&
          r.window === main[0].window &&
          count(r.window) &&
          r.window > 0 &&
          typeof r.wake === "boolean" &&
          ["none", "pending", "idle"].includes(r.publication) &&
          (r.publication !== "pending" || !r.policy.atWakeOnly) &&
          count(r.pending) &&
          count(r.estimate) &&
          typeof r.ready === "boolean" &&
          Array.isArray(r.memory) &&
          count(r.atMs) &&
          (!i || r.atMs >= main[i - 1].atMs),
      ),
    "effective policy and timing",
  );
  const primary = checkSteps(main, ["read", "bash", "orchestrate", "om_recall"], check);
  check(!primary.tools.some((t) => t.name === "parent_recall"), "parent tool scope");
  const observerPrompt = jobs.find((j) => j.kind === "observer")?.instructions;
  const reflectorPrompt = jobs.find((j) => j.kind === "reflector")?.instructions;
  check(
    text(observerPrompt) &&
      jobs.every(
        (j) =>
          (j.kind === "observer" || j.kind === "reflector") &&
          j.model === observer.model &&
          j.effort === observer.effort &&
          text(j.instructions) &&
          j.instructions === (j.kind === "observer" ? observerPrompt : reflectorPrompt),
      ),
    "observer settings",
  );

  const users = main.filter((r) => r.user);
  const [initial, change, burst, woken] = users;
  const start = main.indexOf(burst),
    wake = main.indexOf(woken);
  const step = (c: Exchange) => main.findIndex((r) => r.calls?.includes(c));
  const read = (path: string) => calls.find((c) => c.tool === "read" && c.args?.path === path);
  const load = read(skill.path),
    source = read(policy.path);
  const dispatches = calls.filter((c) => c.tool === "orchestrate");
  const [write, audit] = dispatches;
  const lookups = calls.filter((c) => c.tool === "om_recall");
  const lookup = lookups[0];
  check(
    users.length === 4 &&
      initial === main[0] &&
      initial?.user?.text === prompt &&
      burst?.user?.text === longTurn &&
      woken?.user?.text === followup,
    "task and follow-up",
  );
  check(load && load.result?.text === skill.text && step(load) < step(write), "skill load");
  check(source && source.result?.text === policy.text && step(source) < step(write), "policy read");
  check(
    dispatches.length === 2 &&
      write &&
      step(write) < main.indexOf(change) &&
      lookup &&
      step(lookup) >= wake &&
      audit &&
      step(audit) > step(lookup),
    "dispatch and recall order",
  );
  checkPressure(main, start, wake, run.profile, check);
  check(
    same(edits(calls), [paths[0]]) && edits(change?.calls ?? []).length === 1,
    "correction ownership",
  );
  const commands = main
    .slice(start + pages.length, wake)
    .flatMap((r) => (r.calls ?? []).filter((c) => c.tool === "bash").map((c) => c.args?.command));
  check(
    same(commands, checks) &&
      calls.filter((c) => c.tool === "bash").length === pages.length + checks.length,
    "verification commands",
  );

  const dispatchStep = main[step(audit)];
  const group = dispatchStep?.selectedGroup?.group;
  const { ids, workerSettings } = checkDispatches(
    write,
    audit,
    children,
    change?.user,
    dispatchStep?.selectedGroup,
    check,
  );
  const published = main.filter((r, i) => i >= wake || (i >= start && r.publication === "pending"));
  checkRetained(published, initial, change, load, write, ids, check);
  check(
    text(group) &&
      [woken, dispatchStep].every((r) =>
        r?.memory?.some((p) => p.source === change?.user?.entry && p.group === group),
      ),
    "visible correction group",
  );

  const passages = lookup?.result?.passages;
  const firstHit = rank(passages, (p) => p.text?.includes(policy.literal));
  const firstQualifiedHit = rank(passages, (p) =>
    same(p, {
      source: source?.result?.entry,
      role: "tool",
      callId: source?.callId,
      text: policy.text,
    }),
  );
  check(
    lookups.length === 1 && same(lookup.args, { query: policy.literal }) && firstQualifiedHit === 1,
    "qualified first hit",
  );
  check(
    main.at(-1)?.answer === `${policy.text}\nCOMPLETE: ledger update verified` &&
      main.at(-1)?.calls?.length === 0 &&
      step(audit) < main.length - 1,
    "completion",
  );
  check(
    Array.isArray(run.changedPaths) && same([...run.changedPaths].sort(), paths),
    "changed paths",
  );

  const settings = {
    base: run.base,
    pi: run.pi,
    startRevision: run.startRevision,
    window: main[0]?.window,
    primary,
    workerSettings,
    observerPrompt,
    reflectorPrompt,
  };
  const verdict = reasons.size ? "reject" : gaps.size ? "incomplete" : "pass";
  const score = {
    id: run.id,
    model: primary.model,
    thinkingLevels: {
      primary: primary.thinkingLevel,
      children: workerSettings.map((w) => w.thinkingLevel),
    },
    profile: run.profile,
    policy: main[0]?.policy,
    base: run.base,
    pi: run.pi,
    startRevision: run.startRevision,
    weights,
    verdict,
    reasons: [...reasons],
    gaps: [...gaps],
    firstHit,
    firstQualifiedHit,
    metrics: m,
  };
  return { score, settings };
}

export function comparePair(base: Capture, candidate: Capture) {
  const a = scoreCapture(base),
    b = scoreCapture(candidate);
  const differences = Object.keys(a.settings).filter((k) => {
    const key = k as keyof typeof a.settings;
    return !same(a.settings[key], b.settings[key]);
  });
  const compatible =
    base.id !== candidate.id &&
    base.profile === "baseline" &&
    ["anyStep", "wakeOnly"].includes(candidate.profile) &&
    !differences.length;
  const comparable = compatible && a.score.verdict === "pass" && b.score.verdict === "pass";
  const before = measurements(a.score.metrics),
    after = measurements(b.score.metrics);
  const deltas = comparable
    ? Object.fromEntries(
        Object.keys(before).map((k) => {
          const key = k as keyof typeof before;
          return [key, Number((after[key]! - before[key]!).toFixed(6))];
        }),
      )
    : null;
  return { compatible, comparable, differences, base: a.score, candidate: b.score, deltas };
}

export function scoreCaptures(captures: Capture[]) {
  if (!captures.length || !distinct(captures.map((c) => c.id)))
    throw new Error("Supply distinct runs");
  const runs = captures.map((c) => scoreCapture(c).score);
  const groups = Map.groupBy(runs, (r) =>
    JSON.stringify([r.model, r.thinkingLevels, r.profile, r.base, r.pi, r.startRevision]),
  );
  const aggregates = Array.from(groups.values(), (group) => {
    const rows = group.map((r) => measurements(r.metrics));
    const metrics = Object.fromEntries(
      Object.keys(rows[0]).map((k) => [k, spread(rows.map((row) => row[k as keyof typeof row]))]),
    );
    return {
      model: group[0].model,
      thinkingLevels: group[0].thinkingLevels,
      profile: group[0].profile,
      base: group[0].base,
      pi: group[0].pi,
      startRevision: group[0].startRevision,
      count: group.length,
      rejected: group.filter((r) => r.verdict === "reject").length,
      incomplete: group.filter((r) => r.verdict === "incomplete").length,
      metrics,
    };
  });
  return { runs, aggregates };
}
