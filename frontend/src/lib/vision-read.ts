/**
 * Whether pages that have no text of their own (scans, slides saved as pictures) are read from their images. The
 * web app's twin of the AI service's `VISION_READ` setting: set the variable to `true` on both services together.
 * Server-only (no NEXT_PUBLIC_ prefix): client components get the answer as a prop.
 */
export function visionReadEnabled(raw: string | undefined = process.env.VISION_READ): boolean {
  return ['true', '1', 'yes', 'on'].includes((raw ?? '').trim().toLowerCase())
}
