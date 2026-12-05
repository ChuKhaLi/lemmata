import { expect, it } from 'vitest';
import { clampRefund } from '../../src/refund';

it('weak: returns a number', () => {
  expect(typeof clampRefund(10, 5)).toBe('number');
});
