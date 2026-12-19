# dsh-plugin-index-context

A two-tier lossless index library for **DeepSeek Harness (dsh)** — a byte-locked,
KV-cache-friendly replacement for destructive LLM compaction.

Turns leave the hot window as **immutable single-turn summaries (Tier-1)**, appended
strictly after the previous batch so a prefix KV cache keeps hitting. When context
overflows, earlier summaries are folded into one **library (Tier-2)**, guided by a silent
disk-side `recall_count`, while an interrupted open turn keeps its Tier-1 summary resident
in the checkpoint. Every raw turn stays in a lossless cold ledger, reachable through three
ephemeral retrieval tools.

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

In that regime the **scheduled pre-compaction path is never reached**: the provider overflow fires mid-turn,
and the `agent/request-error` handler adopts the unfinished turn, packs earlier turns into
one library, keeps the interrupted turn's Tier-1 summary resident, replaces the prefix with
one checkpoint, and returns `retry`. That keeps the
session alive and lossless, but the turn is split across multiple context windows. Scheduled
batches only run when `2n` turns fit inside the window (see
[Scenario comparison](#scenario-comparison--light-chat-chat-development-extreme)).

**Mitigations if you hit that:**

- lower `hotWindowTurns` so `2n` turns fit inside the window (e.g. `1`–`2` for very
  large development turns);
- lower `indexMaxChars` so summaries stay cheap;
- keep individual tool outputs small (paging / grep-style tools / `read_archived_output`)
  rather than dumping whole files;
- when the window does overflow, the provider-error handler adopts everything still in the
  log, packs earlier turns into one library while keeping the interrupted turn's summary
  resident, and returns `retry`, so the event is **recoverable**.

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

## Scenario comparison — light chat, chat, development, extreme

The tables below come from an analytical model of the mechanism under one fixed
configuration. The comparison has two dimensions: **this mechanism vs conventional LLM
compaction** inside each workload, and **the same mechanism across the four workloads** —
the four tables share the same rows, so reading across them shows how the operating
regime changes.

### Model and workloads

- Context limit **1,000,000 tokens**; tool definitions **20,000 tokens** (constant prefix),
  **1,000 tokens** in the light-chat scenario.
- **Light chat is one request per turn** — 100 turns = 100 requests — because it has no
  tool-call loop. **Chat, regular development and extreme keep 100 turns × 100 steps** =
  10,000 requests, one request per step.
- **scheduled pre-compaction mode (`mode: freeze`), `hotWindowTurns: 5`** (window capacity
  `2n = 10` turns; first pre-compaction batch at the end of turn 10), **`indexMaxChars: 200`**, tool-output guard **2 KiB** (placeholder
  ≈ 1.6 KiB ≈ 0.4k tokens).
- Per-turn content is counted as visible context tokens; assistant output stays in
  context. Archived-output read-backs (`open_library` / `get_turn_raw` /
  `read_archived_output`) are **transient**: visible in the turn that issued them, folded
  to compact placeholders at the next turn's pre-step. In the per-step workloads that fold
  is spread across the turn's 100 steps; in light chat it lands at the next turn's single
  request. "Net" is the context growth per turn after that fold.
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

### Table 1 — Light chat (10k per turn, one request per turn, 1k tool definitions)

| dimension | this plugin | conventional LLM compaction |
| --- | --- | --- |
| operating path / count | **scheduled pre-compaction**: batches pre-compact the oldest n turns at the end of turn 10, 15, … — **18 batches**; **0 overflows** | summarize the whole history at 1M — **1 compaction** (turn 100) |
| what compression does | oldest n turns → immutable Tier-1 summaries appended to the checkpoint; zero LLM; earlier prefix bytes unchanged | whole history → 5k LLM summary; lossy; prefix rewritten, cache invalidated |
| peak / average prompt | **112k / 84k** | 992k / 496k |
| cumulative input | **8.36M** | 50.61M |
| uncached prefill | **1.91M** | 2.00M |
| KV hit rate | 77.1% | **96.1%** |
| model output | 0.40M | 0.41M (includes 5k summary) |
| input + output | **8.76M** | 51.01M |
| cost-equivalent (cache at 0.1×) | **2.56M** | 6.86M |
| detail retention | lossless cold ledger, pageable per turn | details outside the summary are lost |
| delta | input **−83.5%**, equivalent **−62.7%**, uncached −4.3%, hit −18.9 pp | — |

No-compaction full context: overflows at turn 100 (99 requests done; 49.6M cumulative input).

### Table 2 — Chat (40k per turn, 100 turns × 100 steps)

| dimension | this plugin | conventional LLM compaction |
| --- | --- | --- |
| operating path / count | **scheduled pre-compaction**: batches pre-compact the oldest n turns at the end of turn 10, 15, … — **18 batches**; **0 overflows** | summarize the whole history at 1M — **4 compactions** |
| what compression does | oldest n turns → immutable Tier-1 summaries appended to the checkpoint; zero LLM; earlier prefix bytes unchanged | whole history → 5k LLM summary; lossy; prefix rewritten, cache invalidated |
| peak / average prompt | 430k / 315k | 1.00M / 501k |
| cumulative input | **3.15B** | 5.02B |
| uncached prefill | **7.6M** | 8.0M |
| KV hit rate | **99.76%** | 99.84% |
| model output | 2M | 2.02M (includes 20k summaries) |
| input + output | **3.15B** | 5.02B |
| cost-equivalent (cache at 0.1×) | **322M** | 509M |
| detail retention | lossless cold ledger, pageable per turn | details outside the summary are lost |
| delta | input **−37%**, equivalent **−37%**, hit rate flat | — |

No-compaction full context: overflows at turn 25, step 52 (2451 steps done; 1.25B cumulative input).

### Table 3 — Regular development (300k per turn, ~205k net, 100 turns × 100 steps)

| dimension | this plugin | conventional LLM compaction |
| --- | --- | --- |
| operating path / count | **collision path**: ten turns need ~2.05M > 1M, scheduled pre-compaction is never reached; **22 overflows** (mid-turn overflow → adopt partial → earlier turns packed into one library, library index written by one LLM call, interrupted turn's summary kept resident → replace prefix → retry) | summarize the whole history at 1M — **30 compactions** |
| what compression does | pack: earlier summaries merge into one Tier-2 library whose index line is written by one LLM call over those summaries (deterministic digest fallback); earlier hot turns become Tier-1; the interrupted turn's Tier-1 summary stays resident; lossless cold ledger | whole history → 5k LLM summary; lossy; prefix rewritten |
| peak / average prompt | 1.00M / 519k | 1.00M / 509k |
| cumulative input | 5.19B | 5.12B |
| uncached prefill | **46.9M** | 60.1M |
| KV hit rate | **99.10%** | 98.83% |
| model output | 10M | 10.15M (includes 150k summaries) |
| input + output | 5.20B | 5.13B |
| cost-equivalent (cache at 0.1×) | **561M** | 566M |
| detail retention | lossless cold ledger | lossy |
| delta | input +1.4%, uncached **−22%**, hit +0.27 pp, equivalent −0.8%; 30 fewer LLM summaries | — |

No-compaction full context: overflows at turn 4, step 28 (327 steps done; 166.4M cumulative input).

### Table 4 — Extreme (800k per turn, ~605k net, 100 turns × 100 steps)

| dimension | this plugin | conventional LLM compaction |
| --- | --- | --- |
| operating path / count | **collision path**: ten turns need ~6.05M > 1M; pre-compaction batches = 0; **70 overflows** (mid-turn overflow → adopt partial → earlier turns packed into one library, library index written by one LLM call, interrupted turn's summary kept resident → replace prefix → retry) | summarize the whole history at 1M — **81 compactions** |
| what compression does | pack: earlier summaries merge into one Tier-2 library whose index line is written by one LLM call over those summaries (deterministic digest fallback); earlier hot turns become Tier-1; the interrupted turn's Tier-1 summary stays resident; lossless cold ledger | whole history → 5k LLM summary; lossy; prefix rewritten |
| peak / average prompt | 999k / 523k | 997k / 509k |
| cumulative input | 5.23B | 5.17B |
| uncached prefill | **112.6M** | 160.3M |
| KV hit rate | **97.85%** | 96.90% |
| model output | 30M | 30.41M (includes 405k summaries) |
| input + output | 5.26B | 5.20B |
| cost-equivalent (cache at 0.1×) | **624M** | 661M |
| detail retention | lossless cold ledger | lossy |
| delta | input +1.2%, uncached **−30%**, hit +0.95 pp, equivalent **−5.6%**; 81 fewer LLM summaries | — |

No-compaction full context: overflows at turn 2, step 24 (123 steps done; 62.5M cumulative input).

### Reading both dimensions

- **Vs conventional LLM compaction.** Light chat, at one request per turn, cuts cumulative
  input by 83.5% (8.36M vs 50.61M) and cost-equivalent by 62.7% (2.56M vs 6.86M). Chat
  cuts both by 37% (3.15B vs 5.02B; 322M vs 509M). In regular development and extreme the
  mechanism runs on the collision path before scheduled pre-compaction can trigger; cumulative input is close
  to LLM compaction (5.19B vs 5.12B; 5.23B vs 5.17B), but uncached prefill is 22% / 30%
  lower, the hit rate is 0.3 / 1.0 points higher, and each collision spends only one short
  auxiliary call to write the library index (a few hundred input tokens) instead of
  30M / 80M summary input tokens.
- **Why light chat's hit rate is lower.** With one request per turn, a pre-compaction batch's
  rewrite near the front of the prompt is not amortized over 100 requests, so the hit rate
  is 77.1% against 96.1%. In the per-step workloads the same rewrite is amortized and the
  hit rate stays at 99.76% / 99.10% / 97.85%. Cumulative input and cost-equivalent are the
  numbers that decide the bill.
- **Across scenarios (same mechanism).** Scheduled pre-compaction needs `2n` turns to fit inside the window:
  with `n = 5` that means a net growth of ≲ 98k tokens per turn (`2n × turn ≤ C − D`). Light
  chat (10k) and chat (40k) qualify; regular development (~205k) and extreme (~605k) do not,
  so they run 22 / 70 collisions instead of 18 / 0 pre-compaction batches. The overflow
  regimes sit at similar cumulative input because the "fill to ~1M, then reset" sawtooth
  averages ≈ `C/2`; what changes across scenarios is uncached prefill (7.6M → 46.9M →
  112.6M), hit rate (99.76% → 99.10% → 97.85%), collisions (0 → 22 → 70), model output
  (2M → 10M → 30M), and cost-equivalent (322M → 561M → 624M vs 509M → 566M → 661M for LLM
  compaction).
- **Tuning `n`:** with `hotWindowTurns: 1` (capacity 2 turns), regular development also
  stays on the scheduled pre-compaction path in this model (0 overflows, 4.01B cumulative input, ~446M
  cost-equivalent).
- **Longer horizon (1,000 turns, light chat).** Still zero overflows: 139.9M cumulative
  input and 32.0M cost-equivalent, against 511.0M and 69.1M for conventional compaction.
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
  turn end), window rotation at turn 2n (append-only pre-compaction), and the overflow collision
  path (adopt → earlier turns packed into one library, interrupted turn's summary kept
  resident → replace prefix → retry).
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
  starts with `[回读: Turn 3, Turn 12]`. A missing model summary (an interrupted, aborted,
  or cut-off turn) is only provisional while the turn is still in the hot window: before
  the next turn's first step or a collision pack can freeze it, one auxiliary call
  (`index-context-turn-backfill`) writes the missing summary from a bounded raw excerpt
  and replaces the pending fallback, keeping the code-authored anchor and interrupted
  marker whole inside `indexMaxChars` (a failed or unavailable call keeps the fallback).
  Once it enters the resident prefix a Tier-1 summary is never edited, reworded,
  reordered, or annotated with a changing score.
- **Tier-2 — library (no parent).** A named grouping of a contiguous Tier-1 range: every member
  summary is kept verbatim, and the library index line is written at pack time by one
  auxiliary model call over those member summaries (fallback: a deterministic concatenation
  of the highest-recall summaries). Libraries only merge **sideways** — there is
  no directory above them. A library line is what stays resident in the prefix:
  `lib_1-8 · turns 1-8 · <library index>`.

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

The plugin deliberately has **no weight decay** and **no background re-sorting**:

1. **Write-time anchor.** A new Tier-1 summary begins with the code-authored
   `[回读: Turn X, …]` naming the turns this turn read back.
2. **Silent disk counter.** An actual read-back of one turn in the cold ledger (`get_turn_raw`)
   increments only that turn's `recall_count` on disk. Expanding a library is a directory
   lookup and does not bump any single turn's counter. No old summary is rewritten; no
   score is ever printed in the resident prefix.
3. **Collision-time only.** A library pack happens only on a collision (context overflow
   or `/compact`): every Tier-1 summary stays verbatim and is merged sideways into **one**
   library; one auxiliary model call writes the library index line from those summaries
   (falling back to the highest-recall digest when no route is available or the call fails),
   and the counters are snapshotted as ignorable pack metadata (`[库内回读权重: …]`).
   Recall also orders tool output (`open_library` lists the most recalled first).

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

There is **no percentage-based proactive pressure compaction**. Only a provider
`CONTEXT_WINDOW_EXCEEDED` or an explicit `/compact` triggers a collision:

0. **Adopt everything still in the context first.** Every turn present in the log but
   never ingested — an interrupted turn that never emitted `turn/end`, or a turn recorded
   before the plugin mounted — is rebuilt and adopted, so the replacement checkpoint
   cannot silently destroy it. An unfinished turn that opened but recorded nothing is skipped; a
   recovered turn is flagged `partial` and its fallback summary ends with
   `(turn was interrupted before it finished)`.
1. **Pack (earlier turns).** Every earlier Tier-1 summary, together with any existing
   Tier-2 library, is merged sideways into **one** library; the library index line is
   written by one auxiliary model call over those member summaries (fallback: ranked by the
   disk `recall_count` counters), and no Tier-1 summary text is rewritten by an LLM.
   The interrupted open turn's summary is **not** folded into this library.
2. **Raw → index.** Earlier hot turns still injected are pre-compacted into Tier-1
   summaries and folded into that library. The interrupted open turn is pre-compacted too, but its Tier-1
   summary stays **resident** in the checkpoint's `<immutable_turn_summaries>` (its fallback
   summary carries `(turn was interrupted before it finished)`), so the retried request can
   continue that turn. Missing summaries among the adopted and hot turns are backfilled by
   one auxiliary call each before the pack freezes them (fallback stays if that call fails).
   If there is no open turn (or `/compact` runs on an idle session), the
   checkpoint is library-only, as before.
3. **Replacement.** Every earlier checkpoint node plus the archived turn nodes (the whole
   archived surface prefix, including the interrupted turn's raw nodes) are replaced by
   **one** merged checkpoint carrying the library block and, when present, the resident
   interrupted-turn summary. A scheduled pre-compaction batch still never rewrites an earlier
   checkpoint — only a collision folds stale nodes away, so `open_library` never sees a
   merged-away library id. The interrupted turn's raw record stays in the cold ledger and is
   pageable with `get_turn_raw`.
4. **Retry.** On provider overflow the agent is told to retry.
5. **Unfinished turn at overflow.** An unfinished turn still open when the overflow is
   reported is covered by steps 0–3: it is adopted as `partial`, pre-compacted into a Tier-1
   summary (its fallback summary carries `(turn was interrupted before it finished)`), and
   kept resident in the checkpoint while earlier turns go into the library.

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
# from GitHub — the default branch (For-DSH) is this plugin
dsh plugin --profile web add github:jiangzhouzimariner-bot/Index-Library-Context-Mechanism

# an explicit branch ref also works
dsh plugin --profile web add github:jiangzhouzimariner-bot/Index-Library-Context-Mechanism#For-DSH

# from a local checkout (development)
dsh plugin --profile web add link:D:\dsh-plugin-index-context
```

The package declares `dsh.bundle.patch` (with `dsh.manifestVersion: 1` and
`engines.dsh`), so `dsh plugin add` registers it as a profile bundle automatically. Its patch layer (`cordis.patch.yml`) does two things:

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
> installs of a checkout you already built (`pnpm install && pnpm build`) need nothing extra. The repository's default branch is `For-DSH` (this plugin); the `main` branch carries the host-agnostic engine and adapter instead, so a `github:` install of `main` would find no `dsh.bundle` and activate nothing. At runtime the plugin also needs `@deepseek-ai/dsh-session-store` and `@deepseek-ai/dsh-commands`, which ship with dsh; both are declared as peer dependencies.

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
| `mode` | `freeze` \| `rolling` | `freeze` | `freeze` is **scheduled pre-compaction**: the prefix stays byte-stable because the oldest `n` turns are pre-compacted in one batch when turn `2n` completes (then every `n` turns); `rolling` slides every turn (big drop in cache hits) |
| `hotWindowTurns` | integer ≥ 1 | `4` | verbatim window size `n`; in scheduled pre-compaction mode the window holds `2n` turns and pre-compacts the oldest `n` at the end of turn `2n` (then every `n` turns) |
| `indexMaxChars` | integer ≥ 16 | `200` | hard character budget for one immutable Tier-1 summary and for the Tier-2 library index line |
| `strictGrounding` | boolean | `true` | inject the strict anti-hallucination rule into the system prompt |
| `maxSessions` | integer ≥ 1 | `32` | maximum session states kept in memory; the oldest session is evicted to disk when exceeded |
| `librarySummaryProvider` | string | unset | provider for the auxiliary call that writes the Tier-2 library index at pack time; empty follows the session's current routed provider (last routed request, then agent options); overrides independently of `librarySummaryModel` |
| `librarySummaryModel` | string | unset | model id for the same Tier-2 library index call; empty follows the session's current routed model (last routed request, then agent options); overrides independently of `librarySummaryProvider` |

Internal constant (not exposed in plugin Config): DSH compatibility tool-output archive
threshold **2 KiB** (the engine option `toolOutputMaxBytes` still accepts overrides).

### Configuring in the dsh UI

In the dsh web/desktop UI, open the **Plugins** page and select `dsh-plugin-index-context`.
The configuration form edits all seven fields (`mode`, `hotWindowTurns`, `indexMaxChars`,
`strictGrounding`, `maxSessions`, `librarySummaryProvider`, `librarySummaryModel`) and saves
them to the profile patch (Host settings service, namespace `index-context`). Only **Save**
writes — leaving the page discards staged edits; **Reset** restores the inherited/schema
default. All Config fields are volatile, so saved edits take effect live on the running plugin
without restarting the session or reloading the plugin; the system prompt, hot window, index
character limit and library-summary model all read the current values. Editing the profile's
`cordis.patch.yml` by hand still works.

### The 索引库 view

In a conversation, open the **索引库** tab. Left: the context-composition ring, occupancy,
and live stats. Right: the index tree — each Tier-2 library with its `索引全文` and folded
`轮索引`, plus the resident `轮索引` and `热窗口` at the same level. Expand a library or a
turn to read its index full text, the loaded turn context, and archived tool outputs in
fixed-height scrollable panes.

![Index-library view (illustrative data)](docs/context-view.png)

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
    └── index-session.json                      # engine state snapshot (summaries, pending/backfilled summaries, libraries, recall_count)
```

The snapshot is written with a 50 ms debounce and flushed on unload; on re-mount the
engine restores it lazily, so a restart never re-ingests a turn or loses a recall count.
Snapshots are compact JSON (no redundant `transcript` or re-derivable `frozenTag`); pending
summaries are persisted too, so a model-written backfill survives a reload before the turn
freezes. At most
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
| `tests/kv-cache.test.ts` | immutable region of batch `k + 1` **starts byte-for-byte with batch `k`**; `2n` pre-compaction boundary; no `[weight`/dynamic field in the prefix |
| `tests/weights.test.ts` | `get_turn_raw` bumps disk `recall_count` only; `[回读: Turn N]` anchor; `open_library` ranks by recall without bumping counters; `[库内回读权重: …]` pack metadata snapshot |
| `tests/overflow.test.ts` | no 80 % proactive compaction; collision packs earlier turns into one library (old libraries merge sideways) and keeps the interrupted turn's summary resident; interrupted/missed turns indexed first; zero loss |
| `tests/transient.test.ts` | read-back results fold on the next turn; tool outputs over 2 KiB go to disk |
| `tests/lifecycle.test.ts` | Cordis mount/unload/hot-update, no residue, snapshot persistence (session disposal, serialized writes), minimal tool schema |
| `tests/engine.test.ts` | ledger immutability, `2n` pre-compaction rhythm, rolling, libraries, options validation |
| `tests/views.test.ts` | checkpoint order (library before summaries), no dynamic field, marker escaping, archive metadata safety |
| `tests/summarizer.test.ts` | `<turn_index>` extraction, truncation, `[回读]` anchor, fallback, backfill composition |
| `tests/turn-backfill.test.ts` | missing Tier-1 summaries backfilled at the next turn's first step and before collision packs; frozen summaries untouched; failures keep the fallback |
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
