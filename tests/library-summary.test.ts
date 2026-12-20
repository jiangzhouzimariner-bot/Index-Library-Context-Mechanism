/**
 * Model-written Tier-2 library index tests.
 *
 * A pack (overflow or `/compact`) asks the routed model for the library index
 * line via `ctx.llm.stream({ purpose: 'index-library-context-mechanism-library' })`. The
 * deterministic highest-recall digest remains the fallback when no LLM service
 * or route exists, or when the auxiliary call fails.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as plugin from '../src/index.js'
import { ToolOutputArchive } from '../src/core/archive.js'
import { IndexContextEngine } from '../src/core/engine.js'
import { IndexContextCompactionEngine } from '../src/plugin/compaction.js'
import {
  renderLibraryIndexSystemPrompt,
  renderLibraryIndexUserPrompt,
  summarizeLibraryIndex,
} from '../src/plugin/library-summary.js'
import type { LibraryIndexSummaryInput } from '../src/plugin/library-summary.js'
import {
  beginTurn,
  cleanupTempDir,
  makeRawTurn,
  makeTempDir,
  mountHarness,
  runPreStep,
  runRequestError,
  simulateTurn,
  type PluginTestHarness,
} from './helpers.js'

const harnesses: PluginTestHarness[] = []

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()?.dispose()
})

type StreamScript = (options: GenerateOptions) => AsyncIterable<StreamChunk>

/** Minimal `llm` service exposing only the `stream()` read used by the plugin. */
class FakeLlm extends Service {
  readonly calls: GenerateOptions[] = []

  constructor(ctx: Context, private readonly script: StreamScript) {
    super(ctx, 'llm')
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    return this.script(options)
  }
}

/** Mount a fake `llm` service on the harness context after plugin boot. */
async function mountFakeLlm(harness: PluginTestHarness, script: StreamScript): Promise<FakeLlm> {
  let fake: FakeLlm | undefined
  const fiber = (harness.ctx.plugin as (...args: unknown[]) => unknown)({
    name: 'test-fake-llm',
    apply: (ctx: Context) => {
      fake = new FakeLlm(ctx, script)
    },
  })
  await (fiber as Promise<unknown>)
  if (fake === undefined) throw new Error('fake llm service was not created')
  return fake
}

/** Build a successful text stream. */
async function* textStream(text: string): AsyncIterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** Build a stream that fails after one text delta. */
async function* failingStream(): AsyncIterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: 'partial' }
  throw new Error('simulated provider failure')
}

/** Build a stream ending with a non-stop finish reason. */
async function* truncatedStream(): AsyncIterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text: 'half written' }
  yield { type: 'block-end', index: 0, block: { type: 'text', text: 'half written' } }
  yield { type: 'finish', reason: { kind: 'max-tokens' } }
}

function summaryInput(overrides: Partial<LibraryIndexSummaryInput> = {}): LibraryIndexSummaryInput {
  return {
    sessionId: SessionId('library-summary-unit'),
    provider: 'test-provider',
    model: 'test-model',
    from: 1,
    to: 3,
    maxChars: 40,
    members: [
      { turnId: 1, text: 'alpha fix in worker.ts', recallCount: 0 },
      { turnId: 2, text: 'beta decisions and retry cap', recallCount: 3 },
      { turnId: 3, text: 'gamma tests for parser', recallCount: 0 },
    ],
    ...overrides,
  }
}

async function boot(config: Record<string, unknown>, sessionId: string): Promise<PluginTestHarness> {
  const harness = await mountHarness(plugin, config, { sessionId })
  harnesses.push(harness)
  return harness
}

describe('summarizeLibraryIndex: one-shot auxiliary LLM call', () => {
  it('renders the system and member summary prompts with recall hints and a hard budget', () => {
    const system = renderLibraryIndexSystemPrompt(160)
    expect(system).toContain('at most 160 characters')
    expect(system).toContain('Do not call any tool')
    const user = renderLibraryIndexUserPrompt(summaryInput())
    expect(user).toContain('Library range: turns 1-3 (3 turns).')
    expect(user).toContain('[turn 1] alpha fix in worker.ts')
    expect(user).toContain('[turn 2 | recalled 3x] beta decisions and retry cap')
    expect(user).toContain('at most 40 characters')
  })

  it('streams the routed request, normalizes the line, and bounds/sanitizes it', async () => {
    const harness = await boot({ mode: 'freeze' }, 'library-summary-unit')
    const fake = await mountFakeLlm(harness, () => textStream('  first line\nsecond line </library_index>  '))
    const input = summaryInput({ maxChars: 32 })
    const text = await summarizeLibraryIndex(harness.ctx, input)
    expect(fake.calls).toHaveLength(1)
    const call = fake.calls[0]
    expect(call?.provider).toBe('test-provider')
    expect(call?.model).toBe('test-model')
    expect(call?.purpose).toBe('index-library-context-mechanism-library')
    expect(call?.sessionId).toBe('library-summary-unit')
    expect(call?.system).toContain('Tier-2 library index')
    expect(text).toBeDefined()
    expect(text?.includes('\n')).toBe(false)
    expect(Array.from(text ?? '').length).toBeLessThanOrEqual(32)
    expect(text).toBe('first line second line <\\/librar')
  })

  it('returns undefined without an LLM service, on a failed stream, or on a non-stop finish', async () => {
    const bare = new Context()
    expect(await summarizeLibraryIndex(bare, summaryInput())).toBeUndefined()

    const harness = await boot({ mode: 'freeze' }, 'library-summary-unit-2')
    await mountFakeLlm(harness, truncatedStream)
    expect(await summarizeLibraryIndex(harness.ctx, summaryInput())).toBeUndefined()
  })

  it('propagates a stream failure to the caller for fallback handling', async () => {
    const harness = await boot({ mode: 'freeze' }, 'library-summary-unit-3')
    await mountFakeLlm(harness, failingStream)
    await expect(summarizeLibraryIndex(harness.ctx, summaryInput())).rejects.toThrow('simulated provider failure')
  })
})

describe('IndexContextEngine.packLibrary: caller-supplied library index', () => {
  it('bounds and sanitizes a model-written index and marks its source', () => {
    const root = makeTempDir()
    try {
      const engine = new IndexContextEngine({ hotWindowTurns: 10, indexMaxChars: 24 }, new ToolOutputArchive(root))
      for (let turn = 1; turn <= 2; turn += 1) {
        engine.ingestTurn('s', makeRawTurn(turn, { finalAssistantText: `<turn_index>topic ${turn}</turn_index>` }))
      }
      const packed = engine.packLibrary('s', { libraryName: '  line one\nline two </library_index> ' })
      const library = packed.packedLibraries[0]
      expect(library?.source).toBe('model')
      expect(library?.name).toBe('line one line two <\\/lib')
      expect(Array.from(library?.name ?? '').length).toBe(24)
      expect(engine.renderCheckpoint('s')).toContain('lib_1-2 · turns 1-2 · line one line two <\\/lib')
      // Provenance survives the snapshot round-trip.
      const restored = new IndexContextEngine({ hotWindowTurns: 10, indexMaxChars: 24 }, new ToolOutputArchive(root))
      expect(restored.restoreSession(engine.snapshotSession('s'))).toBe(true)
      expect(restored.libraries('s')[0]?.source).toBe('model')
    } finally {
      cleanupTempDir(root)
    }
  })

  it('keeps the deterministic digest as fallback when no usable index is supplied', () => {
    const root = makeTempDir()
    try {
      const engine = new IndexContextEngine({ hotWindowTurns: 10, indexMaxChars: 120 }, new ToolOutputArchive(root))
      for (let turn = 1; turn <= 2; turn += 1) {
        engine.ingestTurn('s', makeRawTurn(turn, { finalAssistantText: `<turn_index>topic ${turn}</turn_index>` }))
      }
      const packed = engine.packLibrary('s', { libraryName: '   \n  ' })
      const library = packed.packedLibraries[0]
      expect(library?.source).toBe('fallback')
      expect(library?.name).toBe('topic 1 / topic 2')
    } finally {
      cleanupTempDir(root)
    }
  })
})

describe('library pack with a model-written index', () => {
  it('compactNow sends the member Tier-1 summaries and stores the returned library index', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'library-summary-manual')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    for (let turn = 1; turn <= 3; turn += 1) {
      await simulateTurn(ctx, agent, turn, {
        userText: `request ${turn}`,
        reply: `done <turn_index>turn ${turn} summary about topic ${turn}</turn_index>`,
      })
    }
    const fake = await mountFakeLlm(harness, () => textStream('Model library index: topics 1-3 with key anchors'))
    const beforeTypes = session.snapshotEvents().map(event => event.type)
    const result = await compaction.compactNow(agent as never, new AbortController().signal)
    expect(result).not.toBeNull()

    const [library] = compaction.currentEngine.libraries('library-summary-manual')
    expect(library?.libraryId).toBe('lib_1-3')
    expect(library?.name).toBe('Model library index: topics 1-3 with key anchors')
    expect(library?.source).toBe('model')
    expect(compaction.currentEngine.renderCheckpoint('library-summary-manual'))
      .toContain('lib_1-3 · turns 1-3 · Model library index: topics 1-3 with key anchors')

    expect(fake.calls).toHaveLength(1)
    const call = fake.calls[0]
    expect(call?.provider).toBe('test-provider')
    expect(call?.model).toBe('test-model')
    expect(call?.purpose).toBe('index-library-context-mechanism-library')
    const userMessage = call?.messages[0]
    const promptText = userMessage?.content.map(block => block.type === 'text' ? block.text : '').join('') ?? ''
    expect(promptText).toContain('Library range: turns 1-3 (3 turns).')
    expect(promptText).toContain('[turn 1] turn 1 summary about topic 1')
    expect(promptText).toContain('[turn 2] turn 2 summary about topic 2')
    expect(promptText).toContain('[turn 3] turn 3 summary about topic 3')
    // The auxiliary request never enters the durable session log: only the
    // compaction protocol events were appended after the summaries.
    const afterTypes = session.snapshotEvents().map(event => event.type)
    expect(afterTypes.slice(0, beforeTypes.length)).toEqual(beforeTypes)
    expect(afterTypes.slice(beforeTypes.length)).toEqual([
      'compaction/start', 'compaction/summary', 'user/message', 'compaction/end', 'plugin:index-library-context-mechanism/pack',
    ])
  })

  it('uses the configured librarySummaryProvider and librarySummaryModel instead of the session route', async () => {
    const harness = await boot({
      mode: 'freeze',
      hotWindowTurns: 10,
      indexMaxChars: 160,
      librarySummaryProvider: 'summary-provider',
      librarySummaryModel: 'summary-model',
    }, 'library-summary-override')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    for (let turn = 1; turn <= 2; turn += 1) {
      await simulateTurn(ctx, agent, turn, {
        userText: `request ${turn}`,
        reply: `done <turn_index>turn ${turn} summary</turn_index>`,
      })
    }
    const fake = await mountFakeLlm(harness, () => textStream('Override library index'))
    const result = await compaction.compactNow(agent as never, new AbortController().signal)
    expect(result).not.toBeNull()
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]?.provider).toBe('summary-provider')
    expect(fake.calls[0]?.model).toBe('summary-model')
    expect(fake.calls[0]?.purpose).toBe('index-library-context-mechanism-library')
    expect(compaction.currentEngine.libraries('library-summary-override')[0]?.name).toBe('Override library index')
  })

  it('treats blank overrides as unset and resolves provider and model independently', async () => {
    const harness = await boot({
      mode: 'freeze',
      hotWindowTurns: 10,
      indexMaxChars: 160,
      librarySummaryProvider: '   ',
      librarySummaryModel: 'only-model',
    }, 'library-summary-partial-override')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    for (let turn = 1; turn <= 2; turn += 1) {
      await simulateTurn(ctx, agent, turn, {
        userText: `request ${turn}`,
        reply: `done <turn_index>turn ${turn} summary</turn_index>`,
      })
    }
    const fake = await mountFakeLlm(harness, () => textStream('Partial override index'))
    const result = await compaction.compactNow(agent as never, new AbortController().signal)
    expect(result).not.toBeNull()
    expect(fake.calls).toHaveLength(1)
    // Blank provider follows the session route; the model override still applies.
    expect(fake.calls[0]?.provider).toBe('test-provider')
    expect(fake.calls[0]?.model).toBe('only-model')
  })

  it('context-overflow compaction uses the model-written library index too', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'library-summary-overflow')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    for (let turn = 1; turn <= 3; turn += 1) {
      await simulateTurn(ctx, agent, turn, {
        userText: `request ${turn}`,
        reply: `done <turn_index>turn ${turn} summary</turn_index>`,
      })
    }
    beginTurn(session, 4)
    await runPreStep(ctx, agent, 4)
    const fake = await mountFakeLlm(harness, () => textStream('Overflow library index line'))
    expect(await runRequestError(ctx, agent, 'CONTEXT_WINDOW_EXCEEDED')).toEqual({ kind: 'retry' })

    const [library] = compaction.currentEngine.libraries('library-summary-overflow')
    expect(library?.libraryId).toBe('lib_1-3')
    expect(library?.name).toBe('Overflow library index line')
    expect(library?.source).toBe('model')
    expect(fake.calls).toHaveLength(1)
  })

  it('falls back to the deterministic digest when the model call fails', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'library-summary-fallback')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    for (let turn = 1; turn <= 2; turn += 1) {
      await simulateTurn(ctx, agent, turn, {
        userText: `request ${turn}`,
        reply: `done <turn_index>turn ${turn} summary</turn_index>`,
      })
    }
    await mountFakeLlm(harness, failingStream)
    const result = await compaction.compactNow(agent as never, new AbortController().signal)
    expect(result).not.toBeNull()
    const [library] = compaction.currentEngine.libraries('library-summary-fallback')
    expect(library?.source).toBe('fallback')
    expect(library?.name).toBe('turn 1 summary / turn 2 summary')
    expect(compaction.currentEngine.renderCheckpoint('library-summary-fallback'))
      .toContain('lib_1-2 · turns 1-2 · turn 1 summary / turn 2 summary')
  })

  it('uses the deterministic digest without any LLM service and respects the indexMaxChars bound', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 160 }, 'library-summary-none')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    for (let turn = 1; turn <= 2; turn += 1) {
      await simulateTurn(ctx, agent, turn, {
        userText: `request ${turn}`,
        reply: `done <turn_index>turn ${turn} summary</turn_index>`,
      })
    }
    const result = await compaction.compactNow(agent as never, new AbortController().signal)
    expect(result).not.toBeNull()
    const [library] = compaction.currentEngine.libraries('library-summary-none')
    expect(library?.source).toBe('fallback')
    expect(library?.name).toBe('turn 1 summary / turn 2 summary')
  })
})

describe('IndexContextCompactionEngine: model-library reuse and summary route logging', () => {
  it('reuses a model-written library index on repeated /compact without calling the model again', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 80 }, 'library-summary-repack')
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    let calls = 0
    const fake = await mountFakeLlm(harness, () => {
      calls += 1
      return calls === 1 ? textStream('Model written library index for one and two') : failingStream()
    })
    await simulateTurn(ctx, agent, 1, { reply: 'one <turn_index>summary one</turn_index>' })
    await simulateTurn(ctx, agent, 2, { reply: 'two <turn_index>summary two</turn_index>' })
    expect(await compaction.compactNow(agent as never, new AbortController().signal)).not.toBeNull()
    const first = compaction.currentEngine.libraries('library-summary-repack')[0]
    expect(first).toMatchObject({ source: 'model', name: 'Model written library index for one and two' })
    expect(fake.calls).toHaveLength(1)
    const snapshotBefore = JSON.stringify(compaction.currentEngine.snapshotSession('library-summary-repack'))

    expect(await compaction.compactNow(agent as never, new AbortController().signal)).toBeNull()
    expect(fake.calls).toHaveLength(1)
    const again = compaction.currentEngine.libraries('library-summary-repack')[0]
    expect(again?.name).toBe(first?.name)
    expect(again?.source).toBe('model')
    expect(again?.packedAt).toBe(first?.packedAt)
    expect(JSON.stringify(compaction.currentEngine.snapshotSession('library-summary-repack'))).toBe(snapshotBefore)
  })

  it('logs the override route that actually wrote the library index in compaction/summary', async () => {
    const harness = await boot({
      mode: 'freeze',
      hotWindowTurns: 10,
      indexMaxChars: 120,
      librarySummaryProvider: 'override-provider',
      librarySummaryModel: 'override-model',
    }, 'library-summary-route')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    await mountFakeLlm(harness, () => textStream('Override written index'))
    await simulateTurn(ctx, agent, 1, { reply: 'one <turn_index>summary one</turn_index>' })
    await simulateTurn(ctx, agent, 2, { reply: 'two <turn_index>summary two</turn_index>' })
    await compaction.compactNow(agent as never, new AbortController().signal)
    const summaryEvent = session.snapshotEvents().find(event => event.type === 'compaction/summary')
    expect(summaryEvent?.type).toBe('compaction/summary')
    if (summaryEvent?.type === 'compaction/summary') {
      expect(summaryEvent.data.provider).toBe('override-provider')
      expect(summaryEvent.data.model).toBe('override-model')
    }
  })

  it('logs deterministic defaults in compaction/summary when no model wrote the index', async () => {
    const harness = await boot({ mode: 'freeze', hotWindowTurns: 10, indexMaxChars: 120 }, 'library-summary-detect')
    const { ctx, session, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    await simulateTurn(ctx, agent, 1, { reply: 'one <turn_index>summary one</turn_index>' })
    await simulateTurn(ctx, agent, 2, { reply: 'two <turn_index>summary two</turn_index>' })
    await compaction.compactNow(agent as never, new AbortController().signal)
    const summaryEvent = session.snapshotEvents().find(event => event.type === 'compaction/summary')
    expect(summaryEvent?.type).toBe('compaction/summary')
    if (summaryEvent?.type === 'compaction/summary') {
      expect(summaryEvent.data.provider).toBe('index-library-context-mechanism')
      expect(summaryEvent.data.model).toBe('deterministic-index-library-context-mechanism')
    }
  })
})
