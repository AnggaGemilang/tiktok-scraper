import { closePool } from '../db/pool';
import { env } from '../config/env';
import { listJobs, listSearches, listWorkers } from '../db/repos';
import { sleep } from '../core/helpers';

// Versi server-side yang jalan terus di background dan push ke Telegram.
// Tanpa Phase 3 dan tanpa job_sources (nggak ada di TikTok scraper).
const STALE_JOB_SECONDS = env.jobStaleMinutes * 60;
const MAX_RETRY = env.maxJobRetry;
const WORKER_HEARTBEAT_STALE_SECONDS = 120;

function secondsSince(value: string | Date | null): number {
  if (!value) return Infinity;
  return Math.floor((Date.now() - new Date(value).getTime()) / 1000);
}

async function sendTelegram(text: string): Promise<void> {
  if (!env.telegram.botToken || !env.telegram.chatId) {
    console.log('[AnomalyNotifier] (Telegram belum di-setup, cuma log)\n' + text);
    return;
  }
  const url = `https://api.telegram.org/bot${env.telegram.botToken}/sendMessage`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: env.telegram.chatId,
        text,
        disable_web_page_preview: true,
      }),
    });
    if (!res.ok) {
      console.error('[AnomalyNotifier] Telegram API error:', res.status, await res.text());
    }
  } catch (err) {
    console.error('[AnomalyNotifier] Gagal kirim Telegram:', err);
  }
}

/** Kumpulkan semua anomali saat ini jadi Map<key, pesan singkat>. */
async function collectAnomalies(): Promise<Map<string, string>> {
  const found = new Map<string, string>();

  const workers = await listWorkers();
  for (const w of workers) {
    const ago = secondsSince(w.last_seen_at);
    // stopped_at terisi = dimatikan rapi, sengaja, bukan anomali.
    if (ago > WORKER_HEARTBEAT_STALE_SECONDS && !w.stopped_at) {
      const agoText = Number.isFinite(ago) ? `${Math.floor(ago / 60)}m` : 'belum pernah';
      found.set(
        `worker-stale:${w.worker_key}`,
        `🔴 Worker mati mendadak? ${w.worker_key} belum heartbeat ${agoText} (bukan dimatikan rapi)`
      );
    }

    // Cooldown (captcha / session invalid) butuh tindakan operator — nggak
    // pulih otomatis. Di TikTok ini anomali paling sering.
    if (w.status === 'cooldown') {
      found.set(
        `worker-cooldown:${w.worker_key}`,
        `🟠 Worker ${w.worker_key} cooldown${w.notes ? ` — ${w.notes}` : ''}. ` +
          `Cek captcha/login, lalu PATCH /workers/${w.worker_key} status=active.`
      );
    }
  }

  const processingJobs = await listJobs({ status: 'processing', limit: 200 });
  for (const j of processingJobs) {
    const ago = secondsSince(j.claimed_at);
    if (ago > STALE_JOB_SECONDS) {
      found.set(
        `job-stale:${j.id}`,
        `🔴 Job macet: #${j.id} (${j.video_id}) sudah "processing" ${Math.floor(ago / 60)}m di worker ${j.worker_id}`
      );
    }
    if (j.retry_count >= MAX_RETRY - 1) {
      found.set(
        `job-risky:${j.id}:${j.retry_count}`,
        `🟡 Job hampir give-up: #${j.id} retry ${j.retry_count}/${MAX_RETRY}${j.last_error ? ` — ${j.last_error}` : ''}`
      );
    }
  }

  const failedJobs = await listJobs({ status: 'failed', limit: 20 });
  for (const j of failedJobs.slice(0, 10)) {
    found.set(
      `job-failed:${j.id}`,
      `🔴 Job gagal: #${j.id} (${j.video_id})${j.last_error ? ` — ${j.last_error}` : ''}`
    );
  }

  const searches = await listSearches();
  for (const s of searches.filter((x) => x.status === 'failed').slice(0, 10)) {
    found.set(
      `search-failed:${s.id}`,
      `🔴 Search gagal: #${s.id} "${s.query}"${s.error_message ? ` — ${s.error_message}` : ''}`
    );
  }

  return found;
}

let stopping = false;
const onStop = () => {
  stopping = true;
};
process.on('SIGINT', onStop);
process.on('SIGTERM', onStop);

async function main() {
  console.log('[AnomalyNotifier] starting, poll every', env.anomalyPollMs, 'ms');
  if (!env.telegram.botToken || !env.telegram.chatId) {
    console.warn(
      '[AnomalyNotifier] TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID belum di-set — jalan tapi cuma log ke console.'
    );
  }

  // Key anomali yang sudah pernah dinotif. Di-replace penuh tiap tick supaya
  // anomali yang sudah resolve "dilupakan" — kalau muncul lagi, dinotif ulang.
  let notified = new Set<string>();

  while (!stopping) {
    try {
      const current = await collectAnomalies();
      const newOnes: string[] = [];
      for (const [key, msg] of current) {
        if (!notified.has(key)) newOnes.push(msg);
      }
      if (newOnes.length > 0) {
        const text = `⚠️ Anomali baru terdeteksi (TikTok Scraper):\n\n${newOnes.join('\n')}`;
        console.log('[AnomalyNotifier]', text);
        await sendTelegram(text);
      }
      notified = new Set(current.keys());
    } catch (err) {
      console.error('[AnomalyNotifier] tick error:', err);
    }
    await sleep(env.anomalyPollMs);
  }

  await closePool();
  console.log('[AnomalyNotifier] stopped');
  process.exit(0);
}

main().catch(async (err) => {
  console.error('[AnomalyNotifier] fatal:', err);
  await closePool().catch(() => {});
  process.exit(1);
});
