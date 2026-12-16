import { createHash, timingSafeEqual } from 'node:crypto'
import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { checkRateLimit, getClientIp } from '@/lib/server/domains/api/rate-limit'
import {
  badRequestResponse,
  handleDomainError,
  notFoundResponse,
  rateLimitedResponse,
  successResponse,
  unauthorizedResponse,
} from '@/lib/server/domains/api/responses'

const eraseSchema = z.object({
  email: z.string().trim().email(),
  /** False only counts what is held. Must be said either way, so a lookup can't erase by omission. */
  erase: z.boolean(),
})

const MIN_KEY_LENGTH = 32
const digest = (value: string) => createHash('sha256').update(value).digest()

/**
 * XBert build: POST /api/xbert/erase
 *
 * Finds or erases one person by email address, for XBert's privacy requests.
 * It takes its own key (`XBERT_ERASE_KEY`), not an API key: an API key that may
 * manage people can also list and change everyone, and this caller needs
 * neither. Unset or short means the route does not exist.
 */
export async function handleErase(request: Request): Promise<Response> {
  const key = process.env.XBERT_ERASE_KEY ?? ''
  if (key.length < MIN_KEY_LENGTH) return notFoundResponse('Route')
  try {
    const limit = await checkRateLimit(getClientIp(request))
    if (!limit.allowed) return rateLimitedResponse(limit.retryAfter ?? 60)

    const given = /^Bearer (.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? ''
    if (!timingSafeEqual(digest(given), digest(key))) return unauthorizedResponse('Invalid key')

    const parsed = eraseSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) return badRequestResponse('Give an email address, and erase true or false')

    const { erasePersonByEmail, findPersonByEmail } =
      await import('@/lib/server/domains/users/user.erase')
    const { email, erase } = parsed.data
    return successResponse(await (erase ? erasePersonByEmail(email) : findPersonByEmail(email)))
  } catch (error) {
    return handleDomainError(error)
  }
}

export const Route = createFileRoute('/api/xbert/erase')({
  server: { handlers: { POST: ({ request }) => handleErase(request) } },
})
