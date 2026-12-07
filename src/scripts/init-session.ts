/**
 * Interactive session login untuk 1 worker.
 *
 * Usage:
 *   set WORKER_ID=worker-1
 *   npm run session
 *
 * Atau:
 *   npx tsx src/scripts/init-session.ts worker-1
 *
 * Browser dibuka di session_path worker → login manual TikTok →
 * tekan Enter di terminal → session_ready=true di DB.
 */
import * as path from 'path';
import * as readline from 'readline';
import { env, resolveWorkerId } from '../config/env';
import { closePool } from '../db/pool';
import {
  ensureWorkerAccount,
  getWorkerByKey,
  setWorkerSessionReady,
} from '../db/repos';
import { closeBrowser, getPage } from '../core/browser';
import { verifySessionOnHome } from '../core/sessionGuard';

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function main() {
  const workerKey = resolveWorkerId(process.argv.slice(2));
  console.log(`[session] worker_key=${workerKey}`);

  let account = await getWorkerByKey(workerKey);
  if (!account) {
    const sessionPath =
      env.sessionPath || path.resolve(env.defaultSessionRoot, workerKey);
    account = await ensureWorkerAccount({
      workerKey,
      sessionPath,
      proxyUrl: env.proxyServer || null,
      tiktokAccount: workerKey,
    });
    console.log(`[session] auto-created worker_accounts row`);
  }

  console.log(`[session] session_path=${account.session_path}`);
  console.log(`[session] proxy=${account.proxy_url || '-'}`);
  console.log(`[session] Opening browser — login TikTok manually, then return here.`);

  const page = await getPage({
    sessionPath: account.session_path,
    proxyUrl: account.proxy_url,
    headless: false,
  });

  await page.goto('https://www.tiktok.com/', {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });

  await ask('\n>>> Setelah login sukses (feed For You terlihat), tekan ENTER di sini... ');

  const check = await verifySessionOnHome(page);
  if (!check.ok) {
    console.error(`[session] GAGAL: ${check.message}`);
    console.error('[session] session_ready tetap FALSE. Coba login lagi.');
    await setWorkerSessionReady(workerKey, false);
    await closeBrowser();
    await closePool();
    process.exit(1);
  }

  await setWorkerSessionReady(workerKey, true);
  console.log('[session] OK — session_ready=true. Worker boleh claim job.');
  await closeBrowser();
  await closePool();
}

main().catch(async (err) => {
  console.error('[session] fatal:', err);
  await closeBrowser().catch(() => {});
  await closePool().catch(() => {});
  process.exit(1);
});
