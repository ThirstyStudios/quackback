import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { find, erase, limit } = vi.hoisted(() => ({
  find: vi.fn(),
  erase: vi.fn(),
  limit: vi.fn(),
}))

vi.mock('@/lib/server/domains/users/user.erase', () => ({
  findPersonByEmail: find,
  erasePersonByEmail: erase,
}))
vi.mock('@/lib/server/domains/api/rate-limit', () => ({
  checkRateLimit: limit,
  getClientIp: () => '203.0.113.1',
}))

import { handleErase } from '../erase'

const KEY = 'k'.repeat(40)
const FOUND = { people: 1, traces: 2, authored: 3 }

function ask(body: unknown, authorization = `Bearer ${KEY}`) {
  return handleErase(
    new Request('http://test/api/xbert/erase', {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('XBERT_ERASE_KEY', KEY)
  limit.mockResolvedValue({ allowed: true })
  find.mockResolvedValue(FOUND)
  erase.mockResolvedValue(FOUND)
})
afterEach(() => vi.unstubAllEnvs())

describe('POST /api/xbert/erase', () => {
  it('looks without erasing', async () => {
    const response = await ask({ email: 'sam@example.com', erase: false })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ data: FOUND })
    expect(find).toHaveBeenCalledWith('sam@example.com')
    expect(erase).not.toHaveBeenCalled()
  })

  it('erases when asked to', async () => {
    expect((await ask({ email: 'sam@example.com', erase: true })).status).toBe(200)
    expect(erase).toHaveBeenCalledWith('sam@example.com')
  })

  it.each([['Bearer wrong'], ['Bearer '], [''], [KEY], [`Bearer ${KEY}x`]])(
    'refuses the key %j',
    async (authorization) => {
      expect((await ask({ email: 'sam@example.com', erase: true }, authorization)).status).toBe(401)
      expect(erase).not.toHaveBeenCalled()
    }
  )

  it.each([[''], ['short']])('does not exist when the key is set to %j', async (key) => {
    vi.stubEnv('XBERT_ERASE_KEY', key)
    const response = await ask({ email: 'sam@example.com', erase: true }, `Bearer ${key}`)
    expect(response.status).toBe(404)
    expect(erase).not.toHaveBeenCalled()
  })

  it.each([
    [{ email: 'sam@example.com' }],
    [{ erase: true }],
    [{ email: 'sam', erase: true }],
    ['{'],
  ])('refuses the body %j', async (body) => {
    expect((await ask(body)).status).toBe(400)
    expect(erase).not.toHaveBeenCalled()
  })

  it('is rate limited before the key is read', async () => {
    limit.mockResolvedValue({ allowed: false, retryAfter: 9 })
    expect((await ask({ email: 'sam@example.com', erase: true })).status).toBe(429)
    expect(erase).not.toHaveBeenCalled()
  })
})
