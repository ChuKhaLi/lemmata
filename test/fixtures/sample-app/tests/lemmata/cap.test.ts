import { describe, expect, it } from 'vitest';
import { witness } from 'lemmata/witness';
import { pickCovers } from '../../src/cap';

describe('cap', () => {
  it('never more than 36 [R-demo-001]', () => {
    const input = Array.from({ length: 50 }, (_, i) => `clip-${i}`);
    if (input.length > 36) witness('R-demo-001');
    expect(pickCovers(input).length).toBeLessThanOrEqual(36);
  });

  it('keeps order [R-demo-002]', () => {
    const input = ['a', 'b', 'c'];
    expect(pickCovers(input)).toEqual(['a', 'b', 'c']);
  });
});
