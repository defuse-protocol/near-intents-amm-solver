import { createHash } from 'crypto';
import { VersionedNonceBuilder } from '@defuse-protocol/intents-sdk';

jest.mock('../src/configs/solver-mode.config', () => ({ isConfidentialMode: true }));
jest.mock('../src/configs/private-intents.config', () => ({
  privateRelayWsUrl: 'wss://relay.example',
  privateIntentsContract: 'intents.far',
  privateIntentsContractSalt: 'e110f317',
  privateTreasuryAccountId: 'treasury.near',
}));

import { IntentsService } from '../src/services/intents.service';
import { NearService } from '../src/services/near.service';
import { quoteNonceTtlMs } from '../src/configs/quoter.config';

type DecodedV1 = { salt: number[]; inner: { deadline: bigint; nonce: number[] } };

const service = new IntentsService({} as NearService);
const now = 1_700_000_000_000;

beforeEach(() => {
  jest.useFakeTimers({ now });
});

afterEach(() => {
  jest.useRealTimers();
});

test('confidential quote nonce is a versioned nonce derived from the reserves', () => {
  const { nonce, expiresAt } = service.generateQuoteNonce('reserves:1:2');

  const decoded = VersionedNonceBuilder.decodeNonce(nonce);
  const { salt, inner } = decoded.value as DecodedV1;

  expect(decoded.version).toBe(0);
  expect(Buffer.from(salt).toString('hex')).toBe('e110f317');
  expect(expiresAt?.getTime()).toBe(now + quoteNonceTtlMs);
  expect(inner.deadline).toBe(BigInt(now + quoteNonceTtlMs) * BigInt(1_000_000));

  const expectedBytes = createHash('sha256').update('reserves:1:2').digest().subarray(0, 15);
  expect(Buffer.from(inner.nonce)).toEqual(Buffer.from(expectedBytes));
});

test('quotes against the same reserves share a nonce, other reserves do not', () => {
  const first = service.generateQuoteNonce('reserves:1:2');
  const second = service.generateQuoteNonce('reserves:1:2');
  const other = service.generateQuoteNonce('reserves:1:3');

  expect(second.nonce).toBe(first.nonce);
  expect(other.nonce).not.toBe(first.nonce);
});
