import type { Page } from 'playwright';

export type SessionCheckResult =
  | { ok: true }
  | {
      ok: false;
      // login_wall = KONFIRMASI positif dari URL/konten halaman: TikTok
      // beneran menolak sesi ini, perlu login ulang.
      // network_error/unknown = check-nya sendiri GAGAL DIJALANKAN (goto
      // timeout/DNS gagal/context ketutup) — bukan bukti sesi invalid. Jangan
      // disamakan dengan login_wall (lihat isConfirmedSessionInvalid): worker
      // yang sehat akan ke-cooldown cuma gara-gara internet kedip.
      reason: 'login_wall' | 'network_error' | 'unknown';
      message: string;
    };

/**
 * Cuma 'login_wall' yang boleh men-trigger "session invalid" (butuh login
 * ulang manual). 'network_error'/'unknown' berarti check-nya nggak kelar,
 * biarin worker retry di loop berikutnya.
 */
export function isConfirmedSessionInvalid(result: SessionCheckResult): boolean {
  return !result.ok && result.reason === 'login_wall';
}

const NETWORKISH_ERROR = /closed|destroyed|navigation|net::|timeout|disconnected|crash/i;

/**
 * Cek apakah page sedang di login wall TikTok (bukan captcha — itu
 * captchaGuard.ts terpisah, karena penanganannya beda: login wall = session
 * invalid total, captcha = masih login tapi lagi diverifikasi).
 *
 * ⚠️ Pola teks di bawah (bodyText.includes(...)) BEST-EFFORT berdasarkan
 * copy TikTok yang umum dipakai — belum diverifikasi di live session.
 * Kalau ternyata worker berhenti scrape padahal sudah login (false
 * positive) atau malah lolos padahal belum login (false negative), cek
 * ulang teks/DOM asli di browser nyata dan sesuaikan pattern ini.
 */
export async function checkTiktokSession(page: Page): Promise<SessionCheckResult> {
  const url = page.url();

  if (/tiktok\.com\/login/i.test(url)) {
    return {
      ok: false,
      reason: 'login_wall',
      message: `URL indicates auth issue: ${url}`,
    };
  }

  try {
    const state = await page.evaluate(() => {
      const bodyText = (document.body?.innerText || '').slice(0, 3000).toLowerCase();

      const loginKeywords =
        bodyText.includes('log in to tiktok') ||
        bodyText.includes('masuk ke tiktok') ||
        bodyText.includes('sign up for tiktok') ||
        bodyText.includes('daftar tiktok');

      // Tombol "Log in" di pojok kanan atas muncul kalau belum login sama
      // sekali — dipakai sebagai sinyal tambahan, bukan satu-satunya sinyal
      // (karena tombol ini bisa juga nongol transient saat halaman baru load).
      const hasLoginButton = !!Array.from(
        document.querySelectorAll('button, a')
      ).find((el) => /^(log in|masuk)$/i.test((el.textContent || '').trim()));

      return {
        loginKeywords,
        hasLoginButton,
        title: document.title || '',
      };
    });

    if (state.loginKeywords) {
      return {
        ok: false,
        reason: 'login_wall',
        message: 'TikTok login wall terdeteksi dari body text',
      };
    }

    return { ok: true };
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    return {
      ok: false,
      reason: NETWORKISH_ERROR.test(msg) ? 'network_error' : 'unknown',
      message: `session check failed: ${msg}`,
    };
  }
}

/**
 * Buka tiktok.com dan pastikan sudah login (For You feed kebuka tanpa
 * dialog login).
 */
export async function verifySessionOnHome(page: Page): Promise<SessionCheckResult> {
  try {
    await page.goto('https://www.tiktok.com/', {
      waitUntil: 'domcontentloaded',
      timeout: 45000,
    });
    await page.waitForTimeout(2500);
    return checkTiktokSession(page);
  } catch (err: any) {
    // goto gagal = infra (DNS/timeout/proxy putus), BUKAN bukti sesi invalid.
    return {
      ok: false,
      reason: 'network_error',
      message: `goto home failed: ${err?.message ?? err}`,
    };
  }
}
