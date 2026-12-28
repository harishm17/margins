const RECENT_KEY = 'margins:recent'
const MAX_RECENT = 5

/**
 * Remembers a topic when the student opens it by any route (a link, the next button, the palette), so a blank search
 * can offer the last few places they were. Same list and cap as the entries chosen in the palette.
 */
export const rememberId = (id: string) => {
  try {
    const next = [id, ...readRecent().filter((item) => item !== id)].slice(0, MAX_RECENT)
    localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {
    // Not remembering is fine.
  }
}

export const readRecent = (): string[] => {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}
