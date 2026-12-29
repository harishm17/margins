import { BRAND_NAME } from './brand'

/** The canonical origin: the apex domain. www redirects here (next.config.js). */
export const SITE_URL = 'https://studymargins.com'
export const SITE_HOST = 'studymargins.com'
export const GITHUB_URL = 'https://github.com/harishm17/margins'
export const CONTACT_EMAIL = 'hello@studymargins.com'

/** Who built Margins, for structured data. The @id in JSON-LD matches the one on his own site. */
export const AUTHOR = {
  name: 'Harish Manoharan',
  url: 'https://harishmanoharan.com/',
  sameAs: ['https://github.com/harishm17', 'https://www.linkedin.com/in/harishm17/'],
}

/** The footer credit's link: the ?ref tag tells harishmanoharan.com's analytics where the visit came from. */
export const CREDIT_URL = `${AUTHOR.url}?ref=margins`

export const DEFAULT_TITLE = `${BRAND_NAME}: study from your own course files`
export const DEFAULT_DESCRIPTION =
  'Margins turns your lecture notes and past exams into questions, grades what you answer, and plans every day up to your exam.'

/** Brand colours as hex, for places that cannot read CSS variables (manifest, icons, theme-color). */
export const BRAND_COLORS = {
  canvas: '#f9fafb',
  canvasDark: '#0d0e11',
  accent: '#007d5d',
  accentFg: '#f6fefa',
} as const
