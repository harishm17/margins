'use client'

import * as React from 'react'
import { ConfirmDialog } from './confirm-dialog'
import { Field } from './field'
import { InlineAlert } from './inline-alert'
import { Input } from './input'

type ConfirmByTypingDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  /** What will be deleted and what stays: the dialog never says what to type, the field's label does. */
  description: React.ReactNode
  confirmLabel: string
  /** The one place the dialog says what to type, as the field's label: "Type the course name exactly to confirm". */
  instruction: string
  /** What is typed so far. The caller owns it, to clear it when the dialog opens or fill it from a copy button. */
  typed: string
  onTypedChange: (typed: string) => void
  /** True when what was typed confirms. */
  matches: (typed: string) => boolean
  /** Runs when confirmed; may throw to keep the dialog open. */
  onConfirm: () => void | Promise<void>
  /** Content between the description and the field, such as the name to match. */
  aboveField?: React.ReactNode
  /** Content under the field. */
  belowField?: React.ReactNode
  /** Why the last confirm failed, announced as an alert under the field; null when there is none. */
  error?: React.ReactNode
  /** Props for the text field (a code to type in capitals turns capitalisation on and spell check off). */
  inputProps?: Pick<React.ComponentProps<typeof Input>, 'autoCapitalize' | 'spellCheck'>
}

/**
 * The one confirm-by-typing dialog (deleting a course, deleting an account). What to type is said once, as the
 * field's label; the disabled button's reason does not say it again.
 */
export function ConfirmByTypingDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  instruction,
  typed,
  onTypedChange,
  matches,
  onConfirm,
  aboveField,
  belowField,
  error,
  inputProps,
}: ConfirmByTypingDialogProps) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={description}
      confirmLabel={confirmLabel}
      destructive
      confirmDisabled={!matches(typed)}
      confirmDisabledReason="What you typed does not match yet."
      onConfirm={onConfirm}
    >
      <div className="flex flex-col gap-4">
        {aboveField}
        <Field label={instruction}>
          <Input autoComplete="off" value={typed} onChange={(event) => onTypedChange(event.target.value)} {...inputProps} />
        </Field>
        {belowField}
        {error ? (
          <InlineAlert tone="danger" role="alert">
            {error}
          </InlineAlert>
        ) : null}
      </div>
    </ConfirmDialog>
  )
}
