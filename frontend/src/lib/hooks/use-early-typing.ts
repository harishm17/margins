import * as React from 'react'

/**
 * Keeps what a student typed into a field before the page's code took it over. React leaves such text in the field but does
 * not learn of it, so the page would treat the field as empty (a full answer with its Check button still off). Once the
 * field is live, this reports the text as an ordinary input event.
 */
export function useEarlyTyping(ref: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>) {
  React.useEffect(() => {
    const field = ref.current
    if (!field || field.value === field.defaultValue) return
    const typed = field.value
    const { selectionStart, selectionEnd } = field
    // React ignores an input event when the field holds the value it last saw, so the field goes back to that value first
    // and the text is set through the browser's own setter, which React does not watch.
    field.value = field.defaultValue
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set?.call(field, typed)
    if (document.activeElement === field && selectionStart !== null) field.setSelectionRange(selectionStart, selectionEnd)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  }, [ref])
}
