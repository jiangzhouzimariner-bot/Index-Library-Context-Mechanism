# Index Library Context Mechanism

A two-tier lossless index library — a byte-locked, KV-cache-friendly replacement
for destructive LLM compaction. Host-agnostic: the engine and the adapter layer are
plain TypeScript with no harness dependencies.

Turns leave the hot window as **immutable single-turn summaries (Tier-1)**, appended
strictly after the previous batch so a prefix KV cache keeps hitting. When context
overflows, every summary is folded into one **library (Tier-2)**, guided by a silent
disk-side `recall_count`. Every raw turn stays in a lossless cold ledger, reachable
through three ephemeral retrieval tools.

Apache-2.0 · TypeScript · Node ≥ 20 · zero runtime dependencies

> **dsh plugin:** the DeepSeek Harness Cordis plugin lives on the `For-DSH` branch.

---

## Architecture applicability — read this first

The full mechanism relies on two primitives a host harness should provide:

1. **automatic truncation of oversized tool output to disk** (the model never sees the
   full blob), and
2. **`ephemeral` paginated read-back** — a read result is visible for exactly one turn
   and is then folded to a tiny placeholder, so a retrieval never permanently inflates
   the context.

If a host has neither, the adapter layer in `src/adapter` emulates both:

| primitive | how the adapter emulates it | residual gap |
| --- | --- | --- |
| oversized tool output → disk | `guardToolOutput` archives any non-retrieval tool output over **2 KiB** (configurable) and returns a compact placeholder with head/tail previews; `read_archived_output` pages it back | the placeholder still carries about 1.6 KiB of head/tail preview; very large outputs still cost a little context |
| `ephemeral` read-back | `beforeStep` returns `fold-read` instructions; once the host applies them, `open_library` / `get_turn_raw` / `read_archived_output` results become placeholders **on the next turn** | the full page is visible for one turn, and the model can re-read it |

**Consequence:** the design holds up well for long conversations of ordinary messages
and normal-sized tool calls. It **can still blow the window within a few turns** if the
agent repeatedly reads very large files, dumps giant logs, or pastes huge terminal output —
a single such turn may exceed the hot window before anything can be folded.

**Mitigations if you hit that:**

- lower `hotWindowTurns` (e.g. `2`) so batches freeze sooner;
- lower `indexMaxChars` so summaries stay cheap;
- keep individual tool outputs small (paging / grep-style tools / `read_archived_output`)
  rather than dumping whole files;
- when the window does overflow, `handleOverflow` adopts everything still in the log, packs
  it into one library in a single shot, and returns `{ retry: true }` — the event is
  **recoverable**.

`src/core` has **zero harness/Cordis imports** and can be embedded in any host.

---

## Why not just compact?

| strategy | prefix stability across turns | detail retention | tokens per turn | failure mode |
| --- | --- | --- | --- | --- |
| **Sliding window** (drop oldest) | ❌ prefix shifts every turn → KV cache miss on the whole prompt | ❌ forgotten forever | flat | silent amnesia: the model confidently invents what it dropped |
| **Full LLM compaction** (summarize everything) | ❌ the summary is rewritten on every compaction → prefix changes | ⚠️ lossy paraphrase, can hallucinate | flat | expensive, non-deterministic, and it destroys the cache it was meant to save |
| **Two-tier index library** (this library) | ✅ Tier-1 summaries are append-only; Tier-2 libraries change only on a collision pack | ✅ raw turns stay in the cold ledger and are pageable | low (library names + compact tags) | retrieval discipline is required — hence the strict grounding rule |

![KV cache prefix comparison](docs/kv-cache-comparison.svg)

---

## How it works

![architecture](docs/architecture.svg)

### The two tiers (never inverted)

- **Tier-1 — immutable single-turn summary.** Written once per turn from the model's
  `<turn_index>` block (fallback: a deterministic extractor; an unfinished turn recovered
  without a `turn/end` gets a fallback summary ending in
  `(turn was interrupted before it finished)`). The **first token** of a summary is written by code, not
  the model: when this turn read back older turns through `get_turn_raw`, the summary
  starts with `[回读: Turn 3, Turn 12]`. Once frozen into the prefix a Tier-1 summary is
  never edited, reworded, reordered, or annotated with a changing score.
- **Tier-2 — library (no parent).** A named grouping of a contiguous Tier-1 range: every member
  summary is kept verbatim, and the library name is a deterministic concatenation of the
  highest-recall summaries (zero LLM involvement). Libraries only merge **sideways** — there is
  no directory above them. A library line is what stays resident in the prefix:
  `lib_1-8 · turns 1-8 · <library name>`.

### Byte-locked prefix layout (no dynamic field before a summary)

The resident checkpoint has one fixed order. Nothing before the summaries may vary:

```
<index_context_checkpoint>
<library_index>            ← Tier-2 libraries (changed only by a collision pack)
…
</library_index>
<immutable_turn_summaries> ← Tier-1 summaries, ascending turn_id, append-only
<turn_summary turn="1">…</turn_summary>
…
</immutable_turn_summaries>
<library_note>             ← static guidance, never varies
</library_note>
</index_context_checkpoint>
```

There is **no** `archived turns: N`, no `range`, no `updated_at`, and no `[weight N]`
anywhere in the prefix. The consequence is a hard invariant the suite locks by test:
within a freeze run, the immutable region of batch `k + 1` **starts byte-for-byte with
batch `k`** (`nextPrefix.startsWith(prevPrefix) === true`).

### Mechanical emergence — recall counts never pollute the prefix

The library deliberately has **no weight decay** and **no background re-sorting**:

1. **Write-time anchor.** A new Tier-1 summary begins with the code-authored
   `[回读: Turn X, …]` naming the turns this turn read back.
2. **Silent disk counter.** An actual read-back of one turn in the cold ledger (`get_turn_raw`)
   increments only that turn's `recall_count` on disk. Expanding a library is a directory
   lookup and does not bump any single turn's counter. No old summary is rewritten; no
   score is ever printed in the resident prefix.
3. **Collision-time only.** A library pack is a deterministic, zero-LLM merge: every
   Tier-1 summary stays verbatim and is merged sideways into **one** library; the library
   name is assembled from the highest-recall summaries, and the counters are snapshotted
   as ignorable pack metadata (`[库内回读权重: …]`). Recall also orders tool output
   (`open_library` lists the most recalled first).

### Window rotation

- **`freeze` (default).** The hot window holds up to **`2n`** verbatim turns
  (`n = hotWindowTurns`). Below that only appends; when turn `2n` completes, the oldest
  `n` turns freeze in one batch into Tier-1 summaries and the newest `n` stay hot. Every
  `n` turns after that (`3n`, `4n`, …) freezes the next batch of `n`. The prefix
  therefore changes only once per `n` turns — that is what keeps a prefix cache warm.
- **`rolling`.** The oldest turn is archived every turn, keeping the window flat. Cheaper
  on tokens, but the prefix changes every turn — this necessarily causes a big drop in
  KV cache hit rate.

### Collision fallback ("撞线一锅端")

There is **no percentage-based proactive pressure compaction**. Only an explicit host
signal (context-window overflow or a manual compact request) triggers a collision:

0. **Adopt everything still in the context first.** Every turn present in the log but
   never ingested — an interrupted turn that never emitted `turn/end`, or a turn recorded
   before the library mounted — is rebuilt and adopted, so the replacement checkpoint
   cannot silently destroy it. An unfinished turn that opened but recorded nothing is skipped; a
   recovered turn is flagged `partial` and its fallback summary ends with
   `(turn was interrupted before it finished)`.
1. **Deterministic pack.** Every Tier-1 summary, together with any existing Tier-2 library, is
   merged sideways into **one** library; the library name is ranked by the disk
   `recall_count` counters and no summary text is rewritten by an LLM.
2. **Raw → index.** Every hot turn still injected is frozen into a Tier-1 summary and
   folded into that library.
3. **Replacement.** Every earlier checkpoint node plus the folded turn nodes (the whole
   archived surface prefix) are replaced by **one** merged checkpoint carrying the single
   library block (`replaceAllArchived: true`). A regular freeze batch still never rewrites
   an earlier checkpoint — only a collision folds stale nodes away, so `open_library` never
   sees a merged-away library id.
4. **Retry.** On overflow the result says `retry: true` so the host retries the request.
5. **Unfinished turn at overflow.** An unfinished turn still open when the overflow is
   reported is covered by steps 0–3: it is adopted as `partial`, frozen into a Tier-1
   summary (its fallback summary carries `(turn was interrupted before it finished)`),
   and folded into the library before the retry.

---

## Using the library

### The core

`src/core` is pure TypeScript: `IndexContextEngine` owns the per-session state machine,
`ToolOutputArchive` stores oversized tool outputs and session snapshots on disk, and
`renderIndexContextPrompt` / `views` produce the model-facing text.

```ts
import { IndexContextEngine } from 'index-library-context/core'

const engine = new IndexContextEngine({ mode: 'freeze', hotWindowTurns: 4, indexMaxChars: 200 })
engine.ingestTurn('session-1', rawTurnRecord)     // cold ledger + auto freeze policy
engine.renderCheckpoint('session-1')              // byte-locked checkpoint text
engine.openLibrary('session-1', { libraryId })    // Tier-2 expansion
engine.getTurnRaw('session-1', 3, { offset: 1 })  // lossless raw read (bumps recall_count)
engine.packLibrary('session-1')                   // collision pack into one library
```

### The generic adapter

`src/adapter` wires the core into any host through a small normalized contract.
`IndexContextRuntime` keeps one engine and returns **surface instructions** instead of
touching a host surface:

| method | purpose |
| --- | --- |
| `ingestEvent(sessionId, event)` | feed normalized `turn/start`, `user/message`, `tool/call`, `tool/result`, `assistant/message`, `turn/end`; `turn/end` ingests the raw turn and applies window rotation |
| `guardToolOutput(sessionId, { toolName, callId, text })` | archive an oversized tool output to disk and return the compact placeholder |
| `beforeStep(sessionId, { turn, readResults? })` | fold earlier transient read results and project any pending freeze batch |
| `handleOverflow(sessionId, logEvents?)` | adopt missed/interrupted turns, pack everything into one library, return `{ retry, checkpoint }` |
| `compactNow(sessionId, logEvents?)` | explicit manual pack (e.g. `/compact`) |
| `flushPending(sessionId)` | the append-only checkpoint for the pending freeze batch |
| `tools()` | the three host-neutral retrieval tool definitions (JSON Schema parameters + `execute`) |
| `systemPromptText()` | grounding rule + `<turn_index>` contract |
| `flushSession` / `disposeSession` / `unload()` | snapshot persistence and memory cleanup |

A host applies the two instruction kinds to its model-visible surface:

- `{ kind: 'checkpoint', reason, text, turnIds, replaceAllArchived }` — replace the surface
  nodes of `turnIds` with one checkpoint message; when `replaceAllArchived` is true (a
  collision) also fold every earlier checkpoint node into it. Append-only when false.
- `{ kind: 'fold-read', turnId, callId, toolName, text }` — replace one earlier transient
  read tool result with a compact placeholder, preserving `tool_call` pairing.

The host keeps its append-only raw log untouched and strips `<turn_index>` blocks from
model-visible projected messages itself (the helper `stripTurnIndexTags` is exported from
`core`).

### Configuration

`IndexContextRuntimeConfig` (all optional):

| key | type | default | meaning |
| --- | --- | --- | --- |
| `mode` | `freeze` \| `rolling` | `freeze` | `freeze` keeps the prefix byte-stable (`2n` batch: freeze the first `n` when turn `2n` completes); `rolling` slides every turn (big drop in cache hits) |
| `hotWindowTurns` | integer ≥ 1 | `4` | verbatim window size `n`; in `freeze` mode the window holds `2n` turns and freezes the oldest `n` at the end of turn `2n` (then every `n` turns) |
| `indexMaxChars` | integer ≥ 16 | `200` | hard character budget for one immutable Tier-1 summary |
| `strictGrounding` | boolean | `true` | inject the strict anti-hallucination rule into the system prompt |
| `maxSessions` | integer ≥ 1 | `32` | maximum session states kept in memory; the oldest session is evicted to disk when exceeded |
| `toolOutputMaxBytes` | integer ≥ 256 | `2048` | tool outputs larger than this many UTF-8 bytes are archived to disk |
| `dataDir` | path | `$INDEX_CONTEXT_HOME` or `~/.index-context` | root for the archive and session snapshots |
| `persistDebounceMs` | number ≥ 0 | `50` | debounce for session snapshot writes |

### The model-facing tools

| tool | arguments | what it does |
| --- | --- | --- |
| `open_library` | `library_id` (required) | expand one Tier-2 library into its Tier-1 turn summaries, ordered by recall count |
| `get_turn_raw` | `turn_id` (required), `offset?` (continuation line from the previous page) | read the lossless cold-ledger raw record of one turn; bumps its disk `recall_count` |
| `read_archived_output` | `archive_id` (required), optional `offset` / `limit` / `keyword` | page through an oversized tool output truncated to disk |

The two resident tools keep the minimal v1.0.0 schema: one required id each.
`get_turn_raw` also accepts the optional `offset` continuation line; its per-page line
limit stays an internal safety bound (120 lines, max 300). `read_archived_output` exposes
`offset` / `limit` / `keyword` (limit capped at 300).

**Transient read-back protocol.** A transient read result is kept in full for the current
turn's continuous reasoning (cache-friendly, no amnesia); on the next turn its body is
stripped to a minimal placeholder — while the original stays in the append-only raw log.

### System prompt

Two sections are injected (`strictGrounding` controls the first):

1. **Strict Grounding Rule** — do not guess forgotten code, paths, flags, parameters,
   errors or outputs; expand the resident library or read the raw turn instead; say "not
   recorded" rather than inventing.
2. **Turn Index Contract** — at the very end of every reply, emit exactly one
   `<turn_index>…</turn_index>` block (≤ `indexMaxChars` characters) with the topic, the
   key changes/conclusions, and hard anchors (file paths, core function/class names,
   error codes, final conclusion). This block becomes the Tier-1 summary once the turn
   leaves the hot window.

---

## Where data lives

```
$INDEX_CONTEXT_HOME/archive/                    # or ~/.index-context/archive/
├── .index/<archive_id>.json                    # metadata for archived tool outputs
└── <session-segment>/
    ├── <archive_id>.txt                        # verbatim archived tool output
    └── index-session.json                      # engine state snapshot (summaries, libraries, recall_count)
```

The snapshot is written with a 50 ms debounce and flushed on unload; on mount the
engine restores it lazily, so a restart never re-ingests a turn or loses a recall count.
Snapshots are compact JSON (no redundant `transcript` or re-derivable `frozenTag`). At most
`maxSessions` session states stay in memory; the oldest is evicted to disk first, and a
disposed session (`disposeSession`) is flushed and dropped from memory as well. Writes for
the same session file are serialized and use a unique temp name; `readSessionSnapshot` waits
for an in-flight write, and `unload()` awaits all queued writes.

---

## Development

```bash
pnpm install
pnpm typecheck   # tsc --noEmit over src + tests
pnpm test        # vitest run
pnpm build       # tsc -p tsconfig.build.json  → lib/
```

CI (`.github/workflows/ci.yml`) runs typecheck, the full test suite, the build, and a
smoke import of the built entries on Node 22 and 24.

| file | invariant |
| --- | --- |
| `tests/engine.test.ts` | ledger immutability, `2n` freeze rhythm, rolling, libraries, recall counters, snapshots, options validation |
| `tests/views.test.ts` | checkpoint order (library before summaries), no dynamic field, marker escaping, archive metadata safety |
| `tests/summarizer.test.ts` | `<turn_index>` extraction, truncation, `[回读]` anchor, fallback |
| `tests/adapter.test.ts` | host-neutral runtime: turn ingestion, freeze-batch checkpoints, overflow/manual packs, tool-output guard, transient read folding, tool execution, snapshot persistence |

## Design notes

- `src/core/` is pure TypeScript: no Cordis, no harness runtime imports. It is unit-testable on
  its own and portable to any host.
- `src/adapter/` is the host-neutral adapter: a normalized event vocabulary, the
  `IndexContextRuntime` state machine, and `SurfaceInstruction`s. A host adapter only maps
  its events in and applies the returned instructions to its surface.
- The dsh-specific Cordis plugin (compaction service, system-prompt section, message
  projection, `tools/post-execute` watermark, resume/request-error listeners) lives on the
  `For-DSH` branch.

## License

Apache-2.0 © the dsh-plugin-index-context authors — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
