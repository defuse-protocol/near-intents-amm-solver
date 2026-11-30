/** Optional USDC rebalancing between the AMM's two tokens. Off unless REBALANCE_ENABLED=true. */

export type RebalanceChainName = 'base' | 'arbitrum' | 'polygon' | 'avalanche';

export type RebalanceChain = {
  chainId: number;
  /** Circle's CCTP domain. */
  domain: number;
  usdc: `0x${string}`;
  /** Public RPC, used unless REBALANCE_RPC_URLS names another. */
  rpcUrl: string;
};

// Circle's published addresses: https://developers.circle.com/cctp/evm-smart-contracts
export const rebalanceChains: Record<RebalanceChainName, RebalanceChain> = {
  base: {
    chainId: 8453,
    domain: 6,
    usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    rpcUrl: 'https://mainnet.base.org',
  },
  arbitrum: {
    chainId: 42161,
    domain: 3,
    usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    rpcUrl: 'https://arb1.arbitrum.io/rpc',
  },
  polygon: {
    chainId: 137,
    domain: 7,
    usdc: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
    rpcUrl: 'https://polygon-bor-rpc.publicnode.com',
  },
  avalanche: {
    chainId: 43114,
    domain: 1,
    usdc: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E',
    rpcUrl: 'https://api.avax.network/ext/bc/C/rpc',
  },
};

/** CCTP V2 TokenMessengerV2, the same address on each chain above. */
export const tokenMessenger = '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d';
/** Where the Xebra API's fee step pays. A fee step to any other address is refused. */
export const xebraFeeAddress = '0x56e819d6f22b92abbeecfc3154e1e389330e17dd';

export function rebalanceConfig(env: NodeJS.ProcessEnv = process.env) {
  const units = (usdc: string) => BigInt(Math.round(Number(usdc) * 1e6));
  return {
    enabled: env.REBALANCE_ENABLED === 'true',
    dryRun: env.REBALANCE_DRY_RUN !== 'false',
    /** Chains of AMM_TOKEN1_ID and AMM_TOKEN2_ID, in that order. */
    chains: (env.REBALANCE_CHAINS ?? '').split(',').map((c) => c.trim()) as RebalanceChainName[],
    lowShare: Number(env.REBALANCE_LOW_SHARE ?? '0.2'),
    minAmount: units(env.REBALANCE_MIN_AMOUNT ?? '10000'),
    maxAmount: units(env.REBALANCE_MAX_AMOUNT ?? '100000'),
    maxFee: units(env.REBALANCE_MAX_FEE ?? '25'),
    intervalMs: Number(env.REBALANCE_INTERVAL_MS ?? '60000'),
    evmAddress: env.REBALANCE_EVM_ADDRESS as `0x${string}` | undefined,
    evmPrivateKey: env.REBALANCE_EVM_PRIVATE_KEY as `0x${string}` | undefined,
    rpcUrls: (env.REBALANCE_RPC_URLS ?? '').split(',').map((u) => u.trim()),
    oneClickApiKey: env.ONECLICK_API_KEY,
  };
}

export type RebalanceConfig = ReturnType<typeof rebalanceConfig>;
