export function clampRefund(paid: number, asked: number): number {
  return Math.max(0, Math.min(asked, paid));
}
