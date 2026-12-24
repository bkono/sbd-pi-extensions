import { normalize } from "node:path";
import type { Capture, Step } from "./capture.ts";
import { weights } from "./scenario.ts";

const number = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;
const tokens = (x: unknown) => number(x) && Number.isSafeInteger(x);
const sum = (xs: number[]) =>
  xs.length && xs.every(number) ? xs.reduce((a, b) => a + b, 0) : null;
const round = (n: number) => Number(n.toFixed(6));
type Request = Step | Capture["observer"][number];

function cost(requests: Request[], present: boolean) {
  function total(key: keyof Request["usage"]) {
    const values = requests.map((r) => r.usage?.[key]);
    return values.every(tokens) ? sum(values) : null;
  }
  const input = total("input"),
    cacheRead = total("cacheRead"),
    cacheWrite = total("cacheWrite");
  const weighted =
    input === null || cacheRead === null || cacheWrite === null
      ? null
      : round(
          input * weights.input + cacheRead * weights.cacheRead + cacheWrite * weights.cacheWrite,
        );
  return {
    calls: present ? requests.length : null,
    input,
    cacheRead,
    cacheWrite,
    weighted,
    output: total("output"),
    durationMs: sum(requests.map((r) => r.durationMs)),
  };
}

export function metrics(run: Capture) {
  const main = run.main ?? [],
    observer = run.observer ?? [],
    children = run.children ?? [];
  const child = children.flatMap((c) => c.requests ?? []);
  const requests = [...main, ...child, ...observer];
  const steps = [...main, ...child];
  const calls = steps.flatMap((r) => r.calls ?? []);
  const reads = calls.filter((c) => c.tool === "read").map((c) => c.args?.path);
  const repeatedReads =
    main.length && steps.every((r) => Array.isArray(r.calls)) && reads.every((p) => p?.trim())
      ? reads.length - new Set(reads.map((p) => normalize(p!))).size
      : null;
  const times = main.map((r) => r.durationMs).sort((a, b) => a - b);
  const latency = (q: number) =>
    times.length && times.every(number) ? times[Math.ceil(times.length * q) - 1] : null;
  const failures = [
    run.timedOut,
    Number.isInteger(run.exitCode) ? run.exitCode !== 0 : null,
    ...requests.map((r) => r.failed),
    ...children.map((c) => (c.status ? c.status !== "completed" : null)),
    ...calls.map((c) => {
      const result = c.result;
      if (
        typeof result?.isError !== "boolean" ||
        (c.tool === "bash" && !Number.isInteger(result.exitCode))
      )
        return null;
      return (
        result.isError ||
        (result.exitCode != null && result.exitCode !== 0) ||
        Boolean(result.details?.rejected?.length)
      );
    }),
  ];
  const failureCount =
    main.length &&
    observer.length &&
    child.length &&
    steps.every((r) => Array.isArray(r.calls)) &&
    failures.every((v) => typeof v === "boolean")
      ? failures.filter(Boolean).length
      : null;
  const primary = cost(main, Array.isArray(run.main));
  const estimated = sum(main.map((r) => r.estimate));
  const estimateDelta =
    estimated === null ||
    primary.input === null ||
    primary.cacheRead === null ||
    primary.cacheWrite === null
      ? null
      : primary.input + primary.cacheRead + primary.cacheWrite - estimated;
  return {
    primary,
    observer: cost(observer, Array.isArray(run.observer)),
    child: cost(
      child,
      Array.isArray(run.children) && children.every((c) => Array.isArray(c.requests)),
    ),
    knownFailure: failures.includes(true),
    repeatedReads,
    failureCount,
    estimateDelta,
    coldInput: tokens(main[0]?.usage?.input) ? main[0].usage.input : null,
    coldMs: number(main[0]?.durationMs) ? main[0].durationMs : null,
    p50Ms: latency(0.5),
    p95Ms: latency(0.95),
    maxMs: latency(1),
  };
}

export function measurements(m: ReturnType<typeof metrics>) {
  return {
    weightedInput: m.primary.weighted,
    output: m.primary.output,
    observerWeighted: m.observer.weighted,
    observerOutput: m.observer.output,
    observerMs: m.observer.durationMs,
    observerCalls: m.observer.calls,
    childWeighted: m.child.weighted,
    childOutput: m.child.output,
    coldInput: m.coldInput,
    coldMs: m.coldMs,
    p95Ms: m.p95Ms,
    failures: m.failureCount,
    estimateDelta: m.estimateDelta,
    repeatedReads: m.repeatedReads,
  };
}

export function spread(values: (number | null)[]) {
  const present = values.filter((v): v is number => v !== null);
  const min = present.length ? Math.min(...present) : null,
    max = present.length ? Math.max(...present) : null;
  return {
    missing: values.length - present.length,
    min,
    max,
    spread: min === null || max === null ? null : round(max - min),
    mean: present.length ? round(present.reduce((a, b) => a + b) / present.length) : null,
  };
}
