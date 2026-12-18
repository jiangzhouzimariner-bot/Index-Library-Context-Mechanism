# dsh-plugin-index-context

A two-tier lossless index library for **DeepSeek Harness (dsh)** — a byte-locked,
KV-cache-friendly replacement for destructive LLM compaction.

Turns leave the hot window as **immutable single-turn summaries (Tier-1)**, appended
strictly after the previous batch so a prefix KV cache keeps hitting. When context
overflows, every summary is folded into one **library (Tier-2)**, guided by a silent
disk-side `recall_count`. Every raw turn stays in a lossless cold ledger, reachable
through three ephemeral retrieval tools.

`dsh plugin add` · Apache-2.0 · Cordis plugin · `dsh-plugin` topic

---

## ⚠️ Architecture applicability — read this first

**This mechanism was not designed for dsh.** Its full form relies on two primitives a
harness normally provides:

1. **automatic truncation of oversized tool output to disk** (the model never sees the
   full blob), and
2. **`ephemeral` paginated read-back** — a read result is visible for exactly one turn
   and is then folded to a tiny placeholder, so a retrieval never permanently inflates
   the context.

**dsh's stock tool layer has neither.** This plugin carries a DSH compatibility layer
for both, and says so wherever it matters:

| primitive | how this plugin emulates it | residual gap |
| --- | --- | --- |
| oversized tool output → disk | `tools/post-execute` waterfall archives any non-retrieval tool output over **2 KiB** and returns a compact placeholder with head/tail previews; `read_archived_output` pages it back | the placeholder still carries about 1.6 KiB of head/tail preview; very large outputs still cost a little context |
| `ephemeral` read-back | `open_library` / `get_turn_raw` / `read_archived_output` results are folded to a placeholder **on the next turn** | the full page is visible for one turn, and the model can re-read it |

**Consequence:** the design holds up well for long conversations of ordinary messages
and normal-sized tool calls. It **can still blow the window within a few turns** if the
agent repeatedly reads very large files, dumps giant logs, or pastes huge terminal output —
a single such turn may exceed the hot window before anything can be folded.

In that regime the **freeze path is never reached**: the provider overflow fires mid-turn,
and the `agent/request-error` handler adopts the unfinished turn, packs everything into
one library, replaces the prefix with one checkpoint, and returns `retry`. That keeps the
session alive and lossless, but the turn is split across multiple context windows. Freeze
batches only run when `2n` turns fit inside the window (see
[Scenario comparison](#scenario-comparison--chat-development-extreme)).

**Mitigations if you hit that:**

- lower `hotWindowTurns` so `2n` turns fit inside the window (e.g. `1`–`2` for very
  large development turns);
- lower `indexMaxChars` so summaries stay cheap;
- keep individual tool outputs small (paging / grep-style tools / `read_archived_output`)
  rather than dumping whole files;
- when the window does overflow, the provider-error handler packs everything into one
  library in a single shot and returns `retry`, so the event is **recoverable**.

The engine in `src/core` has **zero Cordis/dsh imports** and can be ported to a harness
that ships both primitives.

---

## Why not just compact?

| strategy | prefix stability across turns | detail retention | tokens per turn | failure mode |
| --- | --- | --- | --- | --- |
| **Sliding window** (drop oldest) | ❌ prefix shifts every turn → KV cache miss on the whole prompt | ❌ forgotten forever | flat | silent amnesia: the model confidently invents what it dropped |
| **Full LLM compaction** (summarize everything) | ❌ the summary is rewritten on every compaction → prefix changes | ⚠️ lossy paraphrase, can hallucinate | flat | expensive, non-deterministic, and it destroys the cache it was meant to save |
| **Two-tier index library** (this plugin) | ✅ Tier-1 summaries are append-only; Tier-2 libraries change only on a collision pack | ✅ raw turns stay in the cold ledger and are pageable | low (library names + compact tags) | retrieval discipline is required — hence the strict grounding rule |

<!--
  DIAGRAM SLOT 0 — KV-cache prefix comparison.
  Intended file: docs/kv-cache-comparison.svg
  Suggested content: prefix reuse across turn k and turn k+1 for sliding window,
  full LLM compaction, and the two-tier index library.
  When the file is ready, replace the placeholder line below with:
  ![KV cache prefix comparison](docs/kv-cache-comparison.svg)
-->

> **Diagram slot — KV-cache prefix comparison** · placeholder for `docs/kv-cache-comparison.svg`

---

## Scenario comparison — chat, development, extreme

The tables below come from an analytical model of the mechanism under one fixed
configuration. They show the two operating regimes — **freeze** when `2n` turns fit in the
window, and **collision** when a single turn is already too large — and compare them with
traditional context handling.

### Model

- Context limit **1,000,000 tokens**; tool definitions **20,000 tokens** (constant prefix).
- **100 turns × 100 steps** = 10,000 requests, one request per step.
- **`mode: freeze`, `hotWindowTurns: 5`** (window capacity `2n = 10` turns; first freeze at
  the end of turn 10), **`indexMaxChars: 200`**, tool-output guard **2 KiB** (placeholder
  ≈ 1.6 KiB ≈ 0.4k tokens).
- Per-turn content is counted as visible context tokens; assistant output stays in
  context. Archived-output read-backs (`open_library` / `get_turn_raw` /
  `read_archived_output`) are **transient**: visible in the current turn, folded to compact
  placeholders at the next turn's pre-step (modeled evenly across the turn's 100 steps).
  "Net growth" is the context growth per turn after that fold. In dsh the guard runs in
  `tools/post-execute`, folding in `agent/pre-step`, and overflow recovery in
  `agent/request-error`.
- Prefix cache hit = longest common prefix with the previous request's prompt (ideal
  prefix cache). Cost-equivalent prices cached input at 0.1× normal input and ignores
  output pricing; failed overflowing requests are not billed; a collision checkpoint is
  ≈ 0.4k tokens and a freeze batch checkpoint ≈ 0.6k tokens.
- Traditional baselines use the same visible content: **full context without compaction**
  stops at the first overflow; **conventional LLM compaction** summarizes the history into
  a 5k-token summary at overflow (the compaction call costs about one uncached 1M-token
  input plus the summary output).

### Workloads

| workload | tool output / turn | model output / turn | archived-output read-back / turn | visible / turn | net growth / turn |
| --- | --- | --- | --- | --- | --- |
| **Chat** | 20k | 20k | — | **40k** | 40k |
| **Regular development** | 100k | 100k | 100k | **300k** | ~205k |
| **Extreme** | 300k | 300k | 200k | **800k** | ~605k |

### This plugin

| workload | overflows | freeze batches | peak prompt | avg prompt | cumulative input | uncached (prefill) | KV hit rate | model output | input + output | cost-equivalent |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Chat** | 0 | 18 | 430k | 315k | **3.15B** | 7.6M | **99.76%** | 2M | 3.15B | **322M** |
| **Regular development** | 22 | 0 | 1.00M | 519k | **5.19B** | 46.9M | **99.10%** | 10M | 5.20B | **561M** |
| **Extreme** | 70 | 0 | 999k | 523k | **5.23B** | 112.6M | **97.85%** | 30M | 5.26B | **624M** |

### Traditional context

| workload | full context, no compaction | conventional LLM compaction | this plugin vs LLM compaction |
| --- | --- | --- | --- |
| **Chat** | overflow at turn 25, step 52 (2451 steps done) | 4 compactions; input 5.02B; uncached 8.0M; hit 99.84%; equivalent 509M | input **−37%**, equivalent **−37%**, hit rate flat |
| **Regular development** | overflow at turn 4, step 28 (327 steps done) | 30 compactions; input 5.12B; uncached 60.1M; hit 98.83%; equivalent 566M | input +1.4%, uncached **−22%**, hit +0.27 pp, equivalent −0.8%; 30 fewer LLM summaries |
| **Extreme** | overflow at turn 2, step 24 (123 steps done) | 81 compactions; input 5.17B; uncached 160.3M; hit 96.90%; equivalent 661M | input +1.2%, uncached **−30%**, hit +0.95 pp, equivalent **−5.6%**; 81 fewer LLM summaries |

### What it shows

- **Freeze needs `2n` turns to fit.** With `n = 5` and a 1M window, the hot window can only
  reach turn 10 if net content is ≲ 98k tokens per turn (`2n × turn ≤ C − D`). Chat (40k)
  qualifies: 18 freeze batches, 0 overflows, average prompt 315k, cumulative input 3.15B —
  37% less than conventional LLM compaction, with equivalent cost 322M vs 509M.
- **Development and extreme overflow before freeze.** At ~205k and ~605k net per turn, ten
  turns would need ~2.05M and ~6.05M tokens; overflow fires in turn 5 and turn 2, so freeze
  batches = 0 and the collision path runs 22 / 70 times. The unfinished turn is adopted as
  `partial`; context stays inside the window but is reset mid-turn.
- **In the overflow regime cumulative input is similar** (5.19B vs 5.12B; 5.23B vs 5.17B)
  because the "fill to ~1M, then reset" sawtooth averages ≈ `C/2` regardless of per-turn
  size. The plugin's gains are fewer uncached tokens (−22% / −30%), a higher hit rate
  (+0.3 / +1.0 pp), zero LLM summary calls (saving 30M / 80M input tokens), and
  losslessness — raw turns stay pageable in the cold ledger, while an LLM summary is a
  lossy paraphrase.
- **Sliding window, for reference:** the prompt stays near 1M and re-prefills almost every
  request — 8.8B / 9.8B / 9.9B cumulative input with 15.9% / 3.7% / 2.6% hit rates in this
  model.
- **Tuning `n`:** with `hotWindowTurns: 1` (capacity 2 turns), regular development also
  stays on the freeze path in this model (0 overflows, 4.01B cumulative input, ~446M
  cost-equivalent).
- **Sensitivity:** if the read-backs cluster at the end of a turn instead of being spread
  evenly, folding invalidates less of the previous turn (development hit 99.60%,
  equivalent 522M; extreme 98.83%, 563M). If the read-back tokens are counted inside the
  tool/output figures instead of added on top, development becomes 5.11B / 99.43% / 538M
  (11 overflows) and extreme 5.11B / 98.41% / 583M (50 overflows). Real provider tokenizers
  and prompt-cache policies will move these numbers.

---

## How it works

<!--
  DIAGRAM SLOT 1 — context structure diagram.
  Intended file: docs/context-structure.svg
  Suggested content: one request's model-visible stack (system + tools; byte-locked
  checkpoint with library index, Tier-1 summaries, static note; verbatim hot window)
  plus the lossless cold ledger on disk and ephemeral read-back arrows.
  When the file is ready, replace the placeholder line below with:
  ![Context structure](docs/context-structure.svg)
-->

> **Diagram slot 1 — Context structure** · placeholder for `docs/context-structure.svg`

<!--
  DIAGRAM SLOT 2 — lifecycle flow diagram.
  Intended file: docs/flow.svg
  Suggested content: step loop (pre-step fold + flush → model → tools + output guard →
  turn end), window rotation at turn 2n (append-only freeze), and the overflow collision
  path (adopt → deterministic pack into one library → fold hot turns → replace prefix → retry).
  When the file is ready, replace the placeholder line below with:
  ![Lifecycle flow](docs/flow.svg)
-->

> **Diagram slot 2 — Lifecycle flow** · placeholder for `docs/flow.svg`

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

The plugin deliberately has **no weight decay** and **no background re-sorting**:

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
  Freeze batches are reached only if `2n` turns fit inside the window before any overflow;
  otherwise the collision path below is what runs (see the scenario comparison).
- **`rolling`.** The oldest turn is archived every turn, keeping the window flat. Cheaper
  on tokens, but the prefix changes every turn — this necessarily causes a big drop in
  KV cache hit rate.

### Collision fallback ("撞线一锅端")

There is **no percentage-based proactive pressure compaction**. Only a provider
`CONTEXT_WINDOW_EXCEEDED` or an explicit `/compact` triggers a collision:

0. **Adopt everything still in the context first.** Every turn present in the log but
   never ingested — an interrupted turn that never emitted `turn/end`, or a turn recorded
   before the plugin mounted — is rebuilt and adopted, so the replacement checkpoint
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
   library block. A regular freeze batch still never rewrites an earlier checkpoint — only
   a collision folds stale nodes away, so `open_library` never sees a merged-away library id.
4. **Retry.** On provider overflow the agent is told to retry.
5. **Unfinished turn at overflow.** An unfinished turn still open when the overflow is
   reported is covered by steps 0–3: it is adopted as `partial`, frozen into a Tier-1
   summary (its fallback summary carries `(turn was interrupted before it finished)`),
   and folded into the library before the retry.

### Tool-output guard and ephemeral read-back

- **Guard.** The `tools/post-execute` waterfall archives any non-retrieval tool output over
  **2 KiB** and returns a compact placeholder with head/tail previews (≈ 1.6 KiB). The
  complete output is stored verbatim on disk; the model pages it back with
  `read_archived_output` when needed. Built-in retrieval tools are exempt from the guard
  to avoid recursive archiving.
- **Ephemeral read-back.** Results of `open_library`, `get_turn_raw`, and
  `read_archived_output` are kept in full for the current turn's continuous reasoning.
  At the next turn's `agent/pre-step` they are replaced with compact placeholders while
  preserving `tool_call` pairing; the raw records stay in the append-only log.
  `get_turn_raw` is the only call that increments `recall_count`; `open_library` does not.
- **Cache effect.** Folding is a surface replacement, so it invalidates the prefix cache
  from the first folded result onward (the tail of the previous turn). Everything before
  that — the system prompt, tool definitions, and earlier checkpoint bytes — stays cached.

---

## Install

```bash
# from GitHub (the #For-DSH fragment is required: the default branch main carries the host-agnostic engine and adapter, not the DSH plugin)
dsh plugin --profile web add github:jiangzhouzimariner-bot/Index-Library-Context-Mechanism#For-DSH

# from a local checkout (development)
dsh plugin --profile web add link:D:\Index-Library-Context-Mechanism
```

The package declares `dsh.bundle.patch`, so `dsh plugin add` registers it as a profile
bundle automatically. Its patch layer (`cordis.patch.yml`) does two things:

```yaml
- id: compaction-basic
  disabled: true          # the stock destructive compaction backend

- insert:
    - id: index-context
      name: dsh-plugin-index-context
```

The stock `/compact` command keeps working — it calls `ctx.compaction.compactNow()`,
which this plugin provides.

> **Git installs need one extra step.** A `github:` install builds from source through the
> package's `prepare` script, and pnpm blocks build scripts until you allow them. If
> `dsh plugin add` fails, copy the exact package key pnpm printed into
> `allowBuilds` in `$DSH_HOME/profiles/<name>/pnpm-workspace.yaml`, then re-run the command. `link:`
> installs of a checkout you already built (`pnpm install && pnpm build`) need nothing extra. At runtime the plugin also needs `@deepseek-ai/dsh-session-store` and `@deepseek-ai/dsh-commands`, which ship with dsh; both are declared as peer dependencies.

### Manual wiring (if you compose profiles by hand)

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-plugin-index-context"]
    }
  }
}
```

…or put the equivalent rows in your profile's `cordis.patch.yml`:

```yaml
- id: compaction-basic
  disabled: true

- insert:
    - id: index-context
      name: dsh-plugin-index-context
      config:
        mode: freeze
        hotWindowTurns: 4
        indexMaxChars: 200
        strictGrounding: true
```

> Your profile's own `cordis.patch.yml` is applied **after** bundle layers. If it
> re-enables `compaction-basic`, both backends will fight over `ctx.compaction` — remove
> that row.

### Verify it is live

1. Start the profile and run a few turns.
2. `/compact` should fold the history into one `<index_context_checkpoint>` block carrying
   a `<library_index>` line, instead of an LLM-written summary.
3. Ask about a detail from an old turn: the agent should call `open_library` /
   `get_turn_raw` rather than guess.
4. The tools `open_library`, `get_turn_raw`, and `read_archived_output` should appear in
   the tool list.

---

## Configuration

| key | type | default | meaning |
| --- | --- | --- | --- |
| `mode` | `freeze` \| `rolling` | `freeze` | `freeze` keeps the prefix byte-stable (`2n` batch: freeze the first `n` when turn `2n` completes); `rolling` slides every turn (big drop in cache hits) |
| `hotWindowTurns` | integer ≥ 1 | `4` | verbatim window size `n`; in `freeze` mode the window holds `2n` turns and freezes the oldest `n` at the end of turn `2n` (then every `n` turns) |
| `indexMaxChars` | integer ≥ 16 | `200` | hard character budget for one immutable Tier-1 summary |
| `strictGrounding` | boolean | `true` | inject the strict anti-hallucination rule into the system prompt |
| `maxSessions` | integer ≥ 1 | `32` | maximum session states kept in memory; the oldest session is evicted to disk when exceeded |

Internal constant (not exposed in plugin Config): DSH compatibility tool-output archive
threshold **2 KiB** (the engine option `toolOutputMaxBytes` still accepts overrides). Changing
the config at runtime makes Cordis reload this plugin (a fresh engine and compaction backend)
without duplicating tools or prompt sections.

---

## Model-facing tools

| tool | arguments | what it does |
| --- | --- | --- |
| `open_library` | `library_id` (required) | expand one Tier-2 library into its Tier-1 turn summaries, ordered by recall count |
| `get_turn_raw` | `turn_id` (required), `offset?` (continuation line from the previous page) | read the lossless cold-ledger raw record of one turn; bumps its disk `recall_count` |
| `read_archived_output` | `archive_id` (required), optional `offset` / `limit` / `keyword` | **DSH compatibility layer** — page through an oversized tool output truncated to disk |

The two resident tools keep the minimal v1.0.0 schema: one required id each.
`get_turn_raw` also accepts the optional `offset` continuation line; its per-page line
limit stays an internal safety bound (120 lines, max 300). `read_archived_output` exposes
`offset` / `limit` / `keyword` (limit capped at 300).

**Transient read-back protocol.** A transient read result is kept in full for the current
turn's continuous reasoning (cache-friendly, no amnesia); on the next turn its body is
stripped to a minimal placeholder through a `SurfaceOp` replacement, preserving
`tool_call` pairing — while the original stays in the append-only raw log.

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

The tags are hidden from model-visible history by a plugin-owned message projection — the
append-only log is never edited.

---

## Where data lives

```
$DSH_HOME/plugins/index-context/archive/        # or ~/.dsh/plugins/index-context/archive/
├── .index/<archive_id>.json                    # metadata for archived tool outputs
└── <session-segment>/
    ├── <archive_id>.txt                        # verbatim archived tool output
    └── index-session.json                      # engine state snapshot (summaries, libraries, recall_count)
```

The snapshot is written with a 50 ms debounce and flushed on unload; on re-mount the
engine restores it lazily, so a restart never re-ingests a turn or loses a recall count.
Snapshots are compact JSON (no redundant `transcript` or re-derivable `frozenTag`). At most
`maxSessions` session states stay in memory; the oldest is evicted to disk first, and a
disposed session (`session/disposed`) is flushed and dropped from memory as well. Writes for
the same session file are serialized and use a unique temp name; `readSessionSnapshot` waits
for an in-flight write, and plugin unload awaits all queued writes.

---

## Development

```bash
pnpm install
pnpm typecheck   # tsc --noEmit over src + tests
pnpm test        # vitest run
pnpm build       # tsc -p tsconfig.build.json  → lib/
```

CI (`.github/workflows/ci.yml`) runs typecheck, the full test suite, the build, and a
smoke import of the built entry on Node 22 and 24.

| file | invariant |
| --- | --- |
| `tests/kv-cache.test.ts` | immutable region of batch `k + 1` **starts byte-for-byte with batch `k`**; `2n` freeze boundary; no `[weight`/dynamic field in the prefix |
| `tests/weights.test.ts` | `get_turn_raw` bumps disk `recall_count` only; `[回读: Turn N]` anchor; `open_library` ranks by recall without bumping counters; `[库内回读权重: …]` pack metadata snapshot |
| `tests/overflow.test.ts` | no 80 % proactive compaction; collision packs everything into one library (old libraries merge sideways); interrupted/missed turns indexed first; zero loss |
| `tests/transient.test.ts` | read-back results fold on the next turn; tool outputs over 2 KiB go to disk |
| `tests/lifecycle.test.ts` | Cordis mount/unload/hot-update, no residue, snapshot persistence (session disposal, serialized writes), minimal tool schema |
| `tests/engine.test.ts` | ledger immutability, `2n` freeze rhythm, rolling, libraries, options validation |
| `tests/views.test.ts` | checkpoint order (library before summaries), no dynamic field, marker escaping, archive metadata safety |
| `tests/summarizer.test.ts` | `<turn_index>` extraction, truncation, `[回读]` anchor, fallback |
| `tests/tools-and-index.test.ts` | `<turn_index>` parsing and projection hiding; 2 KiB archive with `read_archived_output` paging; `get_turn_raw` error paths |

## Design notes

- `src/core/` is pure TypeScript: no Cordis, no dsh runtime imports. It is unit-testable on
  its own and portable to another harness.
- `src/plugin/` is the Cordis adapter: `name`, `inject`, `Config`, `apply(ctx)`. It
  implements `ctx.compaction` on its own fiber (so unload removes the service), registers
  the tools and the system prompt section through `ctx.effect`, hides `<turn_index>` blocks
  with a plugin-owned message projection, and intercepts `tools/post-execute`,
  `agent/pre-step`, `agent/request-error`, `session/event` and `session/disposed`.
- Surface folding uses the official shadow-price protocol: `compaction/prune` (with
  `shadowedRange` / `shadowedSeqs` / `shadowedTokenCount`) immediately followed by a
  replacement event carrying `surfaceOp: { op: 'replace', … }` and `sourceEventSeqs`.
  `ctx.tokenMeter` replay therefore stays exact.
- `4241e75` behaviour is preserved: interrupted and pre-mount turns are adopted before any
  replacement (zero loss), and a compaction checkpoint message is never ingested as user
  input.

## License

Apache-2.0 © the dsh-plugin-index-context authors — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
