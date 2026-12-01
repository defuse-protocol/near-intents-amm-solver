/**
 * The part of `createRebalancer` from `@xebra/sdk/intents` that the rebalancer uses. Declared here
 * because the SDK exports its types through `exports` only, which this project's module resolution
 * does not read.
 */
export type RebalanceRequest = {
  intentsAccount: string;
  from: string;
  to: string;
  amount: string;
  fromWallet: string;
  toWallet: string;
  maxTotalFee?: string;
};

export type Withdrawal = { depositAddress: string; receives: string; intent: { payload: unknown } };

export type Rebalancer = {
  estimate(r: RebalanceRequest): Promise<{
    fromAsset: string;
    toAsset: string;
    arrives: string;
    fees: { total: string };
    direct: { arrives: string | null };
    better: 'rebalance' | 'direct';
  }>;
  startWithdrawal(r: RebalanceRequest): Promise<Withdrawal>;
  submitWithdrawal(w: Withdrawal, signed: { public_key: string; signature: string }): Promise<unknown>;
  prepareDeposit(
    r: RebalanceRequest,
    o: { amount: string },
  ): Promise<{
    depositAddress: string;
    build: {
      steps: { id: string; tx: { kind: string; chainId?: number; to?: string; data?: string; value?: string } }[];
    };
  }>;
  waitFor(depositAddress: string): Promise<string>;
};
