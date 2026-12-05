// Limits how many covers one call may return.
export const COVER_LIMIT = 40;

export function capCovers<T>(covers: T[]): T[] {
  return covers.slice(0, COVER_LIMIT);
}
