import { closePool } from '../db/pool';
import { processDueSchedule } from '../db/repos';
import { sleep } from '../core/helpers';

const TICK_MS = 60_000;

let stopping = false;
const onStop = () => {
  stopping = true;
};
process.on('SIGINT', onStop);
process.on('SIGTERM', onStop);

async function main() {
  console.log('[Scheduler] starting, tick every', TICK_MS, 'ms');

  while (!stopping) {
    try {
      let processed = 0;
      while (await processDueSchedule()) {
        processed++;
      }
      if (processed > 0) {
        console.log(`[Scheduler] tick: triggered ${processed} schedule(s)`);
      }
    } catch (err) {
      console.error('[Scheduler] tick error:', err);
    }
    await sleep(TICK_MS);
  }

  await closePool();
  console.log('[Scheduler] stopped');
  process.exit(0);
}

main().catch(async (err) => {
  console.error('[Scheduler] fatal:', err);
  await closePool().catch(() => {});
  process.exit(1);
});
