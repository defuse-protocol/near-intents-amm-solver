import { CacheService } from './services/cache.service';
import { CronService } from './services/cron.service';
import { IntentsService } from './services/intents.service';
import { NearService } from './services/near.service';
import { QuoterService } from './services/quoter.service';
import { HttpService } from './services/http.service';
import { WebsocketConnectionService } from './services/websocket-connection.service';
import { WorkerService } from './services/worker.service';
import { teeEnabled } from 'src/configs/tee.config';
import { rebalanceConfig } from 'src/configs/rebalance.config';
import { createRebalanceService } from './services/rebalance.factory';

export async function app() {
  const cacheService = new CacheService();

  const nearService = new NearService();
  await nearService.init();

  const intentsService = new IntentsService(nearService);
  await intentsService.init();

  if (teeEnabled) {
    const workerService = new WorkerService(nearService);
    await workerService.init();
  }

  const quoterService = new QuoterService(cacheService, nearService, intentsService);
  await quoterService.updateCurrentState();

  const cronService = new CronService(quoterService);
  cronService.start();

  const websocketService = new WebsocketConnectionService(quoterService, cacheService);
  websocketService.start();

  if (rebalanceConfig().enabled) {
    // In TEE mode the reserves belong to the pool contract, which this does not handle.
    if (teeEnabled) throw new Error('REBALANCE_ENABLED is not supported in TEE mode');
    const rebalanceService = await createRebalanceService(nearService, intentsService);
    rebalanceService.start();
  }

  const httpService = new HttpService();
  httpService.start();
}
