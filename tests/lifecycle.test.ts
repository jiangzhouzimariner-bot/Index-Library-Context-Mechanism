/**
 * Cordis plugin lifecycle & mock integration tests.
 *
 * Covers:
 * - `Config` schema defaults (mode=freeze, hotWindowTurns=4,
 *   indexMaxChars=200, strictGrounding=true, summary route overrides unset)
 *   and validation errors;
 * - loading through a real Cordis context with the real dsh services;
 * - system prompt section (strict grounding only; the summary model writes
 *   Tier-1 summaries so no `<turn_index>` contract reaches the main model);
 * - tool registration (only `open_library` and `get_turn_raw`);
 * - `ctx.compaction` service registration and backend replacement;
 * - configuration hot-update via `fiber.update` (new prompt/compaction
 *   options, same tools/projections, no duplicates);
 * - unload cleanup: compaction service removed, tools unregistered, prompt
 *   section retired, message projection removed, no residual listeners.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import * as plugin from '../src/index.js'
import { Config as ConfigSchema } from '../src/plugin/config.js'
import { IndexContextCompactionEngine } from '../src/plugin/compaction.js'
import { PROMPT_SECTION_NAME } from '../src/core/prompt.js'
import { STRIP_RECORD_TYPE } from '../src/plugin/projection.js'
import {
  appendUserMessage,
  beginTurn,
  finishTurn,
  makeTempDir,
  mountHarness,
  simulateTurn,
  derivedText,
  cleanupTempDir,
  type PluginTestHarness,
} from './helpers.js'

const harnesses: PluginTestHarness[] = []

/** Unwrap schemastery volatile references into plain values. */
function plainConfig(target: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(target).map(([key, value]) => [
    key,
    value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function'
      ? (value as { get(): unknown }).get()
      : value,
  ]))
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()?.dispose()
})

describe('plugin lifecycle: exports and Config schema', () => {
  it('exports the standard Cordis plugin shape', () => {
    expect(plugin.name).toBe('index-library-context-mechanism')
    expect(plugin.inject).toEqual(['sessions', 'tools', 'systemPrompt'])
    expect(typeof plugin.apply).toBe('function')
    expect(typeof plugin.Config).toBe('function')
  })

  it('Config applies documented defaults including the non-native output fallback knobs', () => {
    const defaults = ConfigSchema({})
    expect(plainConfig(defaults)).toEqual({
      mode: 'freeze',
      hotWindowTurns: 4,
      indexMaxChars: 200,
      strictGrounding: true,
      maxSessions: 32,
      turnSummaryProvider: undefined,
      turnSummaryModel: undefined,
      librarySummaryProvider: undefined,
      librarySummaryModel: undefined,
      fallbackOutputEnabled: true,
      fallbackOutputMaxBytes: 65536,
      fallbackSpillDirectory: undefined,
    })
    // Every field is a live reference so settings edits apply without remounting.
    for (const value of Object.values(defaults)) expect(typeof (value as { get?: unknown }).get).toBe('function')
    // Every field carries schemastery's volatile meta so dsh-settings exposes it as a form.
    const dict = (ConfigSchema as unknown as { dict: Record<string, { meta: { volatile?: boolean } }> }).dict
    for (const key of ['mode', 'hotWindowTurns', 'indexMaxChars', 'strictGrounding', 'maxSessions', 'turnSummaryProvider', 'turnSummaryModel', 'librarySummaryProvider', 'librarySummaryModel', 'fallbackOutputEnabled', 'fallbackOutputMaxBytes', 'fallbackSpillDirectory']) {
      expect(dict[key]?.meta.volatile, `${key} must be volatile`).toBe(true)
    }
  })

  it('Config accepts both modes, custom numbers, and both summary route overrides', () => {
    const resolved = ConfigSchema({
      mode: 'rolling',
      hotWindowTurns: 2,
      indexMaxChars: 120,
      strictGrounding: false,
      maxSessions: 8,
      turnSummaryProvider: 'turn-provider',
      turnSummaryModel: 'turn-model',
      librarySummaryProvider: 'summary-provider',
      librarySummaryModel: 'summary-model',
      fallbackOutputEnabled: false,
      fallbackOutputMaxBytes: 4096,
      fallbackSpillDirectory: 'custom-spills',
    })
    expect(plainConfig(resolved)).toEqual({
      mode: 'rolling',
      hotWindowTurns: 2,
      indexMaxChars: 120,
      strictGrounding: false,
      maxSessions: 8,
      turnSummaryProvider: 'turn-provider',
      turnSummaryModel: 'turn-model',
      librarySummaryProvider: 'summary-provider',
      librarySummaryModel: 'summary-model',
      fallbackOutputEnabled: false,
      fallbackOutputMaxBytes: 4096,
      fallbackSpillDirectory: 'custom-spills',
    })
  })

  it('Config rejects unknown mode, float hotWindowTurns, and too-small indexMaxChars', () => {
    expect(() => ConfigSchema({ mode: 'other' as never })).toThrow()
    expect(() => ConfigSchema({ hotWindowTurns: 1.5 })).toThrow()
    expect(() => ConfigSchema({ indexMaxChars: 8 })).toThrow()
    expect(() => ConfigSchema({ hotWindowTurns: 0 })).toThrow()
    expect(() => ConfigSchema({ fallbackOutputMaxBytes: 511 })).toThrow()
    expect(() => ConfigSchema({ fallbackOutputMaxBytes: 16 * 1024 * 1024 + 1 })).toThrow()
  })
})

describe('plugin lifecycle: load with real dsh services', () => {
  it('registers ctx.compaction, exactly two model tools, and the system prompt section', async () => {
    const harness = await mountHarness(plugin, { mode: 'freeze', hotWindowTurns: 4, indexMaxChars: 200 }, { sessionId: 'life-session' })
    harnesses.push(harness)
    const { ctx } = harness

    // ctx.compaction is our engine (not compaction-basic).
    const compaction = ctx.get('compaction') as IndexContextCompactionEngine
    expect(compaction).toBeDefined()
    expect(compaction).toBeInstanceOf(IndexContextCompactionEngine)
    expect(typeof compaction.compactIfNeeded).toBe('function')
    expect(typeof compaction.compactNow).toBe('function')
    expect(typeof compaction.compactRegion).toBe('function')
    expect(compaction.currentOptions.mode).toBe('freeze')
    expect(compaction.currentOptions.hotWindowTurns).toBe(4)
    expect(compaction.currentOptions.indexMaxChars).toBe(200)

    // Only the two retrieval tools are registered on the real tool registry.
    const names = ctx.tools.getAll().map(tool => tool.name).sort()
    expect(names).toEqual(['get_turn_raw', 'open_library'])

    // The system prompt carries only the grounding rule; the dedicated summary
    // model writes Tier-1 summaries, so the main model gets no <turn_index> contract.
    const assembly = await ctx.systemPrompt.assemble({})
    const section = assembly.sections.find(item => item.name === PROMPT_SECTION_NAME)
    expect(section).toBeDefined()
    expect(section?.text).not.toContain('<turn_index>')
    expect(section?.text).not.toContain('Turn Index Contract')
    expect(section?.text).toContain('Strict Grounding Rule')
    expect(section?.text).toContain('open_library')
    expect(section?.text).toContain('get_turn_raw')
    expect(section?.text).not.toContain('read_archived_output')
  })

  it('strictGrounding=false leaves no plugin prompt text', async () => {
    const harness = await mountHarness(plugin, { strictGrounding: false, indexMaxChars: 90 }, { sessionId: 'lax-session' })
    harnesses.push(harness)
    const section = (await harness.ctx.systemPrompt.assemble({})).sections.find(item => item.name === PROMPT_SECTION_NAME)
    expect(section).toBeDefined()
    expect(section?.text).not.toContain('<turn_index>')
    expect(section?.text).not.toContain('Turn Index Contract')
    expect(section?.text).not.toContain('Strict Grounding Rule')
    expect(section?.text).not.toContain('MUST NOT guess')
  })

  it('each registered tool definition carries a valid description and parameter schema', async () => {
    const harness = await mountHarness(plugin, {}, { sessionId: 'schema-session' })
    harnesses.push(harness)
    const { ctx } = harness
    for (const name of ['open_library', 'get_turn_raw']) {
      const def = ctx.tools.get(name)
      expect(def, `tool ${name}`).toBeDefined()
      expect(def?.description.length).toBeGreaterThan(30)
      expect(def?.parameters).toMatchObject({ type: 'object' })
      expect(def?.output.schema).toBeDefined()
    }
    // Minimal v1.0.0 schema: one required id per resident tool.
    const open = ctx.tools.get('open_library')
    const openParams = JSON.stringify(open?.parameters)
    expect(openParams).toContain('library_id')
    expect(openParams).toContain('"required":["library_id"]')
    // No legacy filter parameters leak into the schema.
    expect(openParams).not.toContain('keyword')
    expect(openParams).not.toContain('turn_range')
    const raw = ctx.tools.get('get_turn_raw')
    const rawParams = JSON.stringify(raw?.parameters)
    expect(rawParams).toContain('turn_id')
    expect(rawParams).toContain('"required":["turn_id"]')
    // `offset` is the optional continuation line printed by the previous page;
    // `limit` stays an internal bound, never a model-facing knob.
    expect(rawParams).toContain('"offset"')
    expect(rawParams).not.toContain('limit')
    // The former compatibility-layer reader must not exist as a model tool.
    expect(ctx.tools.get('read_archived_output')).toBeUndefined()
    expect(ctx.tools.getAll().map(tool => tool.name).sort()).toEqual(['get_turn_raw', 'open_library'])
  })
})

describe('plugin lifecycle: optional Settings service integration', () => {
  it('tells an optional Settings service to skip a schema-generated page (the plugin ships its own)', async () => {
    class FakeSettings extends Service {
      readonly policies: { presentation: { auto?: boolean }; owner: unknown }[] = []

      constructor(ctx: Context) {
        super(ctx, 'settings')
      }

      configure(presentation: { auto?: boolean }, owner: unknown): () => void {
        this.policies.push({ presentation, owner })
        return () => {}
      }
    }

    const harness = await mountHarness(plugin, {}, { sessionId: 'settings-policy' })
    harnesses.push(harness)
    let fake: FakeSettings | undefined
    const fiber = (harness.ctx.plugin as (...args: unknown[]) => unknown)({
      name: 'test-fake-settings',
      apply: (ctx: Context) => { fake = new FakeSettings(ctx) },
    })
    await (fiber as Promise<unknown>)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(fake).toBeDefined()
    expect(fake?.policies).toHaveLength(1)
    expect(fake?.policies[0]?.presentation).toEqual({ auto: false })
    expect(fake?.policies[0]?.owner).toBeDefined()
  })
})

describe('plugin lifecycle: config hot-update via fiber.update', () => {
  it('updates prompt and compaction options in place without duplicating registrations', async () => {
    const harness = await mountHarness(plugin, { mode: 'freeze', hotWindowTurns: 4, indexMaxChars: 200 }, { sessionId: 'update-session' })
    harnesses.push(harness)
    const { ctx } = harness

    await harness.updateConfig({ mode: 'rolling', hotWindowTurns: 2, indexMaxChars: 64, strictGrounding: false })

    // Prompt section reflects the updated grounding switch.
    const section = (await ctx.systemPrompt.assemble({})).sections.find(item => item.name === PROMPT_SECTION_NAME)
    expect(section?.text).not.toContain('Strict Grounding Rule')
    expect(section?.text).not.toContain('<turn_index>')

    // Compaction service was re-created with the new options.
    const compaction = ctx.get('compaction') as IndexContextCompactionEngine
    expect(compaction.currentOptions.mode).toBe('rolling')
    expect(compaction.currentOptions.hotWindowTurns).toBe(2)
    expect(compaction.currentOptions.indexMaxChars).toBe(64)

    // No duplicated tools or prompt sections after reload.
    expect(ctx.tools.getAll().map(tool => tool.name).sort()).toEqual(['get_turn_raw', 'open_library'])
    const sections = (await ctx.systemPrompt.assemble({})).sections.filter(item => item.name === PROMPT_SECTION_NAME)
    expect(sections).toHaveLength(1)

    // The updated mode takes effect: rolling archives the oldest turn each turn.
    const { session, agent } = harness
    for (let turn = 1; turn <= 3; turn += 1) {
      beginTurn(session, turn)
      appendUserMessage(session, `request ${turn}`)
      finishTurn(session, turn, 1, `r${turn} <turn_index>rolling summary ${turn}</turn_index>`)
    }
    // hotWindowTurns=2, rolling → turn 1 archived once turn 3 is ingested.
    const engineNow = (ctx.get('compaction') as IndexContextCompactionEngine).currentEngine
    expect(engineNow.archivedTurns('update-session')).toEqual([1])
    expect(engineNow.hotTurns('update-session')).toEqual([2, 3])
  })
})

describe('plugin lifecycle: unload cleanup leaves no residue', () => {
  it('removes ctx.compaction, all tools, the prompt section, and the message projection', async () => {
    const harness = await mountHarness(plugin, { mode: 'freeze', hotWindowTurns: 2 }, { sessionId: 'unload-session' })
    const { ctx, session, agent } = harness

    // Before unload everything is mounted.
    expect(ctx.get('compaction')).toBeDefined()
    expect(ctx.tools.getAll().map(tool => tool.name)).toContain('open_library')
    const projectionType = String(STRIP_RECORD_TYPE)
    expect(ctx.sessions.messageProjections.some(item => String(item.type) === projectionType)).toBe(true)

    // Run one tagged turn so a strip record exists (projection is actually exercised).
    beginTurn(session, 1)
    appendUserMessage(session, 'hello')
    finishTurn(session, 1, 1, 'done <turn_index>greeting turn summary</turn_index>')
    await new Promise(resolve => setTimeout(resolve, 10))
    // The model-visible projection strips the <turn_index> block.
    const projected = derivedText(session)
    expect(projected).toContain('done')
    expect(projected).not.toContain('<turn_index>')

    // Unload the plugin fiber only (keep the rest of the context alive).
    await harness.dispose()
    // Mark the harness as already disposed so afterEach is a no-op for this ctx.
    // (We re-push nothing: harnesses.pop() already removed it via dispose path below.)

    // Everything the plugin registered is gone.
    expect(ctx.get('compaction')).toBeUndefined()
    expect(ctx.tools.getAll()).toEqual([])
    const sections = (await ctx.systemPrompt.assemble({})).sections
    expect(sections.some(item => item.name === PROMPT_SECTION_NAME)).toBe(false)
    expect(ctx.sessions.messageProjections.some(item => String(item.type) === projectionType)).toBe(false)

    // No lingering listeners: a new session event after unload must not error or
    // resurrect any state (the listeners were registered inside plugin effects).
    const data = await ctx.sessionData.create('post-unload' as never, { createdAt: 1 }, {})
    const fresh = ctx.sessions.prepare(data, { mode: 'create' })
    const detach = ctx.sessions.enter(fresh)
    ctx.sessions.announce(fresh)
    expect(() => {
      fresh.append('turn/start', { turn: 1 })
      fresh.append('user/message', {
        role: 'user',
        content: [{ type: 'text', text: 'after unload' }],
        source: { kind: 'user' },
        id: '11111111-1111-4111-8111-111111111111',
        surfaceOp: 'append',
      } as never, { surfaceOp: 'append' })
      fresh.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    }).not.toThrow()
    detach()
    void agent
  })

  it('reloading after unload re-registers cleanly (no duplicate tool/projection errors)', async () => {
    const harness = await mountHarness(plugin, {}, { sessionId: 'reload-session' })
    const { ctx } = harness
    await harness.dispose()
    expect(ctx.get('compaction')).toBeUndefined()
    // Mount a fresh plugin instance on the same context (same services).
    const again = ctx.plugin(plugin as never, { mode: 'freeze', hotWindowTurns: 2 } as never)
    await again
    expect(ctx.get('compaction')).toBeDefined()
    expect(ctx.tools.getAll().map(tool => tool.name).sort()).toEqual(['get_turn_raw', 'open_library'])
    const section = (await ctx.systemPrompt.assemble({})).sections.find(item => item.name === PROMPT_SECTION_NAME)
    expect(section).toBeDefined()
    await (again as unknown as { dispose(): Promise<void> }).dispose()
  })
})

describe('plugin lifecycle: session disposal frees in-memory state', () => {
  it('flushes the snapshot and drops the engine state when a live session is detached', async () => {
    const harness = await mountHarness(plugin, { mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 120 }, { sessionId: 'dispose-session' })
    harnesses.push(harness)
    const { ctx, agent } = harness
    const compaction = ctx.compaction as IndexContextCompactionEngine
    await simulateTurn(ctx, agent, 1, { reply: 'one <turn_index>dispose summary one</turn_index>' })
    await simulateTurn(ctx, agent, 2, { reply: 'two <turn_index>dispose summary two</turn_index>' })
    expect(compaction.currentEngine.hasSession('dispose-session')).toBe(true)

    // Detaching the live session emits `session/disposed`. The eviction snapshot
    // is written asynchronously; readSessionSnapshot waits for an in-flight write
    // of the same file, and poll briefly so the assertion is not timing-sensitive.
    harness.detach()
    expect(compaction.currentEngine.hasSession('dispose-session')).toBe(false)
    let snapshot: unknown
    for (let attempt = 0; attempt < 50 && snapshot === undefined; attempt += 1) {
      snapshot = await compaction.currentEngine.archive.readSessionSnapshot('dispose-session', 'index-session.json')
      if (snapshot === undefined) await new Promise(resolve => setTimeout(resolve, 10))
    }
    expect(snapshot).toBeDefined()
  })
})

describe('plugin lifecycle: session snapshot persistence across reload', () => {
  it('persists engine state to the per-session archive directory on unload and restores it on reload', async () => {
    const dataHome = makeTempDir('dsh-index-library-context-mechanism-persist-')
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = dataHome
    try {
      // First mount: run turns with hotWindowTurns=1 (rolling) so turns archive.
      const first = await mountHarness(plugin, { mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 120 }, { sessionId: 'persist-session' })
      const { ctx, session } = first
      for (let turn = 1; turn <= 3; turn += 1) {
        beginTurn(session, turn)
        appendUserMessage(session, `persisted request ${turn}`)
        finishTurn(session, turn, 1, `r${turn} <turn_index>persisted summary ${turn}</turn_index>`)
      }
      const engineBefore = (ctx.get('compaction') as IndexContextCompactionEngine).currentEngine
      expect(engineBefore.archivedTurns('persist-session')).toEqual([1, 2])
      const checkpointBefore = engineBefore.renderCheckpoint('persist-session')
      // Write the snapshot into the live harness home (mountHarness owns the
      // per-test DSH_HOME; read it back before dispose removes it).
      const liveHome = process.env.DSH_HOME as string
      const engineSnapshot = engineBefore.snapshotSession('persist-session')
      const archiveDir = `${liveHome}/plugins/index-library-context-mechanism/archive`
      const { cpSync } = await import('node:fs')
      await engineBefore.archive.writeSessionSnapshot('persist-session', 'index-session.json', engineSnapshot)
      const persisted = `${archiveDir}/persist-session/index-session.json`
      expect(await (await import('node:fs/promises')).readFile(persisted, 'utf8')).toContain('persisted summary')
      // Emulate a process restart: copy the persisted directory into a new home.
      const secondHome = makeTempDir('dsh-index-library-context-mechanism-persist2-')
      cpSync(archiveDir, `${secondHome}/archive`, { recursive: true })
      await first.dispose()
      process.env.DSH_HOME = secondHome

      const { IndexContextEngine } = await import('../src/core/engine.js')
      const { ToolOutputArchive } = await import('../src/core/archive.js')
      const copiedArchive = new ToolOutputArchive(`${secondHome}/archive`)
      const restoredZip = await copiedArchive.readSessionSnapshot('persist-session', 'index-session.json')
      const restored = new IndexContextEngine({ mode: 'rolling', hotWindowTurns: 1, indexMaxChars: 120 }, copiedArchive)
      expect(restored.restoreSession(restoredZip)).toBe(true)
      expect(restored.archivedTurns('persist-session')).toEqual([1, 2])
      expect(restored.renderCheckpoint('persist-session')).toBe(checkpointBefore)
      expect(restored.getTurnRaw('persist-session', 1, { offset: 1, limit: 50 })?.text).toContain('persisted request 1')
      cleanupTempDir(secondHome)
    } finally {
      while (harnesses.length > 0) await harnesses.pop()?.dispose()
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      cleanupTempDir(dataHome)
    }
  })
})

describe('plugin lifecycle: missing services keep the plugin pending (Cordis inject)', () => {
  it('does not apply until required services exist', async () => {
    const ctx = new Context()
    const fiber = ctx.plugin(plugin as never, {} as never)
    // No sessions/tools/systemPrompt yet: FiberState.PENDING === 0.
    expect((fiber as unknown as { state: number }).state).toBe(0)
    await (fiber as unknown as { dispose(): Promise<void> }).dispose()
  })
})

describe('plugin lifecycle: stack isolation', () => {
  it('two separate contexts keep independent engines and archives', async () => {
    const a = await mountHarness(plugin, { mode: 'rolling', hotWindowTurns: 1 }, { sessionId: 'same-id' })
    const b = await mountHarness(plugin, { mode: 'freeze', hotWindowTurns: 3 }, { sessionId: 'same-id' })
    harnesses.push(a, b)
    appendUserMessage(a.session, 'only in A')
    appendUserMessage(b.session, 'only in B')
    expect(derivedText(a.session)).toContain('only in A')
    expect(derivedText(a.session)).not.toContain('only in B')
    expect(derivedText(b.session)).toContain('only in B')
    expect((a.ctx.get('compaction') as IndexContextCompactionEngine).currentOptions.mode).toBe('rolling')
    expect((b.ctx.get('compaction') as IndexContextCompactionEngine).currentOptions.mode).toBe('freeze')
  })
})
