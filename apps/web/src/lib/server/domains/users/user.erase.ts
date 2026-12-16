/**
 * XBert build: erase a person by email address, for a privacy request.
 *
 * `removePortalUser` tears down a membership and keeps the account row, with the
 * name and address, so the person can come back. An erasure must not. This runs
 * that removal first (it moves what they wrote to "Deleted user" and revokes
 * their sessions), then deletes the account and every other row that still holds
 * the address. Posts and comments stay, as other people voted on and answered
 * them, with nobody's name on them.
 *
 * Kept: the audit log, which is a compliance record, and the events log, which
 * prunes itself.
 *
 * Safe to run again: a failure part-way leaves the rest to be found by address.
 */
import type { PrincipalId, UserId } from '@quackback/ids'
import {
  db,
  conversations,
  emailLog,
  eq,
  inArray,
  invitation,
  or,
  postComments,
  posts,
  principal,
  sql,
  user,
  verification,
} from '@/lib/server/db'
import { DELETED_USER_PRINCIPAL_ID } from '@/lib/server/domains/principals/principal-reattribute'
import { deleteObject } from '@/lib/server/storage/s3'
import { ConflictError } from '@/lib/shared/errors'
import { removePortalUser } from './user.service'

export interface PersonFootprint {
  /** Accounts and captured contacts under the address. */
  people: number
  /** Other rows holding the address: invitations, mail log, sign-in tokens, support threads. */
  traces: number
  /** Posts and comments they wrote. These stay, under "Deleted user". */
  authored: number
}

interface Person {
  userId: UserId | null
  principalId: PrincipalId | null
  role: string | null
  imageKeys: string[]
}

async function findPeople(email: string): Promise<Person[]> {
  const rows = await db
    .select({
      userId: user.id,
      principalId: principal.id,
      role: principal.role,
      imageKey: user.imageKey,
      avatarKey: principal.avatarKey,
    })
    .from(user)
    .fullJoin(principal, eq(principal.userId, user.id))
    .where(
      or(eq(sql`lower(${user.email})`, email), eq(sql`lower(${principal.contactEmail})`, email))
    )
  return rows
    .filter((r) => r.principalId !== DELETED_USER_PRINCIPAL_ID)
    .map((r) => ({
      userId: r.userId,
      principalId: r.principalId,
      role: r.role,
      imageKeys: [...new Set([r.imageKey, r.avatarKey].filter((k): k is string => !!k))],
    }))
}

const invitationsFor = (email: string) => eq(sql`lower(${invitation.email})`, email)
const tokensFor = (email: string) => eq(sql`lower(${verification.identifier})`, email)
const threadsFor = (email: string) => eq(sql`lower(${conversations.visitorEmail})`, email)
const mailFor = (email: string, ids: PrincipalId[]) =>
  or(
    eq(sql`lower(${emailLog.address})`, email),
    ids.length > 0 ? inArray(emailLog.principalId, ids) : undefined
  )

const principalIdsOf = (people: Person[]) =>
  people.map((p) => p.principalId).filter((id): id is PrincipalId => id !== null)

async function measure(email: string, people: Person[]): Promise<PersonFootprint> {
  const ids = principalIdsOf(people)
  const [invites, tokens, threads, mail, wrotePosts, wroteComments] = await Promise.all([
    db.$count(invitation, invitationsFor(email)),
    db.$count(verification, tokensFor(email)),
    db.$count(conversations, threadsFor(email)),
    db.$count(emailLog, mailFor(email, ids)),
    ids.length > 0 ? db.$count(posts, inArray(posts.principalId, ids)) : 0,
    ids.length > 0 ? db.$count(postComments, inArray(postComments.principalId, ids)) : 0,
  ])
  return {
    people: people.length,
    traces: invites + tokens + threads + mail,
    authored: wrotePosts + wroteComments,
  }
}

/** What is held under an address. Changes nothing. */
export async function findPersonByEmail(address: string): Promise<PersonFootprint> {
  const email = address.trim().toLowerCase()
  return measure(email, await findPeople(email))
}

/** Erases the person and returns what was found first. Refuses a teammate: staff leave through the team page. */
export async function erasePersonByEmail(address: string): Promise<PersonFootprint> {
  const email = address.trim().toLowerCase()
  const people = await findPeople(email)
  if (people.some((p) => p.role !== null && p.role !== 'user')) {
    throw new ConflictError('TEAM_MEMBER', 'This address belongs to a team member')
  }
  const found = await measure(email, people)
  const ids = principalIdsOf(people)

  for (const person of people) {
    // Files first: once the rows are gone nothing says which files were theirs.
    for (const key of person.imageKeys) await deleteObject(key)
    if (person.principalId) await removePortalUser(person.principalId)
  }

  const userIds = people.map((p) => p.userId).filter((id): id is UserId => id !== null)
  await db.transaction(async (tx) => {
    // Sessions, linked logins and tokens go with the account, by cascade.
    if (userIds.length > 0) await tx.delete(user).where(inArray(user.id, userIds))
    await tx.delete(invitation).where(invitationsFor(email))
    await tx.delete(verification).where(tokensFor(email))
    await tx.delete(emailLog).where(mailFor(email, ids))
    await tx.update(conversations).set({ visitorEmail: null }).where(threadsFor(email))
  })
  return found
}
