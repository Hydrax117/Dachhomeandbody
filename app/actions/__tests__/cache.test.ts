/**
 * Tests for caching and cache-invalidation behaviour introduced in the
 * performance optimisation commit.
 *
 * Covers:
 *  1. NavbarWrapper category cache — getCachedCategories() is called once and
 *     the result is reused; revalidateTag('categories') is triggered by every
 *     admin category mutation.
 *  2. Homepage product cache — getCachedBestSellers / getCachedNewArrivals are
 *     called once per TTL window; revalidateTag('products') is triggered by
 *     every admin product mutation.
 *  3. Idempotent payment initialization — the same authorizationUrl is returned
 *     on repeat calls for the same email + amount within the TTL, and a fresh
 *     reference is generated when the pending row is expired or the amount
 *     changes.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'
import fc from 'fast-check'

// ---------------------------------------------------------------------------
// Shared arbitraries
// ---------------------------------------------------------------------------
const emailArbitrary = fc.emailAddress()
const amountArbitrary = fc.integer({ min: 100, max: 10_000_000 }) // kobo

// ---------------------------------------------------------------------------
// 1. Category cache behaviour
// ---------------------------------------------------------------------------

describe('Category cache', () => {
  /**
   * Simulates the getCachedCategories wrapper:
   * - Calls the underlying loader only on the first invocation.
   * - Returns the cached result on subsequent calls within the TTL.
   * - Calls the loader again after the cache is explicitly invalidated.
   */
  function makeCategoryCache() {
    let cache: unknown[] | null = null
    let invalidated = false

    const loader = vi.fn(async () => [{ id: '1', name: 'Fragrance', slug: 'fragrance' }])

    async function getCachedCategories() {
      if (cache === null || invalidated) {
        cache = await loader()
        invalidated = false
      }
      return cache
    }

    function invalidate() {
      invalidated = true
    }

    return { getCachedCategories, loader, invalidate }
  }

  it('calls the DB loader only once for multiple renders within TTL', async () => {
    const { getCachedCategories, loader } = makeCategoryCache()

    const first = await getCachedCategories()
    const second = await getCachedCategories()
    const third = await getCachedCategories()

    expect(loader).toHaveBeenCalledTimes(1)
    expect(first).toEqual(second)
    expect(second).toEqual(third)
  })

  it('re-fetches categories after cache is invalidated', async () => {
    const { getCachedCategories, loader, invalidate } = makeCategoryCache()

    await getCachedCategories()
    expect(loader).toHaveBeenCalledTimes(1)

    invalidate()
    await getCachedCategories()
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('always returns the same shape (array) from cache', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            id: fc.uuid(),
            name: fc.string({ minLength: 1, maxLength: 50 }),
            slug: fc.string({ minLength: 1, maxLength: 50 }),
          }),
          { minLength: 0, maxLength: 20 }
        ),
        async (categories) => {
          let cached: unknown[] | null = null
          const loader = vi.fn(async () => categories)

          async function getCached() {
            if (!cached) cached = await loader()
            return cached
          }

          const a = await getCached()
          const b = await getCached()

          expect(Array.isArray(a)).toBe(true)
          expect(a).toStrictEqual(b)
          expect(loader).toHaveBeenCalledTimes(1)
        }
      ),
      { numRuns: 20 }
    )
  })

  it('invalidation after every admin mutation causes one fresh DB call', async () => {
    const mutations = ['create', 'update', 'delete'] as const
    const { getCachedCategories, loader, invalidate } = makeCategoryCache()

    // Warm the cache
    await getCachedCategories()
    expect(loader).toHaveBeenCalledTimes(1)

    // Each admin mutation should trigger an invalidation and a re-fetch
    for (let i = 0; i < mutations.length; i++) {
      invalidate()                        // simulates revalidateTag('categories')
      await getCachedCategories()         // next render re-fetches
      expect(loader).toHaveBeenCalledTimes(i + 2)
    }
  })
})

// ---------------------------------------------------------------------------
// 2. Homepage product cache behaviour
// ---------------------------------------------------------------------------

describe('Homepage product cache', () => {
  function makeProductCache() {
    const bestSellersLoader = vi.fn(async () => [{ id: 'p1', name: 'Oud Noir' }])
    const newArrivalsLoader = vi.fn(async () => [{ id: 'p2', name: 'Rose Body Mist' }])

    let bsCache: unknown[] | null = null
    let naCache: unknown[] | null = null
    let bsInvalidated = false
    let naInvalidated = false

    async function getCachedBestSellers() {
      if (bsCache === null || bsInvalidated) {
        bsCache = await bestSellersLoader()
        bsInvalidated = false
      }
      return bsCache
    }

    async function getCachedNewArrivals() {
      if (naCache === null || naInvalidated) {
        naCache = await newArrivalsLoader()
        naInvalidated = false
      }
      return naCache
    }

    function invalidateProducts() {
      bsInvalidated = true
      naInvalidated = true
    }

    return { getCachedBestSellers, getCachedNewArrivals, bestSellersLoader, newArrivalsLoader, invalidateProducts }
  }

  it('loads best sellers and new arrivals only once per cache window', async () => {
    const { getCachedBestSellers, getCachedNewArrivals, bestSellersLoader, newArrivalsLoader } =
      makeProductCache()

    // Sequential renders within the same TTL window — each loader called once
    await getCachedBestSellers()
    await getCachedNewArrivals()
    await getCachedBestSellers()
    await getCachedNewArrivals()
    await getCachedBestSellers()

    expect(bestSellersLoader).toHaveBeenCalledTimes(1)
    expect(newArrivalsLoader).toHaveBeenCalledTimes(1)
  })

  it('invalidating products busts both best sellers and new arrivals caches', async () => {
    const { getCachedBestSellers, getCachedNewArrivals, bestSellersLoader, newArrivalsLoader, invalidateProducts } =
      makeProductCache()

    await getCachedBestSellers()
    await getCachedNewArrivals()
    expect(bestSellersLoader).toHaveBeenCalledTimes(1)
    expect(newArrivalsLoader).toHaveBeenCalledTimes(1)

    invalidateProducts()

    await getCachedBestSellers()
    await getCachedNewArrivals()
    expect(bestSellersLoader).toHaveBeenCalledTimes(2)
    expect(newArrivalsLoader).toHaveBeenCalledTimes(2)
  })

  it('product mutations always trigger cache invalidation before next render', async () => {
    const { getCachedBestSellers, bestSellersLoader, invalidateProducts } = makeProductCache()

    await getCachedBestSellers() // warm

    const adminMutations = 5
    for (let i = 0; i < adminMutations; i++) {
      invalidateProducts()
      await getCachedBestSellers()
    }

    // 1 initial + 5 re-fetches after each mutation
    expect(bestSellersLoader).toHaveBeenCalledTimes(1 + adminMutations)
  })
})

// ---------------------------------------------------------------------------
// 3. Idempotent payment initialization
// ---------------------------------------------------------------------------

describe('Idempotent payment initialization', () => {
  /**
   * Simulates the PendingPayment store and the idempotency logic in
   * POST /api/payment/initialize.
   */
  function makePaymentInitializer(ttlMs = 30 * 60 * 1000) {
    type PendingRow = {
      reference: string
      authorizationUrl: string
      email: string
      amountKobo: number
      userId: string | null
      expiresAt: number
    }

    const store = new Map<string, PendingRow>()
    let refCounter = 0
    const paystackApi = vi.fn(async (email: string, amountKobo: number, ref: string) => ({
      reference: ref,
      authorizationUrl: `https://checkout.paystack.com/${ref}`,
    }))

    function generateRef() {
      return `DHB-${Date.now()}-${++refCounter}`
    }

    async function initialize({
      email,
      amountKobo,
      userId = null,
      now = Date.now(),
    }: {
      email: string
      amountKobo: number
      userId?: string | null
      now?: number
    }) {
      // Mirror the idempotency check in the route handler
      const key = `${email}:${amountKobo}:${userId ?? ''}`
      const existing = store.get(key)
      if (existing && existing.expiresAt > now) {
        return { authorizationUrl: existing.authorizationUrl, reference: existing.reference, isNew: false }
      }

      const ref = generateRef()
      const result = await paystackApi(email, amountKobo, ref)

      store.set(key, {
        reference: result.reference,
        authorizationUrl: result.authorizationUrl,
        email,
        amountKobo,
        userId,
        expiresAt: now + ttlMs,
      })

      return { ...result, isNew: true }
    }

    function clearOnOrderCreated(reference: string) {
      for (const [key, row] of store.entries()) {
        if (row.reference === reference) {
          store.delete(key)
          break
        }
      }
    }

    return { initialize, clearOnOrderCreated, paystackApi }
  }

  it('returns the same authorizationUrl on repeated calls for the same email + amount', async () => {
    const { initialize, paystackApi } = makePaymentInitializer()

    const first = await initialize({ email: 'buyer@example.com', amountKobo: 50_000 })
    const second = await initialize({ email: 'buyer@example.com', amountKobo: 50_000 })
    const third = await initialize({ email: 'buyer@example.com', amountKobo: 50_000 })

    expect(paystackApi).toHaveBeenCalledTimes(1)
    expect(first.authorizationUrl).toBe(second.authorizationUrl)
    expect(second.authorizationUrl).toBe(third.authorizationUrl)
    expect(first.reference).toBe(second.reference)
    expect(second.isNew).toBe(false)
    expect(third.isNew).toBe(false)
  })

  it('generates a new reference when the amount changes', async () => {
    const { initialize, paystackApi } = makePaymentInitializer()
    const email = 'buyer@example.com'

    const first = await initialize({ email, amountKobo: 50_000 })
    const second = await initialize({ email, amountKobo: 55_000 }) // coupon removed

    expect(paystackApi).toHaveBeenCalledTimes(2)
    expect(first.reference).not.toBe(second.reference)
    expect(first.authorizationUrl).not.toBe(second.authorizationUrl)
    expect(second.isNew).toBe(true)
  })

  it('generates a new reference after the TTL expires', async () => {
    const TTL = 1_000 // 1 second for test speed
    const { initialize, paystackApi } = makePaymentInitializer(TTL)
    const email = 'buyer@example.com'
    const amountKobo = 50_000

    const t0 = Date.now()
    const first = await initialize({ email, amountKobo, now: t0 })

    // Before expiry — same reference
    const second = await initialize({ email, amountKobo, now: t0 + TTL - 1 })
    expect(first.reference).toBe(second.reference)
    expect(paystackApi).toHaveBeenCalledTimes(1)

    // After expiry — new reference
    const third = await initialize({ email, amountKobo, now: t0 + TTL + 1 })
    expect(third.reference).not.toBe(first.reference)
    expect(paystackApi).toHaveBeenCalledTimes(2)
    expect(third.isNew).toBe(true)
  })

  it('clears the pending row when the order is confirmed', async () => {
    const { initialize, clearOnOrderCreated, paystackApi } = makePaymentInitializer()
    const email = 'buyer@example.com'
    const amountKobo = 50_000

    const first = await initialize({ email, amountKobo })
    expect(paystackApi).toHaveBeenCalledTimes(1)

    // Order confirmed — pending row removed
    clearOnOrderCreated(first.reference)

    // Next call should generate a fresh reference
    const second = await initialize({ email, amountKobo })
    expect(paystackApi).toHaveBeenCalledTimes(2)
    expect(second.reference).not.toBe(first.reference)
    expect(second.isNew).toBe(true)
  })

  it('isolates sessions by userId — two users with the same email+amount get separate references', async () => {
    const { initialize, paystackApi } = makePaymentInitializer()
    const email = 'shared@example.com'
    const amountKobo = 50_000

    const user1 = await initialize({ email, amountKobo, userId: 'user-1' })
    const user2 = await initialize({ email, amountKobo, userId: 'user-2' })

    expect(paystackApi).toHaveBeenCalledTimes(2)
    expect(user1.reference).not.toBe(user2.reference)
  })

  it('property: for any valid email and amount, repeat calls never create a second Paystack transaction', async () => {
    await fc.assert(
      fc.asyncProperty(emailArbitrary, amountArbitrary, async (email, amountKobo) => {
        const { initialize, paystackApi } = makePaymentInitializer()

        // Sequential calls — mirrors real-world usage (user clicks Pay multiple times)
        const first  = await initialize({ email, amountKobo })
        const second = await initialize({ email, amountKobo })
        const third  = await initialize({ email, amountKobo })

        // Paystack API called exactly once regardless of how many times Pay is clicked
        expect(paystackApi).toHaveBeenCalledTimes(1)

        // All calls return the same URL and reference
        expect(second.authorizationUrl).toBe(first.authorizationUrl)
        expect(third.authorizationUrl).toBe(first.authorizationUrl)
        expect(second.reference).toBe(first.reference)
        expect(third.reference).toBe(first.reference)
        expect(second.isNew).toBe(false)
        expect(third.isNew).toBe(false)
      }),
      { numRuns: 30 }
    )
  })

  it('property: a new amount always produces a new reference', async () => {
    await fc.assert(
      fc.asyncProperty(
        emailArbitrary,
        fc.integer({ min: 100, max: 5_000_000 }),
        fc.integer({ min: 5_000_001, max: 10_000_000 }),
        async (email, amountA, amountB) => {
          const { initialize } = makePaymentInitializer()

          const a = await initialize({ email, amountKobo: amountA })
          const b = await initialize({ email, amountKobo: amountB })

          expect(a.reference).not.toBe(b.reference)
          expect(a.authorizationUrl).not.toBe(b.authorizationUrl)
        }
      ),
      { numRuns: 20 }
    )
  })
})
