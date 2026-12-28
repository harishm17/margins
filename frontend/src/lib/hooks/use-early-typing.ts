import * as React from 'react'
import '@/config/early-typing'

type Field = HTMLInputElement | HTMLTextAreaElement

/**
 * Keeps what a student typed into a field before the page's code took it over. React does not learn of such text, so the page
 * would treat the field as empty (a full answer with its Check button still off). Once the field is live, this hands the text
 * to the field's own `onChange`. The text comes from EARLY_TYPING_SCRIPT, or from the field when the browser filled it in
 * without an input event (going back to a page).
 *
 * It calls the handler instead of sending the field an input event, because the field should not be written to: React answers
 * an event sent from an effect by putting the old value back and then the new one, which breaks a word that is still being
 * composed (Chinese, Japanese and Korean input) and the undo history. The one field that has to be written to is a text area
 * that arrived with text, where React has already put the server's text back.
 */
export function useEarlyTyping<T extends Field>(ref: React.RefObject<T | null>, onChange: React.ChangeEventHandler<T> | undefined) {
  const report = React.useEffectEvent((field: T) => onChange?.(changeEvent(field)))
  // A layout effect: its update goes into the very next render. After an ordinary effect, a render the page asked for itself can
  // come first, with the old value, and write that into the field.
  React.useLayoutEffect(() => {
    const field = ref.current
    if (!field) return
    const early = window.__earlyTyping?.get(field)
    window.__earlyTyping?.set(field, null)
    const text = early?.text ?? field.value
    if (text === field.defaultValue) return
    if (early && field.value !== text) {
      field.value = text
      if (document.activeElement === field && early.start !== null) field.setSelectionRange(early.start, early.end)
    }
    report(field)
  }, [ref])
}

/** A change event as React would make it, for a change it did not see. */
function changeEvent<T extends Field>(field: T): React.ChangeEvent<T> {
  const nativeEvent = new Event('change', { bubbles: true })
  let stopped = false
  return {
    nativeEvent,
    target: field,
    currentTarget: field,
    type: nativeEvent.type,
    bubbles: nativeEvent.bubbles,
    cancelable: nativeEvent.cancelable,
    defaultPrevented: nativeEvent.defaultPrevented,
    eventPhase: nativeEvent.eventPhase,
    isTrusted: nativeEvent.isTrusted,
    timeStamp: nativeEvent.timeStamp,
    preventDefault: () => nativeEvent.preventDefault(),
    isDefaultPrevented: () => nativeEvent.defaultPrevented,
    stopPropagation: () => {
      stopped = true
    },
    isPropagationStopped: () => stopped,
    persist: () => {},
  }
}
