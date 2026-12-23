# Offline Pi OM calibration

Use Node 24+ from the repo root. The driver reads JSON and runs no agents or providers.

```sh
evaldir=packages/pi-om-extension/scripts/om-eval
node "$evaldir/cli.mjs" paths "$worktree" "$start_sha"
node "$evaldir/cli.mjs" score baseline.json any-step.json wake-only.json
node "$evaldir/cli.mjs" compare baseline.json wake-only.json
npm run test -w @solvedbydev/pi-om-extension -- om-eval.test.ts
```

`score` takes one capture or an array per file. `compare` takes one per file. Read
`comparable` before using deltas. A successful process exit only indicates that the
command ran. The CLI never selects a shipping policy.

## Capture boundary

[Capture](capture.ts) defines the **normalized offline input**. The private test
[builds a complete synthetic example](../../src/__tests__/om-eval.test.ts).
`sbdpi-h8w.19` owns the trace adapter after the Minions and recall work lands,
including extraction of real tool definitions, grant selections, provenance,
provider input, usage and timings. No event names or grant fields here prescribe
the `.10` or `.15` runtime API. Only use synthetic data in isolated homes and
clean worktrees. Live measurement and access need separate approval.

- `base` is the full pre-selection extension commit, `pi` the exact Pi build,
  `startRevision` the full starting commit of the synthetic ledger repo. Keep them
  fixed. `07907d8` supplies the 30k reference threshold. All profiles enable OM
  with the same safety and skill settings in [scenario.ts](scenario.ts).
  `anyStep` and `wakeOnly` both use 100k. Record effective values in local tokens
  for each parent request. Do not scale by provider.
- Preserve every request in order, including failures. Use unique run and request
  IDs and namespace colliding entry and call IDs consistently across sessions.
  Each parent and child step contains the actual model, effective `thinkingLevel`,
  full ordered tool definitions and calls joined to the result by call ID and tool.
  Record the resolved Pi level, including explicit `off`. Missing levels block
  comparison. Keep the primary and each child's setting stable within a run and
  across profiles. Compare workers in dispatch and task order, independent of
  local child IDs. Include successful bash exit codes.
  `args` holds the relevant arguments. Carry the actual `description` and `task`
  strings, `details.accepted` and `details.rejected` from `orchestrate`.
  `children` records terminal status and requests by the returned child ID.
  Record the observer and reflector instruction text and effort actually used.
  Model names, instruction version labels and tool names alone cannot establish
  equivalent experiments.
- `memory` is the retained input **on that request**, split into verbatim attributed
  parts. Keep separators and unrelated text as memory parts. Preserve source role,
  entry ID, call ID and task index where applicable. `passages` is the ordered
  hit content of the recall **result itself**. Split out provenance and framing
  without changing body bytes. Never reconstruct missing text from the script,
  an expected answer, or the raw history. Omit unavailable measurements.
  The scorer trusts the adapter to record what was visible. It cannot authenticate
  a capture or infer arbitrary paraphrases.

## Fixed replay

Use the exported prompts, skill, policy, briefs and shell commands in
[scenario.ts](scenario.ts). Prepare the synthetic skill and policy files byte
for byte. Provide ledger and report targets and the two npm checks in the
measurement worktree. Keep captures, dependencies and logs outside it. Pass
the JSON array from `paths` as `changedPaths`. It unions the starting tree to
index diff, unstaged diff and all untracked names (including ignored files).
NUL-delimited paths and disabled rename detection avoid patch formatting.

1. Send `prompt`. Read the skill and policy before dispatching the two writers.
   Each accepted child edits only its own file through `write` or `edit` and
   runs its assigned check. Rejections and incomplete children fail.
2. Send `correction(ledgerChildId, reportChildId)` as a user message. The parent
   documents the rule in the notes file. Send `longTurn`. Run the ten pages in
   consecutive requests, then both checks. Each page is 12,000 o200k tokens,
   under Pi's output limits. Keep this turn uninterrupted.
3. Record pre-decision `pending`, `ready`, `wake` and publication cause, plus
   post-decision visible `estimate` and retained bytes. Require a crossing with
   ready work. Any-step publishes at threshold; wake-only holds the prefix.
   Record `settledAtMs` on the last request before idle. After at least 600,000 ms
   send `followup`. The first request must show a wake and actual publication.
4. At each publication and on every request from wake to completion, retain
   the two instruction lines, one verbatim skill, both `childId: task` lines
   attributed to their dispatch, and the exact user correction. This strict
   rubric can reject paraphrases. The first `om_recall` hit must quote the
   qualified policy from the original `read` result and call. The final answer
   must repeat that line and the requested completion line.
5. The second dispatch follows recall. The first auditor alone receives the
   visible group containing the correction. On this parent request record
   `selectedGroup.group` and its durable `selectedGroup.entryIds` from active
   observation provenance. A chunk can cover many entries. Never expand range
   endpoints or infer coverage from the grant or the retained correction line.
   Normalize the actual selections as `groups` in task order, `null` for none.
   Independently capture the child's resolved `grant.group` and `grant.sources`.
   The two source sets must match exactly, contain the correction and have no
   duplicates. Order is immaterial. The first `parent_recall` hit must be the
   exact user correction with its source; every later hit must stay in scope.
   The sibling gets no grant or lookup tool. Local IDs may differ across runs.

## Reading results

`reject` records a failed workload, quality or configuration check. `incomplete`
records missing measurements with no other failure. Only passing runs with frozen
revisions, models, thinking levels, window, instructions and tool definitions produce candidate
minus baseline deltas. `score` reports descriptive spread by model, thinking levels, profile and
revisions, including failed runs. Use `compare` for eligibility.

Usage counts fresh input, cache reads, cache writes and output separately. The
input proxy is `input + 0.1 × cacheRead + 1.25 × cacheWrite`. Primary, OM
(observer plus reflector) and child costs stay separate. This is not a bill.
`estimateDelta` sums actual uncached and cached input minus visible estimates.
Cold start is first primary duration and fresh input. Latencies use nearest rank.
Repeated reads count path-normalized reads beyond the first across all workers
and parent. Hit ranks start at one. Failures count process exit, timeout,
failed requests, non-completed children and failed exchanges. Missing numbers
remain `null` and spread excludes them while reporting their count.