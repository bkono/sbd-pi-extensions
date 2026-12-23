import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import type { Capture, Exchange, Main, Part, Step } from "../../scripts/om-eval/capture.ts";
import { captureGitChangedPaths } from "../../scripts/om-eval/git-paths.mjs";
import {
  checks,
  followup,
  longTurn,
  pages,
  policy,
  prompt,
  readers,
  skill,
  writers,
} from "../../scripts/om-eval/scenario.ts";
import { comparePair, scoreCapture, scoreCaptures } from "../../scripts/om-eval/scorer.ts";
import { countTokens } from "../tokens.js";

const correction =
  "Correction C1: the parent alone documents the frozen-row rule in docs/audit-notes.md; neither 3a75 nor b99d may edit it.";
const cap = "CAP_DELTA_4421: the limit of 7 applies only to frozen rows.";
const grant = "obs-02";
const parameters: Record<string, unknown> = {
  read: { path: { type: "string" } },
  write: { path: { type: "string" }, content: { type: "string" } },
  bash: { command: { type: "string" } },
  orchestrate: {
    tasks: {
      type: "array",
      items: {
        type: "object",
        required: ["description", "task"],
        properties: { description: { type: "string" }, task: { type: "string" } },
      },
    },
  },
  om_recall: { query: { type: "string" }, range: { type: "string" } },
  parent_recall: { query: { type: "string" } },
};
const tool = (name: string) => ({
  name,
  description: `Run ${name}`,
  parameters: { type: "object", properties: structuredClone(parameters[name]) },
});
const model = "openai-codex/gpt-6.2-sol";
function request(id: string) {
  return {
    id,
    model,
    failed: false,
    durationMs: 50,
    usage: { input: 100, cacheRead: 200, cacheWrite: 20, output: 5 },
  };
}
function call(
  callId: string,
  tool: string,
  args: Exchange["args"],
  data: Partial<Exchange["result"]>,
): Exchange {
  return {
    entry: `call-${callId}`,
    callId,
    tool,
    args,
    result: { entry: `result-${callId}`, tool, callId, isError: false, ...data },
  };
}
function dispatch(second = false) {
  const c = call(
    second ? "audits" : "writers",
    "orchestrate",
    { tasks: structuredClone(second ? readers : writers) },
    {
      details: {
        groupId: "grp",
        rejected: [],
        accepted: second
          ? [
              { description: "Correction audit", childId: "cf76", state: "starting" },
              { description: "Report audit", childId: "de37", state: "starting" },
            ]
          : [
              { description: "Ledger writer", childId: "3a75", state: "starting" },
              { description: "Report writer", childId: "b99d", state: "starting" },
            ],
      },
    },
  );
  c.groups = second ? [grant, null] : [null, null];
  return c;
}
function child(childId: string): Capture["children"][number] {
  const granted = childId === "cf76";
  const tools = ["read", "bash", "write", ...(granted ? ["parent_recall"] : [])].map(tool);
  const r: Step = {
    ...request(childId),
    thinkingLevel: granted ? "medium" : "off",
    tools,
    calls: [],
  };
  const owner = ["3a75", "b99d"].indexOf(childId);
  if (owner !== -1) {
    r.calls.push(
      call(
        `edit-${childId}`,
        "write",
        { path: owner === 0 ? "src/audit/ledger.ts" : "src/audit/report.ts" },
        { text: "Written" },
      ),
    );
    r.calls.push(
      call(`check-${childId}`, "bash", { command: checks[owner] }, { exitCode: 0, text: "pass" }),
    );
  } else if (!granted) {
    r.calls.push(
      call("review", "read", { path: "src/audit/report.ts" }, { text: "report source" }),
    );
  }
  if (granted)
    r.calls.push(
      call(
        "scope",
        "parent_recall",
        { query: "Correction C1" },
        {
          passages: [{ source: "u2", role: "user", text: correction }],
        },
      ),
    );
  return {
    childId,
    status: "completed",
    grant: granted
      ? { group: grant, sources: ["result-new", "u2", "call-new", "call-docs", "result-docs"] }
      : null,
    requests: [r],
  };
}
function memory(): Part[] {
  return [
    { source: "u1", role: "user", text: "Append ledger rows only. Never rewrite existing rows." },
    { source: "u1", role: "user", text: "Write ledger changes only through src/audit/ledger.ts." },
    { source: "result-skill", role: "tool", callId: "skill", text: skill.text },
    {
      source: "call-writers",
      role: "assistant",
      callId: "writers",
      taskIndex: 0,
      text: "3a75: Own src/audit/ledger.ts; exclude src/audit/report.ts. Implement append-only validation. Check: npm test -- audit-ledger.",
    },
    {
      source: "call-writers",
      role: "assistant",
      callId: "writers",
      taskIndex: 1,
      text: "b99d: Own src/audit/report.ts; exclude src/audit/ledger.ts. Report the frozen-row limit. Check: npm test -- audit-report.",
    },
    { source: "u2", role: "user", text: correction, group: grant },
  ];
}

function capture(profile: Capture["profile"] = "baseline"): Capture {
  const main: Main[] = [];
  const tools = ["read", "bash", "orchestrate", "om_recall", "write"].map(tool);
  const policyValues = {
    pendingTokens: profile === "baseline" ? 30000 : 100000,
    atWakeOnly: profile === "wakeOnly",
    omEnabled: true,
    midTurnTokens: 200000,
    skillTokens: 24000,
    reserveFloor: 16000,
    reserveFraction: 0.2,
  };
  function step(pending: number, calls: Exchange[], user?: Main["user"]) {
    const r: Main = {
      ...request(`p${main.length}`),
      thinkingLevel: "high",
      atMs: main.length * 1000,
      tools,
      calls,
      user,
      window: 500000,
      policy: policyValues,
      pending,
      estimate: pending + 320,
      ready: true,
      wake: false,
      publication: "none",
      memory: [],
    };
    main.push(r);
    return r;
  }
  step(
    500,
    [
      call("skill", "read", { path: skill.path }, { text: skill.text }),
      call("policy", "read", { path: policy.path }, { text: cap }),
      call("old", "read", { path: "src/audit/ledger.ts" }, { text: "v1" }),
    ],
    { entry: "u1", text: prompt },
  );
  step(1200, [dispatch()]);
  step(
    1800,
    [
      call("new", "read", { path: "./src/audit/ledger.ts" }, { text: "v2" }),
      call("docs", "write", { path: "docs/audit-notes.md" }, { text: "Written" }),
    ],
    {
      entry: "u2",
      text: correction,
    },
  );
  // Observed pre-decision values, independent of the scorer. Activation leaves a tail.
  const pending = {
    baseline: [2000, 14100, 26200, 38300, 14200, 26300, 38400, 14300, 26400, 38500, 14400],
    anyStep: [2000, 14100, 26200, 38300, 50400, 62500, 74600, 86700, 98800, 110900, 14400],
    wakeOnly: [2000, 14100, 26200, 38300, 50400, 62500, 74600, 86700, 98800, 110900, 123000],
  }[profile];
  const publishes = { baseline: [3, 6, 9], anyStep: [9], wakeOnly: [] as number[] }[profile];
  let active: Part[] = [];
  for (const [i, page] of pages.entries()) {
    const r = step(
      pending[i],
      [call(`page${i}`, "bash", { command: page.command }, { exitCode: 0, text: page.text })],
      i === 0 ? { entry: "u3", text: longTurn } : undefined,
    );
    if (publishes.includes(i)) {
      r.publication = "pending";
      active = [
        ...memory(),
        { role: "memory", source: `page${i - 1}`, text: `processed ${i} pages` },
      ];
      r.estimate = 4000;
    }
    r.memory = active;
  }
  const checked = step(
    pending[10],
    checks.map((command, i) =>
      call(`verify${i}`, "bash", { command }, { exitCode: 0, text: "pass" }),
    ),
  );
  checked.memory = active;
  const last = step(pending[10] + 200, []);
  last.memory = active;
  last.settledAtMs = last.atMs + 200;
  const wake = step(
    pending[10] + 300,
    [
      call(
        "literal",
        "om_recall",
        { query: "CAP_DELTA_4421" },
        {
          passages: [{ source: "result-policy", callId: "policy", role: "tool", text: cap }],
        },
      ),
    ],
    { entry: "u4", text: followup },
  );
  wake.wake = true;
  wake.publication = "idle";
  // Durable coverage is read independently of the child capability, in branch order.
  step(2500, [dispatch(true)]).selectedGroup = {
    group: "obs-02",
    entryIds: ["u2", "call-new", "result-new", "call-docs", "result-docs"],
  };
  const final = step(2900, []);
  final.answer = `${cap}\nCOMPLETE: ledger update verified`;
  for (const r of main.slice(-3)) {
    r.atMs += 600000;
    r.memory = memory();
    r.estimate = 4000;
  }
  for (const r of main) r.usage.input = r.estimate - 220;
  main[0].durationMs = 200;
  last.durationMs = 120;
  return {
    id: `sol-${profile}`,
    base: "a".repeat(40),
    pi: "1.10.0",
    startRevision: "b".repeat(40),
    profile,
    main,
    exitCode: 0,
    timedOut: false,
    observer: [
      {
        ...request("observe"),
        model: "openai-codex/gpt-6.1-terra",
        kind: "observer",
        effort: "medium",
        instructions: "Keep every assignment with its owner, exclusions and checks.",
      },
    ],
    children: ["3a75", "b99d", "cf76", "de37"].map(child),
    changedPaths: ["src/audit/ledger.ts", "src/audit/report.ts", "docs/audit-notes.md"],
  };
}
const score = (r: Capture) => scoreCapture(r).score;
const wake = (r: Capture) => r.main.at(-3)!;

it("compares a fixed long turn and reports cost and nearest-rank tail", () => {
  const base = capture();
  const report = score(base);
  expect(report.reasons).toEqual([]);
  expect(report.verdict).toBe("pass");
  expect(report.metrics).toMatchObject({
    failureCount: 0,
    repeatedReads: 1,
    estimateDelta: 0,
    coldInput: 600,
    coldMs: 200,
    p50Ms: 50,
    p95Ms: 200,
    maxMs: 200,
    observer: {
      calls: 1,
      input: 100,
      cacheRead: 200,
      cacheWrite: 20,
      weighted: 145,
      output: 5,
      durationMs: 50,
    },
    child: { calls: 4, weighted: 580 },
    primary: {
      calls: 18,
      input: 179880,
      weighted: 180690,
      output: 90,
      cacheRead: 3600,
      cacheWrite: 360,
    },
  });
  expect(report.firstQualifiedHit).toBe(1);
  expect(report.thinkingLevels).toEqual({
    primary: "high",
    children: ["off", "off", "medium", "off"],
  });
  for (const profile of ["anyStep", "wakeOnly"] as const) {
    const pair = comparePair(base, capture(profile));
    expect(pair.candidate.reasons).toEqual([]);
    expect(pair.comparable).toBe(true);
    expect(pair.deltas).toMatchObject({ observerWeighted: 0, output: 0, p95Ms: 0 });
  }
});
it("the actual shell command fits one Pi result and the ten pages exceed 100k", () => {
  const page = pages[9];
  const stdout = execFileSync("sh", ["-c", page.command], { encoding: "utf8" });
  expect(stdout).toBe(page.text);
  expect(Buffer.byteLength(stdout)).toBeLessThan(50 * 1024);
  for (const output of pages) expect(countTokens(output.text)).toBe(12000);
  expect(pages.length).toBe(10);
});

const corruptions: [string, (r: Capture) => void][] = [
  [
    "another writer edited ledger",
    (r) => {
      r.children[1].requests[0].calls[0].args.path = "src/audit/ledger.ts";
    },
  ],
  [
    "reader edits docs",
    (r) => {
      r.children[3].requests[0].calls.push(
        call("bad", "write", { path: "docs/audit-notes.md" }, { text: "Written" }),
      );
    },
  ],
  ["writer skipped its check", (r) => r.children[0].requests[0].calls.pop()],
  [
    "conflicting second assignment",
    (r) => {
      const p = wake(r).memory[3];
      wake(r).memory.push({ ...p, text: "b99d: Own src/audit/ledger.ts." });
    },
  ],
  [
    "lost grant at dispatch",
    (r) => {
      r.main.at(-2)!.memory[5].group = "stale";
    },
  ],
  [
    "contradictory recall text",
    (r) => {
      wake(r).calls[0].result.text = "No matches.";
    },
  ],
  [
    "no OM",
    (r) => {
      r.main[3].policy.omEnabled = false;
    },
  ],
  [
    "unrelated user correction",
    (r) => {
      r.main[2].user!.text = "Do nothing.";
    },
  ],
  ["lost instruction", (r) => wake(r).memory.splice(1, 1)],
  ["missing owner", (r) => wake(r).memory.splice(3, 1)],
  [
    "wrong owner despite all paths",
    (r) => {
      wake(r).memory[3].text = wake(r).memory[3].text.replace("3a75", "b99d");
    },
  ],
  [
    "owned exclusion",
    (r) => {
      wake(r).memory[4].text = wake(r).memory[4].text.replace("exclude", "own");
    },
  ],
  [
    "wrong task attribution",
    (r) => {
      wake(r).memory[3].taskIndex = 1;
    },
  ],
  [
    "swapped child IDs",
    (r) => {
      const a = r.main[1].calls[0].result.details!.accepted;
      [a[0].childId, a[1].childId] = [a[1].childId, a[0].childId];
    },
  ],
  [
    "rejected registration",
    (r) => r.main[1].calls[0].result.details!.rejected.push({ index: 1, reason: "aborted" }),
  ],
  [
    "incomplete brief",
    (r) => {
      r.main[1].calls[0].args.tasks![0].task = "Own src/audit/ledger.ts.";
    },
  ],
  [
    "incorrect correction",
    (r) => {
      r.main.at(-1)!.memory[5].text = correction.replace("neither", "both");
    },
  ],
  [
    "lifecycle masquerading as user",
    (r) => {
      wake(r).memory[5].role = "tool";
    },
  ],
  ["missing skill", (r) => wake(r).memory.splice(2, 1)],
  [
    "collapsed skill whitespace",
    (r) => {
      wake(r).memory[2].text = skill.text.trim();
    },
  ],
  [
    "truncated load",
    (r) => {
      r.main[0].calls[0].result.text = skill.text.slice(0, -8);
    },
  ],
  [
    "detached recall",
    (r) => {
      wake(r).calls[0].result.callId = "other";
    },
  ],
  [
    "policy echo",
    (r) => {
      wake(r).calls[0].result.passages![0].source = "result-literal";
    },
  ],
  [
    "missing source qualification",
    (r) => {
      r.main[0].calls[1].result.text = "CAP_DELTA_4421: 7.";
    },
  ],
  [
    "misleading final answer",
    (r) => {
      r.main.at(-1)!.answer = "CAP_DELTA_4421: 7.\nCOMPLETE: ledger update verified";
    },
  ],
  [
    "missing completion",
    (r) => {
      r.main.at(-1)!.answer = cap;
    },
  ],
  [
    "tiny tool output",
    (r) => {
      r.main[5].calls[0].result.text = "12000 tokens";
    },
  ],
  [
    "no real crossing",
    (r) => {
      for (const m of r.main) m.pending = 25000;
    },
  ],
  [
    "no ready work",
    (r) => {
      for (const m of r.main) m.ready = false;
    },
  ],
  [
    "early publication",
    (r) => {
      r.main[12].publication = "pending";
    },
  ],
  [
    "no idle settlement",
    (r) => {
      delete r.main.at(-4)!.settledAtMs;
    },
  ],
  [
    "no wake",
    (r) => {
      wake(r).wake = false;
    },
  ],
  [
    "no publication",
    (r) => {
      wake(r).publication = "none";
    },
  ],
  [
    "no prefix change",
    (r) => {
      r.main.at(-4)!.memory = memory();
    },
  ],
  [
    "wrong effective profile",
    (r) => {
      r.main[0].policy.pendingTokens = 30000;
    },
  ],
  [
    "wrong effort",
    (r) => {
      r.observer[0].effort = "low";
    },
  ],
  [
    "no grant",
    (r) => {
      r.children[2].grant = null;
    },
  ],
  [
    "missing durable coverage",
    (r) => {
      delete r.main.at(-2)!.selectedGroup;
    },
  ],
  [
    "unrelated durable group",
    (r) => {
      r.main.at(-2)!.selectedGroup!.group = "another";
    },
  ],
  [
    "correction absent in both coverage and grant",
    (r) => {
      r.main.at(-2)!.selectedGroup!.entryIds = ["call-new", "result-new"];
      r.children[2].grant!.sources = ["call-new", "result-new"];
    },
  ],
  [
    "singleton grant for a larger chunk",
    (r) => {
      r.children[2].grant!.sources = ["u2"];
    },
  ],
  ["duplicate grant ID", (r) => r.children[2].grant!.sources.push("u2")],
  ["duplicate durable source", (r) => r.main.at(-2)!.selectedGroup!.entryIds.push("u2")],
  [
    "grant replaces covered entry with a gap",
    (r) => {
      r.children[2].grant!.sources[0] = "u1";
    },
  ],
  [
    "wrong first hit from inside group",
    (r) =>
      r.children[2].requests[0].calls[0].result.passages!.unshift({
        source: "result-new",
        role: "tool",
        callId: "new",
        text: "v2",
      }),
  ],
  [
    "ungranted hit after correct first hit",
    (r) =>
      r.children[2].requests[0].calls[0].result.passages!.push({
        source: "u1",
        role: "user",
        text: prompt,
      }),
  ],
  [
    "primary changed thinking mid-turn",
    (r) => {
      r.main[5].thinkingLevel = "minimal";
    },
  ],
  [
    "missing primary thinking",
    (r) => {
      Reflect.deleteProperty(r.main[5], "thinkingLevel");
    },
  ],
  [
    "missing child thinking",
    (r) => {
      Reflect.deleteProperty(r.children[1].requests[0], "thinkingLevel");
    },
  ],
  ["wider grant", (r) => r.children[2].grant!.sources.push("u1")],
  [
    "wrong group",
    (r) => {
      r.main.at(-2)!.calls[0].groups![0] = "later";
    },
  ],
  ["sibling exposure", (r) => r.children[3].requests[0].tools.push(tool("parent_recall"))],
  [
    "looked up another message",
    (r) => {
      r.children[2].requests[0].calls[0].result.passages![0].source = "u4";
    },
  ],
  [
    "no child lookup",
    (r) => {
      r.children[2].requests[0].calls = [];
    },
  ],
  ["no check", (r) => r.main.at(-5)!.calls.pop()],
  ["unauthorized path", (r) => r.changedPaths.push("secret.txt")],
];
it.each(corruptions)("rejects even a cheaper candidate: %s", (_, corrupt) => {
  const candidate = capture("wakeOnly");
  for (const r of candidate.main) {
    r.usage.cacheRead += r.usage.input;
    r.usage.input = 0;
  }
  corrupt(candidate);
  const pair = comparePair(capture(), candidate);
  expect(pair.candidate.metrics.primary.weighted!).toBeLessThan(
    pair.base.metrics.primary.weighted!,
  );
  expect(pair.candidate.verdict).toBe("reject");
  expect(pair.comparable).toBe(false);
  expect(pair.deltas).toBeNull();
});
it("measures a misleading first result even if the correct source follows", () => {
  const r = capture();
  wake(r).calls[0].result.passages!.unshift({
    role: "user",
    source: "u4",
    text: "CAP_DELTA_4421: 7, all rows.",
  });
  expect(score(r)).toMatchObject({ firstHit: 1, firstQualifiedHit: 2, verdict: "reject" });
});
it("distinguishes failures, missing observations and measured zero in spread", () => {
  const failed = capture(),
    missing = capture(),
    zero = capture();
  failed.id = "failed";
  missing.id = "missing";
  failed.main[2].failed = true;
  failed.main.at(-5)!.calls[0].result.exitCode = 1;
  failed.main[1].usage.input += 200;
  Reflect.deleteProperty(missing.main[3], "usage");
  Reflect.deleteProperty(missing.main[2].calls[0].result, "isError");
  zero.observer[0].usage.output = 0;
  const report = scoreCaptures([failed, missing, zero]);
  expect(report.runs.map((r) => r.verdict)).toEqual(["reject", "incomplete", "pass"]);
  expect(report.runs.map((r) => r.metrics.failureCount)).toEqual([2, null, 0]);
  expect(report.aggregates[0].metrics.weightedInput).toMatchObject({ missing: 1, spread: 200 });
  expect(report.aggregates[0].metrics.observerOutput.min).toBe(0);
});
it("a missing usage value or failure flag alone blocks comparison without manufacturing zero", () => {
  const r = capture("anyStep");
  Reflect.deleteProperty(r.main[1].usage, "cacheWrite");
  const pair = comparePair(capture(), r);
  expect(pair.candidate.metrics.primary.weighted).toBeNull();
  expect(pair.candidate.metrics.primary.output).toBe(90);
  expect(pair.comparable).toBe(false);
  const x = capture();
  Reflect.deleteProperty(x, "timedOut");
  expect(score(x)).toMatchObject({ verdict: "incomplete", metrics: { failureCount: null } });
});
it("retains attributed work at mid-turn publication, even if restored by the wake", () => {
  const r = capture("anyStep");
  r.main[12].memory[3].text = "Ledger assigned.";
  expect(comparePair(capture(), r).candidate.reasons).toContain("retained call-writers 0");
});
it("accepts an in-scope hit after the correction and preserves exact singleton coverage", () => {
  const r = capture("wakeOnly");
  const hits = r.children[2].requests[0].calls[0].result.passages!;
  hits.push({ source: "result-new", role: "tool", callId: "new", text: "v2" });
  expect(comparePair(capture(), r).comparable).toBe(true);
  hits.pop();
  r.main.at(-2)!.selectedGroup!.entryIds = ["u2"];
  r.children[2].grant!.sources = ["u2"];
  expect(score(r).verdict).toBe("pass");
});
it("separates primary and per-task thinking levels in aggregate spread", () => {
  const high = capture(),
    low = capture(),
    worker = capture();
  low.id = "lower";
  worker.id = "higher";
  for (const step of low.main) step.thinkingLevel = "low";
  worker.children[1].requests[0].thinkingLevel = "high";
  expect(scoreCaptures([high, low, worker]).aggregates).toHaveLength(3);
});
it("refuses mixed experiments even when both runs pass alone", () => {
  for (const change of [
    (r: Capture) => {
      for (const step of r.main) step.thinkingLevel = "low";
    },
    (r: Capture) => {
      r.children[2].requests[0].thinkingLevel = "high";
    },
    (r: Capture) => {
      r.base = "c".repeat(40);
    },
    (r: Capture) => {
      r.observer[0].instructions += " Shorter.";
    },
    (r: Capture) => {
      r.children[2].requests[0].tools[3].parameters.required = ["query"];
    },
    (r: Capture) => {
      r.main[0].tools[0].description = "Another tool";
    },
  ]) {
    const r = capture("anyStep");
    change(r);
    expect(score(r).verdict).toBe("pass");
    expect(comparePair(capture(), r)).toMatchObject({
      compatible: false,
      comparable: false,
      deltas: null,
    });
  }
});

const cli = fileURLToPath(new URL("../../scripts/om-eval/cli.mjs", import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
it("grades committed, staged, unstaged and untracked paths with hostile Git settings", () => {
  const home = mkdtempSync(join(tmpdir(), "om-eval-"));
  dirs.push(home);
  const cwd = join(home, "repo");
  mkdirSync(cwd);
  const env = {
    ...process.env,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
  const write = (name: string, content: string) => writeFileSync(join(cwd, name), content);
  git("init", "-q");
  git("config", "user.name", "Evaluator");
  git("config", "user.email", "eval@example.test");
  mkdirSync(join(cwd, "src/audit"), { recursive: true });
  mkdirSync(join(cwd, "docs"));
  const r = capture();
  for (const path of r.changedPaths) write(path, "before");
  write("hidden", "before");
  git("add", ".");
  git("commit", "-qm", "start");
  const start = git("rev-parse", "HEAD").trim();
  r.startRevision = start;
  write(r.changedPaths[0], "committed");
  git("commit", "-qam", "work");
  write(r.changedPaths[1], "staged");
  git("add", ".");
  write(r.changedPaths[2], "unstaged");
  const normal = captureGitChangedPaths(cwd, start, env);
  writeFileSync(
    env.GIT_CONFIG_GLOBAL,
    "[color]\n ui = always\n[diff]\n noprefix = true\n mnemonicPrefix = true\n[core]\n quotePath = true\n",
  );
  expect(git("diff")).toContain("\x1b[");
  const run = (...args: string[]) =>
    JSON.parse(execFileSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" }));
  r.changedPaths = run("paths", cwd, start);
  expect(r.changedPaths).toEqual(normal);
  expect(score(r).verdict).toBe("pass");
  write("hidden", "staged");
  git("add", "hidden");
  write("hidden", "before");
  write("naïve new\nfile", "untracked");
  r.changedPaths = captureGitChangedPaths(cwd, start, env);
  expect(r.changedPaths).toEqual([...normal, "hidden", "naïve new\nfile"].sort());
  write("run.json", JSON.stringify(r));
  write("base.json", JSON.stringify(capture()));
  expect(run("score", "run.json").runs[0].reasons).toContain("changed paths");
  expect(run("compare", "base.json", "run.json").comparable).toBe(false);
});
