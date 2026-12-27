'use client'

import Link from 'next/link'
import { CaretDown } from '@phosphor-icons/react/dist/ssr'
import { touchInlineHit } from '@/components/ui/styles'
import { InlineAlert } from '@/components/ui/inline-alert'
import { BRAND_NAME } from '@/config/brand'
import { GoogleButton } from './google-button'
import { SectionLink } from '@/features/marketing/section-link'
import { TestLoginForm } from './test-login-form'

type LoginFormProps = {
  googleEnabled: boolean
  /** The local-only test sign-in (ENABLE_TEST_LOGIN, see lib/auth/test-login.ts). */
  testLoginEnabled: boolean
  /** Where to go after signing in: already checked by safeNextPath. */
  next: string
  /** A message resolved from ?error= on the server. */
  initialError?: string | null
}

/** One page for new and returning students: Google signs in, and makes the account the first time. */
export function LoginForm({ googleEnabled, testLoginEnabled, next, initialError }: LoginFormProps) {
  return (
    <div>
      <h1 className="text-title text-fg">Welcome to {BRAND_NAME}</h1>
      {/* The product picture beside this form is hidden below 1024px, so say in a line what the account is for. */}
      <p className="mt-1.5 text-pretty text-body text-fg lg:hidden">Upload your course files and get a plan to your exam date.</p>
      <p className="mt-1.5 text-body text-fg-2">
        New and returning students both continue with Google. Free to use, with a{' '}
        <SectionLink section="faq" className={`${touchInlineHit} rounded-chip underline underline-offset-2 hover:text-fg`}>
          daily AI allowance
        </SectionLink>
        .
      </p>

      <div className="mt-8 flex flex-col gap-5">
        {initialError ? <InlineAlert tone="danger">{initialError}</InlineAlert> : null}

        {googleEnabled ? (
          <GoogleButton callbackUrl={next} />
        ) : (
          <InlineAlert tone="warning">Google sign-in is not set up on this server.</InlineAlert>
        )}

        {/* One sentence at every width; on a phone each link keeps its place in the line and gets a 44px hit strip. */}
        <p className="text-small font-normal text-fg-2">
          By continuing you agree to the{' '}
          <Link href="/terms" className={`${touchInlineHit} underline underline-offset-2 hover:text-fg`}>
            Terms
          </Link>{' '}
          and{' '}
          <Link href="/privacy" className={`${touchInlineHit} underline underline-offset-2 hover:text-fg`}>
            Privacy Policy
          </Link>
          .
        </p>

        {/* Only a few students have an old password account: the note is there when asked for, below the one action everyone takes. */}
        <details className="group text-small text-fg-2" data-testid="legacy-password-note">
          <summary className="inline-flex min-h-8 cursor-pointer list-none items-center gap-1.5 rounded-chip text-fg-2 hover:text-fg pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden">
            Used a password before?
            <CaretDown aria-hidden="true" className="size-3.5 transition-transform duration-180 group-open:rotate-180" />
          </summary>
          <p className="mt-1.5 max-w-[56ch]">
            Continue with Google using the same email, and your courses will be there.
          </p>
        </details>

        {testLoginEnabled ? <TestLoginForm next={next} /> : null}
      </div>
    </div>
  )
}
