import * as path from 'path';
import { env, resolveWorkerId } from '../config/env';
import { closePool } from '../db/pool';
import {
  claimNextJob,
  claimQueuedSearch,
  clearWorkerStopped,
  completeJob,
  ensureWorkerAccount,
  failJob,
  getSearch,
  getWorkerByKey,
  heartbeatWorker,
  markSearchFailed,
  markSearchPhase1Done,
  markWorkerStopped,
  maybeMarkSearchDone,
  requeueSearch,
  requeueStaleJobs,
  setWorkerProxyUrl,
  setWorkerRole,
  setWorkerSessionReady,
  skipJob,
  updateWorkerStatus,
} from '../db/repos';
import { closeBrowser, getPage } from '../core/browser';
import { runPhase1 } from '../core/phase1';
import { drainJob, phase2InterJobDelay } from '../core/phase2';
import { buildSearchUrl, isTransientError, randomDelay, sleep } from '../core/helpers';
import {
  checkTiktokSession,
  isConfirmedSessionInvalid,
  verifySessionOnHome,
} from '../core/sessionGuard';
import { refreshGeonodeSession } from '../core/proxyCheck';
import { checkCaptcha } from '../core/captchaGuard';

// CLI > env WORKER_ID > default
// contoh: npm run worker -- worker-2
const WORKER_ID = resolveWorkerId(process.argv.slice(2));
// sync ke env biar modul lain konsisten
process.env.WORKER_ID = WORKER_ID;

function parseDate(d: string | Date | null | undefined): Date | null {
  if (!d) return null;
  if (d instanceof Date) return d;
  const x = new Date(d);
  return Number.isNaN(x.getTime()) ? null : x;
}

async function markSessionInvalid(reason: string): Promise<void> {
  console.error(`[Worker] SESSION INVALID: ${reason}`);
  await setWorkerSessionReady(WORKER_ID, false);
  await setWorkerRole(WORKER_ID, 'idle').catch(() => {});
}

/** Captcha BUKAN session invalid (akun tetap login) — akun didiamkan dulu
 * (cooldown) daripada di-loop terus nyoba claim ulang & malah makin sering
 * kena captcha. Operator yang nentuin kapan status di-set balik 'active'
 * lewat PATCH /workers/:key setelah keyakinan captcha-nya udah reda. */
async function markCaptchaCooldown(reason: string): Promise<void> {
  console.error(`[Worker] CAPTCHA BLOCKED: ${reason}`);
  await updateWorkerStatus(WORKER_ID, 'cooldown', `captcha: ${reason}`);
  await setWorkerRole(WORKER_ID, 'idle').catch(() => {});
}

async function main() {
  console.log(`[Worker] starting id=${WORKER_ID}`);

  const fallbackSession =
    env.sessionPath || path.resolve(env.defaultSessionRoot, WORKER_ID);

  // Pastikan row ada. Mapping session/proxy idealnya dari POST /workers
  // (ensure tidak menimpa session_path yang sudah di-set via API).
  await ensureWorkerAccount({
    workerKey: WORKER_ID,
    sessionPath: fallbackSession,
    proxyUrl: env.proxyServer || null,
    tiktokAccount: WORKER_ID,
  });
  // Worker hidup lagi -> hapus tanda "dimatikan sengaja" dari shutdown sebelumnya.
  await clearWorkerStopped(WORKER_ID);

  let account = await getWorkerByKey(WORKER_ID);
  if (!account) {
    console.error('[Worker] worker_accounts row missing — POST /workers dulu');
    process.exit(1);
  }

  if (account.status === 'banned' || account.status === 'disabled') {
    console.error(`[Worker] account status=${account.status}, exit`);
    process.exit(1);
  }

  console.log(`[Worker] session_path=${account.session_path}`);
  console.log(`[Worker] proxy=${account.proxy_url || '-'}`);
  console.log(`[Worker] session_ready=${account.session_ready}`);

  if (!account.session_ready) {
    console.error(
      `[Worker] session_ready=false. Jalankan dulu:\n` +
        `  npm run session -- ${WORKER_ID}\n` +
        `atau POST /workers/${WORKER_ID}/session`
    );
    // Tetap jalan tapi hanya heartbeat — jangan claim job
  }

  let stopping = false;

  // Heartbeat di timer terpisah: Phase 1/Phase 2 bisa berjalan puluhan menit
  // tanpa kembali ke loop utama, dan anomalyNotifier menganggap worker mati
  // kalau last_seen_at > 120 detik. Kalau proses crash, timer ikut mati.
  const heartbeatTimer = setInterval(() => {
    heartbeatWorker(WORKER_ID).catch(() => {});
  }, 30_000);

  const onStop = async () => {
    if (stopping) return;
    stopping = true;
    console.log('[Worker] graceful shutdown...');
    clearInterval(heartbeatTimer);
    // Tandai DULU sebelum tutup browser (closeBrowser bisa lama).
    await markWorkerStopped(WORKER_ID).catch(() => {});
    await setWorkerRole(WORKER_ID, 'idle').catch(() => {});
    await closeBrowser().catch(() => {});
    await closePool().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);

  let lastStaleCheck = 0;
  let lastSessionVerify = 0;
  let sessionVerifiedThisRun = false;
  let jobsSinceBreak = 0;
  let nextBreakAfter = randomDelay(env.phase2.breakEveryMin, env.phase2.breakEveryMax);

  while (!stopping) {
    try {
      await heartbeatWorker(WORKER_ID);
      account = (await getWorkerByKey(WORKER_ID))!;

      if (Date.now() - lastStaleCheck > 60_000) {
        const n = await requeueStaleJobs();
        if (n > 0) console.log(`[Worker] requeued stale jobs: ${n}`);
        lastStaleCheck = Date.now();
      }

      // Sticky session proxy (Geonode dkk) maksimal 24 jam per session ID —
      // ganti ID-nya proaktif tiap ~23 jam supaya IP exit berubah di waktu
      // yang KITA kontrol, bukan expire di tengah Phase 1/2. Umur dihitung dari
      // kolom DB (proxy_session_started_at), bukan uptime proses.
      if (account.proxy_url && !account.proxy_session_started_at) {
        // Row lama tanpa jam mulai: mulai hitung dari sekarang (perkiraan).
        await setWorkerProxyUrl(WORKER_ID, account.proxy_url);
        account = (await getWorkerByKey(WORKER_ID))!;
      }
      const sessionAgeMs = account.proxy_session_started_at
        ? Date.now() - new Date(account.proxy_session_started_at).getTime()
        : null;
      if (sessionAgeMs != null && sessionAgeMs > 23 * 60 * 60 * 1000) {
        const refreshed = refreshGeonodeSession(account.proxy_url);
        if (refreshed) {
          await setWorkerProxyUrl(WORKER_ID, refreshed);
          await closeBrowser();
          account = (await getWorkerByKey(WORKER_ID))!;
          sessionVerifiedThisRun = false;
          console.log('[Worker] proxy sticky session di-refresh (session ID baru)');
        }
      }

      // ---- Gate: session harus ready ----
      if (!account.session_ready || account.status !== 'active') {
        await setWorkerRole(WORKER_ID, 'idle');
        if (Date.now() % 30000 < env.workerPollMs) {
          console.warn(
            `[Worker] waiting session_ready (status=${account.status}, ready=${account.session_ready})`
          );
        }
        await sleep(env.workerPollMs);
        continue;
      }

      // Verify session sekali di awal run + tiap 30 menit
      if (!sessionVerifiedThisRun || Date.now() - lastSessionVerify > 30 * 60_000) {
        const page = await getPage({
          sessionPath: account.session_path,
          proxyUrl: account.proxy_url,
        });
        const check = await verifySessionOnHome(page);
        lastSessionVerify = Date.now();
        if (!check.ok) {
          if (isConfirmedSessionInvalid(check)) {
            await markSessionInvalid(check.message);
            sessionVerifiedThisRun = false;
          } else {
            // network_error/unknown — goto home-nya sendiri gagal, BUKAN bukti
            // TikTok menolak sesi. Jangan cooldown-kan worker; retry di loop berikutnya.
            console.warn(
              `[Worker] session check gagal (transient, reason=${check.reason}): ${check.message} — retry, status tidak diubah.`
            );
          }
          await sleep(env.workerPollMs);
          continue;
        }
        sessionVerifiedThisRun = true;
        console.log('[Worker] session verified OK');
      }

      // ---- 1) Phase 1 ----
      const search = await claimQueuedSearch(WORKER_ID);
      if (search) {
        await setWorkerRole(WORKER_ID, 'phase1');
        const targetUrl = buildSearchUrl(search.query);
        console.log(
          `[Worker] Phase1 claimed search=${search.id} query="${search.query}"`
        );

        try {
          const page = await getPage({
            sessionPath: account.session_path,
            proxyUrl: account.proxy_url,
          });

          // Cek login/captcha sebelum scroll
          await page.goto(targetUrl, {
            waitUntil: 'domcontentloaded',
            timeout: 45000,
          });
          await page.waitForTimeout(2000);

          const captchaGate = await checkCaptcha(page);
          if (captchaGate.blocked) {
            await requeueSearch(search.id, `captcha_blocked: ${captchaGate.message}`);
            await markCaptchaCooldown(captchaGate.message);
            continue;
          }
          const gate = await checkTiktokSession(page);
          if (!gate.ok) {
            if (isConfirmedSessionInvalid(gate)) {
              await requeueSearch(search.id, `session_invalid: ${gate.message}`);
              await markSessionInvalid(gate.message);
              sessionVerifiedThisRun = false;
            } else {
              // Transient — search di-requeue, worker TETAP active (bukan salah akun).
              await requeueSearch(search.id, `transient_error: ${gate.message}`);
              console.warn(
                `[Worker] gate check transient, search=${search.id} requeued: ${gate.message}`
              );
            }
            continue;
          }

          await runPhase1(page, {
            searchId: search.id,
            queryValue: search.query,
            excludeKeywords: search.exclude_keywords,
            whitelist: search.whitelist,
            targetUrl,
            startDate: parseDate(search.start_date),
            endDate: parseDate(search.end_date),
          });

          // post-run session check
          const after = await checkTiktokSession(page);
          if (!after.ok) {
            // Jobs yang sudah ke-insert tetap valid; tandai phase1_done partial
            await markSearchPhase1Done(search.id);
            await maybeMarkSearchDone(search.id);
            if (isConfirmedSessionInvalid(after)) {
              await markSessionInvalid(after.message);
              sessionVerifiedThisRun = false;
              console.warn(
                `[Worker] Phase1 partial done search=${search.id} (session invalid after run)`
              );
            } else {
              console.warn(
                `[Worker] Phase1 partial done search=${search.id} (transient check fail after run, reason=${after.reason}): ${after.message}`
              );
            }
          } else {
            await markSearchPhase1Done(search.id);
            await maybeMarkSearchDone(search.id);
            console.log(`[Worker] Phase1 done search=${search.id}`);
          }
        } catch (err: any) {
          const msg = String(err?.message ?? err);
          console.error(`[Worker] Phase1 failed search=${search.id}:`, msg);
          if (/^captcha_blocked/i.test(msg)) {
            await requeueSearch(search.id, msg);
            await markCaptchaCooldown(msg);
          } else if (/^session_invalid:/i.test(msg)) {
            // partial jobs tetap di DB (upsert); requeue search hanya jika belum ada job
            await requeueSearch(search.id, msg);
            await markSessionInvalid(msg);
            sessionVerifiedThisRun = false;
          } else if (/^search_error_page:/i.test(msg)) {
            // Jangan requeue otomatis: loop tiap beberapa detik cuma memperparah
            // blokir soft TikTok. Tandai gagal; operator retry lewat
            // POST /searches/:id/retry setelah IP/akun/cara akses dibereskan.
            await markSearchFailed(search.id, msg);
            console.warn(
              `[Worker] search=${search.id} gagal: TikTok menampilkan halaman error. Cek screenshot di debug/, lalu retry manual.`
            );
          } else if (/^transient_error:/i.test(msg) || isTransientError(msg)) {
            // Gangguan jaringan/infra (DNS, timeout, context ketutup) — bukan
            // salah keyword atau akun. Requeue, worker TETAP active.
            await requeueSearch(search.id, `transient_error: ${msg}`);
            console.warn(`[Worker] transient error, search=${search.id} requeued: ${msg}`);
          } else {
            await markSearchFailed(search.id, msg);
          }
        } finally {
          await setWorkerRole(WORKER_ID, 'idle');
        }
        continue;
      }

      // ---- 2) Phase 2 ----
      const job = await claimNextJob(WORKER_ID);
      if (!job) {
        await setWorkerRole(WORKER_ID, 'idle');
        await sleep(env.workerPollMs);
        continue;
      }

      await setWorkerRole(WORKER_ID, 'phase2');
      console.log(
        `[Worker] Phase2 job=${job.id} type=${job.job_type} video=${job.video_id} search=${job.search_id}`
      );

      try {
        const searchRow = await getSearch(job.search_id);
        const page = await getPage({
          sessionPath: account.session_path,
          proxyUrl: account.proxy_url,
        });

        const outcome = await drainJob(page, job, {
          startDate: parseDate(searchRow?.start_date),
          endDate: parseDate(searchRow?.end_date),
        });

        // cek captcha/login wall setelah drain
        const captchaAfter = await checkCaptcha(page);
        if (captchaAfter.blocked) {
          await failJob(job.id, `captcha_blocked: ${captchaAfter.message}`);
          await markCaptchaCooldown(captchaAfter.message);
          continue;
        }
        const sess = await checkTiktokSession(page);
        if (!sess.ok && isConfirmedSessionInvalid(sess)) {
          await failJob(job.id, `session_invalid: ${sess.message}`);
          await markSessionInvalid(sess.message);
          sessionVerifiedThisRun = false;
          continue;
        }
        if (!sess.ok) {
          // Transient (network_error/unknown) — cuma check iseng ini yang gagal,
          // BUKAN bukti scrape gagal. outcome yang sudah berhasil tetap diproses.
          console.warn(
            `[Worker] post-drain session check transient, job=${job.id} (outcome tetap diproses): ${sess.message}`
          );
        }

        if (outcome.ok) {
          await completeJob(job.id, outcome.result);
          await maybeMarkSearchDone(job.search_id);
          console.log(`[Worker] drain-done job=${job.id}`);
        } else if (outcome.skipped) {
          await skipJob(job.id, outcome.reason);
          await maybeMarkSearchDone(job.search_id);
          console.log(`[Worker] skipped job=${job.id} reason=${outcome.reason}`);
        } else {
          await failJob(job.id, outcome.error);
          console.warn(`[Worker] failed job=${job.id}: ${outcome.error}`);
        }

        const interJobDelayMs = phase2InterJobDelay();
        console.log(
          `[Worker] job=${job.id} selesai, nunggu ${interJobDelayMs}ms sebelum ambil job berikutnya (delay anti-deteksi)`
        );
        await sleep(interJobDelayMs);

        jobsSinceBreak++;
        if (jobsSinceBreak >= nextBreakAfter) {
          const breakMs = randomDelay(env.phase2.breakMinMs, env.phase2.breakMaxMs);
          console.log(`[Worker] istirahat panjang ${Math.round(breakMs / 1000)}s (anti-deteksi)`);
          await sleep(breakMs);
          jobsSinceBreak = 0;
          nextBreakAfter = randomDelay(env.phase2.breakEveryMin, env.phase2.breakEveryMax);
        }
      } catch (err: any) {
        console.error(`[Worker] job error ${job.id}:`, err);
        await failJob(job.id, String(err?.message ?? err));
      }
    } catch (loopErr: any) {
      console.error('[Worker] loop error:', loopErr);
      await sleep(env.workerPollMs);
    }
  }
}

main().catch(async (err) => {
  console.error('[Worker] fatal:', err);
  await closeBrowser().catch(() => {});
  await closePool().catch(() => {});
  process.exit(1);
});
