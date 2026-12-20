/**
 * DSH native-first tool-output adaptation:
 * - native tools (bash/pwsh/read/web_fetch/...) are never rewritten;
 * - only non-native custom/MCP text results above the configurable threshold
 *   are spilled, preferring DSH's own ctx.spillStore backend;
 * - the placeholder is only path + previews; DSH's real `read` tool pages the
 *   file with offset/limit, including through the sandboxed filesystem;
 * - failures and disabled config leave the original output untouched.
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import * as plugin from '../src/index.js'
import {
  DEFAULT_FALLBACK_OUTPUT_MAX_BYTES,
  DSH_NATIVE_OUTPUT_TOOLS,
  hasNativeSpillNotice,
  renderSpillPlaceholder,
  SPILL_PLACEHOLDER_PREFIX,
  ToolOutputFallback,
} from '../src/plugin/output-fallback.js'
import {
  cleanupTempDir,
  derivedText,
  executeTool,
  executeToolStep,
  finishTurn,
  makeTempDir,
  mountHarness,
  type PluginTestHarness,
} from './helpers.js'

const harnesses: PluginTestHarness[] = []

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()?.dispose()
})

async function boot(config: Record<string, unknown>, sessionId: string): Promise<PluginTestHarness> {
  const harness = await mountHarness(plugin, config, { sessionId })
  harnesses.push(harness)
  return harness
}

/** Register a plain non-native tool returning a string payload through the real pipeline. */
function registerTextTool(ctx: Context, name: string, produce: (args: Record<string, unknown>) => string): void {
  ctx.tools.register({
    name,
    description: 'Test-only non-native text tool',
    parameters: { type: 'object', properties: { size: { type: 'integer' } }, additionalProperties: true } as never,
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
    },
    execute: async (args: unknown) => produce(args as Record<string, unknown>),
  } as never)
}

/** A deterministic multi-line payload. */
function logLines(count: number, width = 72): string {
  return Array.from({ length: count }, (_, index) => {
    const id = String(index + 1)
    return `log line ${id}: ${'payload-'.repeat(Math.ceil(width / 8)).slice(0, width)}`
  }).join('\n')
}

/** Extract the plain spill path from the model-facing placeholder. */
function spillPathOf(text: string): string {
  const match = /^Full output file: (.+)$/m.exec(text)
  if (match?.[1] === undefined) throw new Error(`placeholder has no output file:\n${text}`)
  return match[1].trim()
}

/** Resolve a real DSH package from the default bundle's dependency siblings. */
function dshSiblingUrl(packageName: string, entry: string): string {
  const require = createRequire(import.meta.url)
  const cliPackage = realpathSync(require.resolve('@deepseek-ai/dsh/package.json'))
  // dsh-base is the default composition; its sibling links include the real
  // fs-local, fs-sandbox, tool-fs, spill-local and spill-policy packages.
  const basePackage = realpathSync(join(dirname(cliPackage), '..', 'dsh-base'))
  return pathToFileURL(join(dirname(basePackage), packageName, entry)).href
}

/**
 * Mount DSH's genuine tool-fs `read` implementation on the harness. With
 * `sandboxed`, it runs over dsh-fs-sandbox in read-only mode, proving native
 * reads are permitted for a spill file outside the workspace.
 */
async function mountRealNativeRead(harness: PluginTestHarness, cwd: string, sandboxed: boolean): Promise<void> {
  if (sandboxed) {
    class FakeSandboxPolicy extends Service {
      readonly defaultMode = 'read-only'

      constructor(ctx: Context) {
        super(ctx, 'sandboxPolicy')
      }

      resolve(): { mode: string; workspaceRoot: string } {
        return { mode: 'read-only', workspaceRoot: cwd }
      }
    }
    await harness.ctx.plugin(FakeSandboxPolicy as never, {} as never)
  }
  const fsModule = await import(/* @vite-ignore */ dshSiblingUrl(sandboxed ? 'dsh-fs-sandbox' : 'dsh-fs-local', 'lib/index.js')) as { default: unknown }
  await harness.ctx.plugin(fsModule.default as never, { cwd, diffBasisMaxBytes: 1024 } as never)
  class FakeWorkingDirectory extends Service {
    constructor(ctx: Context) {
      super(ctx, 'workingDirectory')
    }

    async ensure(): Promise<string> {
      return cwd
    }
  }
  await harness.ctx.plugin(FakeWorkingDirectory as never, {} as never)
  const toolFs = await import(/* @vite-ignore */ dshSiblingUrl('dsh-tool-fs', 'lib/index.js')) as Record<string, unknown>
  await harness.ctx.plugin(toolFs as never, { applyPatch: false } as never)
  expect(harness.ctx.tools.get('read')).toBeDefined()
}

describe('native-first: DSH built-in output is never intercepted', () => {
  it('passes every native-managed tool result through verbatim, preserving native spill paths in the session', async () => {
    const harness = await boot({ fallbackOutputMaxBytes: 512 }, 'native-passthrough')
    const { ctx, session, agent } = harness
    const nativePath = join(makeTempDir('dsh-native-spill-proof-'), 'dsh-subprocess-1-1-abcdef-stdout.log')
    const expected = new Map<string, string>()
    // `run_code` is the registry's reserved PTC transport name and cannot be
    // registered as a stub; it is still in the native bypass set (asserted below).
    const names = [...DSH_NATIVE_OUTPUT_TOOLS].filter(name => name !== 'run_code')
    for (const name of names) {
      // The native notice shapes differ per tool; all carry an explicit native path.
      const marker = name === 'bash' || name === 'pwsh'
        ? `[output truncated; full output: ${nativePath}]`
        : name === 'job_output'
          ? `[some output was dropped from memory; full output: ${nativePath}]`
          : `${name} native capped result\n[output truncated; full output: ${nativePath}]`
      const output = `${name}-HEAD\n${'N'.repeat(1800)}\n${marker}\n${name}-TAIL`
      expected.set(name, output)
      registerTextTool(ctx, name, () => output)
    }
    await new Promise(resolve => setTimeout(resolve, 10))

    for (let index = 0; index < names.length; index += 1) {
      const name = names[index]!
      const result = await executeToolStep(ctx, agent, 1, index + 1, `call-native-${index}`, name, {})
      expect(result.isError, name).toBe(false)
      expect(result.text, `${name} must reach the model unmodified`).toBe(expected.get(name))
      expect(result.text).not.toContain(SPILL_PLACEHOLDER_PREFIX)
    }
    finishTurn(session, 1, names.length + 1, 'native results reviewed <turn_index>native tools untouched</turn_index>')

    // Both the append-only tool/result events and the model-visible derivation hold originals.
    const rawResults = session.snapshotEvents()
      .filter(event => event.type === 'tool/result')
      .map(event => event.type === 'tool/result'
        ? event.data.message.content.map(block => block.type === 'text' ? block.text : '').join('')
        : '')
    expect(rawResults).toEqual(names.map(name => expected.get(name)))
    const visible = derivedText(session)
    for (const name of names) {
      expect(visible).toContain(`${name}-HEAD`)
      expect(visible).toContain(`${name}-TAIL`)
    }
    expect(visible).toContain(nativePath)
    expect(visible).not.toContain(SPILL_PLACEHOLDER_PREFIX)
    expect(visible).not.toContain('archive_id=')
    // Not one native result was copied into the plugin's fallback directory.
    expect(existsSync(join(process.env.DSH_HOME as string, 'plugins', 'index-library-context-mechanism', 'spills'))).toBe(false)
    cleanupTempDir(dirname(nativePath))
  })

  it('leaves real DSH read output (with its native byte cap footer) untouched', async () => {
    const cwd = makeTempDir('dsh-native-read-cwd-')
    try {
      const harness = await boot({ fallbackOutputMaxBytes: 1024 }, 'native-read-cap')
      const { ctx, session, agent } = harness
      await mountRealNativeRead(harness, cwd, true)
      const source = join(cwd, 'big-source.txt')
      const sourceText = Array.from({ length: 1500 }, (_, index) => `source ${String(index + 1).padStart(4, '0')}: ${'s'.repeat(60)}`).join('\n')
      writeFileSync(source, sourceText, 'utf8')

      const result = await executeToolStep(ctx, agent, 1, 1, 'call-real-read', 'read', { file_path: source })
      expect(result.isError).toBe(false)
      // This is the native read window, more than 50x the plugin's fallback threshold.
      expect(Buffer.byteLength(result.text, 'utf8')).toBeGreaterThan(10_000)
      expect(result.text).toContain('<path>')
      expect(result.text).toContain('source 0001:')
      expect(result.text).toContain('(Output capped. Showing lines 1-')
      expect(result.text).toContain('Use offset=')
      expect(result.text).not.toContain(SPILL_PLACEHOLDER_PREFIX)
      expect(result.text).not.toContain('Full output file:')
      finishTurn(session, 1, 2, 'read big source <turn_index>native read capped</turn_index>')

      const raw = session.snapshotEvents().filter(event => event.type === 'tool/result').at(-1)
      const rawText = raw?.type === 'tool/result'
        ? raw.data.message.content.map(block => block.type === 'text' ? block.text : '').join('')
        : ''
      expect(rawText).toBe(result.text)
      expect(derivedText(session)).toContain('(Output capped. Showing lines 1-')
      expect(existsSync(join(process.env.DSH_HOME as string, 'plugins', 'index-library-context-mechanism', 'spills'))).toBe(false)
    } finally {
      cleanupTempDir(cwd)
    }
  })

  it('leaves a genuine DSH spill-policy notice to the native backend instead of double wrapping it', async () => {
    const spillRoot = makeTempDir('dsh-native-policy-')
    try {
      // Keep the plugin fallback ceiling above this payload so only DSH's own
      // spill-policy decides to bound it; the plugin must not add a second wrap.
      const harness = await boot({ fallbackOutputMaxBytes: 200_000 }, 'native-policy-coexistence')
      const { ctx, agent } = harness
      const spillLocal = await import(/* @vite-ignore */ dshSiblingUrl('dsh-spill-local', 'lib/index.js')) as { default: unknown }
      await ctx.plugin(spillLocal.default as never, { root: spillRoot, cleanupPeriodDays: 0 } as never)
      const policy = await import(/* @vite-ignore */ dshSiblingUrl('dsh-spill-policy', 'lib/index.js'))
      await ctx.plugin(policy as never, { maxInlineTokens: 12500 } as never)
      const payload = 'A'.repeat(80_000)
      registerTextTool(ctx, 'mcp__wide__text', () => payload)
      await new Promise(resolve => setTimeout(resolve, 10))
      const result = await executeTool(ctx, agent, 'mcp__wide__text', {}, 'call-native-policy')
      expect(result.isError).toBe(false)
      expect(result.text).toContain('Full formatted result stored at:')
      expect(result.text).toContain('Use read with offset/limit, or grep this path to search within it.')
      expect(result.text).not.toContain(SPILL_PLACEHOLDER_PREFIX)
      const nativePath = /Full formatted result stored at: (.+?)\. Use read/.exec(result.text)?.[1]
      expect(nativePath).toBeDefined()
      expect(readFileSync(nativePath as string, 'utf8')).toBe(payload)
      expect(existsSync(join(process.env.DSH_HOME as string, 'plugins', 'index-library-context-mechanism', 'spills'))).toBe(false)
    } finally {
      cleanupTempDir(spillRoot)
    }
  })
})

describe('non-native fallback: plain spill file + native read retrieval', () => {
  it('spills oversized MCP output at the 64 KiB default, stores it completely, and shows only path + previews', async () => {
    const harness = await boot({}, 'fallback-default')
    const { ctx, session, agent } = harness
    const payload = logLines(820, 90)
    expect(Buffer.byteLength(payload, 'utf8')).toBeGreaterThan(DEFAULT_FALLBACK_OUTPUT_MAX_BYTES)
    registerTextTool(ctx, 'mcp__demo__dump', () => payload)
    await new Promise(resolve => setTimeout(resolve, 10))

    const result = await executeToolStep(ctx, agent, 1, 1, 'call-mcp-dump', 'mcp__demo__dump', {})
    expect(result.isError).toBe(false)
    expect(result.text.startsWith(`${SPILL_PLACEHOLDER_PREFIX} tool=mcp__demo__dump;`)).toBe(true)
    expect(result.text).toContain(`bytes=${Buffer.byteLength(payload, 'utf8')}`)
    expect(result.text).toContain('First bytes:\nlog line 1:')
    expect(result.text).toContain('Last bytes:')
    expect(result.text).toContain('log line 820:')
    expect(result.text).toContain('native read tool')
    expect(result.text).toContain('offset/limit')
    expect(result.text).not.toContain('archive_id')
    expect(result.text).not.toContain('read_archived_output')
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThan(DEFAULT_FALLBACK_OUTPUT_MAX_BYTES)
    // Omitted middle is not in the placeholder.
    expect(result.text.length).toBeLessThan(payload.length / 5)

    const path = spillPathOf(result.text)
    const spillRoot = join(process.env.DSH_HOME as string, 'plugins', 'index-library-context-mechanism', 'spills', 'fallback-default')
    expect(dirname(path)).toBe(spillRoot)
    expect(readFileSync(path, 'utf8')).toBe(payload)
    finishTurn(session, 1, 2, 'dumped <turn_index>mcp dump saved</turn_index>')

    // The model sees the placeholder (never the omitted middle) on the surface.
    const visible = derivedText(session)
    expect(visible).toContain(SPILL_PLACEHOLDER_PREFIX)
    expect(visible).toContain(path)
    expect(visible).not.toContain('log line 500:')
  })

  it('applies the configurable byte boundary to custom tools and can be disabled without remounting', async () => {
    const harness = await boot({ fallbackOutputMaxBytes: 2048 }, 'config-boundary')
    const { ctx, agent } = harness
    registerTextTool(ctx, 'emit_bytes', args => 'q'.repeat(Number(args.size ?? 0)))
    await new Promise(resolve => setTimeout(resolve, 10))

    const atLimit = await executeTool(ctx, agent, 'emit_bytes', { size: 2048 }, 'call-at-limit')
    expect(atLimit.isError).toBe(false)
    expect(atLimit.text).toBe('q'.repeat(2048))
    expect(atLimit.text).not.toContain(SPILL_PLACEHOLDER_PREFIX)

    const overLimit = await executeTool(ctx, agent, 'emit_bytes', { size: 2049 }, 'call-over-limit')
    expect(overLimit.isError).toBe(false)
    expect(overLimit.text.startsWith(`${SPILL_PLACEHOLDER_PREFIX} tool=emit_bytes;`)).toBe(true)
    expect(readFileSync(spillPathOf(overLimit.text), 'utf8')).toBe('q'.repeat(2049))

    // Volatile config: disabling takes effect on the next call, no reload needed.
    await harness.updateConfig({ fallbackOutputMaxBytes: 2048, fallbackOutputEnabled: false })
    const disabled = await executeTool(ctx, agent, 'emit_bytes', { size: 5000 }, 'call-disabled')
    expect(disabled.isError).toBe(false)
    expect(disabled.text).toBe('q'.repeat(5000))
  })

  it('delegates storage to DSH native ctx.spillStore when mounted and uses its locator/hint', async () => {
    const harness = await boot({ fallbackOutputMaxBytes: 1024 }, 'native-store-session')
    const { ctx, agent } = harness
    const storeDir = makeTempDir('dsh-native-store-proof-')
    const calls: unknown[] = []
    let nativePath = ''
    class RecordingSpillStore extends Service {
      constructor(serviceCtx: Context) {
        super(serviceCtx, 'spillStore')
      }

      async saveText(input: { content: string; suggestedName: string; owner: { sessionId: string }; source: unknown }): Promise<{ locator: string; bytes: number; retrievalHint: string }> {
        calls.push(input)
        nativePath = join(storeDir, `0123456789ab-${input.suggestedName}`)
        writeFileSync(nativePath, input.content, 'utf8')
        return {
          locator: nativePath,
          bytes: Buffer.byteLength(input.content, 'utf8'),
          retrievalHint: 'Use read with offset/limit, or grep this path to search within it.',
        }
      }
    }
    await harness.ctx.plugin({ name: 'test-native-spill-store', apply: (serviceCtx: Context) => { new RecordingSpillStore(serviceCtx) } } as never, {} as never)
    const payload = logLines(80)
    registerTextTool(ctx, 'custom_dump', () => payload)
    await new Promise(resolve => setTimeout(resolve, 10))

    const result = await executeToolStep(ctx, agent, 1, 1, 'call-custom-dump', 'custom_dump', {})
    expect(result.isError).toBe(false)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      owner: { sessionId: 'native-store-session' },
      source: { kind: 'tool', toolName: 'custom_dump', callId: 'call-custom-dump', label: 'result' },
      suggestedName: 'custom_dump.txt',
      content: payload,
    })
    expect(spillPathOf(result.text)).toBe(nativePath)
    expect(result.text).toContain('Use read with offset/limit, or grep this path to search within it.')
    expect(readFileSync(nativePath, 'utf8')).toBe(payload)
    // No second/plugin-local copy when the native backend owns the spill.
    expect(existsSync(join(process.env.DSH_HOME as string, 'plugins', 'index-library-context-mechanism', 'spills'))).toBe(false)
    cleanupTempDir(storeDir)
  })

  it('uses the genuine DSH LocalSpillStore backend through its public saveText API', async () => {
    const harness = await boot({ fallbackOutputMaxBytes: 1024 }, 'real-native-store')
    const spillRoot = makeTempDir('dsh-real-spill-store-')
    try {
      const spillLocal = await import(/* @vite-ignore */ dshSiblingUrl('dsh-spill-local', 'lib/index.js')) as { default: unknown }
      await harness.ctx.plugin(spillLocal.default as never, { root: spillRoot, cleanupPeriodDays: 0 } as never)
      expect(harness.ctx.get('spillStore')).toBeDefined()
      const payload = logLines(84)
      registerTextTool(harness.ctx, 'mcp__real__store', () => payload)
      await new Promise(resolve => setTimeout(resolve, 10))
      const result = await executeTool(harness.ctx, harness.agent, 'mcp__real__store', {}, 'call-real-store')
      expect(result.isError).toBe(false)
      expect(result.text).toContain('Use read with offset/limit, or grep this path to search within it.')
      const path = spillPathOf(result.text)
      // DSH's real local backend owns the layout and the collision-free file name.
      expect(path.startsWith(join(spillRoot, 'session-'))).toBe(true)
      expect(path.replace(/\\/g, '/')).toMatch(/\/session-[0-9a-f]{12}\/[0-9a-f]{12}-mcp__real__store\.txt$/)
      expect(readFileSync(path, 'utf8')).toBe(payload)
      // The plugin-local root is not used when the native backend saved the result.
      expect(existsSync(join(process.env.DSH_HOME as string, 'plugins', 'index-library-context-mechanism', 'spills'))).toBe(false)
    } finally {
      cleanupTempDir(spillRoot)
    }
  })

  it('falls back to the original result when the native backend or local spill write fails', async () => {
    const harness = await boot({ fallbackOutputMaxBytes: 1024 }, 'native-store-fails')
    class FailingSpillStore extends Service {
      constructor(serviceCtx: Context) {
        super(serviceCtx, 'spillStore')
      }

      async saveText(): Promise<never> {
        throw new Error('ENOSPC: native spill disk full')
      }
    }
    await harness.ctx.plugin({ name: 'test-failing-spill-store', apply: (serviceCtx: Context) => { new FailingSpillStore(serviceCtx) } } as never, {} as never)
    const payload = 'z'.repeat(5000)
    registerTextTool(harness.ctx, 'native_store_fail_tool', () => payload)
    await new Promise(resolve => setTimeout(resolve, 10))
    const failedNative = await executeTool(harness.ctx, harness.agent, 'native_store_fail_tool', {}, 'call-native-fail')
    expect(failedNative.isError).toBe(false)
    expect(failedNative.text).toBe(payload)
    expect(failedNative.text).not.toContain(SPILL_PLACEHOLDER_PREFIX)

    // Local writer failure: point the spill directory below an existing regular file.
    const blockerRoot = makeTempDir('dsh-fallback-blocker-')
    try {
      const blocker = join(blockerRoot, 'not-a-directory')
      writeFileSync(blocker, 'file, not a directory', 'utf8')
      const local = await mountHarness(plugin, {
        fallbackOutputMaxBytes: 1024,
        fallbackSpillDirectory: join(blocker, 'spills'),
      }, {
        sessionId: 'local-write-fails',
        registerTools: (toolCtx) => { registerTextTool(toolCtx, 'local_fail_tool', () => payload) },
      })
      harnesses.push(local)
      const failedLocal = await executeTool(local.ctx, local.agent, 'local_fail_tool', {}, 'call-local-fail')
      expect(failedLocal.isError).toBe(false)
      expect(failedLocal.text).toBe(payload)
      expect(failedLocal.text).not.toContain(SPILL_PLACEHOLDER_PREFIX)
    } finally {
      cleanupTempDir(blockerRoot)
    }
  })
})

describe('native read retrieves the plugin-owned fallback path through DSH filesystem services', () => {
  it('reads the plain spill file back page by page with the genuine read tool under read-only sandbox', async () => {
    const cwd = makeTempDir('dsh-fallback-read-cwd-')
    try {
      const harness = await boot({ fallbackOutputMaxBytes: 1024 }, 'native-read-sandbox')
      const { ctx, session, agent } = harness
      await mountRealNativeRead(harness, cwd, true)
      const payload = logLines(120, 64)
      expect(Buffer.byteLength(payload, 'utf8')).toBeGreaterThan(1024)
      registerTextTool(ctx, 'mcp__demo__pager', () => payload)
      await new Promise(resolve => setTimeout(resolve, 10))

      const spilled = await executeToolStep(ctx, agent, 1, 1, 'call-spill', 'mcp__demo__pager', {})
      expect(spilled.isError).toBe(false)
      expect(spilled.text.startsWith(`${SPILL_PLACEHOLDER_PREFIX} tool=mcp__demo__pager;`)).toBe(true)
      const path = spillPathOf(spilled.text)
      // The spill lives below DSH_HOME, outside the sandbox cwd/workspace.
      expect(path.startsWith(join(process.env.DSH_HOME as string, 'plugins', 'index-library-context-mechanism', 'spills'))).toBe(true)
      expect(path.startsWith(cwd)).toBe(false)
      expect(readFileSync(path, 'utf8')).toBe(payload)

      // Real DSH native read: offset=10, limit=5 returns exactly source lines 10-14.
      const middle = await executeToolStep(ctx, agent, 1, 2, 'call-read-middle', 'read', { file_path: path, offset: 10, limit: 5 })
      expect(middle.isError).toBe(false)
      expect(middle.text).toContain('<content>')
      expect(middle.text).toContain('10: log line 10:')
      expect(middle.text).toContain('14: log line 14:')
      expect(middle.text).not.toContain('15: log line 15:')
      expect(middle.text).toContain('(Showing lines 10-14 of 120. Use offset=15 to continue.)')
      expect(middle.text).not.toContain(SPILL_PLACEHOLDER_PREFIX)

      // Continue at the native footer's offset and read through EOF.
      const tail = await executeToolStep(ctx, agent, 1, 3, 'call-read-tail', 'read', { file_path: path, offset: 118, limit: 10 })
      expect(tail.isError).toBe(false)
      expect(tail.text).toContain('118: log line 118:')
      expect(tail.text).toContain('120: log line 120:')
      expect(tail.text).toContain('(End of file - total 120 lines)')
      expect(tail.text).not.toContain('121:')

      // Native read results themselves are untouched and visible verbatim next turn.
      finishTurn(session, 1, 4, 'paged the spill <turn_index>native read pages retrieved</turn_index>')
      const visible = derivedText(session)
      expect(visible).toContain(path)
      expect(visible).toContain('(Showing lines 10-14 of 120. Use offset=15 to continue.)')
      expect(visible).toContain('(End of file - total 120 lines)')
      expect(existsSync(join(process.env.DSH_HOME as string, 'plugins', 'index-library-context-mechanism', 'archive', '.index'))).toBe(false)
    } finally {
      cleanupTempDir(cwd)
    }
  })
})

describe('fallback placeholder rendering', () => {
  it('keeps UTF-8 previews valid and never grows an output into a larger placeholder', () => {
    const text = '开头🙂'.repeat(300) + '结尾🚀'.repeat(300)
    const bytes = Buffer.byteLength(text, 'utf8')
    const rendered = renderSpillPlaceholder({
      toolName: 'unicode_tool',
      text,
      bytes,
      lines: 1,
      location: join('C:\\very-long-root', 'spills', 'unicode_tool-0123456789abcdef.txt'),
      maxBytes: 2048,
    })
    expect(rendered).toBeDefined()
    expect(Buffer.byteLength(rendered as string, 'utf8')).toBeLessThanOrEqual(2048)
    expect(rendered).not.toContain('\uFFFD')
    expect(rendered).toContain('开头🙂')
    expect(rendered).toContain('结尾🚀')
    // Even an unrealistically long location cannot force a placeholder larger than the original.
    expect(renderSpillPlaceholder({
      toolName: 'x',
      text: 'short',
      bytes: 5,
      lines: 1,
      location: 'C:\\'.concat('very-long-path-'.repeat(40)),
      maxBytes: 512,
    })).toBeUndefined()
  })

  it('exposes a native-first default threshold and native tool set', () => {
    expect(DEFAULT_FALLBACK_OUTPUT_MAX_BYTES).toBe(64 * 1024)
    for (const name of ['bash', 'pwsh', 'read', 'web_fetch', 'grep', 'glob', 'job_output', 'run_code']) {
      expect(DSH_NATIVE_OUTPUT_TOOLS.has(name), name).toBe(true)
    }
    expect(DSH_NATIVE_OUTPUT_TOOLS.has('read_archived_output')).toBe(false)
    expect(new ToolOutputFallback({ localRoot: 'unused' })).toBeDefined()
    expect(hasNativeSpillNotice('(...)\n\n(Output omitted 70000 bytes. Full formatted result stored at: C:\\tmp\\dsh-spill-x\\session-a\\b-custom.txt. Use read with offset/limit or grep.)')).toBe(true)
    expect(hasNativeSpillNotice('ordinary custom output')).toBe(false)
  })
})
