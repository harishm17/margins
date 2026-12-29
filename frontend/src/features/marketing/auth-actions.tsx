'use client'

import * as React from 'react'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { NotFoundPanel } from '@/components/shell/not-found-panel'
import { BRAND_NAME } from '@/config/brand'
import { cn } from '@/lib/utils'

/**
 * Whether the visitor is signed in, read in the browser so public pages stay fully static.
 * Null until known; the pages render their signed-out buttons first.
 */
/** One session request shared by every island on the page. */
let sessionRequest: Promise<boolean> | null = null
function readSignedIn(): Promise<boolean> {
  // The session route itself, not next-auth's client: the public pages load no other part of it.
  sessionRequest ??= fetch('/api/auth/session')
    .then((response) => (response.ok ? response.json() : null))
    .then((session: { user?: unknown } | null) => !!session?.user)
  return sessionRequest
}

export function useSignedIn(): boolean | null {
  const [signedIn, setSignedIn] = React.useState<boolean | null>(null)
  React.useEffect(() => {
    let cancelled = false
    readSignedIn()
      .then((value) => {
        if (!cancelled) setSignedIn(value)
      })
      .catch(() => {
        sessionRequest = null
      })
    return () => {
      cancelled = true
    }
  }, [])
  return signedIn
}

/** The nav button: Sign in, or Open Margins when signed in. Outlined, because the page's own "Start with Google" is the green one. */
export function NavActions() {
  const signedIn = useSignedIn()
  return (
    <Button asChild>
      <Link href={signedIn ? '/home' : '/login'}>
        {signedIn ? (
          // The narrowest phones have room for the first word only; the name is right beside it in the logo.
          <span>
            Open <span className="max-[359px]:sr-only">{BRAND_NAME}</span>
          </span>
        ) : (
          'Sign in'
        )}
      </Link>
    </Button>
  )
}

/** The page's main action, which says where it leads: sign-in is Google only. Open Margins when signed in. */
export function StartButton({ note, className }: { note?: string; className?: string }) {
  const signedIn = useSignedIn()
  return (
    <div className={cn('flex flex-wrap items-center gap-x-4 gap-y-2.5', className)}>
      <Button asChild variant="primary" size="lg" className="min-h-11 max-sm:w-full">
        <Link href={signedIn ? '/home' : '/login'}>{signedIn ? `Open ${BRAND_NAME}` : 'Start with Google'}</Link>
      </Button>
      {note && !signedIn ? <p className="text-small text-fg-2">{note}</p> : null}
    </div>
  )
}

/**
 * The way back on the public not-found page. A signed-in student goes to their home; a visitor goes to the
 * landing page (and the label says which), not to a sign-in page they did not ask for.
 */
export function NotFoundBack() {
  const signedIn = useSignedIn()
  return (
    <NotFoundPanel
      action={signedIn ? { href: '/home', label: 'Go to your courses' } : { href: '/', label: 'Go to the home page' }}
    />
  )
}
