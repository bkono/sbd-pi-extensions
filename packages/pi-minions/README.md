# @solvedbydev/pi-minions

A Solved By Dev fork/port of the MIT-licensed [`pi-minions`](https://github.com/kalindudc/pi-minions)
extension.

Two execution APIs:

- **`spawn`** — foreground. Blocks the parent turn until the child finishes. Not in an
  orchestration group. Does not emit parent lifecycle packets.
- **`orchestrate`** — background. Registers children and returns handles immediately.
  Persistent hosts only (`tui` / `rpc`). Results arrive later as coalesced parent packets.

Children are **process-local**. They die with the parent Pi process. A stuck child may require
`/halt` or process exit. There is no detached execution, restart recovery, or orchestration
journal.

For Beadwork epic runs, enable this extension alongside
[`@solvedbydev/pi-beadwork-extension`](../pi-beadwork-extension/README.md) and use `/bw run <epic>`
or `beadwork_start_goal({ epic_id })` on tui. Beadwork injects the manager-only goal prompt; this
package owns live child sessions.

## Tools

| Tool | Behavior |
| ---- | -------- |
| `spawn` | One foreground minion, or `tasks` for parallel foreground minions. **Blocks.** |
| `orchestrate` | Register background work. Returns `{ groupId, accepted, rejected }`. `accepted[].state` is `"starting"` — registered, not liveness. |
| `list_agents` / `list_minion_types` | Discover named agent/minion definitions. |
| `list_minions` / `show_minion` | Inspect spawn and orchestrated state (agent, taskType, group, output, messages, path intent). |
| `halt` | Abort one minion, an orchestration group, or all. Halt group forgets the open group. Also `/halt <id\|name\|group\|all>`. |
| `learn_minions` | Concise usage guidance. |

Slash commands: `/spawn`, `/minions` (`/minions modes` picks the model pack), `/halt`.

### Scoped parent evidence

Children run without observational memory, its commands or `om_recall`. With sharing approval, a selected parent can grant one task read-only access to specific visible observation groups. Copy the group IDs from the parent's memory. For a single `spawn` use `{"task":"Check the correction","parentRecall":["group-id"]}`. For batch `spawn` and `orchestrate`, put `parentRecall` on each authorized descriptor. Omit the field for every other child.

```json
{"tasks":[
  {"task":"Check the correction","description":"Reader","parentRecall":["group-id"]},
  {"task":"Check the build","description":"Builder"}
]}
```

Only the reader receives `parent_recall`. It can search with `{"query":"correction"}` or read an entry by `range`, `part` and `offset`. The grant pins rendered evidence from exact group membership at dispatch. It excludes reasoning, hidden material and prior recall calls and results. It cannot see gaps, later messages or other branches. Unknown or unverifiable groups confer no access. A child loses access on termination, parent pause, disable, session switch or branch change. This controls the lookup API only. Filesystem permissions remain independent. Obtain separate approval before sharing real data.

### Blocking versus yielding

Use `spawn` for foreground delegation whose result should return inside the current turn.
Use `orchestrate` when the supervisor must remain available to the user or manage an ongoing workflow.
After dispatch, the supervisor yields and resumes on child events or user messages.

Read `learn_minions` before first delegation or when recovering unclear orchestration state after
compaction. It teaches the supervisor loop and the fix/file/reject judgment: correctness, approved
scope, project goals, and the quality bar remain the supervisor's responsibility.

`orchestrate` requires a persistent host. It is rejected in print and json.

### Cooperative sidecar

Delegate independent slices with `orchestrate`; finish registering the selected workers, then yield.
Once scope is delegated, the parent must not edit it while the child is live; message or halt the child
instead. Path intent and overlap notices are advisory, not locks.

**After dispatch, stop.** Once orchestrate accepts work, end the assistant turn. Do not continue
implementation, test-harness preparation, research, or validation—even if that work is independent
or previously planned. Complete prerequisites before dispatch, delegate independent work, or defer
it until results arrive.

Child completion and failure follow-ups wait until your tool sequence ends. Any continued tool
sequence can postpone them—not just polling. Yielding is part of supervision, not idle time or
abandonment.

Resume on a delivered child event or user message. Handle the actionable evidence, perform necessary
coordination, dispatch follow-on work, then yield again. A user request remains actionable while
workers run.

Children continue running after you yield; do not claim delegated work complete while children remain
live. Use inspection for a specific status/evidence question, concrete problem, or recovery after
compaction. Inspection does not acknowledge queued follow-ups.

The loop is **dispatch → yield → receive follow-up → evaluate and decide → dispatch or yield**.
Evaluate supplied evidence first and retrieve missing details only if needed. After the resulting
decision and any follow-on dispatch, yield. New findings require evaluation;
already-decided evidence does not require repeated work or a separate “already handled” acknowledgment.

Each orchestrated task needs:

- `task` — complete child prompt. The caller supplies it; minions does not wrap it.
- `description` — required short fleet-readable summary. Do not infer from `task`.
- optional `agent` — discovered agent/template name (same loader as spawn). Built-in
  `worker` and `investigate` are always available; user/project definitions override them.
  Call `list_agents` if unsure. Not a closed enum.
- optional `taskType` — closed: `implementation`, `fix`, `reviewImplementation`,
  `reviewScope`, `investigateBlocker`. Selects parent nudge text. Omit for untyped work.
  Never collapse agent and taskType.
- optional `model`
- optional `domain` — opaque `{ source, scopeId, workItemId, title }`. Minions stores and
  echoes; it does not interpret tickets or enforce `workItemId` uniqueness. Multiple live children
  may intentionally share one work item id. Beadwork uses `source: "beadwork"`.

One **open group** per parent session. Omit `groupId` to create it (or join the open group).
A second group is rejected. `cwd` is group-create only, must already exist, and cannot change
later. Default: parent cwd. The runtime never creates worktrees.

### Agent discovery and migration

`agent` is the only named-agent selector for both `spawn` and `orchestrate`. It is a discovered
agent/template name; it is independent from the closed `taskType` workflow-policy field. Discovery
merges layers in this order, with later definitions winning:

1. package built-ins
2. agent directories other extensions contribute (see [Contributions](#contributions))
3. user definitions under Pi/agent minion directories
4. project definitions under `.pi/agents`, `.pi/minions`, `.agents/agents`, or `.agents/minions`

The package always supplies `worker` (routine scoped implementation, medium thinking, `build` mode)
and `investigate` (evidence-first investigation, high thinking, `plan` mode). Neither pins a
provider or model. Project `worker` overrides user `worker`, which overrides the built-in.

A later definition overrides field by field. Every field it omits, including the prompt body when
the body is empty and `description`, comes from the same-named earlier definition. To run the
reviewer on another model, `.agents/minions/reviewer.md` needs only this:

```md
---
model: openai/gpt-6.1-sol
packModel: false
---
```

An explicit `false` (`packModel`, `independent`) overrides an inherited `true`. Omitting a field
cannot clear an inherited value: an override of the reviewer that sets `model` but not
`packModel: false` still runs on the pack model. A file with no frontmatter fence is not an agent
file; an empty fence (`---` then `---`) overrides only the body. In one directory, same-named
files layer the same way: `<name>/MINION.md` first, then `*.md` in filename order, with a warning
that names the files. A file whose frontmatter is not valid YAML is skipped with a warning. A new agent with no same-named earlier definition
must set `description`.

Agent frontmatter beyond the basics:

| Field | Meaning |
| ----- | ------- |
| `mode` | `plan`, `build` or `fast`: which model of the pack (`modes`) the agent runs on. |
| `packModel: true` | Runs only on its mode's model, set or defaulted (see Configuration). A task or file `model` is ignored with a warning. |
| `independent: true` | Rejected when its selected model is the writers' model (`build`, else the session model), so a verifier never shares it. |

A child's model is the task `model`, else the file `model`, else its mode's model, else the
session model. Pack agents skip the first two.

### Contributions

Other extensions extend minions over `pi.events`, with no import of this package. Minions emits
`pi-minions:ready` with `{ liveOrchestrated(): number }` when it loads and whenever it hears
`pi-minions:hello`. A contributor emits `pi-minions:hello` when it loads, and on ready emits
`pi-minions:contribute`:

```ts
pi.events.emit("pi-minions:contribute", {
  source: "my-package",            // a later contribution from the same source replaces this one
  agentDirs: ["/abs/path/agents"],  // discovered below user and project agents
  agentTools: { verifier: [tool] }, // injected only into children of that agent
  parentOnlyTools: ["my_tool"],     // never active in any child
});
```

**Migration:** replace `orchestrate.tasks[].role` with `orchestrate.tasks[].agent`. `role` was removed,
not retained as an alias. Do not move semantic workflow values into `agent`; keep values such as
`reviewImplementation` in `taskType`.

### Registration, liveness, activity, and settlement

These are separate boundaries:

1. `orchestrate` returns `accepted[].state: "starting"` after registration. The tree state is pending.
2. A child becomes running only after its live session handle exists. The internal `started` event does
   not wake the parent model.
3. Trusted runtime events project `starting`, `thinking`, `tool`, and `settling` activity. Turn count
   is metadata, not the displayed activity.
4. Settlement means the child is fully idle, including accepted parent-to-child mail. A
   child-to-parent notification does not park the child or wait for a reply. Settlement is evidence,
   not acceptance.

While children are pending/running, a persistent fleet widget appears above the editor without taking
focus. It shows a bounded activity summary and clears after the final active child. `/minions` remains
the interactive drill-down; `list_minions` and `show_minion` are the model inspection surfaces.

Real lifecycle events produce bounded, coalesced parent packets using non-preemptive `followUp`
delivery. Other-child listings are snapshots at packet creation, not current liveness guarantees. A
final active-to-idle transition adds one `Group idle` boundary telling the parent to evaluate the supplied
evidence and decide the next action. Idle does not mean success, ticket closure, or goal completion.
Spawn children never appear in orchestrated group packets. There are no heartbeat/progress wakes.
Static `orchestrate` guidance defines the live-work invariant; runtime truth comes from
registration/results, lifecycle packets, inspection, and halt—not dynamic system-prompt state.

### Child tools

Every child (spawn and orchestrate) gets Beadwork **inspection** tools if the parent loaded
beadwork:

`beadwork_show`, `beadwork_list_issues`, `beadwork_issue_history`, `beadwork_ready`,
`beadwork_blocked`, `beadwork_status`, `beadwork_prime`.

Children do **not** get start / close / reopen / create / update / comment / label / deps /
`beadwork_sync`. The parent mutates tickets.

Minions is not loaded inside children. Orchestrated children may receive bound comm tools from
the parent; spawn children do not. `send_minion_peer` is a nonblocking notification: sending to the
parent may wake it through a lifecycle packet, but does not park the child, require a reply, or delay
ordinary settlement. Path-intent announcements keep pairwise overlap evidence but coalesce live overlap
notices to one delivery per peer per announcement.

### Lifetime

- `session_shutdown` / `/new` / parent process exit disposes children
- `/halt` aborts live children; it does not by itself exit Beadwork goal mode
- if a child is stuck after halt, exit the parent Pi process
- shared-checkout overlap is advisory (warn, do not lock)

## Configuration

```json
{
  "pi-minions": {
    "allowEphemeral": true,
    "display": {
      "outputPreviewLines": 20,
      "observabilityLines": 6,
      "showStatusHints": true
    },
    "toolSync": {
      "enabled": true,
      "maxWait": 5
    },
    "modes": {
      "plan": "anthropic/claude-opus-5-5",
      "build": "openai-codex/gpt-6.1-sol",
      "fast": "anthropic/claude-fable-5-2"
    }
  }
}
```

`modes` is the model pack, and anything set there wins. For an unset mode, ordinary agents use the
session model. Pack agents (`packModel`) take a default from the available first-party models:

| Available | `plan` (reviewer) | `fast` (verifier) |
| --------- | ----------------- | ----------------- |
| Anthropic and OpenAI | Opus 5.5 if any writer ran on OpenAI, else Sol 6.1 if any ran on Anthropic | Terra 6.1 |
| Only Anthropic | Opus 5.5 | Sonnet 5.5 |
| Only OpenAI | Sol 6.1 | Terra 6.1 |

**Picker.** `/minions modes` shows the effective pack (project over global, then defaults, then the
session model) and lets you pick each mode's model from the models that have auth. It saves to
`~/.pi/agent/settings.json` or the project's `.pi/settings.json` under Pi's own settings lock, so
Pi's later saves keep it. "Unset" removes the mode so the default applies again. It needs a UI (the TUI or RPC);
in print and JSON modes it does nothing, so edit `pi-minions.modes` directly there.

Writers are this session's non-pack children; before any ran, the `build` model, else the session
model. A pack agent with neither a setting nor a default is rejected.

Global settings come from `getAgentDir()/settings.json`; project settings in `<cwd>/.pi/settings.json`
override them.

pi-minions never rewrites the system prompt mid-session: a rewrite that comes and goes moves the
provider's cached prefix. There is no delegation reminder; a `delegation` block left in settings is
ignored.

## Beadwork pairing

On tui with both extensions enabled:

```text
/bw run EPIC_ID
```

Beadwork injects a manager-only goal prompt. The parent should `orchestrate` ready work with
domain metadata and must not implement a delegated ticket concurrently with its live child.
Do not use tmux, `/bw delegate`, or `spawn` as the epic runtime. `spawn` remains valid for
foreground one-off waits outside that loop.
Goal execution spans multiple event-driven turns: yielding after dispatch preserves
goal mode, and lifecycle follow-ups resume the manager. General sidecar guidance does not authorize
parent implementation in a manager-only role.

## Changelog

- **2026-09-23:** Require yielding after dispatch, removing the independent-parent-work exception
  that allowed acceptance preparation to postpone worker failures. Sequential worker registration
  remains supported. Delivery behavior is unchanged. See the
  [decision ledger](../../docs/minions-yield-guidance.md#mandatory-dispatch-boundary-2026-09-23-sbdpi-gw1).
- **2026-09-22:** Teach token/context-preserving supervisor yielding at selection, dispatch,
  inspection, and lifecycle-result boundaries; expand `learn_minions` with the supervisor loop and
  fix/file/reject judgment. Non-preemptive delivery is unchanged. See the
  [decision and validation notes](../../docs/minions-yield-guidance.md).
