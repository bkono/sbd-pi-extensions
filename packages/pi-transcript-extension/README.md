# @solvedbydev/pi-transcript-extension

A [pi](https://github.com/earendil-works/pi) TUI extension that folds tool activity into compact,
expandable summaries between assistant messages. Display only: it does not change the model's
context, tool results, session file, or Pi's expanded-tools setting.

## Usage from this repo

The repository's `pi.extensions` already lists `packages/pi-transcript-extension/index.ts`. From the
repository root, load it directly:

```sh
pi -e packages/pi-transcript-extension/index.ts
```

Use it with Minions in the same TUI session:

```sh
pi -e packages/pi-minions/index.ts -e packages/pi-transcript-extension/index.ts
```

To register the source entrypoint in Pi settings (`~/.pi/agent/settings.json` or
`<repo>/.pi/settings.json`):

```json
{
  "extensions": [
    "/path/to/sbd-pi-extensions/packages/pi-transcript-extension/index.ts"
  ]
}
```

The package also ships `extension.mjs` for its built `dist/index.mjs` when consumed as
`@solvedbydev/pi-transcript-extension`.

Folding activates only in TUI mode. Print, JSON, and RPC hosts are unaffected.

## Controls

| Control | Behavior |
| ------- | -------- |
| `compact` (default) | Consecutive tool calls fold into groups with one summary line per group. |
| `grouped` | Groups split at category changes, with a separate summary line for each category. |
| `native` | Every tool call and minion lifecycle message renders the way Pi renders it without this extension. |
| `/density [compact\|grouped\|native]` | Set the density for the current session. Without an argument Pi prompts for a choice. The setting is session-local and is not persisted; a new session starts at `compact`. |
| `/fold` or `Alt+O` | Pick one tool group and toggle it open or closed. It also requires a non-native density and collapsed tools. |
| Left click (fullscreen) | Click a header to open a group. Click the header, plain output or **▴ Collapse group** at the bottom to close it. |
| `Ctrl+O` | Expand all tools with Pi's native rendering. Press again to collapse **all** groups, including ones opened manually. |

While `compact` or `grouped` is active, the hidden-thinking label is cleared. `native` restores
Pi's default label.

Opening one group does not open its neighbors. Folding is
recomputed locally when the density changes, including for messages Pi has already rendered.

A single failed tool shows a short label such as `✗ Read failed`. In a group of several
calls, failures appear as a count on the summary line.
For example, `◈ Ran 3 commands · Explored 2 files · ✗ 1 failed`. The activity counts include
successful calls only. Cancellations are distinguished from failures only when Pi supplies
cancelled status, which happens for nested codemode calls; Pi reports aborted direct commands as
errors. Open the group to see the original command and error. A failed codemode script counts once
if no nested call already reports a failure.

## Codemode

`codemode` is off by default in Pi. Opt in while keeping the direct `read`, `bash`, `edit`, and
`write` tools by appending it to `defaultTools` in `~/.pi/agent/settings.json` or
`<repo>/.pi/settings.json`:

```json
{
  "defaultTools": ["+codemode"]
}
```

Or pass `--tools +codemode` to a single invocation. Use `+codemode`, not `["codemode"]`: a plain
tool list replaces Pi's default tool selection, while `+codemode` adds codemode alongside the
direct tools.

When codemode runs, its `details.calls` snapshot is summarized into the same folded group as direct
tool calls in `compact` density. In `grouped` density, `codemode` stays its own category and splits
from neighboring direct tool calls. Nested script activity is not expanded by this extension;
expanded rows and `Ctrl+O` hand rendering back to Pi's native tool renderers.

## Minions and OM

- **Minions:** `orchestrate` rows are folded and show accepted and rejected registrations.
  `minion-lifecycle` custom messages fold settled, successful completions into
  `✓ Completed <task>` lines and follow the active density. Expanded lifecycle messages and minion
  packets with failures, errors, mail, conflicts or overlaps, omitted overlaps, partial counts, or
  unknown shapes stay native so Pi shows them in full. `spawn` is left to Pi's native renderer.
  Direct failed tools are still summarized in their folded group rather than handed to Pi's native
  renderer.
- **OM:** OM's activation and reflection entries keep their own Pi entry renderers and are not
  folded. Both live delivery and replay end the current tool run at visible session boundaries,
  including `om.activation` and `om.reflection`. Invisible custom state entries such as `om.chunk`,
  `om.reflection.ready`, `om.selection`, and `codemode-store` do not split runs; other custom
  entries are also state-only unless they are OM's visible activation or reflection entries.

## Limitations

- **Pi renders images separately.** Image blocks in tool results are drawn by Pi's
  `ToolExecutionComponent` outside the tool renderer slots, so folding cannot hide, fold, or style
  result images; they still appear when visible for that result.
- **No nested results.** Folding reads direct tool calls in the parent transcript and codemode's
  `details.calls` snapshot only. It does not inspect nested tool results, child session transcripts,
  or nested codemode executions.
- **TUI only.** Summary state is in memory for the current TUI session; density is not saved.
- **Native fallback is intentional.** Expanded content, expanded or problem minion lifecycle
  packets (including errors, mail, conflicts, and partial packets), `spawn`, and unknown custom
  message shapes are rendered by Pi rather than this extension. Direct failed tools remain folded.
