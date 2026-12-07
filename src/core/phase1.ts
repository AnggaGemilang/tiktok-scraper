import type { Page, Response } from 'playwright';
import { extractVideosFromJson } from './tiktokExtractor';
import {
  buildPermalink,
  isStillOnSearch,
  isVideoWithinDateRange,
  matchesAllKeywordTokens,
  matchesAnyExcludePhrase,
  navigateBackToSearch,
  normalizeCommentCount,
  phase1ScrollDown,
  randomDelay,
  statusFromCommentCount,
  waitForInitialContent,
} from './helpers';
import {
  hasReachedSearchEnd,
  isNoResultsAtAll,
  isSearchErrorPage,
  selectTopSearchTab,
} from './searchFilters';
import { ensureDebugDir } from './browser';
import * as path from 'path';
import { checkTiktokSession, isConfirmedSessionInvalid } from './sessionGuard';
import { checkCaptcha } from './captchaGuard';
import { upsertJobFromPhase1 } from '../db/repos';
import type { VideoPayload } from '../db/types';
import { env } from '../config/env';

export interface Phase1Options {
  searchId: number;
  queryValue: string;
  excludeKeywords?: string[];
  whitelist?: string[];
  targetUrl: string;
  startDate?: Date | null;
  endDate?: Date | null;
  maxScrolls?: number;
  maxStallScrolls?: number;
  onProgress?: (info: { scrolls: number; jobsInserted: number }) => void | Promise<void>;
}

export interface Phase1Result {
  jobsInserted: number;
  scrolls: number;
}

/**
 * Phase 1 hanya memproses tab Teratas. Setiap response search diproses
 * langsung: deduplikasi, filter keyword/exclude, filter waktu, lalu insert
 * job. Hasil pengguna dan LIVE sudah dibuang oleh tiktokExtractor.
 *
 * Hasil Teratas tidak kronologis, jadi tanggal tidak pernah dipakai sebagai
 * sinyal berhenti. Loop berhenti saat indikator "Tidak ada hasil lainnya"
 * muncul, stall detection menganggap halaman macet, atau maxScrolls tercapai.
 */
export async function runPhase1(page: Page, options: Phase1Options): Promise<Phase1Result> {
  const {
    searchId,
    queryValue,
    excludeKeywords,
    whitelist,
    targetUrl,
    startDate,
    endDate,
    maxScrolls = env.phase1.maxScrolls,
    maxStallScrolls = env.phase1.maxStallScrolls,
    onProgress,
  } = options;

  const seenVideoIds = new Set<string>();
  const responseTasks = new Set<Promise<void>>();
  let responseFailure: Error | null = null;
  let jobsInserted = 0;
  let uniqueItemsDiscovered = 0;
  let scrolls = 0;
  let stallScrollCount = 0;
  const useDateRange = !!(startDate || endDate);

  console.log(
    `[Phase1] search=${searchId} tab=Teratas query="${queryValue}" range=${useDateRange} maxScrolls=${maxScrolls}`
  );

  const processResponse = async (response: Response): Promise<void> => {
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      return;
    }

    const extracted = extractVideosFromJson(json);
    for (const video of extracted) {
      if (seenVideoIds.has(video.id)) continue;

      // Tandai sebelum filter supaya item yang sama tidak diproses ulang dari
      // response berikutnya, termasuk item yang ditolak oleh filter.
      seenVideoIds.add(video.id);
      uniqueItemsDiscovered++;

      if (!matchesAllKeywordTokens(video.desc, queryValue, whitelist)) continue;
      if (matchesAnyExcludePhrase(video.desc, excludeKeywords)) continue;

      if (useDateRange) {
        const { isWithinRange } = isVideoWithinDateRange(video.createTime, startDate, endDate);
        if (!isWithinRange) continue;
      }

      const commentCount = normalizeCommentCount(video.commentCount);
      const jobType = statusFromCommentCount(commentCount);
      const permalink = buildPermalink(video.id, video.author.uniqueId);
      const videoPayload: VideoPayload = {
        id: video.id,
        author: { uniqueId: video.author.uniqueId, nickname: video.author.nickname },
        desc: video.desc,
        createTime: video.createTime.toISOString(),
        scrapedAt: new Date().toISOString(),
        permalink,
        stats: video.stats,
        hashtags: video.hashtags,
      };

      const result = await upsertJobFromPhase1({
        searchId,
        videoId: video.id,
        videoUrl: permalink,
        commentCount,
        jobType,
        videoPayload,
      });

      if (result === 'inserted') {
        jobsInserted++;
        console.log(
          `[Phase1] job+ ${video.id} type=${jobType} comments=${commentCount} total=${jobsInserted}`
        );
      }
    }
  };

  const onResponse = (response: Response): void => {
    if (!/\/api\/search\/(general|item)\//.test(response.url())) return;

    let task: Promise<void>;
    task = processResponse(response)
      .catch((err: unknown) => {
        if (!responseFailure) {
          responseFailure = err instanceof Error ? err : new Error(String(err));
        }
      })
      .finally(() => responseTasks.delete(task));
    responseTasks.add(task);
  };

  const waitForResponseTasks = async (): Promise<void> => {
    while (responseTasks.size > 0) {
      await Promise.all(Array.from(responseTasks));
    }
    if (responseFailure) throw responseFailure;
  };

  page.on('response', onResponse);

  try {
    // Listener dipasang sebelum navigasi ini agar response batch pertama tab
    // Teratas tidak hilang. Worker sudah melakukan navigasi awal untuk gate
    // session/captcha; navigasi ulang di sini memang disengaja.
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(randomDelay(800, 1500));
    await selectTopSearchTab(page);
    await waitForResponseTasks();

    // Tunggu hasil pertama (atau teks "tidak ada hasil") sebelum scroll, supaya
    // keyword tanpa hasil nggak buang 15 scroll stall dan loading awal nggak
    // dihitung sebagai stall.
    const initial = await waitForInitialContent(
      () => uniqueItemsDiscovered > 0,
      env.phase1.initialLoadTimeoutMs,
      'Phase1',
      () => isNoResultsAtAll(page)
    );
    await waitForResponseTasks();
    if (uniqueItemsDiscovered === 0 && (await isSearchErrorPage(page))) {
      const shot = path.join(ensureDebugDir(), `search-${searchId}-error-${Date.now()}.png`);
      await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
      throw new Error(
        `search_error_page: TikTok menampilkan halaman error di hasil search (bukan hasil kosong). Screenshot: ${shot}`
      );
    }
    if (initial.isEmpty && uniqueItemsDiscovered === 0) {
      console.log(`[Phase1] Done search=${searchId} (hasil kosong dari awal)`);
      return { jobsInserted, scrolls };
    }

    while (scrolls < maxScrolls) {
      if (!isStillOnSearch(page)) {
        await navigateBackToSearch(page, targetUrl);
        await selectTopSearchTab(page);
        await waitForResponseTasks();
        continue;
      }

      if (await hasReachedSearchEnd(page)) {
        console.log('[Phase1] Indikator "Tidak ada hasil lainnya" ditemukan, stop.');
        break;
      }

      console.log(
        `[Phase1] [Teratas] Scroll ${scrolls + 1} | jobs=${jobsInserted} discovered=${uniqueItemsDiscovered}`
      );

      if (scrolls > 0 && scrolls % 4 === 0) {
        const captcha = await checkCaptcha(page);
        if (captcha.blocked) throw new Error(`captcha_blocked: ${captcha.message}`);

        const session = await checkTiktokSession(page);
        if (isConfirmedSessionInvalid(session)) {
          throw new Error(`session_invalid: ${(session as { message: string }).message}`);
        }
        if (!session.ok) {
          // network_error/unknown: cek-nya sendiri gagal, bukan bukti sesi invalid.
          console.warn(`[Phase1] session check transient (${session.reason}): ${session.message}`);
        }
      }

      const discoveredBefore = uniqueItemsDiscovered;
      await phase1ScrollDown(page);
      await page.waitForTimeout(randomDelay(800, 1800));
      await waitForResponseTasks();

      scrolls++;
      await onProgress?.({ scrolls, jobsInserted });

      if (await hasReachedSearchEnd(page)) {
        console.log('[Phase1] Indikator "Tidak ada hasil lainnya" ditemukan, stop.');
        break;
      }

      if (uniqueItemsDiscovered === discoveredBefore) {
        stallScrollCount++;
        if (stallScrollCount >= maxStallScrolls) {
          console.log(
            `[Phase1] Tidak ada item baru setelah ${stallScrollCount} scroll berturut-turut, halaman dianggap macet, stop.`
          );
          break;
        }
      } else {
        stallScrollCount = 0;
      }
    }

    await waitForResponseTasks();
    console.log(`[Phase1] Done search=${searchId} jobsInserted=${jobsInserted} scrolls=${scrolls}`);
    return { jobsInserted, scrolls };
  } finally {
    page.off('response', onResponse);
    await Promise.allSettled(Array.from(responseTasks));
  }
}
