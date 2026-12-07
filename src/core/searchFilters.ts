import type { Page } from 'playwright';
import { randomDelay } from './helpers';

const TOP_TAB_PATTERN = /^(top|teratas)$/i;

const SEARCH_ERROR_PATTERN =
  /(ada yang salah dengan server kami|something went wrong|something's wrong with our server|terjadi kesalahan)/i;

/**
 * Halaman error generik TikTok di hasil search ("Ada masalah. Maaf, ada yang
 * salah dengan server kami, silakan coba lagi."). BUKAN hasil kosong dan BUKAN
 * bukti akun diblokir — biasanya TikTok menolak request API search (anti-bot /
 * IP / rate limit). Dipakai phase1 supaya search ditandai gagal, bukan
 * 'selesai dengan 0 video'.
 */
export async function isSearchErrorPage(page: Page): Promise<boolean> {
  try {
    return await page
      .getByText(SEARCH_ERROR_PATTERN)
      .first()
      .isVisible({ timeout: 500 })
      .catch(() => false);
  } catch {
    return false;
  }
}
const END_OF_RESULTS_PATTERN = /^(tidak ada hasil lainnya|no more results)\.?$/i;

/**
 * Pastikan pencarian berada di tab Teratas. Gagal menemukan tombol tidak
 * menghentikan scrape karena Teratas adalah tab default halaman search.
 */
export async function selectTopSearchTab(page: Page): Promise<boolean> {
  try {
    const button = page.getByRole('button', { name: TOP_TAB_PATTERN }).first();
    const visible = await button.isVisible({ timeout: 3000 }).catch(() => false);
    if (!visible) {
      console.warn('[Search] Tab Teratas/Top tidak ditemukan; lanjut di tab default.');
      return false;
    }

    await button.click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(randomDelay(600, 1000));
    return true;
  } catch (err) {
    console.warn('[Search] Gagal memastikan tab Teratas:', err);
    return false;
  }
}

/**
 * Hasil search kosong sejak awal (beda dari END_OF_RESULTS_PATTERN yang muncul
 * setelah scroll). Hati-hati: JANGAN pakai "tidak ada hasil lainnya" di sini —
 * itu penanda akhir hasil.
 *
 * ⚠️ Teks di bawah best-effort (belum diverifikasi di live TikTok). Kalau salah,
 * efeknya aman: Phase 1 tetap jalan seperti biasa sampai initialLoadTimeoutMs
 * lalu stall detection. Sesuaikan setelah melihat halaman kosong yang asli.
 */
const NO_RESULTS_AT_ALL_PATTERN =
  /^(no results found|we couldn.t find any results.*|tidak ada hasil yang ditemukan|hasil tidak ditemukan|tidak menemukan hasil.*)\.?$/i;

export async function isNoResultsAtAll(page: Page): Promise<boolean> {
  try {
    return await page
      .getByText(NO_RESULTS_AT_ALL_PATTERN)
      .first()
      .isVisible({ timeout: 300 })
      .catch(() => false);
  } catch {
    return false;
  }
}

/** Deteksi indikator akhir hasil pada UI Indonesia maupun Inggris. */
export async function hasReachedSearchEnd(page: Page): Promise<boolean> {
  try {
    const indicator = page.getByText(END_OF_RESULTS_PATTERN).last();
    return await indicator.isVisible({ timeout: 500 }).catch(() => false);
  } catch {
    return false;
  }
}
