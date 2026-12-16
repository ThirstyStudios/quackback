/**
 * Real-DB coverage for the privacy erasure: that nothing holding the address is
 * left, that what the person wrote survives without them, and that nobody else
 * is touched. Runs in the fixture's rollback transaction.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createId,
  type BoardId,
  type ConversationId,
  type PostId,
  type PrincipalId,
  type UserId,
} from '@quackback/ids'
import { createDbTestFixture, testDb } from '@/lib/server/__tests__/db-test-fixture'
import {
  account,
  boards,
  conversations,
  emailLog,
  eq,
  invitation,
  posts,
  principal,
  user,
  verification,
} from '@/lib/server/db'

vi.mock('@/lib/server/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/server/db')>()),
  db: (await import('@/lib/server/__tests__/db-test-fixture')).testDb,
}))
vi.mock('@/lib/server/cache', () => ({
  cacheDel: vi.fn(),
  CACHE_KEYS: { PRINCIPAL_BY_USER: (id: string) => `principal:user:${id}` },
}))
const deleteObject = vi.hoisted(() => vi.fn())
vi.mock('@/lib/server/storage/s3', () => ({ deleteObject }))

import { DELETED_USER_PRINCIPAL_ID } from '@/lib/server/domains/principals/principal-reattribute'
import { erasePersonByEmail, findPersonByEmail } from '../user.erase'

const fixture = await createDbTestFixture({
  probe: async (db) => {
    await db.select({ id: user.id }).from(user).limit(0)
    await db.select({ id: emailLog.id }).from(emailLog).limit(0)
  },
})

const run = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

async function seed(email: string, role = 'user') {
  const userId = createId('user') as UserId
  const principalId = createId('principal') as PrincipalId
  await testDb
    .insert(user)
    .values({ id: userId, name: 'Sam Example', email, imageKey: 'avatars/sam.png' })
  await testDb.insert(account).values({
    id: createId('account'),
    accountId: run(),
    providerId: 'oidc_test',
    userId,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
  await testDb.insert(principal).values({
    id: principalId,
    userId,
    role,
    type: 'user',
    displayName: 'Sam Example',
    createdAt: new Date(),
  })
  return { userId, principalId }
}

async function seedPost(author: PrincipalId) {
  const boardId = createId('board') as BoardId
  await testDb.insert(boards).values({ id: boardId, slug: `erase-${run()}`, name: 'Erase' })
  const postId = createId('post') as PostId
  await testDb
    .insert(posts)
    .values({ id: postId, boardId, title: 'Dark mode', content: 'Please', principalId: author })
  return postId
}

async function seedTraces(email: string) {
  const inviter = await seed(`inviter-${run()}@example.com`, 'admin')
  await testDb.insert(invitation).values({
    email,
    name: 'Sam',
    kind: 'portal',
    inviterId: inviter.userId,
    expiresAt: new Date(),
  })
  await testDb
    .insert(verification)
    .values({ id: run(), identifier: email, value: 'x', expiresAt: new Date() })
  await testDb
    .insert(emailLog)
    .values({ direction: 'outbound', emailType: 'digest', address: email, status: 'sent' })
}

const usersAt = (email: string) => testDb.select().from(user).where(eq(user.email, email))
const mailAt = (email: string) => testDb.select().from(emailLog).where(eq(emailLog.address, email))

describe.skipIf(!fixture.available)('erasePersonByEmail (real DB, rolled back)', () => {
  beforeEach(async () => {
    deleteObject.mockReset()
    await fixture.begin()
  })
  afterEach(fixture.rollback)
  afterAll(fixture.close)

  it('leaves no row with the address, and keeps their post under the placeholder', async () => {
    const email = `Sam-${run()}@Example.com`
    const { userId, principalId } = await seed(email)
    const postId = await seedPost(principalId)
    await seedTraces(email)

    const found = await erasePersonByEmail(email.toUpperCase())

    expect(found).toEqual({ people: 1, traces: 3, authored: 1 })
    expect(await usersAt(email)).toHaveLength(0)
    expect(await testDb.select().from(account).where(eq(account.userId, userId))).toHaveLength(0)
    expect(await testDb.select().from(principal).where(eq(principal.id, principalId))).toHaveLength(
      0
    )
    expect(await mailAt(email)).toHaveLength(0)
    expect(await testDb.select().from(invitation).where(eq(invitation.email, email))).toHaveLength(
      0
    )
    expect(
      await testDb.select().from(verification).where(eq(verification.identifier, email))
    ).toHaveLength(0)
    const [post] = await testDb.select().from(posts).where(eq(posts.id, postId))
    expect(post.principalId).toBe(DELETED_USER_PRINCIPAL_ID)
    expect(deleteObject).toHaveBeenCalledWith('avatars/sam.png')
    expect(await findPersonByEmail(email)).toEqual({ people: 0, traces: 0, authored: 0 })
  })

  it('erases an account whose membership was already removed', async () => {
    const email = `husk-${run()}@example.com`
    await testDb.insert(user).values({ id: createId('user') as UserId, name: 'Husk', email })
    expect((await erasePersonByEmail(email)).people).toBe(1)
    expect(await usersAt(email)).toHaveLength(0)
  })

  it('clears the address from a support thread and a captured contact', async () => {
    const email = `lead-${run()}@example.com`
    const userId = createId('user') as UserId
    const principalId = createId('principal') as PrincipalId
    await testDb
      .insert(user)
      .values({ id: userId, name: 'Visitor', email: null, isAnonymous: true })
    await testDb.insert(principal).values({
      id: principalId,
      userId,
      role: 'user',
      type: 'anonymous',
      contactEmail: email,
      createdAt: new Date(),
    })
    const conversationId = createId('conversation') as ConversationId
    await testDb.insert(conversations).values({
      id: conversationId,
      visitorPrincipalId: principalId,
      channel: 'messenger',
      visitorEmail: email,
    })

    await erasePersonByEmail(email)

    expect(await testDb.select().from(user).where(eq(user.id, userId))).toHaveLength(0)
    const [thread] = await testDb
      .select()
      .from(conversations)
      .where(eq(conversations.id, conversationId))
    expect(thread.visitorEmail).toBeNull()
    expect(thread.visitorPrincipalId).toBe(DELETED_USER_PRINCIPAL_ID)
  })

  it('touches nobody else, including an address that contains this one', async () => {
    const tail = `${run()}@example.com`
    await seed(`ann-${tail}`)
    await seed(`joann-${tail}`)
    await seedTraces(`joann-${tail}`)

    await erasePersonByEmail(`ann-${tail}`)

    expect(await usersAt(`joann-${tail}`)).toHaveLength(1)
    expect(await mailAt(`joann-${tail}`)).toHaveLength(1)
  })

  it('looking changes nothing', async () => {
    const email = `look-${run()}@example.com`
    await seed(email)
    await seedTraces(email)
    expect(await findPersonByEmail(email)).toEqual({ people: 1, traces: 3, authored: 0 })
    expect(await usersAt(email)).toHaveLength(1)
    expect(await mailAt(email)).toHaveLength(1)
  })

  it.each(['admin', 'member'])('refuses a teammate (%s) and changes nothing', async (role) => {
    const email = `staff-${role}-${run()}@example.com`
    await seed(email, role)
    await expect(erasePersonByEmail(email)).rejects.toMatchObject({ code: 'TEAM_MEMBER' })
    expect(await usersAt(email)).toHaveLength(1)
    expect(deleteObject).not.toHaveBeenCalled()
  })

  it('keeps the account when a file cannot be deleted, so it can be tried again', async () => {
    const email = `retry-${run()}@example.com`
    await seed(email)
    deleteObject.mockRejectedValueOnce(new Error('storage down'))
    await expect(erasePersonByEmail(email)).rejects.toThrow('storage down')
    expect(await usersAt(email)).toHaveLength(1)
  })
})
