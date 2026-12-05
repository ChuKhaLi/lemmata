export function orderTotal(prices: number[], discount: number): number {
  const sum = prices.reduce((a, b) => a + b, 0);
  return Math.max(0, sum - discount);
}
