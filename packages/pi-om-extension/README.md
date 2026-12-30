# @solvedbydev/pi-om-extension

Observational memory (OM) for long Pi parent sessions, based on `@mastra/memory@1.41.0` (Apache-2.0). Load the bundle entries `packages/pi-minions/index.ts` and `packages/pi-om-extension/index.ts` once each.

## Select a parent

New sessions start off. Run `/om:toggle` in the parent to enable preparation. The command confirms the change without a model turn. Run it again to pause. `/om` reports status and recent events. `/om observations` displays the active observations.

The latest `om.selection` for this session ID applies across `/tree`, reload, resume and model switches. Ephemeral sessions keep their entries in memory. New sessions, forks and clones have their own IDs and start off. Memory and recall always follow the active branch.

A fresh off session has ordinary Pi requests. After publication, pausing preserves the read-only projection and `om_recall` because Pi has omitted raw messages. `PI_OM_DISABLE=1` overrides selection. Without an available observer, existing memory remains readable. Only an enabled parent with an available observer can prepare more history, publish, rename the session, edit context or replace native compaction.

## Publication and recovery

- At turn boundaries OM prepares ordered observations every 6k new tokens, ramping to 3k. At 60k unprepared tokens OM starts the same background worker as soon as a request arrives. With room in context you can keep working while it prepares batches in order, even across idle periods. Prepared history still counts toward pending tokens. Catch-up alone does not publish.
- The first provider request after `agent_settled` or resume can publish prepared history when the provider changes, the prompt cache expires or pending history reaches 100k, in that order. A Minion return while idle qualifies. Retries and in-run packets leave the prefix alone. OM aims to retain about 2k raw tokens. Reflection prepares from 20k observation tokens, becomes eligible at 40k and may block for preparation at 44k.
- Every outgoing request checks visible input including effective prompt sections, tools, memory, images and retained instructions. Pressure can publish immediately and catch up on additional read history. The trigger is 200k or the model window minus a reserve, whichever is smaller. The reserve is 20% of the window, at least 16k and at most half the window. Unknown windows use 200k. These are local o200k estimates on every model. Pinned requests and unread results may still require Pi's native fallback.
- The latest user request stays verbatim. At each replacement OM derives the latest successful complete read of each discovered skill and each expanded `/skill:name` from branch history. Visible loads also count toward the 24k budget. Tool reads keep their call/result roles. Slash loads keep the original user skill block. Reload a named missing skill to refresh its text and priority.
- `om.chunk` and `om.reflection.ready` are preparation. An `om.activation` or `om.reflection` records exactly which raw entries to omit before Pi writes the individual `context_edit` entries. A compaction carries its activation in the landed checkpoint details and preserves earlier native summary evidence. Recovery replays that branch on the first request. Missing edits take effect in projection immediately and persist at an enabled boundary. A cancelled compaction publishes nothing.

## Find original evidence

`om_recall` searches the active branch through omissions and compaction. Use `{"query":"exact wording"}` for up to five newest literal, case-insensitive passages. Original evidence takes priority over earlier lookups. `{"range":"first:last"}` reads an inclusive chronological range. To page one rendered part, use `{"range":"entryId","part":0,"offset":4000}`. Follow the previous or next character offset shown in the response. Part indexes start at zero.

Recall returns up to 20k tokens, including up to 8k per tool result and 4,000 reasoning characters (first 2,000 searchable). Generic tool arguments are clipped. Minions briefs have separate previews up to 6,000 characters and support paging beyond that preview. Observers receive up to 12k transcript tokens, 5k per result and 1k prior observation tokens.

Minions run without OM. With permission to share the underlying evidence, use `parentRecall` on a single task as described in the [Minions guide](../pi-minions/README.md#scoped-parent-evidence). A group can include several raw entries. A reflected group with uncertain membership cannot be granted.

## Models

There are no config files. The observer and reflector use the first model that has auth:

1. `openai-codex/gpt-6.1-terra` (Pi 1.5+)
2. `openai-codex/gpt-6-luna`
3. `openai-codex/gpt-5.6-luna`
4. `anthropic/claude-haiku-5-5`
5. `anthropic/claude-haiku-4-5`

Codex observers run at reasoning `medium`, the effort Mastra Code uses.

A failed call falls through to the next model. With none available, OM turns itself off and the footer says why.

## Environment

| Variable | Effect |
|---|---|
| `PI_OM_MODEL=provider/model` | try this model first |
| `PI_OM_DISABLE=1` | turn OM off |
| `PI_OM_TRACE=/path/file.jsonl` | append every OM event (buffer, activate, block, reflect, hook timings) as JSON lines |
| `PI_CACHE_RETENTION=long` | use the long prompt-cache lifetime for TTL activation (Pi's own setting) |

## Visibility

The footer shows pending history, active observation size, work in progress and failures. When OM has to wait, it shows the reason and updates the unprepared token count after each batch. Cancel the run to stop the wait. Completed chunks remain available for the next request. Expand ordinary activation and reflection entries to inspect the text. `/om` and `PI_OM_TRACE` show mode, trigger, pending and unbuffered counts, estimated visible input before and after, skill retention and waits. Usage comes from assistant messages when supplied. Treat traces as sensitive session diagnostics.

## Upstream sync

`src/upstream/` holds files vendored verbatim from `@mastra/memory`. To check the prompt text for drift against a newer release:

```sh
node scripts/upstream-diff.mjs <mastra>/packages/memory/src/processors/observational-memory
```

Historical port notes: [docs/mastra-om-v2-port.md](docs/mastra-om-v2-port.md).
