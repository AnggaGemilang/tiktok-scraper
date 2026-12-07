import express, { Request, Response } from 'express';
import * as path from 'path';
import { env } from '../config/env';
import {
  deleteSearchSchedule,
  getBatch,
  getBatchInsights,
  getSearch,
  getSearchProgress,
  getSearchSchedule,
  getWorkerByKey,
  insertBatch,
  insertSearch,
  insertSearchSchedule,
  listJobs,
  listBatches,
  listJobsForBatch,
  listJobsForExport,
  listSearchSchedules,
  listSearches,
  listSearchesForBatch,
  listWorkers,
  requeueStaleJobs,
  retrySearch,
  setWorkerSessionReady,
  updateSearchSchedule,
  updateWorkerStatus,
  upsertWorkerAccount,
} from '../db/repos';
import type { RetrySearchMode } from '../db/repos';
import type { BatchRow, JobRow, SearchRow } from '../db/types';
import { closePool } from '../db/pool';
import { exportSearchToExcel, extractQuerySlug } from '../core/excelExport';
import { exportSearchToCsv } from '../core/csvExport';
import { exportSearchToJson } from '../core/jsonExport';
import { parseStringArray, parseWibDateBoundary } from '../core/helpers';
import { parseTimesOfDayArray } from '../core/schedule';
import { checkEgressIp } from '../core/proxyCheck';

const app = express();
app.use(express.json());

// Dashboard statis (progress batch + status worker), nge-poll endpoint JSON
// lewat fetch. Buka http://localhost:<PORT>/dashboard
app.get('/dashboard', (_req, res) => {
  res.sendFile(path.resolve(process.cwd(), 'public', 'dashboard.html'));
});
app.get('/dashboard/tiktok', (_req, res) => {
  res.redirect(302, '/dashboard');
});

function hasRemovedQueryTypeField(raw: unknown): boolean {
  return raw != null && raw !== '';
}

/** Health */
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', ts: new Date().toISOString() });
});

// =============================================================================
// Batches — periode scraping. 1 batch isi banyak search; export per batch
// di-dedup per video_id. Batch wajib dibuat dulu sebelum POST /searches.
// =============================================================================

/**
 * POST /batches
 * body: { label, description? }
 */
app.post('/batches', async (req: Request, res: Response) => {
  try {
    const { label, description } = req.body || {};
    if (!label || typeof label !== 'string' || !label.trim()) {
      return res.status(400).json({ status: 'error', message: 'label wajib diisi' });
    }
    const batch = await insertBatch({
      label: label.trim(),
      description: typeof description === 'string' && description.trim() ? description.trim() : null,
    });
    return res.status(201).json({ status: 'success', data: batch });
  } catch (err: any) {
    if (err?.code === '23505') {
      return res.status(400).json({
        status: 'error',
        message: `label "${(req.body?.label ?? '').toString().trim()}" sudah dipakai batch lain`,
      });
    }
    console.error('[API] POST /batches', err);
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

app.get('/batches', async (_req, res) => {
  try {
    return res.json({ status: 'success', data: await listBatches() });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/** Insight semua batch sekaligus. GET /batches/insights (sebelum /:id) */
app.get('/batches/insights', async (_req, res) => {
  try {
    const batches = await listBatches();
    const data = await Promise.all(
      batches.map(async (batch) => ({ batch, ...(await getBatchInsights(batch.id)) }))
    );
    return res.json({ status: 'success', data });
  } catch (err: any) {
    console.error('[API] GET /batches/insights', err);
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/** Insight 1 batch: jumlah search/video/komentar + timing. GET /batches/:id/insights */
app.get('/batches/:id/insights', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ status: 'error', message: 'invalid id' });
    }
    const batch = await getBatch(id);
    if (!batch) return res.status(404).json({ status: 'error', message: 'batch not found' });
    return res.json({ status: 'success', data: { batch, ...(await getBatchInsights(id)) } });
  } catch (err: any) {
    console.error('[API] GET /batches/:id/insights', err);
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/**
 * Daftarkan pencarian baru ke antrian Phase 1
 * POST /searches
 * body: { batchId, query, startDate?, endDate?, assignedWorkerId?, excludeKeywords?, whitelist? }
 * batchId: wajib — id batch dari POST /batches.
 * whitelist: opsional, array kata dari query yang BOLEH nggak ada di desc video
 * (mis. query "xiaomi redmi note" + whitelist ["note"] cuma wajib ada xiaomi & redmi)
 * startDate/endDate: "YYYY-MM-DD" (default awal/akhir hari WIB) atau
 * "YYYY-MM-DD HH:MM:SS" (jam spesifik, ditafsirkan sebagai WIB)
 * assignedWorkerId: kalau diisi, cuma worker dengan WORKER_ID ini yang akan
 * claim Phase 1-nya (worker lain otomatis skip). Kosongkan buat FIFO biasa.
 * excludeKeywords: array frasa negatif — video yang desc-nya cocok salah
 * satu frasa ini di-skip di Phase 1 meskipun lolos keyword filter utama
 */
app.post('/searches', async (req: Request, res: Response) => {
  try {
    const { batchId, queryType, query, startDate, endDate, assignedWorkerId, excludeKeywords, whitelist } =
      req.body || {};

    const parsedBatchId = Number(batchId);
    if (!Number.isInteger(parsedBatchId) || parsedBatchId < 1) {
      return res.status(400).json({
        status: 'error',
        message: 'batchId wajib diisi (id batch dari POST /batches)',
      });
    }
    if (!(await getBatch(parsedBatchId))) {
      return res.status(400).json({
        status: 'error',
        message: `batchId ${parsedBatchId} tidak ditemukan. Cek GET /batches.`,
      });
    }

    if (hasRemovedQueryTypeField(queryType)) {
      return res.status(400).json({
        status: 'error',
        message: 'field queryType sudah dihapus; endpoint ini hanya menerima pencarian keyword',
      });
    }

    if (!query || typeof query !== 'string' || !query.trim()) {
      return res.status(400).json({
        status: 'error',
        message: 'query wajib diisi dengan keyword pencarian',
      });
    }

    const parsedExcludeKeywords = parseStringArray(excludeKeywords);
    if (parsedExcludeKeywords === null) {
      return res.status(400).json({
        status: 'error',
        message: 'excludeKeywords harus array berisi string non-kosong',
      });
    }

    const parsedWhitelist = parseStringArray(whitelist);
    if (parsedWhitelist === null) {
      return res.status(400).json({
        status: 'error',
        message: 'whitelist harus array berisi string non-kosong',
      });
    }

    let normalizedAssignedWorkerId: string | undefined;
    if (assignedWorkerId != null && assignedWorkerId !== '') {
      if (typeof assignedWorkerId !== 'string' || !assignedWorkerId.trim()) {
        return res.status(400).json({
          status: 'error',
          message: 'assignedWorkerId harus string non-kosong',
        });
      }
      normalizedAssignedWorkerId = assignedWorkerId.trim();
      const worker = await getWorkerByKey(normalizedAssignedWorkerId);
      if (!worker) {
        return res.status(400).json({
          status: 'error',
          message: `assignedWorkerId "${normalizedAssignedWorkerId}" tidak ditemukan di worker_accounts. Cek GET /workers.`,
        });
      }
    }

    let parsedStartDate: Date | null = null;
    if (startDate != null && startDate !== '') {
      parsedStartDate = parseWibDateBoundary(String(startDate), 'start');
      if (!parsedStartDate) {
        return res.status(400).json({
          status: 'error',
          message: 'startDate harus format "YYYY-MM-DD" atau "YYYY-MM-DD HH:MM:SS" (WIB)',
        });
      }
    }

    let parsedEndDate: Date | null = null;
    if (endDate != null && endDate !== '') {
      parsedEndDate = parseWibDateBoundary(String(endDate), 'end');
      if (!parsedEndDate) {
        return res.status(400).json({
          status: 'error',
          message: 'endDate harus format "YYYY-MM-DD" atau "YYYY-MM-DD HH:MM:SS" (WIB)',
        });
      }
    }

    if (parsedStartDate && parsedEndDate && parsedStartDate > parsedEndDate) {
      return res.status(400).json({
        status: 'error',
        message: 'startDate tidak boleh lebih besar dari endDate',
      });
    }

    const search = await insertSearch({
      batchId: parsedBatchId,
      query,
      startDate: parsedStartDate ? parsedStartDate.toISOString() : undefined,
      endDate: parsedEndDate ? parsedEndDate.toISOString() : undefined,
      assignedWorkerId: normalizedAssignedWorkerId,
      excludeKeywords: parsedExcludeKeywords,
      whitelist: parsedWhitelist,
    });

    return res.status(201).json({
      status: 'success',
      message:
        'Search queued. Worker hanya memproses jika session_ready=true. Cek GET /workers.',
      data: search,
    });
  } catch (err: any) {
    console.error('[API] POST /searches', err);
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/** List semua pencarian */
app.get('/searches', async (_req, res) => {
  try {
    const searches = await listSearches();
    return res.json({ status: 'success', data: searches });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/** Progress 1 pencarian */
app.get('/searches/:id/status', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ status: 'error', message: 'invalid id' });
    }
    const progress = await getSearchProgress(id);
    if (!progress) {
      return res.status(404).json({ status: 'error', message: 'search not found' });
    }
    return res.json({ status: 'success', data: progress });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

// =============================================================================
// Export — per search, per batch, atau semua search. Format: xlsx | csv | json.
// Struktur folder: export[-csv|-json]/<slug-batch>/<slug-query>/...
// (sama dengan pola facebook-scraper, jadi skill serve-data bisa dipakai).
// =============================================================================

type ExportFormat = 'xlsx' | 'csv' | 'json';

const FORMAT_DIR: Record<ExportFormat, string> = {
  xlsx: 'export',
  csv: 'export-csv',
  json: 'export-json',
};
const FORMAT_LABEL: Record<ExportFormat, string> = {
  xlsx: 'Excel',
  csv: 'CSV',
  json: 'JSON',
};

interface SearchExportResult {
  search_id: number;
  query: string;
  status: string;
  outcome: 'exported' | 'skipped' | 'failed';
  reason?: string;
  slug?: string;
  file_path?: string;
  videos_file_path?: string;
  comments_file_path?: string;
  videos_count?: number;
  comments_count?: number;
}

/** Export 1 search dari jobs yang diberikan ke folder batch-nya. */
async function exportJobsOfSearch(
  search: SearchRow,
  batch: BatchRow | null,
  jobs: JobRow[],
  format: ExportFormat
): Promise<SearchExportResult> {
  const base = { search_id: search.id, query: search.query, status: search.status };
  try {
    if (jobs.length === 0) return { ...base, outcome: 'skipped', reason: 'no_jobs' };

    const exportRoot = path.resolve(
      process.cwd(),
      FORMAT_DIR[format],
      extractQuerySlug(batch?.label ?? `batch-${search.batch_id}`),
      extractQuerySlug(search.query)
    );

    if (format === 'json') {
      const r = await exportSearchToJson({ search, jobs, exportRoot });
      return { ...base, outcome: 'exported', slug: r.slug, file_path: r.filePath, videos_count: r.videosCount };
    }
    if (format === 'csv') {
      const r = await exportSearchToCsv({ search, jobs, exportRoot });
      return {
        ...base,
        outcome: 'exported',
        slug: r.slug,
        videos_file_path: r.videosFilePath,
        comments_file_path: r.commentsFilePath,
        videos_count: r.videosCount,
        comments_count: r.commentsCount,
      };
    }
    const r = await exportSearchToExcel({ search, jobs, exportRoot });
    return {
      ...base,
      outcome: 'exported',
      slug: r.slug,
      file_path: r.filePath,
      videos_count: r.videosCount,
      comments_count: r.commentsCount,
    };
  } catch (err: any) {
    console.error(`[API] export search=${search.id}`, err);
    return { ...base, outcome: 'failed', reason: String(err?.message ?? err) };
  }
}

function summarizeExport(results: SearchExportResult[], format: ExportFormat) {
  const exported = results.filter((r) => r.outcome === 'exported').length;
  const skipped = results.filter((r) => r.outcome === 'skipped').length;
  const failed = results.filter((r) => r.outcome === 'failed').length;
  return {
    message: `Export ${FORMAT_LABEL[format]} selesai: ${exported} berhasil, ${skipped} di-skip (belum ada job), ${failed} gagal.`,
    data: {
      total: results.length,
      exported,
      skipped,
      failed,
      videos_count: results.reduce((a, r) => a + (r.videos_count ?? 0), 0),
      comments_count: results.reduce((a, r) => a + (r.comments_count ?? 0), 0),
      results,
    },
  };
}

/** Export 1 batch: video dedup per video_id, dipecah per search (query). */
async function exportBatch(batch: BatchRow, format: ExportFormat): Promise<SearchExportResult[]> {
  const [searches, jobs] = await Promise.all([
    listSearchesForBatch(batch.id),
    listJobsForBatch(batch.id),
  ]);
  const jobsBySearch = new Map<number, JobRow[]>();
  for (const j of jobs) {
    const arr = jobsBySearch.get(j.search_id) ?? [];
    arr.push(j);
    jobsBySearch.set(j.search_id, arr);
  }
  const results: SearchExportResult[] = [];
  for (const search of searches) {
    results.push(await exportJobsOfSearch(search, batch, jobsBySearch.get(search.id) ?? [], format));
  }
  return results;
}

function parseIdParam(raw: string): number | null {
  const id = parseInt(raw, 10);
  return Number.isFinite(id) ? id : null;
}

function registerSearchExport(format: ExportFormat, suffix: string): void {
  app.get(`/searches/:id/export${suffix}`, async (req, res) => {
    try {
      const id = parseIdParam(req.params.id);
      if (id === null) return res.status(400).json({ status: 'error', message: 'invalid id' });
      const search = await getSearch(id);
      if (!search) return res.status(404).json({ status: 'error', message: 'search not found' });

      const jobs = await listJobsForExport(id);
      if (jobs.length === 0) {
        return res.status(400).json({
          status: 'error',
          message: 'Belum ada job untuk pencarian ini. Jalankan scrape dulu.',
        });
      }
      const batch = await getBatch(search.batch_id);
      const result = await exportJobsOfSearch(search, batch, jobs, format);
      if (result.outcome === 'failed') {
        return res.status(500).json({ status: 'error', message: result.reason });
      }
      return res.json({ status: 'success', message: `${FORMAT_LABEL[format]} exported`, data: result });
    } catch (err: any) {
      console.error(`[API] GET /searches/:id/export${suffix}`, err);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  });
}

function registerBatchExport(format: ExportFormat, suffix: string): void {
  app.get(`/batches/:id/export${suffix}`, async (req, res) => {
    try {
      const id = parseIdParam(req.params.id);
      if (id === null) return res.status(400).json({ status: 'error', message: 'invalid id' });
      const batch = await getBatch(id);
      if (!batch) return res.status(404).json({ status: 'error', message: 'batch not found' });

      const results = await exportBatch(batch, format);
      const summary = summarizeExport(results, format);
      if (summary.data.exported === 0 && summary.data.failed === 0) {
        return res.status(400).json({ status: 'error', message: 'Belum ada job untuk batch ini' });
      }
      return res.json({
        status: 'success',
        message: summary.message,
        data: { batch, ...summary.data },
      });
    } catch (err: any) {
      console.error(`[API] GET /batches/:id/export${suffix}`, err);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  });
}

/**
 * Export semua pencarian sekaligus. Query opsional: ?status=queued|...|done|failed
 * dan ?batchId=<id>. Search tanpa job di-skip; satu gagal nggak menghentikan yang lain.
 * (didaftarkan SEBELUM /searches/:id/export supaya "export-all" nggak dianggap id)
 */
function registerExportAll(format: ExportFormat, suffix: string): void {
  app.get(`/searches/export-all${suffix}`, async (req: Request, res: Response) => {
    try {
      const statusFilter =
        typeof req.query.status === 'string' && req.query.status.trim()
          ? req.query.status.trim()
          : null;
      let batchFilter: number | null = null;
      if (typeof req.query.batchId === 'string' && req.query.batchId.trim()) {
        batchFilter = parseIdParam(req.query.batchId);
        if (batchFilter === null) {
          return res.status(400).json({ status: 'error', message: 'batchId tidak valid' });
        }
      }

      const searches = (await listSearches()).filter(
        (s) => (!statusFilter || s.status === statusFilter) && (batchFilter === null || s.batch_id === batchFilter)
      );
      const batches = new Map<number, BatchRow | null>();
      const results: SearchExportResult[] = [];
      for (const search of searches) {
        if (!batches.has(search.batch_id)) batches.set(search.batch_id, await getBatch(search.batch_id));
        const jobs = await listJobsForExport(search.id);
        results.push(await exportJobsOfSearch(search, batches.get(search.batch_id) ?? null, jobs, format));
      }
      const summary = summarizeExport(results, format);
      return res.json({ status: 'success', message: summary.message, data: summary.data });
    } catch (err: any) {
      console.error(`[API] GET /searches/export-all${suffix}`, err);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  });
}

registerExportAll('xlsx', '');
registerExportAll('csv', '/csv');
registerExportAll('json', '/json');
registerSearchExport('xlsx', '');
registerSearchExport('csv', '/csv');
registerSearchExport('json', '/json');
registerBatchExport('xlsx', '');
registerBatchExport('csv', '/csv');
registerBatchExport('json', '/json');


/**
 * Retry pencarian gagal / stuck — jangan bikin pencarian baru.
 * POST /searches/:id/retry
 * body (optional): { "mode": "phase1" | "phase2" | "both" }  default: both
 */
app.post('/searches/:id/retry', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ status: 'error', message: 'invalid id' });
    }

    const existing = await getSearch(id);
    if (!existing) {
      return res.status(404).json({ status: 'error', message: 'search not found' });
    }

    const rawMode = (req.body || {}).mode || 'both';
    const allowed: RetrySearchMode[] = ['phase1', 'phase2', 'both'];
    if (!allowed.includes(rawMode)) {
      return res.status(400).json({
        status: 'error',
        message: `mode harus salah satu: ${allowed.join(', ')}`,
      });
    }

    const result = await retrySearch(id, rawMode);
    const progress = await getSearchProgress(id);

    return res.json({
      status: 'success',
      message:
        rawMode === 'phase1'
          ? 'Search re-queued for Phase 1. Pastikan worker + session_ready=true.'
          : rawMode === 'phase2'
            ? `Requeued ${result.jobsRequeued} failed/skipped jobs for Phase 2.`
            : `Search re-queued (Phase 1) + ${result.jobsRequeued} jobs for Phase 2.`,
      data: {
        mode: result.mode,
        jobsRequeued: result.jobsRequeued,
        search: result.search,
        progress,
      },
    });
  } catch (err: any) {
    console.error('[API] POST /searches/:id/retry', err);
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

// =============================================================================
// Search Schedules — auto-scrape berkala (interval hari + jam spesifik WIB)
// =============================================================================

/**
 * Bikin schedule baru
 * POST /schedules
 * body: { batchId, query, intervalDays, timesOfDay: ["09:00:00", ...], excludeKeywords?, whitelist? }
 * batchId: batch tempat search hasil schedule ini dimasukkan.
 */
app.post('/schedules', async (req: Request, res: Response) => {
  try {
    const { batchId, queryType, query, intervalDays, timesOfDay, excludeKeywords, whitelist } =
      req.body || {};

    const parsedBatchId = Number(batchId);
    if (!Number.isInteger(parsedBatchId) || parsedBatchId < 1 || !(await getBatch(parsedBatchId))) {
      return res.status(400).json({
        status: 'error',
        message: 'batchId wajib diisi dengan id batch yang valid (GET /batches)',
      });
    }
    const parsedWhitelist = parseStringArray(whitelist);
    if (parsedWhitelist === null) {
      return res.status(400).json({
        status: 'error',
        message: 'whitelist harus array berisi string non-kosong',
      });
    }

    if (hasRemovedQueryTypeField(queryType)) {
      return res.status(400).json({
        status: 'error',
        message: 'field queryType sudah dihapus; schedule hanya mendukung pencarian keyword',
      });
    }

    if (!query || typeof query !== 'string' || !query.trim()) {
      return res.status(400).json({ status: 'error', message: 'query wajib diisi' });
    }

    const parsedIntervalDays = Number(intervalDays);
    if (!Number.isInteger(parsedIntervalDays) || parsedIntervalDays < 1) {
      return res.status(400).json({
        status: 'error',
        message: 'intervalDays wajib integer >= 1',
      });
    }

    const parsedTimesOfDay = parseTimesOfDayArray(timesOfDay);
    if (!parsedTimesOfDay) {
      return res.status(400).json({
        status: 'error',
        message: 'timesOfDay wajib array non-kosong berisi string format "HH:MM:SS" (WIB)',
      });
    }

    const parsedExcludeKeywords = parseStringArray(excludeKeywords);
    if (parsedExcludeKeywords === null) {
      return res.status(400).json({
        status: 'error',
        message: 'excludeKeywords harus array berisi string non-kosong',
      });
    }

    const schedule = await insertSearchSchedule({
      batchId: parsedBatchId,
      whitelist: parsedWhitelist,
      query,
      intervalDays: parsedIntervalDays,
      timesOfDay: parsedTimesOfDay,
      excludeKeywords: parsedExcludeKeywords,
    });

    return res.status(201).json({
      status: 'success',
      message: 'Schedule dibuat. Jalankan proses "npm run scheduler" biar bisa ke-trigger.',
      data: schedule,
    });
  } catch (err: any) {
    console.error('[API] POST /schedules', err);
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/** List semua schedule */
app.get('/schedules', async (_req, res) => {
  try {
    const schedules = await listSearchSchedules();
    return res.json({ status: 'success', data: schedules });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/** Detail 1 schedule */
app.get('/schedules/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ status: 'error', message: 'invalid id' });
    }
    const schedule = await getSearchSchedule(id);
    if (!schedule) {
      return res.status(404).json({ status: 'error', message: 'schedule not found' });
    }
    return res.json({ status: 'success', data: schedule });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/**
 * Update schedule — pause/resume (isActive), atau ganti query/interval/jam.
 * PATCH /schedules/:id
 * body (semua opsional): { query?, intervalDays?, timesOfDay?, excludeKeywords?, whitelist?, batchId?, isActive? }
 */
app.patch('/schedules/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ status: 'error', message: 'invalid id' });
    }

    const { queryType, query, intervalDays, timesOfDay, excludeKeywords, whitelist, batchId, isActive } =
      req.body || {};
    const update: Parameters<typeof updateSearchSchedule>[1] = {};

    if (hasRemovedQueryTypeField(queryType)) {
      return res.status(400).json({
        status: 'error',
        message: 'field queryType sudah dihapus; schedule hanya mendukung pencarian keyword',
      });
    }

    if (query !== undefined) {
      if (typeof query !== 'string' || !query.trim()) {
        return res.status(400).json({ status: 'error', message: 'query tidak valid' });
      }
      update.query = query;
    }

    if (intervalDays !== undefined) {
      const parsedIntervalDays = Number(intervalDays);
      if (!Number.isInteger(parsedIntervalDays) || parsedIntervalDays < 1) {
        return res.status(400).json({
          status: 'error',
          message: 'intervalDays wajib integer >= 1',
        });
      }
      update.intervalDays = parsedIntervalDays;
    }

    if (timesOfDay !== undefined) {
      const parsedTimesOfDay = parseTimesOfDayArray(timesOfDay);
      if (!parsedTimesOfDay) {
        return res.status(400).json({
          status: 'error',
          message: 'timesOfDay wajib array non-kosong berisi string format "HH:MM:SS" (WIB)',
        });
      }
      update.timesOfDay = parsedTimesOfDay;
    }

    if (excludeKeywords !== undefined) {
      const parsedExcludeKeywords = parseStringArray(excludeKeywords);
      if (parsedExcludeKeywords === null) {
        return res.status(400).json({
          status: 'error',
          message: 'excludeKeywords harus array berisi string non-kosong',
        });
      }
      update.excludeKeywords = parsedExcludeKeywords;
    }

    if (whitelist !== undefined) {
      const parsedWhitelist = parseStringArray(whitelist);
      if (parsedWhitelist === null) {
        return res.status(400).json({
          status: 'error',
          message: 'whitelist harus array berisi string non-kosong',
        });
      }
      update.whitelist = parsedWhitelist;
    }

    if (batchId !== undefined) {
      const parsedBatchId = Number(batchId);
      if (!Number.isInteger(parsedBatchId) || parsedBatchId < 1 || !(await getBatch(parsedBatchId))) {
        return res.status(400).json({ status: 'error', message: 'batchId tidak valid (GET /batches)' });
      }
      update.batchId = parsedBatchId;
    }

    if (isActive !== undefined) {
      update.isActive = !!isActive;
    }

    const schedule = await updateSearchSchedule(id, update);
    if (!schedule) {
      return res.status(404).json({ status: 'error', message: 'schedule not found' });
    }

    return res.json({ status: 'success', data: schedule });
  } catch (err: any) {
    console.error('[API] PATCH /schedules/:id', err);
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/** Hapus schedule (search yang udah pernah dibuat dari sini tetap ada) */
app.delete('/schedules/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ status: 'error', message: 'invalid id' });
    }
    const deleted = await deleteSearchSchedule(id);
    if (!deleted) {
      return res.status(404).json({ status: 'error', message: 'schedule not found' });
    }
    return res.json({ status: 'success', message: 'Schedule dihapus' });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/** List jobs */
app.get('/jobs', async (req, res) => {
  try {
    const searchId = req.query.search_id
      ? parseInt(String(req.query.search_id), 10)
      : undefined;
    const status = req.query.status ? String(req.query.status) : undefined;
    const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 100;

    const jobs = await listJobs({ searchId, status, limit });
    return res.json({ status: 'success', total: jobs.length, data: jobs });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

// =============================================================================
// Workers — mapping worker_key ↔ session_path ↔ proxy
// =============================================================================

/** List workers */
app.get('/workers', async (_req, res) => {
  try {
    const workers = await listWorkers();
    return res.json({ status: 'success', data: workers });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/**
 * Register / update worker mapping
 * POST /workers
 * body: {
 *   workerKey: "worker-1",
 *   sessionPath?: "./sessions/worker-1",  // default: sessions/<workerKey>
 *   proxyUrl?: "http://user:pass@host:port",
 *   tiktokAccount?: "nama-akun",
 *   notes?: "akun utama"
 * }
 */
app.post('/workers', async (req: Request, res: Response) => {
  try {
    const { workerKey, sessionPath, proxyUrl, tiktokAccount, status, notes } =
      req.body || {};

    if (!workerKey || typeof workerKey !== 'string') {
      return res.status(400).json({
        status: 'error',
        message: 'workerKey wajib diisi (harus sama dengan env WORKER_ID proses worker)',
      });
    }

    const resolvedSession =
      typeof sessionPath === 'string' && sessionPath.trim()
        ? path.isAbsolute(sessionPath)
          ? sessionPath
          : path.resolve(process.cwd(), sessionPath)
        : path.resolve(env.defaultSessionRoot, workerKey);

    const worker = await upsertWorkerAccount({
      workerKey,
      sessionPath: resolvedSession,
      proxyUrl: proxyUrl ?? null,
      tiktokAccount: tiktokAccount ?? workerKey,
      status,
      notes: notes ?? null,
    });

    return res.status(201).json({
      status: 'success',
      message:
        'Worker mapping saved. Jalankan login session dulu (npm run session -- ' +
        workerKey +
        ') sampai session_ready=true.',
      data: worker,
    });
  } catch (err: any) {
    console.error('[API] POST /workers', err);
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/** Detail 1 worker */
app.get('/workers/:workerKey', async (req, res) => {
  try {
    const worker = await getWorkerByKey(req.params.workerKey);
    if (!worker) {
      return res.status(404).json({ status: 'error', message: 'worker not found' });
    }
    return res.json({ status: 'success', data: worker });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/**
 * Cek IP egress proxy worker (buka browser sekali pakai ke api.ipify.org).
 * GET /workers/:workerKey/egress-ip
 * Aman dipanggil saat worker jalan (tidak menyentuh session_path).
 */
app.get('/workers/:workerKey/egress-ip', async (req, res) => {
  try {
    const worker = await getWorkerByKey(req.params.workerKey);
    if (!worker) {
      return res.status(404).json({ status: 'error', message: 'worker not found' });
    }
    const ip = await checkEgressIp(worker.proxy_url);
    return res.json({
      status: 'success',
      data: { worker_key: worker.worker_key, uses_proxy: !!worker.proxy_url, egress_ip: ip },
    });
  } catch (err: any) {
    return res.status(502).json({ status: 'error', message: err.message });
  }
});

/**
 * Tandai session ready / not ready (setelah login manual via CLI)
 * POST /workers/:workerKey/session
 * body: { ready: true | false }
 */
app.post('/workers/:workerKey/session', async (req, res) => {
  try {
    const ready = !!(req.body || {}).ready;
    const worker = await setWorkerSessionReady(req.params.workerKey, ready);
    if (!worker) {
      return res.status(404).json({ status: 'error', message: 'worker not found' });
    }
    return res.json({
      status: 'success',
      message: ready
        ? 'session_ready=true — worker boleh claim job'
        : 'session_ready=false — worker tidak akan claim job',
      data: worker,
    });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/**
 * Update status worker (active / cooldown / banned / disabled)
 * PATCH /workers/:workerKey
 * body: { status, notes? }
 *
 * Status "cooldown" juga dipakai worker sendiri secara otomatis saat kena
 * captcha (lihat markCaptchaCooldown di worker.ts) — operator yang set
 * balik ke "active" lewat endpoint ini setelah yakin captcha-nya reda.
 */
app.patch('/workers/:workerKey', async (req, res) => {
  try {
    const { status, notes } = req.body || {};
    const allowed = ['active', 'cooldown', 'banned', 'disabled'] as const;
    if (!status || !allowed.includes(status)) {
      return res.status(400).json({
        status: 'error',
        message: `status wajib salah satu: ${allowed.join(', ')}`,
      });
    }
    const worker = await updateWorkerStatus(req.params.workerKey, status, notes);
    if (!worker) {
      return res.status(404).json({ status: 'error', message: 'worker not found' });
    }
    return res.json({ status: 'success', data: worker });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/**
 * Instruksi login session (browser interactive via CLI, bukan lewat HTTP)
 * GET /workers/:workerKey/session/instructions
 */
app.get('/workers/:workerKey/session/instructions', async (req, res) => {
  try {
    const worker = await getWorkerByKey(req.params.workerKey);
    if (!worker) {
      return res.status(404).json({ status: 'error', message: 'worker not found' });
    }
    return res.json({
      status: 'success',
      data: {
        worker_key: worker.worker_key,
        session_path: worker.session_path,
        proxy_url: worker.proxy_url,
        session_ready: worker.session_ready,
        steps: [
          `Set WORKER_ID=${worker.worker_key} (atau pass arg)`,
          `npm run session -- ${worker.worker_key}`,
          'Login TikTok di browser yang terbuka',
          'Tekan ENTER di terminal setelah feed For You terlihat',
          'Cek GET /workers/' + worker.worker_key + ' → session_ready harus true',
          'Baru jalankan: npm run worker (WORKER_ID sama)',
        ],
      },
    });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

/** Manual stale requeue */
app.post('/admin/requeue-stale', async (_req, res) => {
  try {
    const n = await requeueStaleJobs();
    return res.json({ status: 'success', requeued: n });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err.message });
  }
});

const server = app.listen(env.port, () => {
  console.log(`[API] Control plane http://localhost:${env.port}`);
  console.log(
    `[API] POST /batches  POST /searches  POST /workers  GET /batches/:id/insights  GET /dashboard`
  );
});

async function shutdown() {
  console.log('[API] shutting down...');
  server.close();
  await closePool();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
