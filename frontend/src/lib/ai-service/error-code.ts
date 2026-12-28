/** The `error_code` in an AI service error body, or null: a body that is not JSON is a proxy or crash page. */
export async function readErrorCode(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { error_code?: unknown }
    return typeof body.error_code === 'string' ? body.error_code : null
  } catch {
    return null
  }
}
