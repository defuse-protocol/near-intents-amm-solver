import { computeAddress, getAddress, JsonRpcProvider, Wallet } from 'ethers';
import { intentsContract } from '../configs/intents.config';
import { rebalanceChains, rebalanceConfig } from '../configs/rebalance.config';
import { tokens } from '../configs/tokens.config';
import { Rebalancer } from '../interfaces/rebalance.interface';
import { EvmCall } from '../utils/verify-rebalance';
import { IntentsService } from './intents.service';
import { NearService } from './near.service';
import { RebalanceService } from './rebalance.service';

/** Wires the rebalancer to the Xebra SDK, the solver's NEAR key and its EVM wallet. */
export async function createRebalanceService(near: NearService, intents: IntentsService) {
  const config = rebalanceConfig();
  // The SDK is an ES module (Node 20.19 or later can load it here). Loaded only when rebalancing is on.
  const load = (name: string) => import(name);
  const { createXebraClient } = await load('@xebra/sdk');
  const { createRebalancer } = await load('@xebra/sdk/intents');
  const rebalancer: Rebalancer = createRebalancer({
    xebra: createXebraClient(),
    oneClick: { apiKey: config.oneClickApiKey },
  });

  if (!config.dryRun) {
    if (!config.oneClickApiKey) throw new Error('ONECLICK_API_KEY is needed to rebalance (REBALANCE_DRY_RUN=false)');
    if (!config.evmPrivateKey) throw new Error('REBALANCE_EVM_PRIVATE_KEY is not defined');
    if (computeAddress(config.evmPrivateKey) !== getAddress(config.evmAddress!)) {
      throw new Error('REBALANCE_EVM_PRIVATE_KEY does not belong to REBALANCE_EVM_ADDRESS');
    }
  }

  async function sendEvm(chainId: number, call: EvmCall) {
    const index = config.chains.findIndex((name) => rebalanceChains[name].chainId === chainId);
    const url = config.rpcUrls[index] || rebalanceChains[config.chains[index]].rpcUrl;
    const provider = new JsonRpcProvider(url, chainId, { staticNetwork: true });
    const wallet = new Wallet(config.evmPrivateKey!, provider);
    const sent = await wallet.sendTransaction({ to: call.to, data: call.data, chainId });
    const receipt = await sent.wait();
    if (receipt?.status !== 1) throw new Error(`Transaction ${sent.hash} reverted`);
    return sent.hash;
  }

  return new RebalanceService(config, tokens, {
    rebalancer,
    getReserves: () => intents.getBalancesOnContract(tokens),
    signerId: near.getIntentsAccountId(),
    intentsContract,
    signMessage: (hash) => near.signMessage(hash),
    sendEvm,
  });
}
