import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { stellarService } from '../services/stellar'
import { STELLAR_CONFIG } from '../config/stellar'
import type { TokenInfo } from '../types'

// ── Module-level cache keyed by creator address ('' = all tokens) ─────────────
// Shared across all hook instances — any component mounting within the TTL
// window reuses the same result without an extra network round-trip.

const CACHE_TTL_MS = 30_000

interface CacheEntry {
  tokens: TokenInfo[]
  fetchedAt: number
}

const cache = new Map<string, CacheEntry>()

/** Exposed for testing only */
export function _clearCache() {
  cache.clear()
}

// ── Paginated token fetcher ────────────────────────────────────────────────────
//
// The contract's `get_tokens_by_creator(env, creator, offset, limit)` view
// function caps responses at MAX_TOKENS_BY_CREATOR_PAGE (50) per call to
// avoid exceeding Stellar ledger entry size limits on mainnet.
//
// Strategy:
//  1. Fetch page 0 (offset=0).  If it returns fewer than pageSize items, we
//     are done — no concurrent work needed.
//  2. If page 0 is full we request the factory state to get `tokenCount` as
//     an upper bound, then issue all remaining page requests *concurrently*,
//     capped at CONCURRENCY_LIMIT simultaneous in-flight requests.
//  3. Pages are collected in offset order; we stop accumulating once any page
//     returns fewer items than pageSize (end-of-data sentinel).
//
// Latency model: O(ceil(N/pageSize) / CONCURRENCY_LIMIT) round-trips instead
// of the previous O(N/pageSize) sequential round-trips.

/** Maximum simultaneous getTokensByCreator requests in the concurrent batch. */
export const CONCURRENT_PAGE_LIMIT = 5

async function fetchAllTokensByCreator(creator: string): Promise<TokenInfo[]> {
  if (!STELLAR_CONFIG.factoryContractId) {
    throw new Error('VITE_FACTORY_CONTRACT_ID is not configured')
  }

  // Mirror the contract's per-page cap so successive calls advance correctly.
  const pageSize = 50

  // ── Page 0 (sequential probe) ──────────────────────────────────────────────
  const firstPage = await stellarService.getTokensByCreator(creator, 0, pageSize)

  // Short first page → creator has ≤ pageSize tokens; we're done already.
  if (firstPage.length < pageSize) {
    return firstPage
  }

  // ── Determine upper bound for remaining pages ──────────────────────────────
  // Use the factory's global tokenCount as a loose upper bound. The creator
  // cannot have more tokens than the factory has deployed in total.
  let totalBound = pageSize * 10_000 // defensive fallback
  try {
    const state = await stellarService.getFactoryState()
    if (state.tokenCount > 0) {
      totalBound = state.tokenCount
    }
  } catch {
    // If getFactoryState fails, fall back to the defensive bound and proceed.
  }

  // Compute remaining offsets: page 0 is already done, start from pageSize.
  const remainingOffsets: number[] = []
  for (let offset = pageSize; offset < totalBound; offset += pageSize) {
    remainingOffsets.push(offset)
  }

  // ── Concurrent fetch with capped concurrency ───────────────────────────────
  // Fetch `CONCURRENT_PAGE_LIMIT` pages at a time. We stop early as soon as
  // any batch contains a short (terminal) page so we don't over-fetch.

  // Results indexed by page position so we can maintain order.
  const pagesMap = new Map<number, TokenInfo[]>()
  pagesMap.set(0, firstPage)

  let earlyTermination = false

  for (let i = 0; i < remainingOffsets.length && !earlyTermination; i += CONCURRENT_PAGE_LIMIT) {
    const batch = remainingOffsets.slice(i, i + CONCURRENT_PAGE_LIMIT)

    const batchResults = await Promise.all(
      batch.map((offset) => stellarService.getTokensByCreator(creator, offset, pageSize)),
    )

    for (let j = 0; j < batch.length; j++) {
      const offset = batch[j]!
      const page = batchResults[j]!
      pagesMap.set(offset, page)
      if (page.length < pageSize) {
        // This page is the last one; discard any offsets beyond it.
        earlyTermination = true
        break
      }
    }
  }

  // Reassemble pages in ascending offset order.
  const collected: TokenInfo[] = []
  const sortedOffsets = [...pagesMap.keys()].sort((a, b) => a - b)
  for (const offset of sortedOffsets) {
    collected.push(...pagesMap.get(offset)!)
  }

  return collected
}

// ── Types ─────────────────────────────────────────────────────────────────────

export interface UseTokensResult {
  /** Tokens for the current page (1-based) */
  tokens: TokenInfo[]
  /**
   * Accumulated tokens across all fetched pages. Kept on the result shape
   * for backward-compatibility with code that consumed the previous client-
   * side pagination API; in the new server-paginated implementation this is
   * the same value backing `tokens`.
   */
  allTokens: TokenInfo[]
  isLoading: boolean
  error: Error | null
  /** Current 1-based page number */
  page: number
  pageSize: number
  totalCount: number
  totalPages: number
  setPage: (page: number) => void
  setPageSize: (size: number) => void
  /** Bypass cache and re-fetch from the contract */
  refresh: () => void
}

// ── Hook ──────────────────────────────────────────────────────────────────────

export function useTokens(creator?: string): UseTokensResult {
  const cacheKey = creator ?? ''

  const [tokens, setTokens] = useState<TokenInfo[]>(() => cache.get(cacheKey)?.tokens ?? [])
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [page, setPageRaw] = useState(1)
  const [pageSize, setPageSizeRaw] = useState(10)

  // Prevent duplicate in-flight requests when multiple components mount at once
  const fetchingRef = useRef(false)

  const load = useCallback(
    async (bypassCache: boolean) => {
      const now = Date.now()
      const hit = cache.get(cacheKey)

      if (!bypassCache && hit && now - hit.fetchedAt < CACHE_TTL_MS) {
        setTokens(hit.tokens)
        return
      }

      if (fetchingRef.current) return
      fetchingRef.current = true

      setIsLoading(true)
      setError(null)

      try {
        let result: TokenInfo[]
        if (creator) {
          result = await fetchAllTokensByCreator(creator)
        } else {
          result = await fetchAllTokens()
        }
        cache.set(cacheKey, { tokens: result, fetchedAt: Date.now() })
        setTokens(result)
        // Reset to first page whenever data is refreshed
        setPageRaw(1)
      } catch (err) {
        setError(err instanceof Error ? err : new Error(String(err)))
      } finally {
        setIsLoading(false)
        fetchingRef.current = false
      }
    },
    [cacheKey, creator],
  )

  useEffect(() => {
    load(false)
  }, [load])

  const refresh = useCallback(() => load(true), [load])

  const totalCount = tokens.length
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize))

  const setPage = useCallback(
    (p: number) => setPageRaw(Math.min(Math.max(1, p), totalPages)),
    [totalPages],
  )

  const setPageSize = useCallback((size: number) => {
    setPageSizeRaw(Math.max(1, size))
    setPageRaw(1)
  }, [])

  // Slice the accumulated list to the current page. Because the contract call
  // is paginated server-side via offset/limit but the hook iterates fully to
  // populate this list, page navigation stays cheap and snappy.
  const visible = useMemo(() => {
    const start = (page - 1) * pageSize
    return tokens.slice(start, start + pageSize)
  }, [tokens, page, pageSize])

  return {
    tokens: visible,
    allTokens: tokens,
    isLoading,
    error,
    page,
    pageSize,
    totalCount,
    totalPages,
    setPage,
    setPageSize,
    refresh,
  }
}

// ── Fallback "all tokens" fetcher (kept from the original hook) ──────────────

async function fetchAllTokens(): Promise<TokenInfo[]> {
  const contractId = STELLAR_CONFIG.factoryContractId
  if (!contractId) throw new Error('VITE_FACTORY_CONTRACT_ID is not configured')

  const { events } = await stellarService.getContractEvents(contractId, 100)
  const addresses = [
    ...new Set(
      events
        .filter((e) => e.type === 'created')
        .map((e) => e.data.tokenAddress)
        .filter((addr): addr is string => !!addr),
    ),
  ]

  const results = await Promise.allSettled(
    addresses.map((addr) => stellarService.getTokenInfoByAddress(addr)),
  )

  return results
    .filter((r): r is PromiseFulfilledResult<TokenInfo> => r.status === 'fulfilled')
    .map((r) => r.value)
}
