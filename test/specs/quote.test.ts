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

  // Hard-wrapped specs (~120 columns) split a sentence over lines; the dogfood trial lost a rule to this.
  const wrapped = [
    '- After each Stryker run (and Timeout re-check), the mutation phase computes the rule\'s **per-function counts**: for',
    '  every mutant the rule\'s tests cover (the same membership test as today), attribute it to the key `file#chain`',
    '  (chain joined with `/`, e.g. `src/render/postfx.ts#PostFx/PostFx.renderFrame/step`) with `covered` and `killed`',
    'an unrelated line',
  ];
  const across = 'for every mutant the rule\'s tests cover (the same membership test as today), attribute it to the key `file#chain`';
  it('finds a quote that wraps onto the next line and returns the line it starts on', () => {
    expect(locateQuote(wrapped, 2, across)).toBe(1);
    expect(locateQuote(wrapped, 3, across)).toBe(1);
  });
  it('finds a quote spanning three wrapped lines', () => {
    const three = 'per-function counts: for every mutant the rule\'s tests cover (the same membership test as today), attribute it to the key file#chain (chain joined with /';
    expect(locateQuote(wrapped, 2, three)).toBe(1);
  });
  it('does not join two list items or a heading into one quote', () => {
    expect(locateQuote(['* the endpoint creates', '* at most 36 covers'], 1, 'creates at most 36 covers')).toBeNull();
    expect(locateQuote(['- the endpoint creates', '1. at most 36 covers'], 1, 'creates at most 36 covers')).toBeNull();
    expect(locateQuote(['## The endpoint creates', 'at most 36 covers'], 1, 'creates at most 36 covers')).toBeNull();
    // a list item's own continuation line still joins
    expect(locateQuote(['- the endpoint creates', '  at most 36 covers'], 1, 'creates at most 36 covers')).toBe(1);
  });
  it('does not join lines across a blank line', () => {
    expect(locateQuote(['the endpoint creates', '', 'at most 36 covers'], 1, 'creates at most 36 covers')).toBeNull();
  });
});
