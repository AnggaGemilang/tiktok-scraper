import type { Page, Response } from 'playwright';
import {
  extractCommentsFromJson,
  mergeCommentsIntoTree,
  type ScrapedComment,
} from './tiktokExtractor';
import { isVideoWithinDateRange, randomDelay, toIso } from './helpers';
import {
  clickReplyExpander,
  findCommentPanelScope,
  findUnclickedReplyExpanders,
  openCommentsTab,
  scrollCommentPanel,
} from './commentExpand';
import type { JobRow, VideoPayload } from '../db/types';
import { env } from '../config/env';

function serializeComment(c: ScrapedComment): Record<string, unknown> {
  return {
    id: c.id,
    author: c.author,
    text: c.text,
    timestamp: toIso(c.timestamp),
    diggCount: c.diggCount,
    replies: c.replies.map(serializeComment),
  };
}

/** Copy-only job: no browser navigation */
export function buildCopyResult(job: JobRow): Record<string, unknown> {
  const data = (job.video_payload || {}) as VideoPayload;
  return {
    id: data.id || job.video_id,
    author: data.author || { uniqueId: 'unknown', nickname: 'Unknown' },
    desc: data.desc || '',
    createTime: data.createTime || null,
    permalink: job.video_url,
    comments: [],
    scrapedAt: data.scrapedAt || new Date().toISOString(),
    stats: data.stats,
    hashtags: data.hashtags,
  };
}

export interface DrainOptions {
  startDate?: Date | null;
  endDate?: Date | null;
}

export type DrainOutcome =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; skipped: true; reason: string }
  | { ok: false; skipped: false; error: string };

/**
 * Phase 2 drain: goto permalink video, scroll panel komentar (top-level,
 * infinite scroll) + klik semua tombol "Lihat N balasan", intercept
 * /api/comment/list/ & /api/comment/list/reply/, susun tree, serialize.
 */
export async function drainJob(
  page: Page,
  job: JobRow,
  options: DrainOptions = {}
): Promise<DrainOutcome> {
  const { startDate, endDate } = options;
  const useDateRange = !!(startDate || endDate);

  if (job.job_type === 'copy' || job.comment_count === 0) {
    return { ok: true, result: buildCopyResult(job) };
  }

  const byId = new Map<string, ScrapedComment>();
  const roots: ScrapedComment[] = [];
  const topLevelIds = new Set<string>();
  let topLevelHasMore = true;
  let noNewTopLevelScrollRounds = 0;
  const responseTasks = new Set<Promise<void>>();

  const processResponse = async (response: Response): Promise<void> => {
    const url = response.url();
    const isTopLevel = url.includes('/api/comment/list/') && !url.includes('/reply/');

    try {
      const json = await response.json();
      const parsed = extractCommentsFromJson(json, job.video_id);
      mergeCommentsIntoTree(byId, roots, parsed.comments);
      if (isTopLevel) {
        for (const comment of parsed.comments) {
          if (!comment.replyToId) topLevelIds.add(comment.id);
        }
        topLevelHasMore = parsed.hasMore;
      }
    } catch {
      /* skip: bukan JSON / body sudah kekonsumsi */
    }
  };

  const onResponse = (response: Response): void => {
    const url = response.url();
    const isTopLevel = url.includes('/api/comment/list/') && !url.includes('/reply/');
    const isReply = url.includes('/api/comment/list/reply/');
    if (!isTopLevel && !isReply) return;

    let task: Promise<void>;
    task = processResponse(response).finally(() => responseTasks.delete(task));
    responseTasks.add(task);
  };

  const waitForResponseTasks = async (): Promise<void> => {
    while (responseTasks.size > 0) {
      await Promise.allSettled(Array.from(responseTasks));
    }
  };

  page.on('response', onResponse);

  try {
    console.log(`[Phase2] job=${job.video_id} navigasi ke permalink...`);
    await page.goto(job.video_url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const videoLoadDelay = randomDelay(1500, 2500);
    console.log(`[Phase2] job=${job.video_id} nunggu ${videoLoadDelay}ms (video load settle)`);
    await page.waitForTimeout(videoLoadDelay);

    const payload = (job.video_payload || {}) as VideoPayload;

    // Cek rentang tanggal di awal, sebelum buka panel & drain komentar —
    // video di luar rentang langsung di-skip tanpa buang waktu nge-drain.
    if (useDateRange && payload.createTime) {
      const createTime = new Date(payload.createTime);
      const { isWithinRange } = isVideoWithinDateRange(createTime, startDate, endDate);
      if (!isWithinRange) {
        console.log(`[Phase2] job=${job.video_id} di luar rentang tanggal, skip drain komentar`);
        return { ok: false, skipped: true, reason: 'out_of_range' };
      }
    }

    // Panel kanan defaultnya nampilin "You may like", bukan "Komentar" —
    // tanpa klik ini, /api/comment/list/ tidak akan pernah terpanggil.
    const commentsTabOpened = await openCommentsTab(page);
    if (!commentsTabOpened) {
      return {
        ok: false,
        skipped: false,
        error:
          'comments_tab_not_ready: tab "Komentar" tidak ditemukan, gagal diklik, atau kontennya tidak termuat',
      };
    }
    await waitForResponseTasks();

    const scope = await findCommentPanelScope(page);
    console.log(`[Phase2] job=${job.video_id} scope panel komentar: ${scope ?? '(whole page)'}`);

    // 1) Drain top-level comments via scroll (infinite scroll), selingi
    //    drain reply tiap beberapa putaran biar tombol "Lihat N balasan"
    //    yang udah ke-render nggak numpuk sampai akhir.
    const maxScrollRounds = 300; // hard-cap anti infinite-loop kalau hasMore macet true
    let round = 0;
    while (
      round < maxScrollRounds &&
      topLevelHasMore &&
      noNewTopLevelScrollRounds < 6
    ) {
      const topLevelCountBefore = topLevelIds.size;
      await scrollCommentPanel(page, scope);
      await waitForResponseTasks();
      round++;

      if (topLevelIds.size === topLevelCountBefore) {
        noNewTopLevelScrollRounds++;
      } else {
        noNewTopLevelScrollRounds = 0;
      }

      const replyCandidates = await findUnclickedReplyExpanders(page, scope);
      for (const candidate of replyCandidates.slice(0, 3)) {
        await clickReplyExpander(page, candidate.markerId);
      }
      await waitForResponseTasks();
    }
    console.log(
      `[Phase2] job=${job.video_id} top-level drain selesai (${round} putaran scroll), sisa reply...`
    );

    // 2) Final sweep: drain semua reply yang belum sempat diklik pas scroll.
    let remaining = await findUnclickedReplyExpanders(page, scope);
    let guard = 0;
    while (remaining.length > 0 && guard < 500) {
      await clickReplyExpander(page, remaining[0].markerId);
      await waitForResponseTasks();
      guard++;
      remaining = await findUnclickedReplyExpanders(page, scope);
    }

    // `response` event muncul saat header diterima; body JSON dapat selesai
    // belakangan. Jangan serialize sebelum seluruh handler yang sudah dimulai
    // benar-benar selesai.
    await waitForResponseTasks();

    console.log(
      `[Phase2] job=${job.video_id} drain komentar selesai (${byId.size} comment+reply), serialize hasil...`
    );

    return {
      ok: true,
      result: {
        id: payload.id || job.video_id,
        author: payload.author || { uniqueId: 'unknown', nickname: 'Unknown' },
        desc: payload.desc || '',
        createTime: payload.createTime || null,
        permalink: job.video_url,
        comments: roots.map(serializeComment),
        scrapedAt: new Date().toISOString(),
        stats: payload.stats,
        hashtags: payload.hashtags,
      },
    };
  } catch (err: any) {
    return { ok: false, skipped: false, error: String(err?.message ?? err) };
  } finally {
    page.off('response', onResponse);
    await Promise.allSettled(Array.from(responseTasks));
  }
}

export function phase2InterJobDelay(): number {
  return randomDelay(env.phase2.delayMinMs, env.phase2.delayMaxMs);
}
