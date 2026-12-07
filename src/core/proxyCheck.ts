import { randomInt } from 'crypto';
import { chromium } from 'playwright';
import { parseProxy } from './browser';

/**
 * Cek IP egress yang dipakai kalau browser launch pakai proxyUrl ini.
 * Sengaja pakai browser SEKALI PAKAI (bukan persistent context worker) —
 * nggak menyentuh session_path, jadi aman dipanggil kapan pun lewat API
 * meski worker (session di folder yang sama) sedang jalan.
 * proxyUrl null/kosong = cek IP mesin ini sendiri (tanpa proxy).
 */
export async function checkEgressIp(proxyUrl?: string | null): Promise<string> {
  const proxy = parseProxy(proxyUrl);
  // channel 'chrome' + headless:false sama seperti browser.ts: chrome-headless-shell
  // tidak di-download di proyek ini.
  const browser = await chromium.launch({ headless: false, channel: 'chrome', proxy });
  try {
    const page = await browser.newPage();
    await page.goto('https://api.ipify.org?format=json', {
      waitUntil: 'domcontentloaded',
      timeout: 20000,
    });
    const text = await page.textContent('body');
    const parsed = JSON.parse(text || '{}');
    if (typeof parsed.ip !== 'string') throw new Error('respons ipify tidak berisi field ip');
    return parsed.ip;
  } finally {
    await browser.close().catch(() => {});
  }
}

const SESSION_ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function randomSessionId(length = 8): string {
  let s = '';
  for (let i = 0; i < length; i++) s += SESSION_ID_CHARS[randomInt(SESSION_ID_CHARS.length)];
  return s;
}

/**
 * Generate ulang segmen `-session-<id>` di username proxy ala Geonode
 * (format: "...-lifetime-<menit>-session-<id>"). ID-nya bebas kita tentukan,
 * jadi IP exit baru bisa dipicu dari kode tanpa minta ulang ke provider.
 *
 * Return null kalau proxyUrl kosong ATAU formatnya BUKAN style Geonode
 * (nggak ada pola `-session-<id>` di username) — caller harus skip refresh
 * untuk provider lain yang mekanismenya beda.
 */
export function refreshGeonodeSession(proxyUrl?: string | null): string | null {
  if (!proxyUrl) return null;
  try {
    const u = new URL(proxyUrl);
    if (!/-session-[A-Za-z0-9]+/.test(u.username)) return null;
    u.username = u.username.replace(/-session-[A-Za-z0-9]+/, `-session-${randomSessionId()}`);
    return u.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}
