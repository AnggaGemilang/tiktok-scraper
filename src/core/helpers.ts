import type { Page } from 'playwright';

export function randomDelay(minMs: number, maxMs: number): number {
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/**
 * Error infra/jaringan (bukan salah keyword, bukan juga akun kena blokir) —
 * dipakai worker.ts buat mutusin requeue (coba lagi) vs markSearchFailed
 * (beneran nyerah).
 */
const TRANSIENT_ERROR_PATTERNS: RegExp[] = [
  /net::/i, // Chromium network error, misal net::ERR_NAME_NOT_RESOLVED
  /timeout/i,
  /disconnected/i,
  /target page.*closed/i,
  /context or browser has been closed/i,
  /execution context was destroyed/i,
  /interrupted by another navigation/i,
  /chrome-error:/i,
];

export function isTransientError(message: string): boolean {
  return TRANSIENT_ERROR_PATTERNS.some((p) => p.test(message));
}

/**
 * Tunggu hasil PERTAMA benar-benar sampai (dicek lewat `hasContent()`) sebelum
 * mulai scroll, supaya stall-counter nggak ikut menghitung loading awal
 * halaman sebagai "hasil habis". Kalau `isDefinitelyEmpty` ketemu duluan,
 * langsung berhenti tanpa menghabiskan timeout. Kalau timeout habis dan masih
 * kosong, lanjut ke scroll loop seperti biasa.
 */
export async function waitForInitialContent(
  hasContent: () => boolean,
  timeoutMs: number,
  label = 'Phase1',
  isDefinitelyEmpty?: () => Promise<boolean>
): Promise<{ isEmpty: boolean }> {
  const start = Date.now();
  while (!hasContent() && Date.now() - start < timeoutMs) {
    if (isDefinitelyEmpty && (await isDefinitelyEmpty())) {
      console.log(
        `[${label}] Teks "tidak ada hasil" terdeteksi setelah ${Date.now() - start}ms, skip langsung.`
      );
      return { isEmpty: true };
    }
    await sleep(500);
  }
  const waited = Date.now() - start;
  if (hasContent()) {
    console.log(`[${label}] Hasil pertama muncul setelah ${waited}ms, mulai scroll.`);
  } else {
    console.log(`[${label}] Belum ada hasil setelah ${waited}ms (timeout), lanjut scroll seperti biasa.`);
  }
  return { isEmpty: false };
}

/** Gerakkan kursor ke titik acak di area konten dengan beberapa langkah
 * (bukan teleport), supaya wheel/klik tidak datang dari kursor yang diam. */
export async function humanMouseMove(page: Page): Promise<void> {
  const size = page.viewportSize() ?? { width: 1280, height: 720 };
  const x = randomDelay(Math.floor(size.width * 0.3), Math.floor(size.width * 0.7));
  const y = randomDelay(Math.floor(size.height * 0.25), Math.floor(size.height * 0.75));
  await page.mouse.move(x, y, { steps: randomDelay(8, 20) });
}

export async function humanScrollDown(page: Page, distance = 400): Promise<void> {
  await humanMouseMove(page);
  await page.mouse.wheel(0, distance);
  await page.waitForTimeout(800 + Math.random() * 500);
  if (Math.random() > 0.8) {
    await page.mouse.wheel(0, -(Math.floor(Math.random() * 50) + 20));
    await page.waitForTimeout(400);
  }
}

/** Phase 1 scroll: jarak sedang, dipecah jadi 2-3 wheel kecil, jeda bervariasi. */
export async function phase1ScrollDown(page: Page): Promise<void> {
  await humanMouseMove(page);
  const total = randomDelay(350, 750);
  const chunks = randomDelay(2, 3);
  for (let i = 0; i < chunks; i++) {
    await page.mouse.wheel(0, Math.floor(total / chunks));
    await page.waitForTimeout(randomDelay(80, 250));
  }
  await page.waitForTimeout(randomDelay(900, 2200));
  if (Math.random() < 0.12) {
    await page.mouse.wheel(0, -(Math.floor(Math.random() * 120) + 30));
    await page.waitForTimeout(randomDelay(500, 1200));
  }
  // Sesekali "berhenti membaca" lebih lama
  if (Math.random() < 0.1) {
    await page.waitForTimeout(randomDelay(3000, 7000));
  }
}

/** URL Phase 1 untuk pencarian keyword TikTok. */
export function buildSearchUrl(queryValue: string): string {
  return `https://www.tiktok.com/search?q=${encodeURIComponent(queryValue.trim())}`;
}

export function isStillOnSearch(page: Page): boolean {
  return page.url().includes('/search');
}

export async function navigateBackToSearch(page: Page, targetUrl: string): Promise<void> {
  console.log(`[Recovery] Navigasi kembali ke: ${targetUrl}`);
  try {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2000);
  } catch (error) {
    console.warn('[Recovery] Gagal navigasi kembali:', error);
  }
}

function toWIBStartOfDayUTC(date: Date): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const d = date.getUTCDate();
  return new Date(Date.UTC(y, m, d, 0, 0, 0, 0) - 7 * 60 * 60 * 1000);
}

function toWIBEndOfDayUTC(date: Date): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const d = date.getUTCDate();
  return new Date(Date.UTC(y, m, d + 1, 0, 0, 0, 0) - 7 * 60 * 60 * 1000 - 1);
}

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/;

/**
 * Parse tanggal dari payload user — terima "YYYY-MM-DD" atau
 * "YYYY-MM-DD HH:MM:SS", selalu ditafsirkan sebagai jam WIB (UTC+7),
 * BUKAN timezone server (jadi hasilnya konsisten di server manapun).
 * "YYYY-MM-DD" doang default ke awal/akhir hari WIB sesuai `boundary`;
 * kalau ada jamnya, dipakai persis apa adanya (nggak di-snap ke
 * awal/akhir hari). Null kalau format atau nilai kalendernya nggak valid.
 */
export function parseWibDateBoundary(
  rawInput: string,
  boundary: 'start' | 'end'
): Date | null {
  const input = rawInput.trim();

  const dateOnly = DATE_ONLY_PATTERN.exec(input);
  if (dateOnly) {
    const [, y, mo, d] = dateOnly.map(Number);
    const utcMidnight = new Date(Date.UTC(y, mo - 1, d));
    if (
      utcMidnight.getUTCFullYear() !== y ||
      utcMidnight.getUTCMonth() !== mo - 1 ||
      utcMidnight.getUTCDate() !== d
    ) {
      return null;
    }
    return boundary === 'start' ? toWIBStartOfDayUTC(utcMidnight) : toWIBEndOfDayUTC(utcMidnight);
  }

  const dateTime = DATE_TIME_PATTERN.exec(input);
  if (dateTime) {
    const [, y, mo, d, h, mi, s] = dateTime.map(Number);
    const check = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
    if (
      check.getUTCFullYear() !== y ||
      check.getUTCMonth() !== mo - 1 ||
      check.getUTCDate() !== d ||
      check.getUTCHours() !== h ||
      check.getUTCMinutes() !== mi ||
      check.getUTCSeconds() !== s
    ) {
      return null;
    }
    return new Date(check.getTime() - 7 * 60 * 60 * 1000);
  }

  return null;
}

export function isVideoWithinDateRange(
  videoDate: Date,
  startDate?: Date | null,
  endDate?: Date | null
): { isWithinRange: boolean; isTooOld: boolean; isTooNew: boolean } {
  if (endDate && videoDate.getTime() > endDate.getTime()) {
    return { isWithinRange: false, isTooOld: false, isTooNew: true };
  }
  if (startDate && videoDate.getTime() < startDate.getTime()) {
    return { isWithinRange: false, isTooOld: true, isTooNew: false };
  }
  return { isWithinRange: true, isTooOld: false, isTooNew: false };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Cek desc video contain SEMUA kata keyword — posisi bebas (bukan exact
 * phrase), whole-word match, case-insensitive. Dipakai buat nyaring hasil
 * search TikTok yang juga "semantic-ish" (video yang desc-nya nggak nyambung
 * sama sekali ke keyword tapi tetep nongol di hasil).
 *
 * `whitelist`: kata dari keyword yang BOLEH nggak ada di desc (opsional
 * per-token) — mis. keyword "xiaomi redmi note" + whitelist ["note"] cuma
 * wajib ada "xiaomi" DAN "redmi". Kalau SEMUA token keyword ke-whitelist,
 * desc apapun (asal nggak kosong) lolos.
 *
 * Desc kosong otomatis GAGAL (bukan lolos).
 */
export function matchesAllKeywordTokens(
  text: string,
  keyword: string,
  whitelist?: string[] | null
): boolean {
  const trimmedText = (text || '').trim();
  if (!trimmedText) return false;

  const whitelistSet = new Set((whitelist ?? []).map((w) => w.trim().toLowerCase()));
  const tokens = keyword
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .filter((t) => !whitelistSet.has(t.toLowerCase()));
  if (tokens.length === 0) return true;

  return tokens.every((token) => {
    const pattern = new RegExp(`\\b${escapeRegExp(token)}\\b`, 'i');
    return pattern.test(trimmedText);
  });
}

/**
 * Validasi & normalisasi body request array-of-string (excludeKeywords,
 * whitelist): array of non-empty string. Return null kalau invalid (dipakai buat 400 response di API).
 * Array kosong/undefined valid (default: nggak ada exclude sama sekali).
 */
export function parseStringArray(raw: unknown): string[] | null {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return null;
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) return null;
    result.push(item.trim());
  }
  return result;
}

export const parseExcludeKeywordsArray = parseStringArray;

/**
 * Cek desc video contain SALAH SATU frasa exclude — mekanisme sama persis
 * kayak matchesAllKeywordTokens (semua kata dalam frasa harus ada,
 * word-boundary, posisi bebas). Kalau ada satu frasa aja yang semua katanya
 * ketemu, hasilnya true (video harus di-skip).
 */
export function matchesAnyExcludePhrase(
  text: string,
  excludeKeywords: string[] | null | undefined
): boolean {
  if (!excludeKeywords || excludeKeywords.length === 0) return false;
  const trimmedText = (text || '').trim();
  if (!trimmedText) return false;

  return excludeKeywords.some((phrase) => {
    const tokens = (phrase || '')
      .trim()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    if (tokens.length === 0) return false;
    return tokens.every((token) => {
      const pattern = new RegExp(`\\b${escapeRegExp(token)}\\b`, 'i');
      return pattern.test(trimmedText);
    });
  });
}

/** Permalink kanonik video TikTok: perlu uniqueId author. Fallback ke
 * /video/<id> generik (TikTok redirect otomatis) kalau author tidak
 * diketahui — jarang terjadi karena field author selalu ada di payload item. */
export function buildPermalink(videoId: string, authorUniqueId?: string | null): string {
  if (authorUniqueId) {
    return `https://www.tiktok.com/@${authorUniqueId}/video/${videoId}`;
  }
  return `https://www.tiktok.com/video/${videoId}`;
}

export function normalizeCommentCount(commentCount: number | null | undefined): number {
  if (commentCount == null || Number.isNaN(commentCount)) return 0;
  return commentCount;
}

export function statusFromCommentCount(
  commentCount: number | null | undefined
): 'copy' | 'drain' {
  if (commentCount == null || commentCount === 0) return 'copy';
  return 'drain';
}

export function toIso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  if (typeof d === 'string') return d;
  return d.toISOString();
}
