/** The text and caret of a field at its last input before the page's code took it over; null once it has. */
export type EarlyText = { text: string; start: number | null; end: number | null }

declare global {
  interface Window {
    __earlyTyping?: WeakMap<EventTarget, EarlyText | null>
  }
}

/**
 * Runs before the page's fields are parsed and notes what is typed into them until `useEarlyTyping` takes each one over.
 * Passwords are left alone. The field itself cannot be asked later: React writes the server's text back into a text area that arrived with some.
 */
export const EARLY_TYPING_SCRIPT = `try{var m=window.__earlyTyping=new WeakMap;addEventListener('input',function(e){var f=e.target;if('defaultValue' in f&&f.type!=='password'&&m.get(f)!==null)m.set(f,{text:f.value,start:f.selectionStart,end:f.selectionEnd})},true)}catch(e){}`
