import * as fs from 'fs';
import * as path from 'path';
import type { JobRow, SearchRow } from '../db/types';
import { buildExportRows, extractQuerySlug, type FlatComment, type VideoRow } from './excelExport';

const VIDEOS_COLUMNS: (keyof VideoRow)[] = [
  'video_id',
  'video_url',
  'comments_count',
  'digg_count',
  'share_count',
  'play_count',
  'collect_count',
  'desc',
  'author_name',
  'timestamp',
];

const COMMENTS_COLUMNS: (keyof FlatComment)[] = [
  'comment_id',
  'video_id',
  'parent_id',
  'depth',
  'digg_count',
  'text',
  'author_name',
  'timestamp',
];

/** Escape 1 value sesuai RFC4180: kalau ada koma/quote/newline, bungkus
 * quote dan double-up quote internal. */
function csvEscape(value: unknown): string {
  const str = value == null ? '' : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsv<T>(columns: (keyof T)[], rows: T[]): string {
  const lines = [columns.join(',')];
  for (const row of rows) {
    lines.push(columns.map((col) => csvEscape(row[col])).join(','));
  }
  // \r\n biar kompatibel dibuka Excel di Windows tanpa masalah encoding baris
  return lines.join('\r\n') + '\r\n';
}

export async function exportSearchToCsv(input: {
  search: SearchRow;
  jobs: JobRow[];
  exportRoot?: string;
}): Promise<{
  videosFilePath: string;
  commentsFilePath: string;
  slug: string;
  videosCount: number;
  commentsCount: number;
}> {
  const slug = extractQuerySlug(input.search.query);
  const exportRoot = input.exportRoot || path.resolve(process.cwd(), 'export-csv', slug);
  fs.mkdirSync(exportRoot, { recursive: true });

  const videosFilePath = path.join(exportRoot, `search-${input.search.id}-${slug}-videos.csv`);
  const commentsFilePath = path.join(
    exportRoot,
    `search-${input.search.id}-${slug}-comments.csv`
  );

  const { videosRows, commentsRows } = buildExportRows(input.jobs);

  fs.writeFileSync(videosFilePath, toCsv(VIDEOS_COLUMNS, videosRows), 'utf-8');
  fs.writeFileSync(commentsFilePath, toCsv(COMMENTS_COLUMNS, commentsRows), 'utf-8');

  return {
    videosFilePath,
    commentsFilePath,
    slug,
    videosCount: videosRows.length,
    commentsCount: commentsRows.length,
  };
}
