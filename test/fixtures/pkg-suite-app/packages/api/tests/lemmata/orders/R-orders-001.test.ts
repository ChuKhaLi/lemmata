import { describe, expect, it } from 'vitest';
import { witness } from 'lemmata/witness';
import { orderTotal } from '../../../src/orders';

describe('order total', () => {
  it('runs with the package config [R-orders-001]', () => {
    expect(process.env.ORDERS_CONFIG).toBe('packages/api');
  });

  it('never goes below zero [R-orders-001]', () => {
    const prices = [10, 5];
    if (prices.reduce((a, b) => a + b, 0) < 100) witness('R-orders-001');
    expect(orderTotal(prices, 100)).toBe(0);
    expect(orderTotal(prices, 3)).toBe(12);
  });
});
