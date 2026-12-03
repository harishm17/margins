'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { InlineAlert } from '@/components/ui/inline-alert'
import { toast } from '@/components/ui/toaster'
import { apiFetch, isApiError } from '@/lib/api/client'

/**
 * Asks the app to copy the sample course into the account (POST /api/sample-course), then opens it. A second press opens the
 * copy the student already has, so the button is safe to press twice.
 */
export function useAddSampleCourse(options: { toastOnError?: boolean } = {}) {
  const { toastOnError = false } = options
  const router = useRouter()
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const add = React.useCallback(async () => {
    setError(null)
    setPending(true)
    try {
      const { projectId } = await apiFetch<{ projectId: string }>('/api/sample-course', { method: 'POST' })
      router.push(`/courses/${projectId}`)
      // The sidebar and command palette read the course list in the layout.
      router.refresh()
    } catch (caught) {
      const message = isApiError(caught) ? caught.message : 'Could not add the sample course. Try again.'
      setError(message)
      if (toastOnError) toast.error(message)
      setPending(false)
    }
  }, [router, toastOnError])

  return { add, pending, error }
}

/** The one button on Home's offer. */
export function AddSampleCourseButton() {
  const { add, pending, error } = useAddSampleCourse()
  return (
    <div className="flex flex-col items-start gap-3">
      <Button type="button" variant="secondary" loading={pending} onClick={add}>
        Open the sample course
      </Button>
      {error ? <InlineAlert tone="danger">{error}</InlineAlert> : null}
    </div>
  )
}
