export type Move = { from: 0 | 1; to: 0 | 1; amount: bigint };

/**
 * Whether one side of the pair has run low, and what to move to even the two out.
 * Both reserves are in the token's smallest unit; the two tokens are the same USDC on two chains.
 */
export function planMove(
  reserves: [bigint, bigint],
  opts: { lowShare: number; minAmount: bigint; maxAmount: bigint },
): Move | null {
  const total = reserves[0] + reserves[1];
  if (total === BigInt(0)) return null;
  const to = reserves[0] <= reserves[1] ? 0 : 1;
  const from = to === 0 ? 1 : 0;
  const scale = 1_000_000_000;
  const lowBelow = (total * BigInt(Math.round(opts.lowShare * scale))) / BigInt(scale);
  if (reserves[to] >= lowBelow) return null;
  let amount = total / BigInt(2) - reserves[to];
  if (amount > opts.maxAmount) amount = opts.maxAmount;
  if (amount < opts.minAmount) return null;
  return { from, to, amount };
}
