import * as React from 'react'

type Field = HTMLInputElement | HTMLTextAreaElement

/**
 * Keeps what a student typed into a field before the page's code took it over. React leaves such text in the field but does
 * not learn of it, so the page would treat the field as empty (a full answer with its Check button still off). Once the
 * field is live, this hands the text to the field's own `onChange`.
 *
 * It calls the handler instead of sending the field an input event, because the field must not be written to: React answers an
 * event sent from an effect by putting the old value back and then the new one, which breaks a word that is still being
 * composed (Chinese, Japanese and Korean input) and the undo history. The handler gets `target` and `currentTarget`, no more.
 */
export function useEarlyTyping<T extends Field>(ref: React.RefObject<T | null>, onChange: React.ChangeEventHandler<T> | undefined) {
  const report = React.useEffectEvent((field: T) => onChange?.({ target: field, currentTarget: field } as React.ChangeEvent<T>))
  // A layout effect: its update goes into the very next render. After an ordinary effect, a render the page asked for itself can
  // come first, with the old value, and write that into the field.
  React.useLayoutEffect(() => {
    const field = ref.current
    if (field && field.value !== field.defaultValue) report(field)
  }, [ref])
}
