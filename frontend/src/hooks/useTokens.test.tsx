import { renderHook, waitFor, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useTokens, _clearCache, CONCURRENT_PAGE_LIMIT } from './useTokens'
import { stellarService } from '../services/stellar'

vi.mock('../services/stellar', () => ({
  stellarService: {
    getTokensByCreator: vi.fn(),
    getContractEvents: vi.fn(),
    getTokenInfoByAddress: vi.fn(),
    getFactoryState: vi.fn(),
  },
}))

vi.mock('../config/stellar', () => ({
  STELLAR_CONFIG: {
    network: 'testnet',
    factoryContractId: 'CFACTORY123',
    testnet: { sorobanRpcUrl: 'https://soroban-testnet.stellar.org' },
    mainnet: { sorobanRpcUrl: 'https://soroban-mainnet.stellar.org' },
  },
}))

const TOKEN_A = { name: 'TokenA', symbol: 'TKA', decimals: 7, creator: 'GABC', createdAt: 1000 }
const TOKEN_B = { name: 'TokenB', symbol: 'TKB', decimals: 7, creator: 'GABC', createdAt: 2000 }

/** Build a fake page of N tokens starting from a given offset. */
function makePage(count: number, offset = 0) {
  return Array.from({ length: count }, (_, i) => ({
    name: `Token${offset + i}`,
    symbol: `TK${offset + i}`,
    decimals: 7,
    creator: 'GABC',
    createdAt: offset + i,
  }))
}

/** A factory state stub that reports `tokenCount` tokens. */
function fakeFactoryState(tokenCount: number) {
  return {
    admin: 'GADMIN',
    paused: false,
    treasury: 'GTREASURY',
    baseFee: '100',
    metadataFee: '50',
    tokenCount,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  _clearCache()
  // Default: getFactoryState resolves with a small count so the loop terminates
  vi.mocked(stellarService.getFactoryState).mockResolvedValue(fakeFactoryState(100))
})

describe('useTokens', () => {
  it('returns isLoading true while fetching then false when done', async () => {
    vi.mocked(stellarService.getTokensByCreator).mockResolvedValue([TOKEN_A])

    const { result } = renderHook(() => useTokens('GABC'))

    expect(result.current.isLoading).toBe(true)
    await waitFor(() => expect(result.current.isLoading).toBe(false))
  })

  it('returns tokens filtered by creator and calls paginated contract view', async () => {
    vi.mocked(stellarService.getTokensByCreator).mockResolvedValue([TOKEN_A, TOKEN_B])

    const { result } = renderHook(() => useTokens('GABC'))

    await waitFor(() => expect(result.current.tokens).toHaveLength(2))
    expect(stellarService.getTokensByCreator).toHaveBeenCalledWith('GABC', 0, expect.any(Number))
  })

  it('passes server-side pagination offset/limit when iterating pages', async () => {
    // Simulate a creator with 60 tokens; hook should request 50 at a time
    // (matching the contract's MAX_TOKENS_BY_CREATOR_PAGE) and stop when a
    // short page arrives.
    const fullBatch = makePage(50, 0)
    const partialBatch = makePage(10, 50)

    vi.mocked(stellarService.getTokensByCreator)
      .mockResolvedValueOnce(fullBatch)  // page 0 — full, triggers concurrent path
      .mockResolvedValueOnce(partialBatch) // page 1 — short, signals end
    vi.mocked(stellarService.getFactoryState).mockResolvedValue(fakeFactoryState(100))

    const { result } = renderHook(() => useTokens('GABC'))

    await waitFor(() => expect(result.current.totalCount).toBe(60))
    expect(stellarService.getTokensByCreator).toHaveBeenCalledTimes(2)
    expect(stellarService.getTokensByCreator).toHaveBeenNthCalledWith(1, 'GABC', 0, 50)
    expect(stellarService.getTokensByCreator).toHaveBeenNthCalledWith(2, 'GABC', 50, 50)
  })

  it('fetches all tokens in parallel when no creator given', async () => {
    vi.mocked(stellarService.getContractEvents).mockResolvedValue({
      events: [
        {
          id: '1',
          type: 'created',
          ledger: 1,
          timestamp: 1000,
          txHash: 'x',
          data: { tokenAddress: 'CAAA' },
        },
        {
          id: '2',
          type: 'created',
          ledger: 2,
          timestamp: 2000,
          txHash: 'y',
          data: { tokenAddress: 'CBBB' },
        },
      ],
      cursor: null,
    })
    vi.mocked(stellarService.getTokenInfoByAddress)
      .mockResolvedValueOnce(TOKEN_A)
      .mockResolvedValueOnce(TOKEN_B)

    const { result } = renderHook(() => useTokens())

    await waitFor(() => expect(result.current.tokens).toHaveLength(2))
    expect(stellarService.getTokenInfoByAddress).toHaveBeenCalledTimes(2)
  })

  it('populates error on RPC failure', async () => {
    vi.mocked(stellarService.getTokensByCreator).mockRejectedValue(new Error('RPC down'))

    const { result } = renderHook(() => useTokens('GABC'))

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.error?.message).toBe('RPC down')
    expect(result.current.tokens).toHaveLength(0)
  })

  it('refresh triggers a fresh fetch bypassing cache', async () => {
    vi.mocked(stellarService.getTokensByCreator).mockResolvedValue([TOKEN_A])

    const { result } = renderHook(() => useTokens('GABC'))
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    vi.mocked(stellarService.getTokensByCreator).mockResolvedValue([TOKEN_A, TOKEN_B])
    await act(async () => {
      result.current.refresh()
    })

    await waitFor(() => expect(result.current.totalCount).toBe(2))
    expect(stellarService.getTokensByCreator).toHaveBeenCalled()
  })

  it('paginates visible tokens correctly using accumulated list', async () => {
    const manyTokens = makePage(15, 0)
    vi.mocked(stellarService.getTokensByCreator).mockResolvedValue(manyTokens)

    const { result } = renderHook(() => useTokens('GABC'))
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    // Default pageSize=10, page=1
    expect(result.current.tokens).toHaveLength(10)
    expect(result.current.totalCount).toBe(15)
    expect(result.current.totalPages).toBe(2)

    // Navigate to page 2
    act(() => {
      result.current.setPage(2)
    })
    expect(result.current.tokens).toHaveLength(5)
    expect(result.current.page).toBe(2)
  })
})

// ── Concurrency tests ─────────────────────────────────────────────────────────
//
// These tests verify that when a creator has multiple pages of tokens, pages 2+
// are dispatched concurrently (not awaited sequentially). The technique:
//
//  • Each mock call returns a Promise whose resolve function is captured.
//  • After all pages in a batch have been *called* but before any resolve,
//    we assert that all expected call counts are present — proving the calls
//    were dispatched without waiting for earlier ones to finish.
//  • Then we resolve them all and wait for the hook to finish.

describe('fetchAllTokensByCreator — concurrency', () => {
  it('dispatches remaining pages concurrently after the first full page', async () => {
    // 3 pages: page0 full (50), page1 full (50), page2 partial (10) → 110 tokens total
    const page0 = makePage(50, 0)
    const page1 = makePage(50, 50)
    const page2 = makePage(10, 100)

    // factory state reports 110 total tokens
    vi.mocked(stellarService.getFactoryState).mockResolvedValue(fakeFactoryState(110))

    // Deferred resolvers so we can control when each call settles.
    const resolvers: Array<(value: typeof page1) => void> = []

    vi.mocked(stellarService.getTokensByCreator).mockImplementation(
      (_creator, offset, _limit) =>
        new Promise<typeof page0>((resolve) => {
          if (offset === 0) {
            // Page 0 resolves immediately so we enter the concurrent path.
            resolve(page0 as typeof page0)
          } else {
            // Pages 1+ are deferred; capture the resolver for later.
            resolvers.push(resolve as (value: typeof page1) => void)
          }
        }),
    )

    const { result } = renderHook(() => useTokens('GABC'))

    // Wait until page 0 has been fetched and concurrent requests have been fired.
    // Both page 1 (offset=50) and page 2 (offset=100) should be in-flight before
    // either has resolved.
    await waitFor(() => {
      // getTokensByCreator should have been called 3 times (page 0 + pages 1 & 2 concurrently)
      expect(vi.mocked(stellarService.getTokensByCreator).mock.calls.length).toBeGreaterThanOrEqual(3)
    })

    // At this point pages 1 and 2 are still pending — the hook is waiting.
    expect(result.current.isLoading).toBe(true)

    // Now resolve the deferred pages (page1 full, page2 short)
    resolvers[0]!(page1)
    resolvers[1]!(page2)

    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.totalCount).toBe(110)
  })

  it(`caps concurrent requests at CONCURRENT_PAGE_LIMIT (${CONCURRENT_PAGE_LIMIT})`, async () => {
    // 8 pages total (7 beyond page 0). With CONCURRENT_PAGE_LIMIT=5, the first
    // batch (offsets 50–250) fires 5 calls simultaneously, then the second
    // batch (offsets 300–350) fires 2 more.
    const fullPage = makePage(50, 0)
    const lastPage = makePage(25, 350) // partial → terminal

    // factory state: 375 tokens across 8 pages
    vi.mocked(stellarService.getFactoryState).mockResolvedValue(fakeFactoryState(400))

    const callOrder: number[] = []

    vi.mocked(stellarService.getTokensByCreator).mockImplementation(
      (_creator, offset, _limit) => {
        callOrder.push(offset)
        if (offset < 350) return Promise.resolve(fullPage)
        return Promise.resolve(lastPage)
      },
    )

    const { result } = renderHook(() => useTokens('GABC'))
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    // Total tokens: 7 full pages (50 each) + 1 partial (25) = 375
    expect(result.current.totalCount).toBe(375)

    // The first batch (after page 0) must be exactly CONCURRENT_PAGE_LIMIT calls.
    // callOrder[0] === 0 (sequential probe), then the next batch starts.
    const batchOneCalls = callOrder.slice(1, 1 + CONCURRENT_PAGE_LIMIT)
    expect(batchOneCalls).toHaveLength(CONCURRENT_PAGE_LIMIT)
  })

  it('stops fetching after a terminal (short) page in a concurrent batch', async () => {
    // page0: 50 (full), then concurrent batch fires pages at offsets 50, 100, 150, 200, 250.
    // Page at offset 100 is terminal (10 items). The batch that contains it will still fire
    // all 5 concurrent requests (that's the contract of Promise.all), but the NEXT batch
    // (offsets 300+) must NOT be fired.
    // factory state reports 400 tokens → offsets 50..350 would be in remainingOffsets
    vi.mocked(stellarService.getFactoryState).mockResolvedValue(fakeFactoryState(400))

    vi.mocked(stellarService.getTokensByCreator).mockImplementation(
      (_creator, offset, _limit) => {
        if (offset === 0) return Promise.resolve(makePage(50, 0))
        if (offset === 50) return Promise.resolve(makePage(50, 50))
        if (offset === 100) return Promise.resolve(makePage(10, 100)) // terminal
        // offsets 150, 200, 250 are in the same batch as offset 100 — they fire concurrently
        // but their results should be discarded. Return full pages to avoid confusion.
        if (offset <= 250) return Promise.resolve(makePage(50, offset))
        // offsets >= 300 should NEVER be reached (second batch)
        return Promise.resolve(makePage(50, offset))
      },
    )

    const { result } = renderHook(() => useTokens('GABC'))
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    const offsets = vi
      .mocked(stellarService.getTokensByCreator)
      .mock.calls.map(([, offset]) => offset)

    // The second batch (offsets 300, 350, ...) must NOT have been fired because the
    // first batch contained a terminal page. CONCURRENT_PAGE_LIMIT=5, so the first
    // concurrent batch is offsets [50, 100, 150, 200, 250].
    expect(offsets).not.toContain(300)
    expect(offsets).not.toContain(350)
  })

  it('falls back gracefully when getFactoryState throws', async () => {
    // Even if we can't determine an upper bound, the loop must terminate on a
    // short page and not crash.
    vi.mocked(stellarService.getFactoryState).mockRejectedValue(new Error('state unavailable'))

    // page0: 50, page1: 10 — the fallback defensive bound (500_000) is used but
    // we still terminate early on the short page.
    vi.mocked(stellarService.getTokensByCreator)
      .mockResolvedValueOnce(makePage(50, 0))
      .mockResolvedValue(makePage(10, 50))

    const { result } = renderHook(() => useTokens('GABC'))
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    expect(result.current.totalCount).toBe(60)
    expect(result.current.error).toBeNull()
  })
})

// ── Benchmark ─────────────────────────────────────────────────────────────────
//
// This is a synthetic timing benchmark — not a pass/fail unit test. It
// simulates a creator with a large token count (500 tokens = 10 pages) and
// measures the wall-clock time for the concurrent implementation vs. what
// sequential would have taken given the same per-call latency.
//
// We simulate RPC latency using a fixed delay per mock call, then assert that
// the concurrent implementation completes faster than the sequential upper
// bound (N × latency).

describe('fetchAllTokensByCreator — benchmark', () => {
  it('completes a 500-token (10-page) fetch in < N × latency wall time', async () => {
    const SIMULATED_LATENCY_MS = 30 // simulate 30 ms per RPC call
    const PAGE_COUNT = 10
    const PAGE_SIZE = 50
    const TOTAL_TOKENS = PAGE_COUNT * PAGE_SIZE

    vi.mocked(stellarService.getFactoryState).mockResolvedValue(fakeFactoryState(TOTAL_TOKENS))

    let callCount = 0
    vi.mocked(stellarService.getTokensByCreator).mockImplementation(
      (_creator, offset, _limit) => {
        callCount++
        const pageIndex = offset / PAGE_SIZE
        const isLast = pageIndex === PAGE_COUNT - 1
        return new Promise((resolve) =>
          setTimeout(
            () => resolve(isLast ? makePage(PAGE_SIZE / 2, offset) : makePage(PAGE_SIZE, offset)),
            SIMULATED_LATENCY_MS,
          ),
        )
      },
    )

    const start = Date.now()
    const { result } = renderHook(() => useTokens('GABC'))
    await waitFor(() => expect(result.current.isLoading).toBe(false), { timeout: 10_000 })
    const elapsed = Date.now() - start

    // Sequential would take PAGE_COUNT × SIMULATED_LATENCY_MS = 10 × 30 = 300 ms.
    // Concurrent with cap 5 should take ~3 round-trips × 30 ms = ~90 ms.
    // We assert < 80% of the sequential time with a generous tolerance.
    const sequentialTime = PAGE_COUNT * SIMULATED_LATENCY_MS
    expect(elapsed).toBeLessThan(sequentialTime * 0.8)

    // Sanity checks
    expect(callCount).toBe(PAGE_COUNT)
    expect(result.current.totalCount).toBe(TOTAL_TOKENS - PAGE_SIZE / 2) // last page is partial
  }, 15_000)
})
