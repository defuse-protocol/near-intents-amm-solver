import Big from 'big.js';
import { IMetadata, IQuoteRequestData, IQuoteResponseData } from '../interfaces/websocket.interface';
import { CacheService } from './cache.service';
import { marginPercent, quoteDeadlineExtraMs, quoteDeadlineMaxMs } from '../configs/quoter.config';
import { tokens } from '../configs/tokens.config';
import { IntentsService } from './intents.service';
import { LoggerService } from './logger.service';
import { makeNonReentrant } from '../utils/make-nonreentrant';

type State = {
  reserves: Record<string, string>;
  nonce: string;
  nonceExpiresAt?: Date;
};

const OneClickPartnerId = '1click';
const RouterPartnerId = 'router-solver';

export class QuoterService {
  private currentState?: State;

  private logger = new LoggerService('quoter');

  public constructor(
    private readonly cacheService: CacheService,
    private readonly intentsService: IntentsService,
  ) {}

  private isFrom1Click(logger: LoggerService, metadata?: IMetadata): boolean {
    const partnerId = metadata?.partner_id;
    const isTrustedPartner = partnerId !== undefined && [OneClickPartnerId, RouterPartnerId].includes(partnerId);

    if (isTrustedPartner) {
      logger.info('Request from 1click or router solver');

      return true;
    }

    logger.info('Request is not from 1click or router solver');
    return false;
  }

  public updateCurrentState = makeNonReentrant(async () => {
    const reserves = await this.intentsService.getBalances(tokens);
    if (!this.currentState || !reserves.every((reserve, i) => reserve === this.currentState!.reserves[tokens[i]])) {
      const { nonce, expiresAt } = this.intentsService.generateQuoteNonce(this.nonceInput(reserves));
      this.currentState = {
        reserves: reserves.reduce((m, reserve, i) => ((m[tokens[i]] = reserve), m), {} as Record<string, string>),
        nonce,
        nonceExpiresAt: expiresAt,
      };
    }
    this.logger.debug(`Current state: ${JSON.stringify(this.currentState)}`);
  });

  public async getQuoteResponse(
    params: IQuoteRequestData,
    metadata: IMetadata,
  ): Promise<IQuoteResponseData | undefined> {
    const logger = this.logger.toScopeLogger(params.quote_id);
    if (params.min_deadline_ms > quoteDeadlineMaxMs) {
      logger.info(`min_deadline_ms exceeds maximum allowed value: ${params.min_deadline_ms} > ${quoteDeadlineMaxMs}`);
      return;
    }

    const { currentState, isFrom1Click } = this;
    if (!currentState) {
      logger.error(`Quoter state is not yet initialized`);
      return;
    }

    const oneClickOnly = process.env.ONE_CLICK_API_ONLY?.toLowerCase() === 'true';
    if (oneClickOnly && !isFrom1Click(logger, metadata)) {
      return;
    }

    const reserveIn = currentState.reserves[params.defuse_asset_identifier_in];
    if (!reserveIn) {
      logger.error(`Reserve for token ${params.defuse_asset_identifier_in} not found`);
      return;
    }
    const reserveOut = currentState.reserves[params.defuse_asset_identifier_out];
    if (!reserveOut) {
      logger.error(`Reserve for token ${params.defuse_asset_identifier_out} not found`);
      return;
    }

    const amount = this.calculateQuote(
      params.defuse_asset_identifier_in,
      params.defuse_asset_identifier_out,
      params.exact_amount_in,
      params.exact_amount_out,
      reserveIn,
      reserveOut,
      marginPercent,
      logger,
    );
    if (amount === '0') {
      logger.info('Calculated amount is 0');
      return;
    }

    const amountOut = params.exact_amount_out ? params.exact_amount_out : amount;

    if (new Big(amountOut).gte(new Big(reserveOut))) {
      logger.error(
        `Solver account doesn't have enough ${params.defuse_asset_identifier_out} tokens on contract to quote`,
      );
      return;
    }

    const quoteDeadlineMs = params.min_deadline_ms + quoteDeadlineExtraMs;
    const deadline = new Date(Date.now() + quoteDeadlineMs);
    const nonce = this.nonceFor(currentState, deadline);
    if (!nonce) {
      logger.info(
        `Quote deadline ${deadline.toISOString()} exceeds nonce expiry ${currentState.nonceExpiresAt?.toISOString()}`,
      );
      return;
    }

    const { signedData, quoteHash } = await this.intentsService.signTokenDiff(
      {
        [params.defuse_asset_identifier_in]: params.exact_amount_in ? params.exact_amount_in : amount,
        [params.defuse_asset_identifier_out]: `-${params.exact_amount_out ? params.exact_amount_out : amount}`,
      },
      deadline,
      nonce,
    );

    const quoteResp: IQuoteResponseData = {
      quote_id: params.quote_id,
      quote_output: {
        amount_in: params.exact_amount_out ? amount : undefined,
        amount_out: params.exact_amount_in ? amount : undefined,
      },
      signed_data: signedData,
    };

    this.cacheService.set(quoteHash, quoteResp, quoteDeadlineMs / 1000);

    return quoteResp;
  }

  private nonceInput(reserves: string[]) {
    return `reserves:${reserves.join(':')}`;
  }

  /**
   * A versioned nonce must outlive every quote signed with it, otherwise the
   * contract rejects the intent. A fresh nonce for the same reserves is derived
   * only once the current one has expired, so every quote signed with the old
   * nonce is already dead and quotes never stop excluding each other. Until
   * then a quote that would outlive the nonce is not given (returns undefined).
   */
  private nonceFor(state: State, deadline: Date): string | undefined {
    if (!state.nonceExpiresAt) {
      return state.nonce;
    }

    if (state.nonceExpiresAt < new Date()) {
      const reserves = tokens.map((token) => state.reserves[token]);
      const { nonce, expiresAt } = this.intentsService.generateQuoteNonce(this.nonceInput(reserves));
      state.nonce = nonce;
      state.nonceExpiresAt = expiresAt;
      this.logger.info(`Quote nonce expired, new expiry ${expiresAt?.toISOString()}`);
    }

    return state.nonceExpiresAt && state.nonceExpiresAt < deadline ? undefined : state.nonce;
  }

  public calculateQuote(
    tokenIn: string,
    tokenOut: string,
    amountIn: string | undefined,
    amountOut: string | undefined,
    reserveIn: string,
    reserveOut: string,
    marginPercent: number,
    logger: LoggerService,
  ) {
    let amountStr = '0';

    if (amountIn) {
      amountStr = getAmountOut(new Big(amountIn), new Big(reserveIn), new Big(reserveOut), marginPercent);
      logger.info(
        `Calculated quote result for ${tokenIn} / ${amountIn} -> ${tokenOut} = ${amountStr} with margin ${marginPercent}%`,
      );
    } else if (amountOut) {
      amountStr = getAmountIn(new Big(amountOut), new Big(reserveIn), new Big(reserveOut), marginPercent);
      logger.info(
        `Calculated quote result for ${tokenIn} -> ${tokenOut} / ${amountOut} = ${amountStr} with margin ${marginPercent}%`,
      );
    }

    return amountStr;
  }
}

export function getAmountOut(amountIn: Big, reserveIn: Big, reserveOut: Big, marginPercent: number) {
  if (amountIn.lte(0)) throw new Error('INSUFFICIENT_INPUT_AMOUNT');
  if (reserveIn.lte(0) || reserveOut.lte(0)) throw new Error('INSUFFICIENT_LIQUIDITY');
  const marginBips = Math.floor(marginPercent * 100);
  const amountInWithFee = amountIn.mul(10000 - marginBips);
  const numerator = amountInWithFee.mul(reserveOut);
  const denominator = reserveIn.mul(10000).add(amountInWithFee);
  return numerator.div(denominator).toFixed(0, Big.roundDown);
}

export function getAmountIn(amountOut: Big, reserveIn: Big, reserveOut: Big, marginPercent: number) {
  if (amountOut.lte(0)) throw new Error('INSUFFICIENT_OUTPUT_AMOUNT');
  if (reserveIn.lte(0) || reserveOut.lte(amountOut)) throw new Error('INSUFFICIENT_LIQUIDITY');
  const marginBips = Math.floor(marginPercent * 100);
  const numerator = reserveIn.mul(amountOut).mul(10000);
  const denominator = reserveOut.sub(amountOut).mul(10000 - marginBips);
  return numerator.div(denominator).toFixed(0, Big.roundUp);
}
