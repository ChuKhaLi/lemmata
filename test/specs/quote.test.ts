import { describe, it, expect } from 'vitest';
import { locateQuote } from '../../src/specs/quote.js';

const lines = [
  'first line here',
  'second line here',
  'The endpoint creates at most 36 covers per call.',
  'fourth line here',
  'fifth line here',
  'sixth line here',
  'seventh line here',
  'eighth line here',
  'ninth line here',
  'tenth line here',
  'eleventh line here',
  'twelfth line here',
  'thirteenth line here',
  'a **36** covers rule',
];

describe('locateQuote', () => {
  it('returns the cited line when it holds the quote', () => {
    expect(locateQuote(lines, 3, 'at most 36 covers per call')).toBe(3);
  });
  it('finds a quote 3 lines away', () => {
    expect(locateQuote(lines, 6, 'at most 36 covers per call')).toBe(3);
  });
  it('falls back to the first line anywhere', () => {
    expect(locateQuote(lines, 12, 'at most 36 covers per call')).toBe(3);
  });
  it('far fallback returns null when the quote occurs more than once in the file', () => {
    const dup = [...lines, ...Array(20).fill('filler line'), 'The endpoint creates at most 36 covers per call.'];
    expect(locateQuote(dup, 25, 'at most 36 covers per call')).toBeNull();
    // a nearby hit is still fine even when duplicated
    expect(locateQuote(dup, 4, 'at most 36 covers per call')).toBe(3);
  });
  it('returns null when absent', () => {
    expect(locateQuote(lines, 3, 'nothing like this exists')).toBeNull();
  });
  it('returns null for quotes shorter than 8 chars', () => {
    expect(locateQuote(lines, 3, 'line')).toBeNull();
  });
  it('ignores markdown emphasis and case', () => {
    expect(locateQuote(lines, 14, '36 covers')).toBe(14);
  });
});
