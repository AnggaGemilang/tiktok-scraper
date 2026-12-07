import type { Page } from 'playwright';

export type CaptchaCheckResult =
  | { blocked: false }
  | { blocked: true; message: string };

/**
 * Deteksi slider/puzzle captcha TikTok — ini gangguan anti-bot paling umum
 * di TikTok (lebih sering muncul daripada di FB), biasanya trigger setelah
 * scroll cepat/berulang atau traffic dari IP yang dicurigai.
 *
 * BEDA dari sessionGuard: captcha BUKAN berarti session/login invalid — akun
 * tetap login, tapi worker harus BERHENTI dan akun perlu didiamkan
 * (cooldown), bukan langsung dicap "session_invalid" seperti login wall.
 *
 * ⚠️ Selector di bawah (`.captcha_verify_container`, `.secsdk-captcha-drag-icon`,
 * iframe src berisi "verify"/"captcha") berbasis struktur DOM TikTok yang
 * umum dilaporkan di berbagai scraper open-source — BELUM diverifikasi
 * langsung terhadap live session karena tidak ada akses browser TikTok
 * berlogin saat kode ini ditulis. Kalau captcha muncul tapi tidak
 * terdeteksi (worker keliru lanjut scroll di atas captcha) atau sebaliknya
 * false-positive, cek ulang selector-nya terhadap DOM asli.
 */
const CAPTCHA_CONTAINER_SELECTORS = [
  '.captcha_verify_container',
  '.captcha-verify-container',
  '#captcha-verify-image',
  '.secsdk-captcha-drag-icon',
  'div[class*="captcha_verify"]',
  'iframe[src*="captcha"]',
  'iframe[src*="verifycenter"]',
].join(', ');

const CAPTCHA_TEXT_PATTERN =
  /(drag the slider|geser slider|verify to continue|verifikasi untuk melanjutkan|klik sesuai urutan|select the objects)/i;

export async function checkCaptcha(page: Page): Promise<CaptchaCheckResult> {
  try {
    const found = await page.evaluate(
      ({ selector, textPattern }) => {
        const el = document.querySelector(selector);
        if (el) return { hit: true, via: 'selector' as const };

        const regex = new RegExp(textPattern, 'i');
        const bodyText = (document.body?.innerText || '').slice(0, 3000);
        if (regex.test(bodyText)) return { hit: true, via: 'text' as const };

        return { hit: false, via: null };
      },
      { selector: CAPTCHA_CONTAINER_SELECTORS, textPattern: CAPTCHA_TEXT_PATTERN.source }
    );

    if (found.hit) {
      return { blocked: true, message: `TikTok captcha terdeteksi (via ${found.via})` };
    }
    return { blocked: false };
  } catch {
    return { blocked: false };
  }
}
