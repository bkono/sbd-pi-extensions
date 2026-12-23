# Lead the Pi OM implementation · sbdpi-h8w

Give Bryan one explicitly selected Pi parent for long autonomous work. Keep corrections, loaded skills and delegated ownership usable under pressure and across restarts. Deliver the extensions and portable installer together. OM-2 replaces the earlier punch lists and conflicting Mastra parity backlog. One scope, no phases, migration or compatibility mode.

This handoff records planning and grants no execution authority. Begin when Bryan assigns implementation. His assignment to drive the swarm covers the full graph within the limits below. A newly ready issue alone grants no authority.

## Establish the starting point

Work from `~/src/github.com/bkono/sbd-pi-extensions`. Fetch both repos. Read `AGENTS.md`, `git -C ../sbd-workflow show origin/main:AGENTS.md` and the `swarm` skill. Check package instructions before touching hashline. In a fresh clone with no local `beadwork` branch, run `git branch --track beadwork origin/beadwork`. Never initialize a second tracker.

Run `git rev-list --left-right --count beadwork...origin/beadwork`. For a behind-only local branch that is not checked out, fast-forward with `git fetch origin refs/heads/beadwork:refs/heads/beadwork`. Inspect local-only work and reconcile divergence with its owner before syncing.

```sh
git show beadwork:attachments/sbdpi-h8w/pi-om-punch-list.md
git show beadwork:attachments/sbdpi-h8w/pi-om-punch-list.md | sha256sum
git diff --stat 36a7abc..beadwork -- issues blocks attachments/sbdpi-h8w
bw show sbdpi-h8w
bw list --all --parent sbdpi-h8w --json
```

Read the entire plan, including Session control, Delivery contract, Left out on purpose and Evidence. OM-2 SHA256 `fd00e43637b1eb621859b9602b3e70d70e7a4004e1a8cb162744121b6842e451` settles behavior and exclusions. Read `bw show <id>` for each assignment's files, predicate, evidence and comments. The JSON `blocked_by` field gives direct edges. `bw show` summarizes actionable blockers. Check any truncated output in smaller sections.

**Baseline, 23 Dec 2026.** Both source checkouts were clean. Pi `origin/main` was `07907d8`. For `.4` and `.9` create separate worktrees from sibling `../sbd-workflow` `origin/main` at `e671ac0` and its accepted successors. Its checkout was on `feat/portable-handoff` at `410cc16`; local main was stale. Leave that checkout and the managed installation alone. No implementation, claims, matching PRs or pending operations existed for this graph.

Graph review passed at `36a7abc` with 21 open unassigned tasks, 29 edges and zero scoped checker problems. This attachment is an expected addition. The tracker-wide checker already flagged 44 missing sections outside scope. `sbdpi-qhi.8` belongs here despite its older ID. Leave `sbdpi-sps`, `sbdpi-64e` and deferred gap markers alone. The hint lifecycle tickets and emergency discussion were superseded. Their closures provide no implementation evidence.

Before claiming work, check `git status -sb`, `git worktree list`, branches and PRs in both repos, then reconcile claims, comments, landed commits and external effects. Use reviewed successors if bases moved. Resolve any changed plan, missing dependency or new overlapping write before dispatching affected work. Keep unrelated ready work moving.

## Drive the graph

```sh
bw ready --json | jq -r '.[] | select(.parent=="sbdpi-h8w" and .type=="task" and .status=="open" and .assignee=="") | [.id,.title] | @tsv'
```

Initial independent starts are `.1` session control, `.2` child isolation, `.3` attributed rendering, `.4` installer, `.5` skill selection and `.6` offline grader. Dispatch ready work together within available capacity. Use DeepSeek Flash for independent work (`opencode-go/deepseek-v4.1-flash` was listed). Confirm actual routing and existing authorization. Avoid multiplying the lead model if unavailable. Keep judgment, shared decisions and integration with the lead.

The lead owns Pi Beadwork for both repos. Claim each assigned issue before dispatch with `bw start <id> -a <owner>`. Record owner, worktree, branch, base, head, evidence and next action. Sync with `bw sync`. On a disconnect, check these and remote effects before reassigning, retrying an experiment or opening another PR. Give each worker the full bead, relevant plan decisions and exclusions, owned paths, accepted prerequisites and proving command. Isolate worktrees, dependencies, generated files, homes, sessions, caches and eval outputs.

- **Sequence Verifiable Units.** `.1 + .2 + .4 → .9` is the earliest installed proof. Integrate accepted inputs into each dependent's base. Inspect actual diffs and evidence. Get fresh non-author review of joined changes, including maintainability, before downstream work relies on them. Record proof, close accepted tasks, sync and refresh readiness.
- **Separate Before Serializing Shared State.** Shared runtime writes follow `.1 → .7 → sbdpi-qhi.8 → .12 → .13 → .14 → .16 → .17`. Honor all other edges. Keep independent renderer, Minion, installer and evaluation work moving as inputs clear. Use `beadwork` to repair a broken dependency and recheck possible overlaps.
- **Current and vNext.** Keep a single evidence renderer, coverage decision, checkpoint recovery rule and shipping policy. The previous implementation is a measurement baseline only.

Install dependencies in each worktree. Pi needs `npm install` to generate its ignored root `package-lock.json`, read by `packages/pi-hashline-readmap/tests/package-version.test.ts`. Use the workflow's pinned pnpm. Before commits and handoff run the affected repo's root gates: `npm run lint`, `npm run test`, `npm run typecheck` in Pi; `pnpm lint`, `pnpm test`, `pnpm typecheck` in workflow. Stage only owned changes, use conventional commits and open draft PRs in both repos.

## What can look finished

**Verify what actually loads.** Use clean candidate worktrees and record both SHAs. In a temporary home isolate or clear all host directory overrides, including `PI_CODING_AGENT_DIR`, `SBD_HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `OPENCODE_CONFIG_DIR` and XDG paths. The installer touches several hosts. Set a distinct `SBD_EVAL_OUT`. With `WF` and `PI` set to the absolute candidate roots, use `node "$WF/bin/sbd-install" --from "$WF" --pi-extensions "$PI"`. The default GitHub source can silently test published code. Compare installed workflow contents and loaded extension paths with the two candidates. Exercise the previous installed updater as well as bootstrap and reinstall. Reject incomplete local bundles and standalone Minions before settings mutation.

**Check the actual requests.** Test `/om:t` plus Tab and Enter in two same-directory parents. Only `/om:toggle` changes the selected session. Fresh off leaves input untouched. Pause preserves readable memory because durable omissions persist. Hold work through a switch. Verify `/tree`, fork, emergency disable and no observer. Pause, correct, native compact, enable, OM compact, interrupt before callback and restart. Inspect provider input and durable entries for one correction, intact tool pairs and retained skills. Interrupt individual edits too. Recover ownership beyond 6k from actual task fields, including `orchestrate.tasks[].task` alongside its short description.

**Separate runtime and access.** A child's missing-tool wait never gave it parent access. Neither child path runs OM. Prove explicit per-task `parent_recall` with synthetic sessions, exact source IDs after reflection, gap and echo denial, and revocation mid-call. `.15` may close on synthetic proof and verified production denial. Record that filesystem tools are outside the recall API boundary. Keep real sharing disabled pending Bryan's explicit access decision.

**Prove progress.** Raising the threshold alone still blocked at 61k buffered. Prove positive unbuffered catch-up without publication. Hold routine changes through 100k mid-run until a true idle wake. Force restored-tool-only pressure and same-request hashline release in both orders. If publication falls short, prove further safe observation and remeasurement. OpenCode replay cannot establish Pi savings. Keep the Terra medium observer preference and o200k counter. Use current Pi for host checks (1.10.0 at handoff; repo development pin 1.5.2).

## Finish and stop

Continue `.18` offline with synthetic fixtures while `.19` awaits explicit approval for live calibration, even if credentials exist. Ask Bryan before spending, credential or access changes, real data sharing, live settings changes, scope changes or external review requests. Bryan signs in. Do not deploy or merge PRs. If blocked, record the missing evidence and next decision. Keep both PRs draft and leave incomplete tasks, `.20` and the epic open.

For `.20`, require the measured policy decision and an explicit disposition of access obligations. Rebuild with `npm run build` in Pi, run both repos' gates and rerun installed acceptance after threshold selection. Obtain fresh non-author correctness and maintainability review of the integrated pair. Resolve findings and repeat affected checks before dispatching a separate non-author verifier once on the settled SHAs. Let the verifier choose the operator journey. Changed SHAs need renewed proof. Record evidence and verdicts, sync the tracker and mark reviewed and verified PRs ready under Bryan's own-repo rule. Report both SHAs, PRs, results and remaining approvals. Stop before merge or deployment.
