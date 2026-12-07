import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config({ override: false });

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return v.trim().toLowerCase() === 'true';
}

export function resolveWorkerId(argv: string[] = process.argv.slice(2)): string {
  for (const a of argv) {
    if (a.startsWith('--worker=')) return a.slice('--worker='.length).trim();
    if (a.startsWith('--worker-id=')) return a.slice('--worker-id='.length).trim();
  }
  const flagIdx = argv.findIndex((a) => a === '--worker' || a === '--worker-id');
  if (flagIdx >= 0 && argv[flagIdx + 1]) return argv[flagIdx + 1].trim();
  const positional = argv.find((a) => !a.startsWith('-') && /^worker-[\w-]+$/i.test(a));
  if (positional) return positional.trim();
  return process.env.WORKER_ID || 'worker-1';
}

export const env = {
  port: num('PORT', 3002),
  databaseUrl:
    process.env.DATABASE_URL ||
    'postgresql://postgres:postgres@localhost:5432/tiktok_scraper',
  workerId: resolveWorkerId(),
  resolveWorkerId,
  sessionPath: process.env.SESSION_PATH || '',
  proxyServer: process.env.PROXY_SERVER || '',
  // true = browser headless. Default false: headless Chrome lebih gampang
  // terdeteksi TikTok, jadi nyalakan hanya kalau memang perlu (server tanpa display).
  headless: bool('HEADLESS', false),
  phase1: {
    // Nunggu item pertama muncul sebelum scroll & hitung stall, supaya loading
    // awal (apalagi lewat proxy) nggak dianggap "hasil habis".
    initialLoadTimeoutMs: num('PHASE1_INITIAL_LOAD_TIMEOUT_MS', 12000),
    maxScrolls: num('PHASE1_MAX_SCROLLS', 800),
    // Kalau N scroll berturut-turut tidak menghasilkan item konten baru,
    // halaman dianggap macet. Normalnya Phase 1 berhenti saat indikator
    // "Tidak ada hasil lainnya" muncul; maxScrolls tetap menjadi hard cap.
    maxStallScrolls: num('PHASE1_MAX_STALL_SCROLLS', 15),
  },
  phase2: {
    delayMinMs: num('PHASE2_DELAY_MIN_MS', 10000),
    delayMaxMs: num('PHASE2_DELAY_MAX_MS', 30000),
    // Istirahat panjang setiap N job (acak antara min..max job)
    breakEveryMin: num('PHASE2_BREAK_EVERY_MIN', 5),
    breakEveryMax: num('PHASE2_BREAK_EVERY_MAX', 9),
    breakMinMs: num('PHASE2_BREAK_MIN_MS', 120000),
    breakMaxMs: num('PHASE2_BREAK_MAX_MS', 420000),
  },
  jobStaleMinutes: num('JOB_STALE_MINUTES', 20),
  maxJobRetry: num('MAX_JOB_RETRY', 3),
  workerPollMs: num('WORKER_POLL_MS', 3000),
  // Notif anomali ke Telegram (src/workers/anomalyNotifier.ts). Kosong = cuma log ke console.
  telegram: {
    botToken: process.env.TELEGRAM_BOT_TOKEN || '',
    chatId: process.env.TELEGRAM_CHAT_ID || '',
  },
  anomalyPollMs: num('ANOMALY_POLL_MS', 30_000),
  cwd: process.cwd(),
  defaultSessionRoot: path.resolve(process.cwd(), 'sessions'),
};
