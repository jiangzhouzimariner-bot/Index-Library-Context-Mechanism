/**
 * Shared test helpers for the host-agnostic core.
 *
 * Nothing in this file imports a harness runtime: the core (`src/core`) and its
 * tests are pure TypeScript + Node, so they can run in any host.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RawTurnRecord } from '../src/core/types.js'

/** Fresh temporary directory. */
export function makeTempDir(prefix = 'index-library-context-mechanism-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/**
 * Remove a temp directory produced by {@link makeTempDir}.
 *
 * Retries briefly on transient ENOTEMPTY/EBUSY/EPERM/EACCES errors, because a
 * pending async archive write can race a synchronous rmSync on Windows.
 */
export function cleanupTempDir(dir: string): void {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch (error: unknown) {
      const code = (error as { code?: string }).code
      if (code !== 'ENOTEMPTY' && code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') throw error
      const wait = new Int32Array(new SharedArrayBuffer(4))
      Atomics.wait(wait, 0, 0, 10)
    }
  }
  rmSync(dir, { recursive: true, force: true })
}

/** Build a pure `RawTurnRecord` for engine-level tests. */
export function makeRawTurn(turnId: number, overrides: Partial<RawTurnRecord> = {}): RawTurnRecord {
  const reply = overrides.finalAssistantText ?? `reply for turn ${turnId}`
  return {
    sessionId: overrides.sessionId ?? 'test-session',
    turnId,
    userText: overrides.userText ?? `user request ${turnId}`,
    assistantTexts: overrides.assistantTexts ?? [reply],
    finalAssistantText: reply,
    toolCalls: overrides.toolCalls ?? [],
    toolResults: overrides.toolResults ?? [],
    transcript: overrides.transcript ?? [],
    ...overrides,
  }
}
