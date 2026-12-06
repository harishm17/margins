import { Button, type ButtonProps } from '@/components/ui/button'

/** Question types answered by picking an option rather than typing. */
const PICKED = new Set(['multiple_choice', 'true_false'])

export const isPickedQuestion = (questionType: string): boolean => PICKED.has(questionType)

/**
 * The button that checks or submits one answer. While no answer is given it is off and says why in terms of the
 * question: "Pick an answer first." beside options, "Type an answer first." beside a text box. The one place this
 * sentence is chosen, so no screen carries its own.
 */
export function CheckAnswerButton({ picked, disabledReason, ...props }: ButtonProps & { picked: boolean }) {
  return <Button {...props} disabledReason={disabledReason ?? (picked ? 'Pick an answer first.' : 'Type an answer first.')} />
}
