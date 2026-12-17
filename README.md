# dsh-plugin-index-context

Two-tier indexed context for **DeepSeek Harness (dsh)** — a KV-cache-friendly replacement for
destructive LLM compaction. Turns leave the hot window as **immutable, byte-stable summaries**;
every raw record stays in a lossless cold ledger that the model can page back on demand.

`dsh plugin add` · MIT · Cordis plugin · `dsh-plugin` topic

---

## ⚠️ Architecture applicability — read this first

**This mechanism was not designed for dsh.** It was designed for a harness that provides two
primitives:

1. **automatic truncation of oversized tool output to disk** (the model never sees the full blob), and
2. **`ephemeral` paginated read-back** — a read result is visible for exactly one turn and is then
   folded to a tiny placeholder, so a retrieval never permanently inflates the context.

**dsh's stock tool layer has neither.** This plugin emulates both as faithfully as the public API
allows:

| primitive | how this plugin emulates it | residual gap |
| --- | --- | --- |
| oversized tool output → disk | `tools/post-execute` waterfall archives any output over **2 KiB** and returns a compact placeholder with head/tail previews | the placeholder still carries a few KiB of preview; very large outputs still cost a little context |
| `ephemeral` read-back | `open_library` / `get_turn_raw` / `read_archived_output` results are folded to a placeholder **on the next turn** (with the weight record kept) | the full page is visible for one turn, and the model can re-read it |

**Consequence:** the design holds up well for long conversations made of ordinary messages and
normal-sized tool calls. It **can still blow the window within a few turns** if the agent
repeatedly reads very large files, dumps giant logs, or pastes huge terminal output — because a
single such turn may exceed the whole hot window before anything can be folded.

**Mitigations if you hit that:**

- lower `hotWindowTurns` (e.g. `2`) so batches freeze sooner;
- lower `indexMaxChars` so checkpoints stay cheap;
- raise the interception coverage by keeping individual tool outputs small (use `offset`/`limit`,
  `grep`-style tools, or `read_archived_output` paging) rather than dumping whole files;
- when the window does overflow, the plugin's `agent/request-error` recovery archives everything in
  one shot and retries, so you get a **recoverable** event, not a dead session.

If you need the exact original behaviour, run it on a harness that ships both primitives — the
engine in `src/core` has **zero Cordis/dsh imports** and can be ported.

---

## Why not just compact?

Three strategies, compared honestly:

| strategy | prefix stability across turns | detail retention | tokens per turn | failure mode |
| --- | --- | --- | --- | --- |
| **Sliding window** (drop oldest) | ❌ prefix shifts every turn → KV cache miss on the whole prompt | ❌ forgotten forever | flat | silent amnesia: the model confidently invents what it dropped |
| **Full LLM compaction** (summarize everything) | ❌ the summary is rewritten every compaction → prefix changes | ⚠️ lossy paraphrase, can hallucinate | flat | expensive, non-deterministic, and it destroys the cache it was meant to save |
| **Two-tier index library** (this plugin) | ✅ a frozen checkpoint batch is **never rewritten**; only appended after | ✅ raw turns stay in the cold ledger and are pageable | low (directory + compact tags) | retrieval discipline is required — hence the strict grounding rule |

![KV cache prefix comparison](docs/kv-cache-comparison.svg)

The key property: once a batch is archived, its checkpoint message is **byte-identical forever**.
The prompt prefix therefore stays stable, and only the tail grows — which is exactly what a prefix
KV cache wants.

---

## How it works

![architecture](docs/architecture.svg)

```
                          ┌───────────────────────────────────────────────┐
   every finished turn ──▶│  Cold ledger (append-only, zero loss)         │
   (turn/end)             │  raw user / assistant / tool-call / tool-result│
   every interrupted  ───▶│  (adopted from the log before any replacement) │
   turn still injected    └───────────────┬───────────────────────────────┘
                                          │ deterministic summary from the
                                          │ model-authored <turn_index> block
                                          ▼
   ┌──────────────────────────────────────────────────────────────────────────────┐
   │ Tier-2  immutable summaries   <turn_summary turn="7">…</turn_summary>        │
   │         weight (1..5) · readCount · idleTurns   — never rewritten once frozen │
   └───────────────────────────────┬──────────────────────────────────────────────┘
                                   │ grouped into volumes of 5
                                   ▼
   ┌──────────────────────────────────────────────────────────────────────────────┐
   │ Tier-1  library directory (very low token cost)                              │
   │   v1 · turns 1-5  · topic: …                                                 │
   │     [weight 3] turn 4: …                                                     │
   │   v2 · turns 6-10 · topic: …                                                 │
   └───────────────────────────────┬──────────────────────────────────────────────┘
                                   │ compaction/prune + surfaceOp replace
                                   ▼
   ┌──────────────────────────────────────────────────────────────────────────────┐
   │ Model-visible context                                                        │
   │  [system prompt] [checkpoint C1] [checkpoint C2] [ … hot turns verbatim … ]  │
   └───────────────────────────────▲──────────────────────────────────────────────┘
                                   │  open_library / get_turn_raw  (+1 weight)
                                   └──────────────────────────────────────────────
```

### The rules it refuses to break

- **Zero loss.** Archiving never deletes anything. The raw turn record, every tool call, every tool
  result, and every archived tool output stay readable forever. This holds for turns that never
  finished: before any surface span is replaced, every turn still present in the log is adopted into
  the cold ledger, so an interrupted turn is indexed rather than overwritten.
- **Frozen summaries are frozen.** A turn's summary is generated once, at ingest, and is never
  rewritten — not on re-archive, not on decay, not on read-back. This is what keeps the prefix
  byte-stable.
- **Only appended checkpoints.** Each archive batch appends a *new* checkpoint node containing only
  its own `<turn_summary>` tags. Earlier checkpoints keep their sequence number and bytes.
- **Mechanical weights only.** Nothing here asks an LLM to decide importance:
  - **up** — a retrieval read-back (`get_turn_raw`, or a `turn_range`/`keyword` hit in
    `open_library`) increments `readCount` and `weight` (capped at 5) and resets `idleTurns`;
  - **down** — after `2` idle turns, every further turn decrements `weight` by 1 until it reaches 0;
    decayed turns sink out of the Tier-1 highlights but stay fully searchable.
- **Everything is enclosed in a turn.** The surface replacement is only ever emitted from inside an
  open turn, and only over a tool-pairing-balanced range, so replaying the log never produces a
  corrupt surface.

### Archival rhythms

- `freeze` (default) — the hot window grows to `hotWindowTurns`, then the whole accumulated batch
  freezes in one shot, keeping only the newest turn verbatim. One checkpoint per batch, so the
  prefix changes rarely.
- `rolling` — the oldest turn is archived every turn, keeping the hot window flat. Cheaper on
  tokens, but the prefix changes every turn, so you give up most prefix-cache hits.

### Collision handling ("撞线一锅端")

When the context pressure crosses 80 % of the window, or the provider reports
`CONTEXT_WINDOW_EXCEEDED`, or the user runs `/compact`:

0. **everything currently in the context is indexed first.** The archive pass
   rebuilds every turn the log holds but the engine never ingested, so an
   interrupted turn (provider overflow, cancellation, crash) — which never
   emitted `turn/end` and therefore never reached live ingestion — is recovered
   verbatim instead of being overwritten by the checkpoint. A turn that opened
   but recorded nothing is skipped: it occupies no context;
1. every hot turn except the newest `overflowKeepTurns` (default `0`) is archived **in one shot**;
2. the archived surface prefix is replaced by a single new checkpoint;
3. the Tier-1 directory and Tier-2 summaries are refreshed;
4. on provider overflow the agent is told to **retry**.

Two refinements matter in practice:

- a **mid-flight pressure pass** (step boundary, 80 %) does *not* archive the
  turn that is still running — that turn keeps appending and stays verbatim;
  only a **provider overflow** or an explicit `/compact` abandons it into the
  index;
- a recovered turn is flagged `partial`, and its fallback summary says
  `(turn was interrupted before it finished)`, so the model never reads a
  half-finished turn as a completed outcome.

---

## Install

```bash
# from GitHub
dsh plugin --profile web add github:<owner>/dsh-plugin-index-context

# from a local checkout (development)
dsh plugin --profile web add link:D:\dsh-plugin-index-context
```

The package declares `dsh.bundle.patch`, so `dsh plugin add` registers it as a profile bundle
automatically. Its patch layer (`cordis.patch.yml`) does two things:

```yaml
- id: compaction-basic
  disabled: true          # the stock destructive compaction backend

- insert:
    - id: index-context
      name: dsh-plugin-index-context
```

The stock `/compact` command keeps working — it calls `ctx.compaction.compactNow()`, which this
plugin provides.

> **Git installs need one extra step.** A `github:` install builds from source through the package's
> `prepare` script, and pnpm blocks build scripts until you allow them. If `dsh plugin add` fails,
> copy the exact package key pnpm printed into `allowBuilds` in
> `$DSH_HOME/profiles/<name>/pnpm-workspace.yaml`, then re-run the command. `link:` installs of a
> checkout you already built (`pnpm install && pnpm build`) need nothing extra.

### Manual wiring (if you compose profiles by hand)

Add the bundle to the profile manifest:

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
        overflowKeepTurns: 0
        indexMaxChars: 200
        strictGrounding: true
```

> Your profile's own `cordis.patch.yml` is applied **after** bundle layers. If it re-enables
> `compaction-basic`, both backends will fight over `ctx.compaction` — remove that row.

### Verify it is live

1. Start the profile and ask the agent something that takes a few turns.
2. `/compact` should fold the history into one `<index_context_checkpoint>` block instead of an
   LLM-written summary.
3. Ask the agent about a detail from an old turn: it should call `open_library` / `get_turn_raw`
   rather than guess.
4. The tools `open_library`, `get_turn_raw`, and `read_archived_output` should appear in the tool
   list.

---

## Configuration

| key | type | default | meaning |
| --- | --- | --- | --- |
| `mode` | `freeze` \| `rolling` | `freeze` | batch-freeze rhythm (cache friendly) or slide-one-turn rhythm (flat token cost) |
| `hotWindowTurns` | integer ≥ 0 | `4` | turns kept verbatim; in `freeze` mode also the batch threshold. `0` disables automatic archiving |
| `overflowKeepTurns` | integer ≥ 0 | `0` | newest turns kept verbatim when pressure/`/compact` forces a one-shot archive |
| `indexMaxChars` | integer ≥ 16 | `200` | hard character budget for one immutable turn summary |
| `strictGrounding` | boolean | `true` | inject the non-negotiable anti-hallucination rule into the system prompt |

Internal constants (not exposed, deliberately): tool-output archive threshold **2 KiB**, decay grace
**2** turns, max weight **5**, turns per volume **5**, pressure threshold **80 %**.

Changing the config at runtime re-creates the compaction backend in place (Cordis `fiber.update`)
without duplicating tools or prompt sections.

---

## Model-facing tools

| tool | arguments | what it does |
| --- | --- | --- |
| `open_library` | `keyword?`, `turn_range?` (`"3"`, `"2-6"`, `"2..6"`) | shows the Tier-1 directory plus the matching Tier-2 immutable summaries |
| `get_turn_raw` | `turn_id` (required), `offset?` (1-based line), `limit?` (≤ 300) | pages the lossless cold-ledger record of one turn; **boosts that turn's weight** |
| `read_archived_output` | `archive_id` (required), `offset?`, `limit?`, `keyword?` | pages an oversized tool output that was archived to disk |

All three are transient: their results are folded to a compact placeholder on the next turn, so a
retrieval does not permanently inflate the context. The weight record survives the fold.

### System prompt

Two sections are injected (`strictGrounding` controls the first):

1. **Strict Grounding Rule** — do not guess forgotten code, paths, flags, parameters, errors or
   outputs; read the cold ledger instead; say "not recorded" rather than inventing.
2. **Turn Index Contract** — at the very end of every reply, emit exactly one
   `<turn_index>…</turn_index>` block (≤ `indexMaxChars` characters) with the topic, the key
   changes/conclusions, and the important files, parameters, commands or errors. This block becomes
   the only surviving detail once the turn leaves the hot window; without it a lower-quality
   deterministic fallback is used.

The tags are hidden from model-visible history by a plugin-owned message projection — the
append-only log is never edited.

---

## Where data lives

```
$DSH_HOME/plugins/index-context/archive/        # or ~/.dsh/plugins/index-context/archive/
├── .index/<archive_id>.json                    # metadata for archived tool outputs
└── <session-segment>/
    ├── <archive_id>.txt                        # verbatim archived tool output
    └── index-session.json                      # engine state snapshot (weights, summaries)
```

The snapshot is written with a 50 ms debounce and flushed on unload; on re-mount the engine restores
it lazily, so a restart never re-ingests a turn or loses a weight.

---

## Development

```bash
pnpm install
pnpm typecheck   # tsc --noEmit over src + tests
pnpm test        # vitest run
pnpm build       # tsc -p tsconfig.build.json  → lib/
```

CI (`.github/workflows/ci.yml`) runs typecheck, the full test suite, the build, and a smoke import of
the built entry on Node 22 and 24.

The suite covers the invariants that matter:

| file | invariant |
| --- | --- |
| `tests/kv-cache.test.ts` | a frozen checkpoint's prefix is **byte-identical** across later batches |
| `tests/weights.test.ts` | read-back raises weight (capped), idle turns decay it to 0 |
| `tests/overflow.test.ts` | one-shot archive on overflow/`/compact`, repeated triggers, zero loss, `overflowKeepTurns`, interrupted/missed turns indexed before replacement |
| `tests/transient.test.ts` | read-back results fold on the next turn; tool outputs over the threshold go to disk |
| `tests/lifecycle.test.ts` | Cordis mount/unload/hot-update, no residue, snapshot persistence, config schema |
| `tests/engine.test.ts` | ledger immutability, batch selection, directory grouping, options validation |
| `tests/views.test.ts` | checkpoint/directory/placeholder rendering and marker escaping |
| `tests/summarizer.test.ts` | `<turn_index>` extraction, truncation, keyword extraction, fallback |
| `tests/tools-and-index.test.ts` | the three tools end-to-end through a real tool registry |

## Design notes

- `src/core/` is pure TypeScript: no Cordis, no dsh runtime imports. It is unit-testable on its own
  and portable to another harness.
- `src/plugin/` is the Cordis adapter: `name`, `inject`, `Config`, `apply(ctx)`. It implements
  `ctx.compaction` on its own fiber (so unload removes the service), registers the tools and the
  system prompt section through `ctx.effect`, and intercepts `tools/post-execute`,
  `agent/pre-step`, `agent/request-error` and `session/event`.
- Surface folding uses the official shadow-price protocol: `compaction/prune` (with
  `shadowedRange` / `shadowedSeqs` / `shadowedTokenCount`) immediately followed by a replacement
  event carrying `surfaceOp: { op: 'replace', … }` and `sourceEventSeqs`. `ctx.tokenMeter` replay
  therefore stays exact.

## License

MIT © the dsh-plugin-index-context authors
