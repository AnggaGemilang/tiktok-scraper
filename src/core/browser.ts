import type { BrowserContext, Page } from 'playwright';
import { chromium } from 'playwright-extra';
import stealthPlugin from 'puppeteer-extra-plugin-stealth';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { env } from '../config/env';

chromium.use(stealthPlugin());

export interface BrowserLaunchOpts {
  sessionPath: string;
  proxyUrl?: string | null;
  headless?: boolean;
}

let contextInstance: BrowserContext | null = null;
let currentSessionPath: string | null = null;

export function parseProxy(proxyUrl?: string | null) {
  if (!proxyUrl) return undefined;
  try {
    const u = new URL(proxyUrl);
    return {
      server: `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}`,
      username: u.username || undefined,
      password: u.password || undefined,
    };
  } catch {
    return { server: proxyUrl };
  }
}

/**
 * Chrome menyimpan kunci profil (SingletonLock -> "<hostname>-<pid>") di folder
 * sesi. Kalau Chrome mati tanpa sempat bersih-bersih (container di-kill/dibuat
 * ulang), kunci itu tertinggal menunjuk hostname LAMA, dan Chrome di container
 * baru menampilkan dialog "profil sedang dipakai komputer lain" sampai launch
 * timeout. Kunci dari hostname lain pasti basi (satu folder sesi = satu
 * worker), jadi aman dihapus. Kunci dari hostname sendiri dibiarkan.
 * (Di Windows SingletonLock berupa file biasa/tidak ada: readlink gagal -> skip.)
 */
function removeStaleProfileLock(sessionPath: string): void {
  let owner: string;
  try {
    owner = fs.readlinkSync(path.join(sessionPath, 'SingletonLock'));
  } catch {
    return; // nggak ada kunci
  }
  if (owner.startsWith(`${os.hostname()}-`)) return;
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try {
      fs.unlinkSync(path.join(sessionPath, name));
    } catch {
      /* sudah nggak ada */
    }
  }
  console.log(`[Browser] kunci profil basi (${owner}) dihapus dari ${sessionPath}`);
}

export async function getBrowserContext(opts: BrowserLaunchOpts): Promise<BrowserContext> {
  if (contextInstance && currentSessionPath === opts.sessionPath) {
    return contextInstance;
  }

  if (contextInstance) {
    await contextInstance.close().catch(() => {});
    contextInstance = null;
  }

  fs.mkdirSync(opts.sessionPath, { recursive: true });
  removeStaleProfileLock(opts.sessionPath);

  const proxy = parseProxy(opts.proxyUrl);

  contextInstance = await chromium.launchPersistentContext(opts.sessionPath, {
    // Default dari env HEADLESS (default false). init-session selalu pass false eksplisit.
    headless: opts.headless ?? env.headless,
    channel: 'chrome',
    // viewport null = ikuti ukuran window asli (konsisten dengan --start-maximized).
    // userAgent TIDAK di-override: biarkan Chrome terpasang memakai UA asli supaya
    // cocok dengan client hints (Sec-CH-UA) dan navigator.userAgentData.
    viewport: null,
    locale: 'id-ID',
    timezoneId: 'Asia/Jakarta',
    proxy,
    args: ['--disable-blink-features=AutomationControlled', '--start-maximized'],
  });

  currentSessionPath = opts.sessionPath;
  return contextInstance;
}

export async function getPage(opts: BrowserLaunchOpts): Promise<Page> {
  const ctx = await getBrowserContext(opts);
  const pages = ctx.pages();
  return pages.length > 0 ? pages[0] : await ctx.newPage();
}

export async function closeBrowser(): Promise<void> {
  if (contextInstance) {
    await contextInstance.close().catch(() => {});
    contextInstance = null;
    currentSessionPath = null;
  }
}

export function ensureDebugDir(): string {
  const dir = path.resolve(process.cwd(), 'debug');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
