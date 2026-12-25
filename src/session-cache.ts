import { randomUUID } from 'node:crypto'
import type { AgentSource, SessionMetrics } from './protocol.ts'
import { cloneSessionMetrics, exactFsKey } from './adapters/common.ts'

export const PERSISTENT_SESSION_CACHE_VERSION = 1
export const PERSISTENT_SESSION_CACHE_STORAGE_KEY = 'cache.sessionSummaries.v1'
export const PERSISTENT_SESSION_CACHE_META_KEY = `${PERSISTENT_SESSION_CACHE_STORAGE_KEY}.meta`
export const MAX_STORAGE_CHUNK_BYTES = 196_608
export const MAX_STORAGE_TOTAL_BYTES = 1_800_000
export const MAX_CACHE_CHUNKS = 16

const DEFAULT_IMMUTABLE_MIN_AGE_MS = 10_000
const DEFAULT_MAX_PERSISTED_ENTRIES = 800
const DEFAULT_MAX_PERSISTED_BYTES = MAX_STORAGE_TOTAL_BYTES
const META_RESERVE_BYTES = 320

let snapshotSeq = 0

function createSnapshotId(savedAt: number): string {
  snapshotSeq++
  return `${savedAt.toString(36)}-${snapshotSeq.toString(36)}-${randomUUID().slice(0, 8)}`
}

export function getPersistentSessionCacheChunkKey(index: number): string {
  return `${PERSISTENT_SESSION_CACHE_STORAGE_KEY}.p${index}`
}

export interface PersistedSessionEntry {
  key: string
  source: AgentSource
  filePathOrId?: string
  size: number
  mtimeMs: number
  auxSig: string
  compacted?: boolean
  session: SessionMetrics | null
  lastUsedAt: number
}

export interface PersistedSessionCacheBlob {
  version: number
  savedAt: number
  entries: PersistedSessionEntry[]
}

export interface PersistedSessionCacheMeta {
  version: number
  snapshotId: string
  savedAt: number
  chunkCount: number
  entryCount: number
}

export interface PersistedSessionCacheChunk {
  version: number
  snapshotId: string
  entries: PersistedSessionEntry[]
}

export interface SerializedShardedSessionCache {
  meta: PersistedSessionCacheMeta
  chunks: PersistedSessionCacheChunk[]
  totalBytes: number
}

export interface PersistentCacheStorageLike {
  get(key: string): Promise<unknown>
  set(key: string, value: any): Promise<void>
  delete?: (key: string) => Promise<void>
  keys?: () => Promise<string[]>
}

export interface PersistentCacheLookupOptions {
  requireFullTurns?: boolean
  running?: boolean
}

export type PersistentCacheLookupResult =
  | { hit: true; session: SessionMetrics | null; compacted: boolean }
  | { hit: false }

function makeCacheKey(source: AgentSource, filePathOrId: string): string {
  const hashIdx = filePathOrId.indexOf('#')
  if (hashIdx > 0) {
    const basePath = filePathOrId.slice(0, hashIdx)
    const suffix = filePathOrId.slice(hashIdx + 1)
    return `${source}\0${exactFsKey(basePath)}#${suffix}`
  }
  return `${source}\0${exactFsKey(filePathOrId)}`
}

function isValidPersistedEntry(raw: unknown): raw is PersistedSessionEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  if (typeof rec.key !== 'string' || !rec.key) return false
  if (typeof rec.source !== 'string' || !rec.source) return false
  if (typeof rec.size !== 'number' || !Number.isFinite(rec.size) || rec.size < 0) return false
  if (typeof rec.mtimeMs !== 'number' || !Number.isFinite(rec.mtimeMs) || rec.mtimeMs < 0) return false
  if (typeof rec.auxSig !== 'string') return false
  if (rec.session !== null) {
    if (!rec.session || typeof rec.session !== 'object' || Array.isArray(rec.session)) return false
    const sess = rec.session as Record<string, unknown>
    if (typeof sess.key !== 'string' || typeof sess.sessionId !== 'string') return false
    if (!sess.totals || typeof sess.totals !== 'object') return false
    if (!Array.isArray(sess.turns)) return false
  }
  return true
}

function compactSessionForStorage(session: SessionMetrics): {
  session: SessionMetrics
  compacted: boolean
} {
  const copy = cloneSessionMetrics(session, false)!
  copy.hasLogRunningSignal = false
  delete copy.openTurnStartedAt
  delete copy.openTurnIndex
  if (copy.turns.length > 1) {
    copy.turns = copy.turns.slice(0, 1)
    return { session: copy, compacted: true }
  }
  return { session: copy, compacted: false }
}

function parseStoredJsonPayload(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function sanitizeJsonValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function isValidPersistedMeta(raw: unknown): raw is PersistedSessionCacheMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  if (rec.version !== PERSISTENT_SESSION_CACHE_VERSION) return false
  if (typeof rec.snapshotId !== 'string' || !rec.snapshotId) return false
  if (
    typeof rec.chunkCount !== 'number' ||
    !Number.isInteger(rec.chunkCount) ||
    rec.chunkCount < 0 ||
    rec.chunkCount > MAX_CACHE_CHUNKS
  ) {
    return false
  }
  return true
}

function isValidPersistedChunk(raw: unknown): raw is PersistedSessionCacheChunk {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  if (rec.version !== PERSISTENT_SESSION_CACHE_VERSION) return false
  if (typeof rec.snapshotId !== 'string' || !rec.snapshotId) return false
  if (!Array.isArray(rec.entries)) return false
  return true
}

/**
 * Versioned persistent session summary cache stored in Orca's `storage:own`.
 * Strictly validates `(source, exactPath, size, Math.round(mtimeMs), auxSig)`
 * on every lookup and only persists immutable non-running entries (>=10s old).
 */
export class PersistentSessionCache {
  private readonly entries = new Map<string, PersistedSessionEntry>()
  private readonly compactedSessionKeys = new Map<string, string>()
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly maxChunkBytes: number
  private readonly maxChunks: number
  private readonly minAgeMs: number
  private mutationVersion = 0
  private savedVersion = 0
  private clearEpoch = 0
  private persistedChunkCount = 0
  private hadLegacyBlob = false
  private storageStateKnown = false

  constructor(opts?: {
    maxEntries?: number
    maxBytes?: number
    maxChunkBytes?: number
    maxChunks?: number
    minAgeMs?: number
  }) {
    this.maxEntries = Math.max(64, opts?.maxEntries ?? DEFAULT_MAX_PERSISTED_ENTRIES)
    this.maxBytes = Math.max(64_000, opts?.maxBytes ?? DEFAULT_MAX_PERSISTED_BYTES)
    this.maxChunkBytes = Math.max(16_384, opts?.maxChunkBytes ?? MAX_STORAGE_CHUNK_BYTES)
    this.maxChunks = Math.max(1, opts?.maxChunks ?? MAX_CACHE_CHUNKS)
    this.minAgeMs = Math.max(0, opts?.minAgeMs ?? DEFAULT_IMMUTABLE_MIN_AGE_MS)
  }

  get size(): number {
    return this.entries.size
  }

  getDirtyGeneration(): number {
    return this.mutationVersion
  }

  isDirty(): boolean {
    return this.mutationVersion !== this.savedVersion
  }

  markClean(expectedGeneration?: number): void {
    if (expectedGeneration === undefined) {
      this.savedVersion = this.mutationVersion
    } else if (this.mutationVersion === expectedGeneration) {
      this.savedVersion = expectedGeneration
    }
  }

  clear(): void {
    this.clearEpoch++
    this.entries.clear()
    this.compactedSessionKeys.clear()
    this.savedVersion = this.mutationVersion
    this.persistedChunkCount = 0
    this.hadLegacyBlob = false
    this.storageStateKnown = false
  }

  isSessionCompacted(sessionKey: string): boolean {
    return this.compactedSessionKeys.has(sessionKey)
  }

  getCompactedEntryLocation(sessionKey: string): { source: AgentSource; filePathOrId: string } | null {
    const cacheKey = this.compactedSessionKeys.get(sessionKey)
    if (!cacheKey) return null
    const entry = this.entries.get(cacheKey)
    if (!entry || !entry.filePathOrId) return null
    return { source: entry.source, filePathOrId: entry.filePathOrId }
  }

  markSessionHydrated(sessionKey: string): void {
    this.compactedSessionKeys.delete(sessionKey)
  }

  private hydrateEntryList(items: unknown[]): void {
    for (const item of items) {
      if (this.entries.size >= this.maxEntries) break
      if (!isValidPersistedEntry(item)) continue
      let loadedSession: SessionMetrics | null = null
      if (item.session) {
        loadedSession = {
          ...item.session,
          running: false,
          hasLogRunningSignal: false
        }
        delete loadedSession.openTurnStartedAt
        delete loadedSession.openTurnIndex
      }
      const entry: PersistedSessionEntry = {
        key: item.key,
        source: item.source,
        ...(typeof item.filePathOrId === 'string' && item.filePathOrId
          ? { filePathOrId: item.filePathOrId }
          : {}),
        size: item.size,
        mtimeMs: Math.round(item.mtimeMs),
        auxSig: item.auxSig,
        ...(item.compacted ? { compacted: true } : {}),
        session: loadedSession,
        lastUsedAt:
          typeof item.lastUsedAt === 'number' && Number.isFinite(item.lastUsedAt)
            ? item.lastUsedAt
            : 0
      }
      this.entries.set(entry.key, entry)
      if (entry.compacted && entry.session?.key) {
        this.compactedSessionKeys.set(entry.session.key, entry.key)
      }
    }
  }

  loadFromStorage(raw: unknown): boolean {
    this.clearEpoch++
    this.entries.clear()
    this.compactedSessionKeys.clear()
    this.savedVersion = this.mutationVersion
    this.persistedChunkCount = 0
    this.hadLegacyBlob = false
    this.storageStateKnown = false
    const parsed = parseStoredJsonPayload(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    const blob = parsed as Record<string, unknown>
    if (blob.version !== PERSISTENT_SESSION_CACHE_VERSION) return false
    if (!Array.isArray(blob.entries)) return false
    this.hydrateEntryList(blob.entries)
    return true
  }

  /**
   * Loads sharded cache from `cache.sessionSummaries.v1.meta` + `p0..p{N-1}` in parallel.
   * Supports both plain JSON objects and JSON-encoded string payloads.
   * Falls back cleanly to legacy single-key `cache.sessionSummaries.v1` when `.meta` is absent.
   * Never throws on corrupt or partial data.
   */
  async loadShardedFromStorage(storage: PersistentCacheStorageLike): Promise<boolean> {
    const startEpoch = this.clearEpoch
    let rawMeta: unknown
    try {
      rawMeta = await storage.get(PERSISTENT_SESSION_CACHE_META_KEY)
    } catch {
      return false
    }
    if (this.clearEpoch !== startEpoch) return false

    if (rawMeta != null) {
      const parsedMeta = parseStoredJsonPayload(rawMeta)
      if (!isValidPersistedMeta(parsedMeta)) {
        this.clear()
        return false
      }
      const chunkCount = parsedMeta.chunkCount
      if (chunkCount === 0) {
        this.clear()
        this.persistedChunkCount = 0
        this.storageStateKnown = true
        return true
      }

      const rawChunks = await Promise.all(
        Array.from({ length: chunkCount }, (_, i) =>
          storage.get(getPersistentSessionCacheChunkKey(i)).catch(() => null)
        )
      )
      if (this.clearEpoch !== startEpoch) return false

      this.clearEpoch++
      this.entries.clear()
      this.compactedSessionKeys.clear()
      this.savedVersion = this.mutationVersion
      this.persistedChunkCount = chunkCount
      this.hadLegacyBlob = false
      this.storageStateKnown = true

      let validChunks = 0
      const expectedSnapshotId = parsedMeta.snapshotId
      for (const rawChunk of rawChunks) {
        const parsedChunk = parseStoredJsonPayload(rawChunk)
        if (!isValidPersistedChunk(parsedChunk)) continue
        if (parsedChunk.snapshotId !== expectedSnapshotId) continue
        validChunks++
        this.hydrateEntryList(parsedChunk.entries)
        if (this.entries.size >= this.maxEntries) break
      }
      return validChunks > 0
    }

    // Legacy fallback when `.meta` is absent
    let rawLegacy: unknown
    try {
      rawLegacy = await storage.get(PERSISTENT_SESSION_CACHE_STORAGE_KEY)
    } catch {
      return false
    }
    if (this.clearEpoch !== startEpoch) return false
    if (rawLegacy == null) {
      this.persistedChunkCount = 0
      this.hadLegacyBlob = false
      this.storageStateKnown = true
      return false
    }
    const ok = this.loadFromStorage(rawLegacy)
    if (ok) {
      this.hadLegacyBlob = true
      this.persistedChunkCount = 0
      this.storageStateKnown = true
    }
    return ok
  }

  get(
    source: AgentSource,
    filePathOrId: string,
    size: number,
    mtimeMs: number,
    auxSig = '',
    opts?: PersistentCacheLookupOptions
  ): PersistentCacheLookupResult {
    const key = makeCacheKey(source, filePathOrId)
    const entry = this.entries.get(key)
    if (!entry) return { hit: false }
    const roundedMtime = Math.round(mtimeMs)
    if (entry.size !== size || entry.mtimeMs !== roundedMtime || entry.auxSig !== auxSig) {
      return { hit: false }
    }
    if (opts?.requireFullTurns && entry.compacted) {
      return { hit: false }
    }
    entry.lastUsedAt = Date.now()
    if (!entry.session) {
      return { hit: true, session: null, compacted: false }
    }
    const copy = cloneSessionMetrics(entry.session, opts?.running ?? false)!
    copy.hasLogRunningSignal = false
    delete copy.openTurnStartedAt
    delete copy.openTurnIndex
    if (entry.compacted) {
      if (!entry.filePathOrId && filePathOrId) entry.filePathOrId = filePathOrId
      this.compactedSessionKeys.set(copy.key, key)
    }
    return { hit: true, session: copy, compacted: Boolean(entry.compacted) }
  }

  set(
    source: AgentSource,
    filePathOrId: string,
    size: number,
    mtimeMs: number,
    auxSig: string,
    session: SessionMetrics | null,
    nowMs = Date.now()
  ): boolean {
    if (!Number.isFinite(size) || size < 0 || !Number.isFinite(mtimeMs) || mtimeMs < 0) {
      return false
    }
    // Never persist actively streaming or freshly modified files (< minAgeMs old)
    if (mtimeMs > 0 && nowMs - mtimeMs < this.minAgeMs) {
      return false
    }
    if (session && (session.running || session.hasLogRunningSignal)) {
      return false
    }

    const key = makeCacheKey(source, filePathOrId)
    const roundedMtime = Math.round(mtimeMs)
    const prev = this.entries.get(key)
    if (
      prev &&
      !prev.compacted &&
      prev.size === size &&
      prev.mtimeMs === roundedMtime &&
      prev.auxSig === auxSig &&
      ((prev.session === null && session === null) ||
        (prev.session !== null && session !== null && prev.session.updatedAt === session.updatedAt))
    ) {
      prev.lastUsedAt = nowMs
      return false
    }

    let storedSession: SessionMetrics | null = null
    if (session) {
      storedSession = cloneSessionMetrics(session, false)!
      storedSession.hasLogRunningSignal = false
      delete storedSession.openTurnStartedAt
      delete storedSession.openTurnIndex
      this.compactedSessionKeys.delete(storedSession.key)
    }

    this.entries.set(key, {
      key,
      source,
      filePathOrId,
      size,
      mtimeMs: roundedMtime,
      auxSig,
      session: storedSession,
      lastUsedAt: nowMs
    })

    if (this.entries.size > this.maxEntries * 1.25) {
      this.evictOldest()
    }
    this.mutationVersion++
    return true
  }

  invalidate(source: AgentSource, filePathOrId: string): void {
    const key = makeCacheKey(source, filePathOrId)
    const prev = this.entries.get(key)
    if (prev) {
      if (prev.session?.key) this.compactedSessionKeys.delete(prev.session.key)
      this.entries.delete(key)
      this.mutationVersion++
    }
  }

  private evictOldest(): void {
    if (this.entries.size <= this.maxEntries) return
    const sorted = [...this.entries.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    this.entries.clear()
    this.compactedSessionKeys.clear()
    for (const item of sorted.slice(0, this.maxEntries)) {
      this.entries.set(item.key, item)
      if (item.compacted && item.session?.key) {
        this.compactedSessionKeys.set(item.session.key, item.key)
      }
    }
  }

  private getSortedEntries(): PersistedSessionEntry[] {
    return [...this.entries.values()].sort((a, b) => {
      const ta = a.session?.updatedAt || a.mtimeMs || a.lastUsedAt
      const tb = b.session?.updatedAt || b.mtimeMs || b.lastUsedAt
      if (tb !== ta) return tb - ta
      return b.lastUsedAt - a.lastUsedAt
    })
  }

  private prepareEntryForStorage(
    entry: PersistedSessionEntry,
    keepFullTurnsKeys?: ReadonlySet<string>,
    forceCompact = false
  ): PersistedSessionEntry {
    if (!entry.session) {
      return {
        key: entry.key,
        source: entry.source,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        auxSig: entry.auxSig,
        session: null,
        lastUsedAt: entry.lastUsedAt
      }
    }
    const keepFull = !forceCompact && Boolean(keepFullTurnsKeys?.has(entry.session.key))
    if (keepFull && !entry.compacted) {
      return {
        key: entry.key,
        source: entry.source,
        ...(entry.filePathOrId ? { filePathOrId: entry.filePathOrId } : {}),
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        auxSig: entry.auxSig,
        session: entry.session,
        lastUsedAt: entry.lastUsedAt
      }
    }
    const { session: compactedSess, compacted } = compactSessionForStorage(entry.session)
    const isCompacted = Boolean(entry.compacted || compacted)
    return {
      key: entry.key,
      source: entry.source,
      ...(entry.filePathOrId ? { filePathOrId: entry.filePathOrId } : {}),
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      auxSig: entry.auxSig,
      ...(isCompacted ? { compacted: true } : {}),
      session: compactedSess,
      lastUsedAt: entry.lastUsedAt
    }
  }

  /**
   * Produces a bounded, storage-ready snapshot. Sessions not in `keepFullTurnsKeys`
   * have `turns` compacted to `turns.slice(0, 1)` while preserving all aggregate totals,
   * `usageBuckets`, `unattributedUsage`, `latestTurn`, `latestContext`, and runtime metrics.
   */
  serializeForStorage(keepFullTurnsKeys?: ReadonlySet<string>): PersistedSessionCacheBlob {
    const sorted = this.getSortedEntries()
    const out: PersistedSessionEntry[] = []
    let estBytes = 64

    for (const entry of sorted) {
      if (out.length >= this.maxEntries) break
      const prepared = this.prepareEntryForStorage(entry, keepFullTurnsKeys)
      const itemBytes = Buffer.byteLength(JSON.stringify(prepared), 'utf8') + 2
      if (estBytes + itemBytes > this.maxBytes && out.length > 0) {
        break
      }
      estBytes += itemBytes
      out.push(prepared)
    }

    return sanitizeJsonValue({
      version: PERSISTENT_SESSION_CACHE_VERSION,
      savedAt: Date.now(),
      entries: out
    })
  }

  /**
   * Serializes cache entries into strictly bounded, pure-JSON chunks (`<= maxChunkBytes` each,
   * total `<= maxBytes` across manifest + all chunks, at most `maxChunks` chunks).
   * Strips all `undefined` own properties and non-finite numbers so payloads strictly satisfy
   * Orca's Zod `z.json()` `storage.set` validation.
   * Stamps a shared `snapshotId` into `.meta` and every chunk so partial overwrites
   * can never produce mixed-generation reads.
   * Compacts or drops any individual entry that exceeds `maxChunkBytes`.
   */
  serializeShardedForStorage(
    keepFullTurnsKeys?: ReadonlySet<string>
  ): SerializedShardedSessionCache {
    const savedAt = Date.now()
    const snapshotId = createSnapshotId(savedAt)
    const snapshotIdJson = JSON.stringify(snapshotId)
    const chunkPrefix = `{"version":${PERSISTENT_SESSION_CACHE_VERSION},"snapshotId":${snapshotIdJson},"entries":[`
    const chunkSuffix = ']}'
    const chunkWrapperBytes = Buffer.byteLength(`${chunkPrefix}${chunkSuffix}`, 'utf8')
    const sorted = this.getSortedEntries()
    const chunks: PersistedSessionCacheChunk[] = []
    let currentEntryJsons: string[] = []
    let currentChunkBytes = 0
    let entryCount = 0
    let reservedTotalBytes = META_RESERVE_BYTES
    let chunkBytesTotal = 0

    const flushCurrentChunk = () => {
      if (currentEntryJsons.length === 0) return
      const chunkJson = `${chunkPrefix}${currentEntryJsons.join(',')}${chunkSuffix}`
      chunks.push(JSON.parse(chunkJson) as PersistedSessionCacheChunk)
      currentEntryJsons = []
    }

    for (const entry of sorted) {
      if (entryCount >= this.maxEntries) break
      let prepared = this.prepareEntryForStorage(entry, keepFullTurnsKeys, false)
      let itemJson = JSON.stringify(prepared)
      let itemBytes = Buffer.byteLength(itemJson, 'utf8')

      // Guard against any single oversized entry: compact first, then drop if still too big
      if (chunkWrapperBytes + itemBytes > this.maxChunkBytes) {
        if (entry.session && !prepared.compacted) {
          prepared = this.prepareEntryForStorage(entry, keepFullTurnsKeys, true)
          itemJson = JSON.stringify(prepared)
          itemBytes = Buffer.byteLength(itemJson, 'utf8')
        }
        if (chunkWrapperBytes + itemBytes > this.maxChunkBytes) {
          continue
        }
      }

      if (currentEntryJsons.length === 0) {
        const needed = chunkWrapperBytes + itemBytes
        if (reservedTotalBytes + needed > this.maxBytes) break
        currentEntryJsons.push(itemJson)
        currentChunkBytes = needed
        reservedTotalBytes += needed
        chunkBytesTotal += needed
        entryCount++
      } else if (currentChunkBytes + 1 + itemBytes <= this.maxChunkBytes) {
        if (reservedTotalBytes + 1 + itemBytes > this.maxBytes) break
        currentEntryJsons.push(itemJson)
        currentChunkBytes += 1 + itemBytes
        reservedTotalBytes += 1 + itemBytes
        chunkBytesTotal += 1 + itemBytes
        entryCount++
      } else {
        if (chunks.length + 1 >= this.maxChunks) break
        const needed = chunkWrapperBytes + itemBytes
        if (reservedTotalBytes + needed > this.maxBytes) break
        flushCurrentChunk()
        currentEntryJsons = [itemJson]
        currentChunkBytes = needed
        reservedTotalBytes += needed
        chunkBytesTotal += needed
        entryCount++
      }
    }

    flushCurrentChunk()

    const meta: PersistedSessionCacheMeta = sanitizeJsonValue({
      version: PERSISTENT_SESSION_CACHE_VERSION,
      snapshotId,
      savedAt,
      chunkCount: chunks.length,
      entryCount
    })
    const metaBytes = Buffer.byteLength(JSON.stringify(meta), 'utf8')
    return {
      meta,
      chunks,
      totalBytes: metaBytes + chunkBytesTotal
    }
  }

  /**
   * Captures a pre-serialized snapshot alongside current storage cleanup metadata
   * synchronously (safe to commit later during bounded shutdown after `clear()`).
   */
  captureShardedSnapshot(keepFullTurnsKeys?: ReadonlySet<string>): {
    serialized: SerializedShardedSessionCache
    startGen: number
    resetEpoch: number
    hadLegacy: boolean
    prevCount: number
    stateKnown: boolean
  } {
    return {
      serialized: this.serializeShardedForStorage(keepFullTurnsKeys),
      startGen: this.mutationVersion,
      resetEpoch: this.clearEpoch,
      hadLegacy: this.hadLegacyBlob,
      prevCount: this.persistedChunkCount,
      stateKnown: this.storageStateKnown
    }
  }

  /**
   * Commits a previously captured sharded snapshot to storage (chunks first, then `.meta`,
   * then clean-generation update and best-effort stale/legacy key cleanup).
   */
  async commitCapturedShardedSnapshot(
    storage: PersistentCacheStorageLike,
    captured: {
      serialized: SerializedShardedSessionCache
      startGen: number
      resetEpoch: number
      hadLegacy: boolean
      prevCount: number
      stateKnown: boolean
    }
  ): Promise<SerializedShardedSessionCache> {
    const { serialized, startGen, resetEpoch, hadLegacy, stateKnown } = captured
    let prevCount = captured.prevCount
    const { meta, chunks } = serialized

    if (!stateKnown && typeof storage.get === 'function') {
      try {
        const existingMeta = parseStoredJsonPayload(
          await storage.get(PERSISTENT_SESSION_CACHE_META_KEY)
        )
        if (isValidPersistedMeta(existingMeta)) {
          prevCount = Math.max(prevCount, existingMeta.chunkCount)
        }
      } catch {
        /* ignore pre-read failure */
      }
    }

    // 1. Write all new chunk keys FIRST (defensively sanitized as pure JsonValue)
    if (chunks.length > 0) {
      await Promise.all(
        chunks.map((chunk, idx) =>
          storage.set(getPersistentSessionCacheChunkKey(idx), sanitizeJsonValue(chunk))
        )
      )
    }

    // 2. Write manifest ONLY after all chunks succeeded
    await storage.set(PERSISTENT_SESSION_CACHE_META_KEY, sanitizeJsonValue(meta))

    // 3. Mark clean ONLY after all writes succeeded and only if no newer mutation occurred
    if (this.clearEpoch === resetEpoch) {
      this.persistedChunkCount = chunks.length
      this.storageStateKnown = true
      this.markClean(startGen)
    }

    // 4. Clean up obsolete old chunks and legacy single-key blob (best-effort)
    const staleKeys = new Set<string>()
    for (let i = chunks.length; i < prevCount; i++) {
      staleKeys.add(getPersistentSessionCacheChunkKey(i))
    }
    if (hadLegacy) {
      staleKeys.add(PERSISTENT_SESSION_CACHE_STORAGE_KEY)
    }
    if (typeof storage.keys === 'function') {
      try {
        const existingKeys = await storage.keys()
        if (Array.isArray(existingKeys)) {
          const chunkPrefix = `${PERSISTENT_SESSION_CACHE_STORAGE_KEY}.p`
          for (const key of existingKeys) {
            if (key === PERSISTENT_SESSION_CACHE_STORAGE_KEY) {
              staleKeys.add(key)
            } else if (typeof key === 'string' && key.startsWith(chunkPrefix)) {
              const idxStr = key.slice(chunkPrefix.length)
              if (/^\d+$/.test(idxStr)) {
                const idx = Number(idxStr)
                if (idx >= chunks.length) staleKeys.add(key)
              }
            }
          }
        }
      } catch {
        /* ignore key listing failure */
      }
    }

    if (staleKeys.size > 0) {
      await Promise.all(
        [...staleKeys].map(async (key) => {
          try {
            if (typeof storage.delete === 'function') {
              await storage.delete(key)
            } else {
              await storage.set(key, null)
            }
            if (
              key === PERSISTENT_SESSION_CACHE_STORAGE_KEY &&
              this.clearEpoch === resetEpoch
            ) {
              this.hadLegacyBlob = false
            }
          } catch {
            /* best-effort cleanup */
          }
        })
      )
    }

    return serialized
  }

  /**
   * Atomically saves sharded cache chunks (`p0..p{N-1}`) FIRST, then writes `.meta`,
   * marks clean ONLY after all writes succeed (and only if no newer mutation occurred
   * mid-flush), and finally cleans up obsolete chunks and legacy single-key blob.
   */
  async saveShardedToStorage(
    storage: PersistentCacheStorageLike,
    keepFullTurnsKeys?: ReadonlySet<string>
  ): Promise<SerializedShardedSessionCache> {
    // Capture snapshot and generation synchronously before any await
    const captured = this.captureShardedSnapshot(keepFullTurnsKeys)
    return this.commitCapturedShardedSnapshot(storage, captured)
  }
}

export const persistentSessionCache = new PersistentSessionCache()
