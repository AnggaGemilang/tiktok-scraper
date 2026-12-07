import * as fs from 'fs';
import * as path from 'path';
import type { JobRow, SearchRow, VideoPayload } from '../db/types';
import { extractQuerySlug } from './excelExport';

/**
 * Ambil data video 1 job buat export JSON. Prioritas: result_payload (udah
 * bentuk nested lengkap dari drainJob — comments+replies), fallback ke
 * video_payload (data dasar Phase 1, tanpa comments) buat job yang belum
 * sempat di-drain Phase 2 tapi tetap punya payload.
 */
function pickVideoJson(job: JobRow): Record<string, unknown> {
  if (job.result_payload) return job.result_payload as Record<string, unknown>;

  const payload = (job.video_payload || {}) as VideoPayload;
  return {
    id: payload.id || job.video_id,
    author: payload.author || { uniqueId: 'unknown', nickname: 'Unknown' },
    desc: payload.desc || '',
    createTime: payload.createTime || null,
    permalink: payload.permalink || job.video_url,
    comments: [],
    scrapedAt: payload.scrapedAt || null,
    stats: payload.stats,
    hashtags: payload.hashtags,
  };
}

export async function exportSearchToJson(input: {
  search: SearchRow;
  jobs: JobRow[];
  exportRoot?: string;
}): Promise<{
  filePath: string;
  slug: string;
  videosCount: number;
}> {
  const slug = extractQuerySlug(input.search.query);
  const exportRoot = input.exportRoot || path.resolve(process.cwd(), 'export-json', slug);
  fs.mkdirSync(exportRoot, { recursive: true });

  const filePath = path.join(exportRoot, `search-${input.search.id}-${slug}.json`);

  // Hanya job yang punya data berguna (done, atau setidaknya payload) — sama
  // kayak filter di buildExportRows (excelExport.ts).
  const videos = input.jobs
    .filter((job) => !(job.status === 'failed' && !job.result_payload && !job.video_payload))
    .map((job) => pickVideoJson(job));

  const data = {
    search: {
      id: input.search.id,
      query: input.search.query,
      start_date: input.search.start_date,
      end_date: input.search.end_date,
      exclude_keywords: input.search.exclude_keywords,
      status: input.search.status,
    },
    videos,
  };

  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');

  return { filePath, slug, videosCount: videos.length };
}
