import * as fs from 'fs';
import * as path from 'path';
import ExcelJS from 'exceljs';
import type { JobRow, SearchRow } from '../db/types';

/** Slug dari query pencarian, mis. "lowongan kerja" → lowongan_kerja,
 * "#lowongankerja" → lowongankerja */
export function extractQuerySlug(queryValue: string): string {
  const slug = queryValue
    .trim()
    .toLowerCase()
    .replace(/^#/, '')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
  return slug || 'unknown-search';
}

export interface FlatComment {
  comment_id: string;
  video_id: string;
  parent_id: string | null;
  depth: number;
  text: string;
  author_name: string;
  timestamp: string | null;
  digg_count: number;
}

export function flattenComments(
  nodes: any[] | undefined,
  videoId: string,
  parentId: string | null,
  out: FlatComment[]
): void {
  if (!Array.isArray(nodes)) return;
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue;
    const id = String(n.id ?? '');
    if (!id) continue;

    out.push({
      comment_id: id,
      video_id: videoId,
      parent_id: parentId,
      depth: parentId ? 2 : 1,
      text: String(n.text ?? ''),
      author_name: n.author?.nickname || n.author?.uniqueId || 'Unknown',
      timestamp: n.timestamp != null ? String(n.timestamp) : null,
      digg_count: Number(n.diggCount ?? 0),
    });

    if (Array.isArray(n.replies) && n.replies.length > 0) {
      flattenComments(n.replies, videoId, id, out);
    }
  }
}

export interface PickedVideoFields {
  video_id: string;
  video_url: string;
  desc: string;
  author_name: string;
  timestamp: string | null;
  comments: any[];
  digg_count: number;
  share_count: number;
  play_count: number;
  collect_count: number;
}

export function pickVideoFields(job: JobRow): PickedVideoFields {
  const result = (job.result_payload || null) as any;
  const snap = (job.video_payload || null) as any;

  const video_id = String(result?.id || snap?.id || job.video_id);
  const video_url = String(result?.permalink || snap?.permalink || job.video_url || '');
  const desc = String(result?.desc ?? snap?.desc ?? '');
  const author_name = String(
    result?.author?.nickname || result?.author?.uniqueId ||
      snap?.author?.nickname || snap?.author?.uniqueId || 'Unknown'
  );
  const timestamp =
    result?.createTime != null
      ? String(result.createTime)
      : snap?.createTime != null
        ? String(snap.createTime)
        : null;

  const comments = Array.isArray(result?.comments) ? result.comments : [];
  const stats = result?.stats ?? snap?.stats ?? {};

  return {
    video_id,
    video_url,
    desc,
    author_name,
    timestamp,
    comments,
    digg_count: Number(stats.diggCount ?? 0),
    share_count: Number(stats.shareCount ?? 0),
    play_count: Number(stats.playCount ?? 0),
    collect_count: Number(stats.collectCount ?? 0),
  };
}

export interface VideoRow {
  video_id: string;
  video_url: string;
  desc: string;
  author_name: string;
  timestamp: string | null;
  comments_count: number;
  digg_count: number;
  share_count: number;
  play_count: number;
  collect_count: number;
}

/** Bangun rows videos + comments (flattened) dari jobs 1 search — dipakai
 * bareng oleh exportSearchToExcel dan exportSearchToCsv biar logic-nya
 * nggak duplikat. */
export function buildExportRows(jobs: JobRow[]): {
  videosRows: VideoRow[];
  commentsRows: FlatComment[];
} {
  const videosRows: VideoRow[] = [];
  const commentsRows: FlatComment[] = [];

  for (const job of jobs) {
    if (job.status === 'failed' && !job.result_payload && !job.video_payload) continue;

    const v = pickVideoFields(job);

    let commentsCount = 0;
    if (job.status === 'done' || job.result_payload) {
      const before = commentsRows.length;
      flattenComments(v.comments, v.video_id, null, commentsRows);
      commentsCount = commentsRows.length - before;
    }

    videosRows.push({
      video_id: v.video_id,
      video_url: v.video_url,
      desc: v.desc,
      author_name: v.author_name,
      timestamp: v.timestamp,
      comments_count: commentsCount,
      digg_count: v.digg_count,
      share_count: v.share_count,
      play_count: v.play_count,
      collect_count: v.collect_count,
    });
  }

  return { videosRows, commentsRows };
}

export async function exportSearchToExcel(input: {
  search: SearchRow;
  jobs: JobRow[];
  exportRoot?: string;
}): Promise<{
  filePath: string;
  slug: string;
  videosCount: number;
  commentsCount: number;
}> {
  const slug = extractQuerySlug(input.search.query);
  const exportRoot = input.exportRoot || path.resolve(process.cwd(), 'export', slug);
  fs.mkdirSync(exportRoot, { recursive: true });

  const fileName = `search-${input.search.id}-${slug}.xlsx`;
  const filePath = path.join(exportRoot, fileName);

  const { videosRows, commentsRows } = buildExportRows(input.jobs);

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'tiktok-scraper';
  workbook.created = new Date();

  const videosSheet = workbook.addWorksheet('videos');
  videosSheet.columns = [
    { header: 'video_id', key: 'video_id', width: 22 },
    { header: 'video_url', key: 'video_url', width: 50 },
    { header: 'comments_count', key: 'comments_count', width: 16 },
    { header: 'digg_count', key: 'digg_count', width: 14 },
    { header: 'share_count', key: 'share_count', width: 14 },
    { header: 'play_count', key: 'play_count', width: 14 },
    { header: 'collect_count', key: 'collect_count', width: 14 },
    { header: 'desc', key: 'desc', width: 60 },
    { header: 'author_name', key: 'author_name', width: 28 },
    { header: 'timestamp', key: 'timestamp', width: 28 },
  ];
  for (const row of videosRows) videosSheet.addRow(row);
  videosSheet.getRow(1).font = { bold: true };

  const commentsSheet = workbook.addWorksheet('comments');
  commentsSheet.columns = [
    { header: 'comment_id', key: 'comment_id', width: 22 },
    { header: 'video_id', key: 'video_id', width: 22 },
    { header: 'parent_id', key: 'parent_id', width: 22 },
    { header: 'depth', key: 'depth', width: 10 },
    { header: 'digg_count', key: 'digg_count', width: 14 },
    { header: 'text', key: 'text', width: 60 },
    { header: 'author_name', key: 'author_name', width: 28 },
    { header: 'timestamp', key: 'timestamp', width: 28 },
  ];
  for (const row of commentsRows) commentsSheet.addRow(row);
  commentsSheet.getRow(1).font = { bold: true };

  await workbook.xlsx.writeFile(filePath);

  return {
    filePath,
    slug,
    videosCount: videosRows.length,
    commentsCount: commentsRows.length,
  };
}
