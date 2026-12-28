import type { SignOutParams } from 'next-auth/react'

/**
 * Signs out. next-auth's browser client loads when it is used; the shell fetches it with the
 * command palette once the page is idle, so signing out does not wait for it.
 */
export async function signOut(options: SignOutParams): Promise<void> {
  const client = await loadAuthClient()
  await client.signOut(options)
}

export const loadAuthClient = () => import('next-auth/react')
