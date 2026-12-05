const MIN_QUOTE_LENGTH = 8;
const NEARBY = 5;

function normalize(s: string): string {
  return s.replace(/[*`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Verifies a line number an LLM cited: returns the 1-based line that really holds
 * the quote (the cited one, else the nearest within ±5, else its only line anywhere), or null.
 * A quote found far from the cited line on several lines is ambiguous, so null.
 */
export function locateQuote(lines: string[], cited: number, quote: string): number | null {
  const q = normalize(quote);
  if (q.length < MIN_QUOTE_LENGTH) return null;
  const holds = (n: number): boolean =>
    n >= 1 && n <= lines.length && normalize(lines[n - 1]!).includes(q);
  if (holds(cited)) return cited;
  for (let d = 1; d <= NEARBY; d++) {
    if (holds(cited - d)) return cited - d;
    if (holds(cited + d)) return cited + d;
  }
  let only: number | null = null;
  for (let n = 1; n <= lines.length; n++) {
    if (!holds(n)) continue;
    if (only !== null) return null;
    only = n;
  }
  return only;
}
