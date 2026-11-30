import bs58 from 'bs58';
import { RebalanceConfig, rebalanceChains } from '../configs/rebalance.config';
import { SignStandardEnum } from '../interfaces/intents.interface';
import { Rebalancer } from '../interfaces/rebalance.interface';
import { serializeIntent } from '../utils/hashing';
import { makeNonReentrant } from '../utils/make-nonreentrant';
import { planMove } from '../utils/rebalance-plan';
import { EvmCall, IntentPayload, verifySteps, verifyWithdrawalIntent } from '../utils/verify-rebalance';
import { LoggerService } from './logger.service';

export type RebalanceDeps = {
  rebalancer: Rebalancer;
  /** The solver's balances on the Intents contract, in `tokens` order. */
  getReserves: () => Promise<string[]>;
  signerId: string;
  intentsContract: string;
  signMessage: (hash: Buffer) => Promise<{ signature: Uint8Array; publicKey: { data: Uint8Array } }>;
  /** Sends one verified transaction from the rebalancing wallet and waits for it to succeed. */
  sendEvm: (chainId: number, call: EvmCall) => Promise<string>;
};

const toUsdc = (units: bigint) =>
  `${units / BigInt(1_000_000)}.${(units % BigInt(1_000_000)).toString().padStart(6, '0')}`;
const toUnits = (usdc: string) => {
  const [whole, fraction = ''] = usdc.split('.');
  return BigInt(whole + fraction.padEnd(6, '0').slice(0, 6));
};

/**
 * Keeps the AMM's two USDC reserves usable when one chain's side runs low: withdraw from the other
 * side to the solver's own wallet, burn it with Circle's CCTP, and deposit the mint back into
 * NEAR Intents. Reserves are smaller while a move is in flight, so quotes reflect that.
 */
export class RebalanceService {
  private logger = new LoggerService('rebalance');
  /** Set when a run fails after funds may have left Intents. Needs an operator; cleared by restart. */
  private halted = false;

  public constructor(
    private readonly config: RebalanceConfig,
    private readonly tokens: string[],
    private readonly deps: RebalanceDeps,
  ) {
    for (const name of config.chains) {
      if (!rebalanceChains[name]) throw new Error(`REBALANCE_CHAINS: unsupported chain "${name}"`);
    }
    if (config.chains.length !== 2 || config.chains[0] === config.chains[1]) {
      throw new Error('REBALANCE_CHAINS must name two different chains, in AMM_TOKEN1_ID, AMM_TOKEN2_ID order');
    }
    if (config.maxAmount < config.minAmount) {
      throw new Error('REBALANCE_MAX_AMOUNT must not be below REBALANCE_MIN_AMOUNT');
    }
    if (!config.evmAddress) throw new Error('REBALANCE_EVM_ADDRESS is not defined');
  }

  public start() {
    setInterval(() => this.run(), this.config.intervalMs);
    this.logger.info(`Rebalancing started${this.config.dryRun ? ' (dry run: nothing is signed or sent)' : ''}`);
  }

  public run = makeNonReentrant(async () => {
    if (this.halted) return;
    try {
      await this.rebalanceOnce();
    } catch (error) {
      this.logger.error(
        this.halted
          ? 'Rebalancing HALTED: a run failed after funds may have left Intents. Check the logged deposit addresses and the wallet, then restart.'
          : 'Rebalance run failed before anything was signed',
        error as Error,
      );
    }
  });

  private async rebalanceOnce() {
    const { config, deps } = this;
    const reserves = (await deps.getReserves()).map((r) => BigInt(r)) as [bigint, bigint];
    const move = planMove(reserves, config);
    if (!move) return;

    const from = config.chains[move.from];
    const to = config.chains[move.to];
    const request = {
      intentsAccount: deps.signerId,
      from,
      to,
      amount: toUsdc(move.amount),
      fromWallet: config.evmAddress!,
      toWallet: config.evmAddress!,
    };

    const estimate = await deps.rebalancer.estimate(request);
    // The chain names are configuration; make sure they really are the AMM's two tokens.
    if (estimate.fromAsset !== this.tokens[move.from] || estimate.toAsset !== this.tokens[move.to]) {
      throw new Error(
        `REBALANCE_CHAINS does not match the AMM tokens: ${estimate.fromAsset}, ${
          estimate.toAsset
        } vs ${this.tokens.join(', ')}`,
      );
    }
    this.logger.info(
      `${request.amount} USDC ${from} -> ${to}: ${estimate.arrives} arrives, fees ${estimate.fees.total}; ` +
        `same move as one Intents swap: ${estimate.direct.arrives ?? 'no quote'}`,
    );
    if (estimate.better !== 'rebalance') return this.logger.info('Skipping: the direct swap leaves more');
    if (toUnits(estimate.fees.total) > config.maxFee) return this.logger.info('Skipping: fees above the maximum');
    if (config.dryRun) return this.logger.info('Dry run: not moving anything');

    // 1. Withdraw from Intents to the solver's own wallet.
    const withdrawal = await deps.rebalancer.startWithdrawal(request);
    const payload = withdrawal.intent.payload as IntentPayload;
    verifyWithdrawalIntent(payload, {
      signerId: deps.signerId,
      intentsContract: deps.intentsContract,
      depositAddress: withdrawal.depositAddress,
      assetId: this.tokens[move.from],
      amount: move.amount,
    });
    // What the wallet is promised bounds what is bridged: checked before anything is signed.
    const amount = toUnits(withdrawal.receives);
    const withdrawFee = move.amount - amount;
    if (amount <= BigInt(0) || withdrawFee < BigInt(0) || withdrawFee > config.maxFee) {
      throw new Error(`Refusing to sign: withdrawal would deliver ${withdrawal.receives} of ${request.amount}`);
    }
    const bridgeBudget = config.maxFee - withdrawFee;
    const signed = await deps.signMessage(
      serializeIntent(payload.message, payload.recipient, payload.nonce, SignStandardEnum.nep413),
    );
    this.logger.info(`Withdrawing, 1Click deposit address ${withdrawal.depositAddress}`);
    this.halted = true; // from here a failure needs a person to look
    await deps.rebalancer.submitWithdrawal(withdrawal, {
      signature: `ed25519:${bs58.encode(signed.signature)}`,
      public_key: `ed25519:${bs58.encode(signed.publicKey.data)}`,
    });
    const withdrawn = await deps.rebalancer.waitFor(withdrawal.depositAddress);
    if (withdrawn !== 'SUCCESS') throw new Error(`Withdrawal ended ${withdrawn}`);

    // 2. Burn on the source chain, minting into a deposit address on the destination.
    const deposit = await deps.rebalancer.prepareDeposit(
      { ...request, maxTotalFee: toUsdc(bridgeBudget) },
      { amount: withdrawal.receives },
    );
    const calls = verifySteps(deposit.build.steps, {
      from: rebalanceChains[from],
      to: rebalanceChains[to],
      depositAddress: deposit.depositAddress,
      amount,
      maxFee: bridgeBudget,
    });
    this.logger.info(`Bridging, 1Click deposit address ${deposit.depositAddress}`);
    for (const call of calls) {
      const hash = await deps.sendEvm(rebalanceChains[from].chainId, call);
      this.logger.info(`${call.id} confirmed: ${hash}`);
    }

    // 3. 1Click credits the destination token to the solver's Intents account.
    const deposited = await deps.rebalancer.waitFor(deposit.depositAddress);
    if (deposited !== 'SUCCESS') throw new Error(`Deposit ended ${deposited}`);
    this.halted = false;
    this.logger.info(`Rebalanced ${request.amount} USDC ${from} -> ${to}`);
  }
}
