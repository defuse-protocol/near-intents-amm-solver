import { IQuoteRequestData } from '../src/interfaces/websocket.interface';

jest.mock('../src/configs/tokens.config', () => ({ tokens: ['nep141:a.near', 'nep141:b.near'] }));

import { CacheService } from '../src/services/cache.service';
import { IntentsService, QuoteNonce } from '../src/services/intents.service';
import { QuoterService } from '../src/services/quoter.service';
import { quoteDeadlineExtraMs, quoteDeadlineMaxMs } from '../src/configs/quoter.config';

const now = 1_700_000_000_000;
const request: IQuoteRequestData = {
  quote_id: 'quote',
  defuse_asset_identifier_in: 'nep141:a.near',
  defuse_asset_identifier_out: 'nep141:b.near',
  exact_amount_in: '1000',
  min_deadline_ms: quoteDeadlineMaxMs,
};

function makeIntentsService(nonces: QuoteNonce[]) {
  const queue = [...nonces];
  return {
    getBalances: jest.fn().mockResolvedValue(['1000000', '1000000']),
    generateQuoteNonce: jest.fn<QuoteNonce, [string]>(() => queue.shift()!),
    signTokenDiff: jest.fn().mockResolvedValue({ signedData: {}, quoteHash: 'hash' }),
  };
}

async function quoteTwice(intents: ReturnType<typeof makeIntentsService>) {
  const quoter = new QuoterService(new CacheService(), intents as unknown as IntentsService);
  await quoter.updateCurrentState();
  await quoter.getQuoteResponse(request, {});
  await quoter.getQuoteResponse(request, {});
  return intents.signTokenDiff.mock.calls.map((call) => call[2]);
}

beforeEach(() => {
  jest.useFakeTimers({ now });
});

afterEach(() => {
  jest.useRealTimers();
});

test('quotes reuse the state nonce while it outlives the quote deadline', async () => {
  const intents = makeIntentsService([{ nonce: 'A', expiresAt: new Date(now + 10 * 60_000) }, { nonce: 'B' }]);

  expect(await quoteTwice(intents)).toEqual(['A', 'A']);
  expect(intents.generateQuoteNonce).toHaveBeenCalledTimes(1);
});

test('a quote that would outlive the nonce is refused while the nonce is still valid', async () => {
  const quoteDeadlineMs = quoteDeadlineMaxMs + quoteDeadlineExtraMs;
  const intents = makeIntentsService([{ nonce: 'A', expiresAt: new Date(now + quoteDeadlineMs - 1) }, { nonce: 'B' }]);

  expect(await quoteTwice(intents)).toEqual([]);
  expect(intents.generateQuoteNonce).toHaveBeenCalledTimes(1);
});

test('an expired nonce is replaced for the same reserves before quoting', async () => {
  const intents = makeIntentsService([
    { nonce: 'A', expiresAt: new Date(now - 1) },
    { nonce: 'B', expiresAt: new Date(now + 10 * 60_000) },
  ]);

  expect(await quoteTwice(intents)).toEqual(['B', 'B']);
  expect(intents.generateQuoteNonce).toHaveBeenCalledTimes(2);
  expect(intents.generateQuoteNonce.mock.calls[1][0]).toBe(intents.generateQuoteNonce.mock.calls[0][0]);
  expect(intents.getBalances).toHaveBeenCalledTimes(1);
});

test('a nonce without expiry is never rotated', async () => {
  const intents = makeIntentsService([{ nonce: 'A' }, { nonce: 'B' }]);

  expect(await quoteTwice(intents)).toEqual(['A', 'A']);
  expect(intents.generateQuoteNonce).toHaveBeenCalledTimes(1);
});
