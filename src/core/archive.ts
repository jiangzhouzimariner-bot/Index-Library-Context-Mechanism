/**
 * Session-isolated, disk-backed archive for oversized tool outputs and the
 * cold-ledger snapshot store.
 *
 * Files are written under `<root>/<sessionSegment>/<archiveId>.txt` with an
 * index metadata record under `<root>/.index/<archiveId>.json`, so the archive
 * is isolated by session id and survives context folding. Writes are atomic
 * (temp file + rename) and content-addressed by sha256.
 *
 * @module index-library-context-mechanism/core/archive
 */
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { ArchivedToolRecord, ArchivePage } from './types.js'
import { paginateLines } from './turn.js'

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/
const SAFE_ARCHIVE_ID = /^arc_[a-f0-9]{12}_[a-f0-9]{6}$/
const SAFE_NAME = /^[A-Za-z0-9._-]+$/

/** Whether one path segment is safe to join under the archive root. */
export function isSafeSessionSegment(sessionId: string): boolean {
  return sessionId.length > 0 && sessionId.length <= 128
    && SAFE_SEGMENT.test(sessionId) && sessionId !== '.' && sessionId !== '..'
}

/** Encode a session id that contains path-hostile characters into a safe directory name. */
export function sessionArchiveSegment(sessionId: string): string {
  if (isSafeSessionSegment(sessionId)) return sessionId
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
  const readable = sessionId
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._]+/, '')
    .slice(0, 48)
  return `${readable || 'session'}-${hash}`
}

/** Metadata kept beside each archived payload. */
export interface ArchiveMeta {
  readonly archiveId: string
  readonly sessionId: string
  readonly toolName: string
  readonly callId: string
  readonly bytes: number
  readonly lines: number
  readonly sha256: string
  readonly createdAt: number
  /** Absolute path of the payload file. */
  readonly payloadPath: string
}

/** Result of archiving one oversized tool output. */
export interface ArchiveWriteResult {
  readonly archiveId: string
  readonly record: ArchivedToolRecord
}

/** Disk-backed, per-session tool-output archive. */
export class ToolOutputArchive {
  readonly rootDir: string
  /** Per-file serialization chain for session snapshot writes. */
  private readonly snapshotWrites = new Map<string, Promise<void>>()

  /**
   * @param rootDir - root directory that holds one subdirectory per session.
   */
  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir)
  }

  /**
   * Store an oversized tool output and return its archive reference.
   * @param input - owning session, tool identity, and complete text.
   * @returns archive id and stored record.
   */
  async archive(input: {
    readonly sessionId: string
    readonly toolName: string
    readonly callId: string
    readonly text: string
  }): Promise<ArchiveWriteResult> {
    const body = input.text
    const bytes = Buffer.byteLength(body, 'utf8')
    const sha256 = createHash('sha256').update(body, 'utf8').digest('hex')
    const archiveId = `arc_${sha256.slice(0, 12)}_${randomBytes(3).toString('hex')}`
    const createdAt = Date.now()
    const dir = this.sessionDir(input.sessionId)
    const indexDir = join(this.rootDir, '.index')
    await mkdir(dir, { recursive: true })
    await mkdir(indexDir, { recursive: true })
    const payloadPath = join(dir, `${archiveId}.txt`)
    const metaPath = join(indexDir, `${archiveId}.json`)
    const tmpPayload = join(dir, `.${archiveId}.txt.tmp`)
    const tmpMeta = join(indexDir, `.${archiveId}.json.tmp`)
    const lines = body.length === 0 ? 0 : body.split('\n').length
    const meta: ArchiveMeta = {
      archiveId,
      sessionId: input.sessionId,
      toolName: input.toolName,
      callId: input.callId,
      bytes,
      lines,
      sha256,
      createdAt,
      payloadPath,
    }
    await writeFile(tmpPayload, body, 'utf8')
    await writeFile(tmpMeta, JSON.stringify(meta), 'utf8')
    await rename(tmpPayload, payloadPath)
    await rename(tmpMeta, metaPath)
    const record: ArchivedToolRecord = {
      archiveId,
      sessionId: input.sessionId,
      toolName: input.toolName,
      callId: input.callId,
      bytes,
      lines,
      sha256,
      createdAt,
      path: payloadPath,
    }
    return { archiveId, record }
  }

  /**
   * Read one archive's metadata.
   * @param archiveId - archive reference.
   * @returns metadata, or undefined when missing or malformed.
   */
  async readMeta(archiveId: string): Promise<ArchiveMeta | undefined> {
    if (!SAFE_ARCHIVE_ID.test(archiveId)) return undefined
    try {
      const raw = await readFile(join(this.rootDir, '.index', `${archiveId}.json`), 'utf8')
      const meta = JSON.parse(raw) as ArchiveMeta
      if (typeof meta?.sessionId !== 'string' || typeof meta?.payloadPath !== 'string') return undefined
      if (String(meta.archiveId) !== archiveId) return undefined
      // Never trust a stored absolute path: re-derive the payload path from the
      // validated session id and archive id so a tampered metadata file cannot
      // make the reader open an arbitrary file on disk. A previously written
      // path is accepted only when its trailing session-segment/file pair is the
      // expected one, so a moved or copied archive root remains readable.
      const expected = resolve(join(this.sessionDir(meta.sessionId), `${archiveId}.txt`))
      const stored = resolve(meta.payloadPath)
      if (stored !== expected) {
        const tail = meta.payloadPath.split(/[\\/]/).slice(-2)
        if (tail.length !== 2 || tail[0] !== sessionArchiveSegment(meta.sessionId) || tail[1] !== `${archiveId}.txt`) {
          return undefined
        }
      }
      return { ...meta, payloadPath: expected }
    } catch {
      return undefined
    }
  }

  /**
   * Paginate one archived payload.
   * @param archiveId - archive reference returned by the tool interceptor.
   * @param options - 1-based offset, line limit, and optional keyword filter.
   * @returns the page, or undefined when the archive id is unknown.
   */
  async readPage(
    archiveId: string,
    options: { readonly offset?: number; readonly limit?: number; readonly keyword?: string } = {},
  ): Promise<ArchivePage | undefined> {
    const meta = await this.readMeta(archiveId)
    if (meta === undefined) return undefined
    let body: string
    try {
      body = await readFile(meta.payloadPath, 'utf8')
    } catch {
      return undefined
    }
    const offset = options.offset ?? 1
    const limit = options.limit ?? 80
    const keyword = options.keyword?.trim()
    if (keyword === undefined || keyword.length === 0) {
      const page = paginateLines(body, offset, limit)
      return { archiveId, ...page }
    }
    const lines = body.length === 0 ? [] : body.split('\n')
    const lower = keyword.toLowerCase()
    const matches: number[] = []
    for (let index = 0; index < lines.length; index += 1) {
      if ((lines[index] ?? '').toLowerCase().includes(lower)) matches.push(index)
    }
    const safeOffset = Math.max(1, Math.trunc(offset) || 1)
    const safeLimit = Math.max(1, Math.trunc(limit) || 1)
    const startIndex = safeOffset - 1
    const slice = matches.slice(startIndex, startIndex + safeLimit)
    const nextOffset = startIndex + slice.length < matches.length ? safeOffset + slice.length : null
    const text = slice.map(index => `${index + 1}: ${lines[index]}`).join('\n')
    return {
      archiveId,
      text,
      offset: safeOffset,
      limit: safeLimit,
      totalLines: lines.length,
      returnedLines: slice.length,
      nextOffset,
      keyword,
      totalMatches: matches.length,
    }
  }

  /**
   * Save an arbitrary cold-ledger snapshot payload for one session.
   *
   * Writes for the same session+name are serialized through a per-file chain so
   * a debounced snapshot write and an eviction/unload flush can never race on
   * the temp file, and each write uses a unique temp name so an interrupted
   * writer cannot corrupt the next one.
   * @param sessionId - owning session.
   * @param name - safe file name.
   * @param payload - JSON-serializable payload.
   * @returns absolute path of the written snapshot.
   */
  async writeSessionSnapshot(sessionId: string, name: string, payload: unknown): Promise<string> {
    if (!SAFE_NAME.test(name)) throw new Error(`archive: unsafe snapshot name "${name}"`)
    const key = `${sessionId}\u0000${name}`
    const previous = this.snapshotWrites.get(key) ?? Promise.resolve()
    const write = previous.catch(() => undefined).then(() => this.writeSessionSnapshotNow(sessionId, name, payload))
    const tail = write.then(() => undefined, () => undefined)
    this.snapshotWrites.set(key, tail)
    try {
      return await write
    } finally {
      if (this.snapshotWrites.get(key) === tail) this.snapshotWrites.delete(key)
    }
  }

  private async writeSessionSnapshotNow(sessionId: string, name: string, payload: unknown): Promise<string> {
    const dir = this.sessionDir(sessionId)
    await mkdir(dir, { recursive: true })
    const path = join(dir, name)
    const tmp = join(dir, `.${name}.${randomBytes(4).toString('hex')}.tmp`)
    // Compact JSON: snapshots are read back by code, never by humans, so the
    // pretty-print indentation only wastes disk space and write time.
    await writeFile(tmp, JSON.stringify(payload), 'utf8')
    await rename(tmp, path)
    return path
  }

  /**
   * Read a cold-ledger snapshot payload.
   *
   * If a write for the same session+name is still in flight (a debounced
   * persist, an eviction flush, or an unload flush), wait for it first so a
   * read after eviction/restore never observes the stale or missing file.
   * @param sessionId - owning session.
   * @param name - safe file name.
   * @returns parsed payload, or undefined when absent.
   */
  async readSessionSnapshot(sessionId: string, name: string): Promise<unknown | undefined> {
    if (!SAFE_NAME.test(name)) return undefined
    const pending = this.snapshotWrites.get(`${sessionId}\u0000${name}`)
    if (pending !== undefined) await pending
    try {
      const raw = await readFile(join(this.sessionDir(sessionId), name), 'utf8')
      return JSON.parse(raw) as unknown
    } catch {
      return undefined
    }
  }

  /** Absolute per-session archive directory. */
  sessionDir(sessionId: string): string {
    return join(this.rootDir, sessionArchiveSegment(sessionId))
  }
}
