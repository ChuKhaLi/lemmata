import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { checkProperty, witness } from 'lemmata/witness';
import { clampRefund } from '../../../src/refund';

describe('refund', () => {
  it('caps an over-asked refund at what was paid [R-money-001]', () => {
    witness('R-money-001');
    expect(clampRefund(100, 250)).toBe(100);
    expect(clampRefund(100, 40)).toBe(40);
    expect(clampRefund(100, -5)).toBe(0);
  });

  it('refund never exceeds paid [R-money-001]', () => {
    witness('R-money-001');
    checkProperty(
      'R-money-001',
      fc,
      fc.property(fc.nat(10_000), fc.integer({ min: -100, max: 20_000 }), (paid, asked) => {
        const r = clampRefund(paid, asked);
        return r <= paid && r >= 0;
      }),
    );
  });
});
