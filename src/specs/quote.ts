const MIN_QUOTE_LENGTH = 8;
const NEARBY = 5;
/** A quote may run over at most this many hard-wrapped lines of one paragraph. */
const MAX_WRAPPED_LINES = 6;
/** A line that starts a new markdown block (list item, heading, table row, fence) ends the paragraph a quote may wrap in. */
const BLOCK_START = /^\s*(?:[-*+]\s|\d+[.)]\s|#|\||```|~~~)/;
const HEADING = /^\s*#/;

function normalize(s: string): string {
  return s.replace(/[*`]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Verifies a line number an LLM cited: returns the 1-based line that really holds
 * the quote (the cited one, else the nearest within ±5, else its only line anywhere), or null.
 * A quote found far from the cited line on several lines is ambiguous, so null.
 * A quote may run on over the next lines of the same paragraph (hard-wrapped specs); it is then
 * held by the line it starts on.
 */
export function locateQuote(lines: string[], cited: number, quote: string): number | null {
  const q = normalize(quote);
  if (q.length < MIN_QUOTE_LENGTH) return null;
  const holds = (n: number): boolean => {
    if (n < 1 || n > lines.length) return false;
    const first = normalize(lines[n - 1]!);
    if (first === '') return false;
    if (first.includes(q)) return true;
    if (HEADING.test(lines[n - 1]!)) return false;
    let joined = first;
    for (let k = n; k < lines.length && k < n - 1 + MAX_WRAPPED_LINES; k++) {
      const next = normalize(lines[k]!);
      if (next === '' || BLOCK_START.test(lines[k]!)) return false;
      joined = `${joined} ${next}`;
      const at = joined.indexOf(q);
      if (at !== -1) return at < first.length;
    }
    return false;
  };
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
