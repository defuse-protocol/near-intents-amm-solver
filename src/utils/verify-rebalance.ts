/**
 * Checks everything the rebalancer is asked to sign, before it is signed. The transactions and the
 * intent come from remote APIs; neither is trusted with the solver's keys. Anything unexpected throws.
 */
import { encodeBytes32String, getAddress, Interface, Result, ZeroHash, zeroPadValue } from 'ethers';
import { RebalanceChain, tokenMessenger, xebraFeeAddress } from '../configs/rebalance.config';

const abi = new Interface([
  'function approve(address spender, uint256 value)',
  'function transfer(address to, uint256 value)',
  'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)',
]);

/** Asks Circle's Forwarding Service to mint on the destination. */
const forwardHook = encodeBytes32String('cctp-forward');
const same = (a: string, b: string) => getAddress(a) === getAddress(b);

export type Step = {
  id: string;
  tx: { kind: string; chainId?: number; to?: string; data?: string; value?: string };
};

export type EvmCall = { id: 'approve' | 'burn' | 'fee'; to: `0x${string}`; data: `0x${string}` };

function fail(reason: string): never {
  throw new Error(`Refusing to sign: ${reason}`);
}

/** Decodes the call and requires the data to start with its canonical encoding (a tag may follow). */
function decode(data: string): { name: string; args: Result } {
  const call = abi.parseTransaction({ data });
  if (!call) fail('unknown function');
  const canonical = abi.encodeFunctionData(call.name, call.args);
  if (!data.toLowerCase().startsWith(canonical.toLowerCase())) fail('call data is not canonically encoded');
  return { name: call.name, args: call.args };
}

export function verifySteps(
  steps: Step[],
  expect: {
    from: RebalanceChain;
    to: RebalanceChain;
    /** The 1Click deposit address Circle must mint into. */
    depositAddress: string;
    /** The USDC units the wallet parts with, Xebra's fee included. All of it must be used. */
    amount: bigint;
    /** Most USDC units all fees together may take. */
    maxFee: bigint;
  },
): EvmCall[] {
  let approved: bigint | undefined;
  let burned: bigint | undefined;
  let circleFee = BigInt(0);
  let xebraFee = BigInt(0);
  const seen = new Set<string>();

  const calls = steps.map((step): EvmCall => {
    const { kind, chainId, to, data, value } = step.tx;
    if (seen.has(step.id)) fail(`two "${step.id}" steps`);
    seen.add(step.id);
    if (kind !== 'evm' || chainId !== expect.from.chainId) fail(`"${step.id}" is for the wrong chain`);
    if (value !== '0') fail(`"${step.id}" sends native value`);
    const target = to as `0x${string}`;
    const call = decode(data as string);

    if (step.id === 'approve' && call.name === 'approve') {
      if (!same(target, expect.from.usdc)) fail('approve is not on USDC');
      if (!same(call.args[0], tokenMessenger)) fail('approve is for an unknown spender');
      approved = call.args[1];
    } else if (step.id === 'burn' && call.name === 'depositForBurnWithHook') {
      const [amount, domain, recipient, burnToken, caller, maxFee, , hook] = call.args.toArray();
      if (!same(target, tokenMessenger)) fail('burn is not on TokenMessengerV2');
      if (domain !== BigInt(expect.to.domain)) fail('burn goes to the wrong chain');
      if (recipient.toLowerCase() !== zeroPadValue(expect.depositAddress, 32).toLowerCase()) {
        fail('burn mints to an address other than the deposit address');
      }
      if (!same(burnToken, expect.from.usdc)) fail('burn takes a token other than USDC');
      if (caller !== ZeroHash) fail('burn restricts who can mint');
      if (hook !== forwardHook) fail('burn carries an unknown hook');
      burned = amount;
      circleFee = maxFee;
    } else if (step.id === 'fee' && call.name === 'transfer') {
      if (!same(target, expect.from.usdc)) fail('fee is not paid in USDC');
      if (!same(call.args[0], xebraFeeAddress)) fail('fee goes to an unknown address');
      xebraFee = call.args[1];
    } else {
      fail(`unexpected step "${step.id}" calling ${call.name}`);
    }
    return { id: step.id as EvmCall['id'], to: target, data: data as `0x${string}` };
  });

  if (burned === undefined) fail('no burn step');
  if (approved !== undefined && approved !== burned) fail('approval differs from the amount burned');
  if (burned + xebraFee !== expect.amount) fail('the USDC leaving the wallet differs from the amount planned');
  if (circleFee + xebraFee > expect.maxFee) fail('fees exceed REBALANCE_MAX_FEE');
  return calls;
}

export type IntentPayload = { message: string; nonce: string; recipient: string; callbackUrl?: string };

/** The withdrawal intent must move only the planned token and amount, to 1Click's deposit account. */
export function verifyWithdrawalIntent(
  payload: IntentPayload,
  expect: { signerId: string; intentsContract: string; depositAddress: string; assetId: string; amount: bigint },
): void {
  if (payload.recipient !== expect.intentsContract) fail('intent is for another contract');
  if (payload.callbackUrl !== undefined) fail('intent has a callback');
  const message = JSON.parse(payload.message);
  if (message.signer_id !== expect.signerId) fail('intent has another signer');
  if (!Array.isArray(message.intents) || message.intents.length !== 1) fail('intent does more than one thing');
  const [intent] = message.intents;
  const extra = Object.keys(intent).filter((k) => !['intent', 'receiver_id', 'tokens', 'memo'].includes(k));
  if (intent.intent !== 'transfer' || extra.length) fail('intent is not a plain transfer');
  if (intent.receiver_id !== expect.depositAddress) fail('intent pays someone other than the deposit address');
  const tokens = Object.entries(intent.tokens ?? {});
  if (tokens.length !== 1 || tokens[0][0] !== expect.assetId) fail('intent moves another token');
  // Exact, not a ceiling: the bridge burns what the withdrawal promises, from the wallet's own USDC.
  if (BigInt(tokens[0][1] as string) !== expect.amount) fail('intent does not move the planned amount');
}
