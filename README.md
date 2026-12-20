# Index Library Context Mechanism

A two-tier lossless index library — a byte-locked, KV-cache-friendly replacement
for destructive LLM compaction. Host-agnostic: the engine and the adapter layer are
plain TypeScript with no harness dependencies.

Turns leave the hot window as **immutable single-turn summaries (Tier-1)**, appended
strictly after the previous batch so a prefix KV cache keeps hitting. When context
overflows, earlier summaries are folded into one **library (Tier-2)**, guided by a silent
disk-side `recall_count`, while an interrupted open turn keeps its Tier-1 summary resident
in the checkpoint. Every raw turn stays in a lossless cold ledger, reachable through three
ephemeral retrieval tools.

Apache-2.0 · TypeScript · Node ≥ 20 · zero runtime dependencies

> **dsh plugin:** the repository's default branch is `For-DSH`, which carries the
> DeepSeek Harness Cordis plugin (`dsh.bundle` + `cordis.patch.yml`); this branch (`main`)
> carries the host-agnostic engine and adapter.

---

## Architecture applicability — read this first

The full mechanism relies on two primitives a host harness should provide:

1. **automatic truncation of oversized tool output to disk** (the model never sees the
   full blob), and
2. **`ephemeral` paginated read-back** — a read result is visible for exactly one turn
   and is then folded to a tiny placeholder, so a retrieval never permanently inflates
   the context.

Hosts can adapt the engine to their own runtime: `src/core` exposes open, host-neutral
interfaces, and the `src/adapter` layer in this branch is a generic reference adapter that
emulates both primitives when a host provides neither:

| primitive | how the adapter emulates it | residual gap |
| --- | --- | --- |
| oversized tool output → disk | `guardToolOutput` archives any non-retrieval tool output over **2 KiB** (configurable) and returns a compact placeholder with head/tail previews; `read_archived_output` pages it back | the placeholder still carries about 1.6 KiB of head/tail preview; very large outputs still cost a little context |
| `ephemeral` read-back | `beforeStep` returns `fold-read` instructions; once the host applies them, `open_library` / `get_turn_raw` / `read_archived_output` results become placeholders **on the next turn** | the full page is visible for one turn, and the model can re-read it |

The host-facing interfaces are intentionally open: users can adapt the engine and adapter to
their own harness, and more suitable adaptations for popular harnesses will be provided.

**Consequence:** the design holds up well for long conversations of ordinary messages
and normal-sized tool calls. It **can still blow the window within a few turns** if the
agent repeatedly reads very large files, dumps giant logs, or pastes huge terminal output —
a single such turn may exceed the hot window before anything can be folded.

In that regime the **scheduled pre-compaction path is never reached**: the provider overflow fires mid-turn,
and the collision path (`handleOverflow`) adopts the unfinished turn, packs earlier turns
into one library, keeps the interrupted turn's Tier-1 summary resident, replaces the prefix
with one checkpoint, and returns `{ retry: true }`.
That keeps the session alive and lossless, but the turn is split across multiple context
windows. Scheduled pre-compaction batches only run when `2n` turns fit inside the window (see
[Scenario comparison](#scenario-comparison--light-chat-chat-development-extreme)).

**Mitigations if you hit that:**

- lower `hotWindowTurns` so `2n` turns fit inside the window (e.g. `1`–`2` for very
  large development turns);
- lower `indexMaxChars` so summaries stay cheap;
- keep individual tool outputs small (paging / grep-style tools / `read_archived_output`)
  rather than dumping whole files;
- when the window does overflow, `handleOverflow` adopts everything still in the log, packs
  earlier turns into one library while keeping the interrupted turn's summary resident, and
  returns `{ retry: true }` — the event is **recoverable**.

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

## Scenario comparison — light chat, chat, development, extreme

The tables below come from an analytical model of the mechanism under one fixed
configuration. The comparison has two dimensions: **this mechanism vs conventional LLM
compaction** inside each workload, and **the same mechanism across the four workloads** —
the four tables share the same rows, so reading across them shows how the operating
regime changes.

### Model and workloads

- Context limit **1,000,000 tokens**; tool definitions **20,000 tokens** (constant prefix),
  **1,000 tokens** in the light-chat scenario.
- **Light chat and chat are one request per turn** — 100 turns = 100 requests each —
  because neither has a per-step tool loop. **Regular development and extreme keep
  100 turns × 100 steps** = 10,000 requests, one request per step.
- **scheduled pre-compaction mode (`mode: freeze`), `hotWindowTurns: 4`** (window capacity
  `2n = 8` turns; first pre-compaction batch at the end of turn 8), **`indexMaxChars: 200`**, tool-output guard **2 KiB** (placeholder
  ≈ 1.6 KiB ≈ 0.4k tokens).
- Per-turn content is counted as visible context tokens; assistant output stays in
  context. Archived-output read-backs (`open_library` / `get_turn_raw` /
  `read_archived_output`) are **transient**: visible in the turn that issued them, folded
  to compact placeholders at the next turn's pre-step. In the per-step workloads that fold
  is spread across the turn's 100 steps; in light chat and chat it lands at the next
  turn's single request. "Net" is the context growth per turn after that fold.
- Batch counts count pre-compaction batches whose checkpoint is observed by a later request;
  a batch triggered at the end of the final turn (turn 100) has no following request to observe it.
- Prefix cache hit = longest common prefix with the previous request's prompt (ideal
  prefix cache). Cost-equivalent prices cached input at 0.1× normal input and ignores
  output pricing; failed overflowing requests are not billed; a collision checkpoint is
  ≈ 0.4k tokens and a pre-compaction batch checkpoint ≈ 0.6k tokens.
- Traditional **conventional LLM compaction** summarizes the history into a 5k-token
  summary at overflow (the compaction call costs about one uncached 1M-token input plus the
  summary output). **No-compaction full context** stops at the first overflow.

Workloads (visible tokens per turn):

- **Light chat** — 1k tool definitions; 1k user input + 5k tool output + 4k model output =
  **10k** visible; net growth 10k/turn (no archived-output read-backs).
- **Chat** — 20k tool output + 20k model output = **40k** visible; net growth 40k/turn
  (no archived-output read-backs).
- **Regular development** — 100k tool output + 100k model output + 100k archived-output
  read-back = **300k** visible; net growth ~205k/turn.
- **Extreme** — 300k tool output + 300k model output + 200k archived-output read-back =
  **800k** visible; net growth ~605k/turn.

### At a glance

| scenario | cumulative input (this library / conventional) | cost-equivalent (this library / conventional) | uncached prefill (this library / conventional) | KV hit rate (this library / conventional) | compression path |
| --- | --- | --- | --- | --- | --- |
| Light chat | **7.10M** / 50.61M (43.50M less) | **2.45M** / 6.86M (4.41M less) | **1.93M** / 2.00M (0.06M less) | 72.8% / **96.1%** | 23 batches / 0 overflows; 1 full compaction |
| Chat | **28.02M** / 54.72M (26.70M less) | **9.74M** / 12.65M (2.91M less) | **7.71M** / 7.98M (0.27M less) | 72.5% / **85.4%** | 23 batches / 0 overflows; 4 full compactions |
| Regular development | 5.19B / **5.12B** (this library 71.3M more) | **561M** / 566M (4.74M less) | **46.9M** / 60.1M (13.2M less) | **99.10%** / 98.83% | 22 collision packs; 30 full compactions |
| Extreme | 5.23B / **5.17B** (this library 63.1M more) | **624M** / 661M (36.6M less) | **112.6M** / 160.3M (47.7M less) | **97.85%** / 96.90% | 70 collision packs; 81 full compactions |

Bold marks the lower number for cumulative input, cost-equivalent, and uncached prefill, and the higher number for KV hit rate.

### Table 1 — Light chat (10k per turn, one request per turn, 1k tool definitions)

| metric | this library | conventional LLM compaction | direct comparison |
| --- | --- | --- | --- |
| operating path / count | **23 pre-compaction batches, 0 overflows** | 1 full compaction (turn 100) | this library only appends new checkpoint nodes; conventional rewrites the whole history once at the end |
| what happens during compression | oldest n turns → immutable Tier-1 summaries appended to the checkpoint; earlier prefix bytes unchanged | whole history → 5k LLM summary; lossy; prefix rewritten | this library keeps the original turns; conventional keeps only the summary |
| peak / average prompt | **94.8k / 71.0k** | 992k / 496k | peak 897k lower, average 425k lower |
| cumulative input | **7.10M** | 50.61M | 43.50M less; conventional is 7.1× this library |
| uncached prefill | **1.93M** | 2.00M | 0.06M less, essentially flat |
| KV hit rate | 72.8% | **96.1%** | conventional is higher |
| model output | **0.40M** | 0.41M (includes 5k summary) | 5k less |
| input + output | **7.50M** | 51.01M | 43.51M less; conventional is 6.8× this library |
| cost-equivalent (cache at 0.1×) | **2.45M** | 6.86M | 4.41M less; conventional is 2.8× this library |
| detail retention | lossless cold ledger, pageable by turn | details outside the summary are lost | this library can page back any full raw turn |

No-compaction full context: overflows at turn 100 (99 requests done; 49.6M cumulative input).

### Table 2 — Chat (40k per turn, one request per turn)

| metric | this library | conventional LLM compaction | direct comparison |
| --- | --- | --- | --- |
| operating path / count | **23 pre-compaction batches, 0 overflows** | 4 full compactions | this library only appends new checkpoint nodes; conventional rewrites history 4 times |
| what happens during compression | oldest n turns → immutable Tier-1 summaries appended to the checkpoint; earlier prefix bytes unchanged | whole history → 5k LLM summary; lossy; prefix rewritten | this library keeps the original turns; conventional keeps only the summary |
| peak / average prompt | **353.8k / 280k** | 986k / 508k | peak 632k lower, average 228k lower |
| cumulative input | **28.02M** | 54.72M | 26.70M less; conventional is 1.95× this library |
| uncached prefill | **7.71M** | 7.98M | 0.27M less, essentially flat |
| KV hit rate | 72.5% | **85.4%** | conventional is higher |
| model output | **2.00M** | 2.02M (includes 20k summaries) | 20k less |
| input + output | **30.02M** | 56.74M | 26.72M less; conventional is 1.89× this library |
| cost-equivalent (cache at 0.1×) | **9.74M** | 12.65M | 2.91M less; conventional is 1.3× this library |
| detail retention | lossless cold ledger, pageable by turn | details outside the summary are lost | this library can page back any full raw turn |

No-compaction full context: overflows at turn 25 (24 requests done; 12.48M cumulative input).

### Table 3 — Regular development (300k per turn, ~205k net, 100 turns × 100 steps)

| metric | this library | conventional LLM compaction | direct comparison |
| --- | --- | --- | --- |
| operating path / count | **22 collision packs, 0 pre-compaction batches** | 30 full compactions | 8 fewer compaction events; this library only packs the library and never rewrites earlier Tier-1 summaries |
| what happens during compression | earlier summaries merge sideways into one Tier-2 library; earlier hot turns become Tier-1; interrupted turn's Tier-1 summary stays resident; lossless cold ledger | whole history → 5k LLM summary; lossy; prefix rewritten | this library preserves all raw turns and Tier-1 summaries |
| peak / average prompt | 1.00M / 519k | 1.00M / **509k** | peak equal, average 10k higher |
| cumulative input | 5.19B | **5.12B** | this library 71.3M more, essentially flat |
| uncached prefill | **46.9M** | 60.1M | 13.2M less |
| KV hit rate | **99.10%** | 98.83% | this library slightly higher |
| model output | **10.00M** | 10.15M (includes 150k summaries) | 150k less |
| input + output | 5.20B | **5.13B** | this library 71.1M more, essentially flat |
| cost-equivalent (cache at 0.1×) | **561M** | 566M | 4.74M less |
| detail retention | lossless cold ledger | details outside the summary are lost | this library can page back any full raw turn |

No-compaction full context: overflows at turn 4, step 28 (327 steps done; 166.4M cumulative input).

### Table 4 — Extreme (800k per turn, ~605k net, 100 turns × 100 steps)

| metric | this library | conventional LLM compaction | direct comparison |
| --- | --- | --- | --- |
| operating path / count | **70 collision packs, 0 pre-compaction batches** | 81 full compactions | 11 fewer compaction events; this library only packs the library and never rewrites earlier Tier-1 summaries |
| what happens during compression | earlier summaries merge sideways into one Tier-2 library; earlier hot turns become Tier-1; interrupted turn's Tier-1 summary stays resident; lossless cold ledger | whole history → 5k LLM summary; lossy; prefix rewritten | this library preserves all raw turns and Tier-1 summaries |
| peak / average prompt | 999k / 523k | 997k / **509k** | peak 2.5k higher, average 14k higher |
| cumulative input | 5.23B | **5.17B** | this library 63.1M more, essentially flat |
| uncached prefill | **112.6M** | 160.3M | 47.7M less |
| KV hit rate | **97.85%** | 96.90% | this library slightly higher |
| model output | **30.00M** | 30.41M (includes 405k summaries) | 405k less |
| input + output | 5.26B | **5.20B** | this library 62.7M more, essentially flat |
| cost-equivalent (cache at 0.1×) | **624M** | 661M | 36.6M less |
| detail retention | lossless cold ledger | details outside the summary are lost | this library can page back any full raw turn |

No-compaction full context: overflows at turn 2, step 24 (123 steps done; 62.5M cumulative input).

### Reading the comparison

**Within one scenario: this library vs conventional LLM compaction**

- **Light chat.** Cumulative input 7.10M vs 50.61M (43.50M less; conventional is 7.1× this library); cost-equivalent 2.45M vs 6.86M (4.41M less; conventional is 2.8× this library). The hit rate is higher for conventional (96.1% vs 72.8%): with one request per turn, a pre-compaction batch rewrite near the front is not amortized across many requests.
- **Chat.** One request per turn: cumulative input 28.02M vs 54.72M (26.70M less; conventional is 1.95× this library); cost-equivalent 9.74M vs 12.65M (2.91M less; conventional is 1.3× this library). The hit rate is higher for conventional (85.4% vs 72.5%); like light chat, the pre-compaction rewrite is not amortized across many requests.
- **Regular development.** Cumulative input 5.19B vs 5.12B (this library 71.3M more, essentially flat); uncached prefill 46.9M vs 60.1M (13.2M less); cost-equivalent 561M vs 566M (4.74M less); compaction events 22 vs 30 (8 fewer).
- **Extreme.** Cumulative input 5.23B vs 5.17B (this library 63.1M more, essentially flat); uncached prefill 112.6M vs 160.3M (47.7M less); cost-equivalent 624M vs 661M (36.6M less); compaction events 70 vs 81 (11 fewer).

**Across scenarios: the cost ladder of the same mechanism**

- Light chat and chat carry 10k / 40k tokens per turn and fit `2n = 8` turns in the window, so they follow scheduled pre-compaction: 0 overflows, 23 batches each.
- Regular development and extreme carry ~205k / ~605k net tokens per turn, which does not fit in `2n = 8` turns, so they follow collision packs: 22 / 70 overflows.
- Cumulative input: this library 7.10M → 28.02M → 5.19B → 5.23B; conventional 50.61M → 54.72M → 5.12B → 5.17B.
- Cost-equivalent: this library 2.45M → 9.74M → 561M → 624M; conventional 6.86M → 12.65M → 566M → 661M.

**Other conditions**

- **Smaller `n`:** with `hotWindowTurns: 1`, regular development also stays on scheduled pre-compaction (0 overflows, 98 batches), with 4.01B cumulative input and 446M cost-equivalent.
- **Longer horizon (1,000 turns, light chat):** this library: 0 overflows, 248 batches, 139.9M cumulative input, 32.1M cost-equivalent. Conventional: 10 compactions, 511.0M cumulative input, 69.1M cost-equivalent. This library uses 371.1M less cumulative input and 37.0M less cost-equivalent.
- **Sensitivity:** if read-backs cluster at the end of a turn, development has 99.60% hit rate and 522M cost-equivalent; extreme has 98.83% and 563M. If read-back tokens are already inside the tool/output figures instead of added on top, development becomes 6.86B / 99.46% / 720M (0 overflows, 23 batches) and extreme 5.11B / 98.41% / 583M (50 overflows). Real provider tokenizers and prompt-cache policies will move these numbers.
- **Auxiliary model calls.** The tables model the generic default: no auxiliary model call is made for Tier-1 summaries or the Tier-2 library index. Optional host hooks (`summarizeTurn`, `summarizeLibrary`) may add model calls; those are not included in these figures.

---

## How it works

![Context structure](docs/context-structure.svg)

![Lifecycle flow](docs/flow.svg)

### The two tiers (never inverted)

- **Tier-1 — immutable single-turn summary.** Written once per turn from the model's
  `<turn_index>` block by default (fallback: a deterministic extractor; an unfinished turn
  recovered without a `turn/end` gets a fallback summary ending in
  `(turn was interrupted before it finished)`). When a host supplies the optional adapter
  hook `summarizeTurn`, the runtime omits the `<turn_index>` contract and asks that hook to
  write every pending Tier-1 summary instead; the host should give its summary model the
  complete model input for that turn (system prompt, tool definitions, earlier summaries,
  hot-window turns, tool outputs, and recall results), and returning undefined keeps the
  deterministic fallback. The **first token** of a summary is written by code, not the
  model: when this turn read back older turns through `get_turn_raw`, the summary
  starts with `[回读: Turn 3, Turn 12]`. The
  code-authored anchor and interrupted marker are kept whole whenever the character budget
  can fit them (at very small `indexMaxChars` budgets the marker is omitted rather than
  sliced). Once it enters the resident prefix a Tier-1 summary is never edited, reworded,
  reordered, or annotated with a changing score.
- **Tier-2 — library (no parent).** A named grouping of a contiguous Tier-1 range: every member
  summary is kept verbatim. The library name is written by the optional host hook
  `summarizeLibrary` (`PackLibraryOptions.libraryName`); without a hook or when the call
  fails it falls back to a deterministic concatenation of the highest-recall summaries.
  The generic runtime makes no LLM calls by default. Libraries only merge **sideways** — there is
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
within a pre-compaction run, the immutable region of batch `k + 1` **starts byte-for-byte with
batch `k`** (`nextPrefix.startsWith(prevPrefix) === true`).

### Mechanical emergence — recall counts never pollute the prefix

The library deliberately has **no weight decay** and **no background re-sorting**:

1. **Write-time anchor.** A new Tier-1 summary begins with the code-authored
   `[回读: Turn X, …]` naming the turns this turn read back.
2. **Silent disk counter.** An actual read-back of one turn in the cold ledger (`get_turn_raw`)
   increments only that turn's `recall_count` on disk. Expanding a library is a directory
   lookup and does not bump any single turn's counter. No old summary is rewritten; no
   score is ever printed in the resident prefix.
3. **Collision-time only.** Every Tier-1 summary stays verbatim and is merged sideways
   into **one** library. By default the library name is a deterministic, zero-LLM digest of
   the highest-recall summaries; an optional host `summarizeLibrary` hook can write that one
   line with a model instead. The counters are snapshotted as ignorable pack metadata
   (`[库内回读权重: …]`). Recall also orders tool output (`open_library` lists the most
   recalled first).

### Window rotation

- **Scheduled pre-compaction (`mode: 'freeze'`, the default).** The hot window holds up
  to **`2n`** verbatim turns (`n = hotWindowTurns`). Below that only appends; when turn
  `2n` completes, the oldest `n` turns are **pre-compacted** into Tier-1 summaries in one
  batch and the newest `n` stay hot. Every `n` turns after that (`3n`, `4n`, …) pre-compacts
  the next batch of `n`. This is the rotation that gives the mode its name: it rotates
  which verbatim turns are *scheduled* to be pre-compacted next, and the batch is exactly
  those full turns. The prefix therefore changes only once per `n` turns — that is what
  keeps a prefix cache warm. Scheduled batches are reached only if `2n` turns fit inside the
  window before any overflow; otherwise the collision path below is what runs (see the
  scenario comparison).
- **`rolling`.** The oldest turn is archived every turn, keeping the window flat. Cheaper
  on tokens, but the prefix changes every turn — this necessarily causes a big drop in
  KV cache hit rate.

### Collision fallback ("撞线兜底")

There is **no percentage-based proactive pressure compaction**. Only an explicit host
signal (context-window overflow or a manual compact request) triggers a collision:

0. **Adopt everything still in the context first.** Every turn present in the log but
   never ingested — an interrupted turn that never emitted `turn/end`, or a turn recorded
   before the library mounted — is rebuilt and adopted, so the replacement checkpoint
   cannot silently destroy it. An unfinished turn that opened but recorded nothing is skipped; a
   recovered turn is flagged `partial` and its fallback summary ends with
   `(turn was interrupted before it finished)`.
1. **Pack (earlier turns).** Every earlier Tier-1 summary, together with any existing
   Tier-2 library, is merged sideways into **one** library; no summary text is rewritten
   by an LLM. The library index line comes from the optional host `summarizeLibrary` hook,
   or from the deterministic digest ranked by the disk `recall_count` counters when no hook
   is configured or the call fails. The interrupted open turn's summary is **not** folded
   into this library.
2. **Raw → index.** Earlier hot turns still injected are pre-compacted into Tier-1
   summaries and folded into that library. The interrupted open turn is pre-compacted too, but its Tier-1
   summary stays **resident** in the checkpoint's `<immutable_turn_summaries>` (its fallback
   summary carries `(turn was interrupted before it finished)`), so the retried request can
   continue that turn. If there is no open turn (or it recorded nothing), the checkpoint is
   library-only, as before.
3. **Replacement.** Every earlier checkpoint node plus the archived turn nodes (the whole
   archived surface prefix, including the interrupted turn's raw nodes) are replaced by
   **one** merged checkpoint carrying the library block and, when present, the resident
   interrupted-turn summary (`replaceAllArchived: true`). A scheduled pre-compaction batch still never
   rewrites an earlier checkpoint — only a collision folds stale nodes away, so `open_library`
   never sees a merged-away library id. The interrupted turn's partial raw record stays in
   the cold ledger and is pageable with `get_turn_raw`. If the retry completes that turn,
   its full raw record replaces the partial record; an already-frozen resident summary
   stays immutable as the interrupted summary.
4. **Retry.** On overflow the result says `retry: true` so the host retries the request.
5. **Unfinished turn at overflow.** An unfinished turn still open when the overflow is
   reported is covered by steps 0–3: it is adopted as `partial`, pre-compacted into a Tier-1
   summary (its fallback summary carries `(turn was interrupted before it finished)`), and
   kept resident in the checkpoint while earlier turns go into the library.

### Tool-output guard and ephemeral read-back

- **Guard.** `guardToolOutput` archives any non-retrieval tool output over
  `toolOutputMaxBytes` (default **2 KiB**) and returns a compact placeholder with head/tail
  previews (≈ 1.6 KiB). The complete output is stored verbatim on disk; the model pages it
  back with `read_archived_output` when needed. Built-in retrieval tools are exempt from
  the guard to avoid recursive archiving.
- **Ephemeral read-back.** Results of `open_library`, `get_turn_raw`, and
  `read_archived_output` are kept in full for the current turn's continuous reasoning.
  At the next turn's pre-step (`beforeStep` / `agent/pre-step`) they are replaced with
  compact placeholders while preserving `tool_call` pairing; the raw records stay in the
  append-only log. `get_turn_raw` is the only call that increments `recall_count`;
  `open_library` does not.
- **Cache effect.** Folding is a surface replacement, so it invalidates the prefix cache
  from the first folded result onward (the tail of the previous turn). Everything before
  that — the system prompt, tool definitions, and earlier checkpoint bytes — stays cached.

---

## Using the library

### The core

`src/core` is pure TypeScript: `IndexContextEngine` owns the per-session state machine,
`ToolOutputArchive` stores oversized tool outputs and session snapshots on disk, and
`renderIndexContextPrompt` / `views` produce the model-facing text.

```ts
import { IndexContextEngine } from 'index-library-context/core'

const engine = new IndexContextEngine({ mode: 'freeze', hotWindowTurns: 4, indexMaxChars: 200 })
engine.ingestTurn('session-1', rawTurnRecord)     // cold ledger + scheduled pre-compaction
engine.renderCheckpoint('session-1')              // byte-locked checkpoint text
engine.openLibrary('session-1', { libraryId })    // Tier-2 expansion
engine.getTurnRaw('session-1', 3, { offset: 1 })  // lossless raw read (bumps recall_count)
engine.packLibrary('session-1', { keepResidentTurnIds: [3] }) // pack earlier turns; keep turn 3 resident
```

### The generic adapter

`src/adapter` wires the core into any host through a small normalized contract.
`IndexContextRuntime` keeps one engine and returns **surface instructions** instead of
touching a host surface. Session methods are async and restore a persisted snapshot
automatically before touching engine state (`ensureState` is public for hosts that want to
warm a session up front). Optional host hooks in `IndexContextHost` supply
`setSystemPrompt`, `registerTools`, and the two one-shot model callbacks `summarizeTurn`
(Tier-1 summary model; when present the main-model contract is omitted) and
`summarizeLibrary` (host-supplied Tier-2 library index); `mount()` calls the first two once.

| method | purpose |
| --- | --- |
| `ensureState(sessionId)` | restore the session snapshot from disk if it is not in memory yet (awaited automatically by all session entry points) |
| `ingestEvent(sessionId, event)` | feed normalized `turn/start`, `user/message`, `tool/call`, `tool/result`, `assistant/message`, `turn/end`; `turn/end` ingests the raw turn (replacing a partial record when an interrupted turn completes) and applies window rotation |
| `guardToolOutput(sessionId, { toolName, callId, text })` | archive an oversized tool output to disk and return the compact placeholder |
| `beforeStep(sessionId, { turn, readResults?, signal? })` | ask the optional `summarizeTurn` hook to write pending Tier-1 summaries, fold earlier transient read results, and project any pending pre-compaction batch |
| `backfillMissingSummaries(sessionId, signal?)` | ask the optional `summarizeTurn` hook to replace pending fallback Tier-1 summaries |
| `pack(sessionId, { logEvents?, includeOpenTurn?, reason, signal? })` | collision pack primitive used by `handleOverflow` and `compactNow` |
| `handleOverflow(sessionId, logEvents?, { signal? })` | adopt missed/interrupted turns, write pending summaries, pack earlier turns into one library, keep the interrupted turn's summary resident, return `{ compacted, retry, checkpoint, weights? }` |
| `compactNow(sessionId, logEvents?, { signal? })` | explicit manual pack (e.g. `/compact`) |
| `flushPending(sessionId)` | the append-only checkpoint for the pending pre-compaction batch |
| `tools()` | the three host-neutral retrieval tool definitions (JSON Schema parameters + `execute`); archive reads are scoped to the calling session |
| `systemPromptText()` / `mount()` | grounding rule + `<turn_index>` contract when no `summarizeTurn` hook is mounted; hand prompt/tools to host hooks once |
| `flushSession` / `flushAll` / `disposeSession` / `unload()` | snapshot persistence, eviction, and memory cleanup |

A host applies the two instruction kinds to its model-visible surface:

- `{ kind: 'checkpoint', reason, text, turnIds, replaceAllArchived }` — replace the surface
  nodes of `turnIds` with one checkpoint message; when `replaceAllArchived` is true (a
  collision) also fold every earlier checkpoint node into it. Append-only when false.
- `{ kind: 'fold-read', turnId, callId, toolName, text }` — replace one earlier transient
  read tool result with a compact placeholder, preserving `tool_call` pairing.

The host keeps its append-only raw log untouched and strips `<turn_index>` blocks from
model-visible projected messages itself (the helper `stripTurnIndexTags` is exported from
`core`). It calls `guardToolOutput` on a tool result for the model-visible surface while
still forwarding the original `tool/result` text to `ingestEvent`, so the cold ledger stays
lossless; `beforeStep` computes fold instructions from the `readResults` refs the host passes
enumerating earlier transient tool results on its surface.

### Configuration

`IndexContextRuntimeConfig` (all optional):

| key | type | default | meaning |
| --- | --- | --- | --- |
| `mode` | `freeze` \| `rolling` | `freeze` | `freeze` is **scheduled pre-compaction**: the prefix stays byte-stable because the oldest `n` turns are pre-compacted in one batch when turn `2n` completes (then every `n` turns); `rolling` slides every turn (big drop in cache hits) |
| `hotWindowTurns` | integer in [1, 10000] | `4` | verbatim window size `n`; in scheduled pre-compaction mode the window holds `2n` turns and pre-compacts the oldest `n` at the end of turn `2n` (then every `n` turns) |
| `indexMaxChars` | integer in [16, 100000] | `200` | hard character budget for one immutable Tier-1 summary and any host-supplied Tier-2 library index line (deterministic fallback by default) |
| `strictGrounding` | boolean | `true` | inject the strict anti-hallucination rule into the system prompt |
| `maxSessions` | integer in [1, 100000] | `32` | maximum session states kept in memory; the oldest session is evicted to disk when exceeded |
| `toolOutputMaxBytes` | integer in [256, 100000000] | `2048` | tool outputs larger than this many UTF-8 bytes are archived to disk |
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

Two sections may be injected (`strictGrounding` controls the first; the second is injected
only when the host supplies no `summarizeTurn` summary-model hook):

1. **Strict Grounding Rule** — do not guess forgotten code, paths, flags, parameters,
   errors or outputs; expand the resident library or read the raw turn instead; say "not
   recorded" rather than inventing.
2. **Turn Index Contract** — at the very end of every reply, emit exactly one
   `<turn_index>…</turn_index>` block (≤ `indexMaxChars` characters) with the topic, the
   key changes/conclusions, and hard anchors (file paths, core function/class names,
   error codes, final conclusion). This block becomes the Tier-1 summary once the turn
   leaves the hot window. With a host `summarizeTurn` hook, the hook writes Tier-1
   summaries instead and this contract is omitted.

---

## Where data lives

```
$INDEX_CONTEXT_HOME/archive/                    # or ~/.index-context/archive/
├── .index/<archive_id>.json                    # metadata for archived tool outputs
└── <session-segment>/
    ├── <archive_id>.txt                        # verbatim archived tool output
    └── index-session.json                      # engine state snapshot (summaries, libraries, recall_count)
```

The snapshot is written with a 50 ms debounce, flushed immediately after collision packs
and model-written pending summaries, and flushed on unload; on first use the engine restores it lazily (waiting
for any in-flight write), so a restart never re-ingests a turn or loses a recall count,
model-written pending summary, or library provenance. Snapshots are compact JSON (no
redundant `transcript` or re-derivable `frozenTag`). At most `maxSessions` session states
stay in memory; the oldest is evicted to disk first, and a disposed session
(`disposeSession`) is flushed and dropped from memory as well. Writes for the same session
file are serialized and use a unique temp name; `readSessionSnapshot` waits for an in-flight
write, and `unload()` awaits all queued writes. Archive metadata is validated against a path
re-derived from the session id and archive id, so moving or copying the archive root keeps
archived outputs readable.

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
| `tests/engine.test.ts` | ledger immutability, `2n` pre-compaction rhythm, rolling, libraries, recall counters, snapshots, live options, pending-summary/library provenance and malformed-snapshot hardening |
| `tests/views.test.ts` | checkpoint order (library before summaries), no dynamic field, marker escaping, archive metadata safety |
| `tests/summarizer.test.ts` | `<turn_index>` extraction, sanitization before truncation, bounded `[回读]` anchors, interrupted marker, fallback/model summary composition |
| `tests/prompt.test.ts` | grounding rule includes the legacy archive reader by default; capability options omit it for hosts with native output handling and omit the main-model contract when a summary model owns Tier-1 |
| `tests/adapter.test.ts` | host-neutral runtime: turn ingestion, pre-compaction batch checkpoints, overflow/manual packs, tool-output guard, transient read folding, tool execution, snapshot persistence |
| `tests/adapter-lifecycle.test.ts` | lazy restore across ingest/tools/beforeStep/pack, persistence after packs/reads/eviction, completed partial turns, host summary-model/library hooks, prompt contract switching, cross-session archive denial, event ownership, dispose race, pending batches |

## Design notes

- `src/core/` is pure TypeScript: no Cordis, no harness runtime imports. It is unit-testable on
  its own and portable to any host.
- `src/adapter/` is the host-neutral adapter: a normalized event vocabulary, the
  `IndexContextRuntime` state machine, and `SurfaceInstruction`s. A host adapter only maps
  its events in and applies the returned instructions to its surface.
- Optional host hooks (`summarizeTurn`, `summarizeLibrary`) let a host use its own model for
  Tier-1 turn summaries and the Tier-2 library index; without them the generic runtime stays
  zero-LLM, asks the main model for `<turn_index>`, and uses deterministic fallbacks. They
  are host capabilities, not harness-specific behavior.

## License

Apache-2.0 © the dsh-plugin-index-context authors — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
