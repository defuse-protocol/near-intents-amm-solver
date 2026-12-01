import { Interface } from 'ethers';
import { rebalanceChains, rebalanceConfig } from '../src/configs/rebalance.config';
import { envVariablesValidationSchema } from '../src/configs/env.validation';
import { RebalanceDeps, RebalanceService } from '../src/services/rebalance.service';
import { planMove } from '../src/utils/rebalance-plan';
import { Step, verifySteps, verifyWithdrawalIntent } from '../src/utils/verify-rebalance';

const usdc = (n: number) => BigInt(n) * BigInt(1_000_000);
const limits = { lowShare: 0.2, minAmount: usdc(10_000), maxAmount: usdc(100_000) };
const tokens = [
  'nep141:base-0x833589fcd6edb6e08f4c7c32d4f71b54bda02913.omft.near',
  'nep141:arb-0xaf88d065e77c8cc2239327c5edb3a432268e5831.omft.near',
];

describe('environment', () => {
  const check = (min: string, max: string) =>
    envVariablesValidationSchema.validate({
      NEAR_ACCOUNT_ID: 'solver.near',
      NEAR_PRIVATE_KEY: 'key',
      AMM_TOKEN1_ID: tokens[0],
      AMM_TOKEN2_ID: tokens[1],
      REBALANCE_MIN_AMOUNT: min,
      REBALANCE_MAX_AMOUNT: max,
    }).error?.message;

  it('refuses a rebalance maximum below the minimum, and allows equal limits', () => {
    expect(check('10000', '5000')).toContain('REBALANCE_MAX_AMOUNT');
    expect(check('10000', '10000')).toBeUndefined();
  });
});

describe('planMove', () => {
  it('leaves a balanced pair alone', () => {
    expect(planMove([usdc(60_000), usdc(40_000)], limits)).toBeNull();
  });
  it('moves from the full side to even the two out', () => {
    expect(planMove([usdc(10_000), usdc(90_000)], limits)).toEqual({ from: 1, to: 0, amount: usdc(40_000) });
  });
  it('keeps a very small low share', () => {
    expect(planMove([BigInt(0), usdc(100_000)], { ...limits, lowShare: 0.00001 })?.amount).toBe(usdc(50_000));
  });
  it('caps a move and skips one too small to be worth it', () => {
    expect(planMove([usdc(500_000), BigInt(0)], limits)?.amount).toBe(usdc(100_000));
    expect(planMove([usdc(9_000), usdc(500)], limits)).toBeNull();
    expect(planMove([BigInt(0), BigInt(0)], limits)).toBeNull();
  });
});

// Built by POST https://api.xebra.exchange/v1/transfers: 100 USDC Base -> Arbitrum, mint to 0x2222...
const deposit = '0x2222222222222222222222222222222222222222';
const evm = (id: string, to: string, data: string): Step => ({
  id,
  tx: { kind: 'evm', chainId: 8453, to, data, value: '0' },
});
const sample: Step[] = [
  evm(
    'approve',
    rebalanceChains.base.usdc,
    '0x095ea7b300000000000000000000000028b5a0e9c621a5badaa536219b3a228c8168cf5d0000000000000000000000000000000000000000000000000000000005f592e0',
  ),
  evm(
    'burn',
    '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d',
    '0x779b432d0000000000000000000000000000000000000000000000000000000005f592e000000000000000000000000000000000000000000000000000000000000000030000000000000000000000002222222222222222222222222222222222222222000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000110b400000000000000000000000000000000000000000000000000000000000007d000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000020636374702d666f727761726400000000000000000000000000000000000000007865627261050080218021802180218021802180218021',
  ),
  evm(
    'fee',
    rebalanceChains.base.usdc,
    '0xa9059cbb00000000000000000000000056e819d6f22b92abbeecfc3154e1e389330e17dd0000000000000000000000000000000000000000000000000000000000004e207865627261050080218021802180218021802180218021',
  ),
];
const expected = {
  from: rebalanceChains.base,
  to: rebalanceChains.arbitrum,
  depositAddress: deposit,
  amount: usdc(100),
  maxFee: usdc(1),
};
const attacker = '0x9999999999999999999999999999999999999999';
const abi = new Interface(['function approve(address,uint256)', 'function transfer(address,uint256)']);

describe('verifySteps', () => {
  it('accepts a real build', () => {
    expect(verifySteps(sample, expected).map((c) => c.id)).toEqual(['approve', 'burn', 'fee']);
  });

  const swap = (id: string, step: Step) => sample.map((s) => (s.id === id ? step : s));
  it.each([
    [
      'an approval for another spender',
      swap(
        'approve',
        evm('approve', rebalanceChains.base.usdc, abi.encodeFunctionData('approve', [attacker, usdc(100)])),
      ),
    ],
    [
      'a fee to another address',
      swap('fee', evm('fee', rebalanceChains.base.usdc, abi.encodeFunctionData('transfer', [attacker, BigInt(20000)]))),
    ],
    [
      'a transfer in place of the burn',
      swap('burn', evm('burn', rebalanceChains.base.usdc, abi.encodeFunctionData('transfer', [attacker, usdc(100)]))),
    ],
    ['a second fee', [...sample, sample[2]]],
    ['no burn', [sample[0], sample[2]]],
    ['another chain', swap('fee', { id: 'fee', tx: { ...sample[2].tx, chainId: 1 } })],
    ['native value', swap('fee', { id: 'fee', tx: { ...sample[2].tx, value: '1' } })],
  ])('refuses %s', (_, steps) => {
    expect(() => verifySteps(steps, expected)).toThrow('Refusing to sign');
  });

  it.each([
    ['another recipient', { depositAddress: attacker }],
    ['another destination', { to: rebalanceChains.polygon }],
    ['more than planned', { amount: usdc(99) }],
    ['less than planned', { amount: usdc(101) }],
    ['fees above the maximum', { maxFee: BigInt(50_000) }],
  ])('refuses a burn with %s', (_, change) => {
    expect(() => verifySteps(sample, { ...expected, ...change })).toThrow('Refusing to sign');
  });
});

describe('verifyWithdrawalIntent', () => {
  const want = {
    signerId: 'solver.near',
    intentsContract: 'intents.near',
    depositAddress: 'abc',
    assetId: tokens[0],
    amount: usdc(100),
  };
  const intent = (change: object = {}) => ({
    nonce: Buffer.alloc(32).toString('base64'),
    recipient: 'intents.near',
    message: JSON.stringify({
      signer_id: 'solver.near',
      intents: [{ intent: 'transfer', receiver_id: 'abc', tokens: { [tokens[0]]: '100000000' }, ...change }],
    }),
  });

  it('accepts a plain transfer to the deposit address', () => {
    expect(() => verifyWithdrawalIntent(intent(), want)).not.toThrow();
  });
  it.each([
    ['another receiver', { receiver_id: 'mallory.near' }],
    ['another token', { tokens: { 'nep141:wrap.near': '1' } }],
    ['a larger amount', { tokens: { [tokens[0]]: '100000001' } }],
    // The wallet would make up the difference: the bridge burns what the quote promised.
    ['a smaller amount', { tokens: { [tokens[0]]: '99999999' } }],
    ['another kind of intent', { intent: 'add_public_key' }],
    ['extra fields', { notify: {} }],
  ])('refuses %s', (_, change) => {
    expect(() => verifyWithdrawalIntent(intent(change), want)).toThrow('Refusing to sign');
  });
});

describe('RebalanceService', () => {
  const config = (env: Record<string, string> = {}) =>
    rebalanceConfig({ REBALANCE_CHAINS: 'base,arbitrum', REBALANCE_EVM_ADDRESS: deposit, ...env });
  const deps = (over: Record<string, jest.Mock> = {}) => {
    const rebalancer = {
      estimate: jest.fn().mockResolvedValue({
        fromAsset: tokens[1],
        toAsset: tokens[0],
        arrives: '39995',
        fees: { total: '4.9' },
        direct: { arrives: null },
        better: 'rebalance',
      }),
      startWithdrawal: jest.fn(),
      submitWithdrawal: jest.fn(),
      prepareDeposit: jest.fn(),
      waitFor: jest.fn(),
      status: jest.fn(),
      ...over,
    };
    return {
      rebalancer,
      getReserves: jest.fn().mockResolvedValue([usdc(10_000).toString(), usdc(90_000).toString()]),
      signerId: 'solver.near',
      intentsContract: 'intents.near',
      signMessage: jest
        .fn()
        .mockResolvedValue({ signature: new Uint8Array(64), publicKey: { data: new Uint8Array(32) } }),
      sendEvm: jest.fn(),
    } satisfies RebalanceDeps;
  };
  const withdrawal = (receiver: string) => ({
    depositAddress: 'abc',
    receives: '40000',
    intent: {
      standard: 'nep413',
      payload: {
        nonce: Buffer.alloc(32).toString('base64'),
        recipient: 'intents.near',
        message: JSON.stringify({
          signer_id: 'solver.near',
          intents: [{ intent: 'transfer', receiver_id: receiver, tokens: { [tokens[1]]: '40000000000' } }],
        }),
      },
    },
  });

  it('only estimates in a dry run', async () => {
    const d = deps();
    await new RebalanceService(config(), tokens, d).run();
    expect(d.rebalancer.estimate).toHaveBeenCalledWith(expect.objectContaining({ from: 'arbitrum', to: 'base' }));
    expect(d.rebalancer.startWithdrawal).not.toHaveBeenCalled();
  });

  it('signs nothing for a bad intent and tries again next time', async () => {
    const d = deps({ startWithdrawal: jest.fn().mockResolvedValue(withdrawal('mallory.near')) });
    const service = new RebalanceService(config({ REBALANCE_DRY_RUN: 'false' }), tokens, d);
    await service.run();
    await service.run();
    expect(d.signMessage).not.toHaveBeenCalled();
    expect(d.rebalancer.estimate).toHaveBeenCalledTimes(2);
  });

  it.each(['40001', '39000', '0'])('signs nothing when the withdrawal would deliver %s of 40000', async (receives) => {
    const d = deps({ startWithdrawal: jest.fn().mockResolvedValue({ ...withdrawal('abc'), receives }) });
    await new RebalanceService(config({ REBALANCE_DRY_RUN: 'false' }), tokens, d).run();
    expect(d.signMessage).not.toHaveBeenCalled();
    expect(d.rebalancer.submitWithdrawal).not.toHaveBeenCalled();
  });

  it('refuses a maximum below the minimum', () => {
    const limits = { REBALANCE_MIN_AMOUNT: '10000', REBALANCE_MAX_AMOUNT: '5000' };
    expect(() => new RebalanceService(config(limits), tokens, deps())).toThrow('REBALANCE_MAX_AMOUNT');
  });

  it('halts when a run fails after the withdrawal is submitted', async () => {
    const d = deps({
      startWithdrawal: jest.fn().mockResolvedValue(withdrawal('abc')),
      waitFor: jest.fn().mockRejectedValue(new Error('timed out')),
    });
    const service = new RebalanceService(config({ REBALANCE_DRY_RUN: 'false' }), tokens, d);
    await service.run();
    await service.run();
    expect(d.rebalancer.submitWithdrawal).toHaveBeenCalledTimes(1);
    expect(d.rebalancer.estimate).toHaveBeenCalledTimes(1);
  });

  it('refuses chains that are not the AMM tokens', async () => {
    const d = deps();
    await new RebalanceService(config({ REBALANCE_DRY_RUN: 'false' }), [tokens[1], tokens[0]], d).run();
    expect(d.rebalancer.startWithdrawal).not.toHaveBeenCalled();
  });
});
