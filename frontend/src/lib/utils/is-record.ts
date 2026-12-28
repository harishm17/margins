/** A JSON object: not null, not an array. For stored JSON and response bodies, whose shape nothing guarantees. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
