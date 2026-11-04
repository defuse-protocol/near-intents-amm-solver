export const quoteDeadlineMaxMs = 1 * 60 * 1000; // 1 min
export const quoteDeadlineExtraMs = 10 * 1000; // 10 seconds (extra time to add to the requested deadline)
// How long a confidential-mode quote nonce stays valid on the contract. Quotes that would
// outlive the nonce are refused, so for the last quoteDeadlineMaxMs + quoteDeadlineExtraMs of
// each period only shorter-deadline quotes go out. Must exceed that sum.
export const quoteNonceTtlMs = 10 * 60 * 1000; // 10 min

export const marginPercent = process.env.MARGIN_PERCENT ? Number(process.env.MARGIN_PERCENT) : 0.3;
