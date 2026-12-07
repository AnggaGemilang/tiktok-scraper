import { PoolClient } from 'pg';
import { query, withTransaction } from './pool';
import { env } from '../config/env';
import { computeNextRunAt } from '../core/schedule';
import type {
  BatchRow,
  JobRow,
  JobType,
  SearchRow,
  SearchScheduleRow,
  VideoPayload,
  WorkerAccountRow,
  WorkerStatus,
} from './types';

// ---------------------------------------------------------------------------
// Batches — periode scraping, 1 batch isi banyak search
// ---------------------------------------------------------------------------

export async function insertBatch(input: {
  label: string;
  description?: string | null;
}): Promise<BatchRow> {
  const { rows } = await query<BatchRow>(
    `INSERT INTO batches (label, description) VALUES ($1, $2) RETURNING *`,
    [input.label, input.description ?? null]
  );
  return rows[0];
}

export async function getBatch(id: number): Promise<BatchRow | null> {
  const { rows } = await query<BatchRow>(`SELECT * FROM batches WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

export async function listBatches(): Promise<BatchRow[]> {
  const { rows } = await query<BatchRow>(`SELECT * FROM batches ORDER BY id DESC`);
  return rows;
}

export async function listSearchesForBatch(batchId: number): Promise<SearchRow[]> {
  const { rows } = await query<SearchRow>(
    `SELECT * FROM searches WHERE batch_id = $1 ORDER BY id ASC`,
    [batchId]
  );
  return rows;
}

/**
 * Semua job dalam 1 batch, DEDUP per video_id (video yang sama ketemu oleh
 * >1 search dalam batch yang sama cuma diexport sekali). Yang dipilih: job
 * 'done' dulu, lalu yang paling awal — jadi hasil drain komentar yang lengkap
 * menang atas job yang gagal/skipped.
 */
export async function listJobsForBatch(batchId: number): Promise<JobRow[]> {
  const { rows } = await query<JobRow>(
    `SELECT * FROM (
       SELECT DISTINCT ON (j.video_id) j.*
       FROM jobs j JOIN searches s ON s.id = j.search_id
       WHERE s.batch_id = $1
       ORDER BY j.video_id, (j.status = 'done') DESC, j.id ASC
     ) d ORDER BY d.id ASC`,
    [batchId]
  );
  return rows;
}

/**
 * Rekap jumlah data per batch buat GET /batches/:id/insights dan dashboard:
 * search per status, job (video) per status, total komentar tersimpan, dan
 * timing scraping batch. Video dihitung setelah dedup per video_id.
 */
export async function getBatchInsights(batchId: number) {
  const { rows: searchRows } = await query<{
    id: number;
    query: string;
    status: string;
    jobs_total: string;
    jobs_done: string;
  }>(
    `SELECT s.id, s.query, s.status,
            (SELECT COUNT(*) FROM jobs j WHERE j.search_id = s.id)::text AS jobs_total,
            (SELECT COUNT(*) FROM jobs j WHERE j.search_id = s.id AND j.status = 'done')::text AS jobs_done
     FROM searches s WHERE s.batch_id = $1 ORDER BY s.id ASC`,
    [batchId]
  );
  const searchesByStatus: Record<string, number> = {};
  for (const r of searchRows) searchesByStatus[r.status] = (searchesByStatus[r.status] ?? 0) + 1;

  const jobs = await listJobsForBatch(batchId);
  const jobsByStatus: Record<string, number> = {};
  const jobsByType: Record<string, number> = {};
  let totalComments = 0;
  for (const j of jobs) {
    jobsByStatus[j.status] = (jobsByStatus[j.status] ?? 0) + 1;
    jobsByType[j.job_type] = (jobsByType[j.job_type] ?? 0) + 1;
    totalComments += countCommentsInPayload((j.result_payload as any)?.comments);
  }

  const { rows: timeRows } = await query<{
    first_job_at: Date | null;
    last_job_done_at: Date | null;
    unfinished: string;
    elapsed_seconds: string | null;
  }>(
    `SELECT MIN(j.created_at) AS first_job_at,
            MAX(j.done_at) AS last_job_done_at,
            (SELECT COUNT(*) FROM searches s2 WHERE s2.batch_id = $1 AND s2.status IN ('queued','phase1_running'))::text
              AS unfinished,
            EXTRACT(EPOCH FROM (COALESCE(MAX(j.done_at), NOW()) - MIN(j.created_at)))::text AS elapsed_seconds
     FROM jobs j JOIN searches s ON s.id = j.search_id WHERE s.batch_id = $1`,
    [batchId]
  );
  const t = timeRows[0];
  const pending = (jobsByStatus.pending ?? 0) + (jobsByStatus.processing ?? 0);
  const isFinished = jobs.length > 0 && pending === 0 && parseInt(t?.unfinished ?? '0', 10) === 0;
  const elapsed = t?.elapsed_seconds != null ? Math.round(parseFloat(t.elapsed_seconds)) : null;

  return {
    summary: {
      total_videos: jobs.length,
      total_comments: totalComments,
      total_rows: jobs.length + totalComments,
    },
    searches: {
      total: searchRows.length,
      by_status: searchesByStatus,
      items: searchRows.map((r) => ({
        id: r.id,
        query: r.query,
        status: r.status,
        videos: parseInt(r.jobs_total, 10),
        videos_done: parseInt(r.jobs_done, 10),
      })),
    },
    results: {
      videos: { total: jobs.length, by_status: jobsByStatus, by_job_type: jobsByType },
      comments: { total: totalComments },
    },
    timing: {
      started_at: t?.first_job_at ?? null,
      finished_at: isFinished ? t?.last_job_done_at ?? null : null,
      elapsed_seconds: elapsed,
      elapsed_human: formatDuration(elapsed),
      is_finished: isFinished,
    },
  };
}

/** Hitung semua komentar (termasuk balasan) di tree result_payload.comments. */
function countCommentsInPayload(nodes: unknown): number {
  if (!Array.isArray(nodes)) return 0;
  let n = 0;
  for (const c of nodes) {
    if (!c || typeof c !== 'object') continue;
    n += 1 + countCommentsInPayload((c as any).replies);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Searches
// ---------------------------------------------------------------------------

export async function insertSearch(input: {
  batchId: number;
  query: string;
  startDate?: string;
  endDate?: string;
  assignedWorkerId?: string;
  excludeKeywords?: string[];
  whitelist?: string[];
}): Promise<SearchRow> {
  const { rows } = await query<SearchRow>(
    `INSERT INTO searches (batch_id, query, start_date, end_date, assigned_worker_id, exclude_keywords, whitelist, status)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, 'queued')
     RETURNING *`,
    [
      input.batchId,
      input.query.trim(),
      input.startDate ?? null,
      input.endDate ?? null,
      input.assignedWorkerId ?? null,
      JSON.stringify(input.excludeKeywords ?? []),
      JSON.stringify(input.whitelist ?? []),
    ]
  );
  return rows[0];
}

export async function getSearch(id: number): Promise<SearchRow | null> {
  const { rows } = await query<SearchRow>(`SELECT * FROM searches WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

export async function listSearches(): Promise<SearchRow[]> {
  const { rows } = await query<SearchRow>(`SELECT * FROM searches ORDER BY id DESC`);
  return rows;
}

export async function claimQueuedSearch(workerId: string): Promise<SearchRow | null> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<SearchRow>(
      `SELECT * FROM searches
       WHERE status = 'queued'
         AND (assigned_worker_id IS NULL OR assigned_worker_id = $1)
       ORDER BY id
       FOR UPDATE SKIP LOCKED
       LIMIT 1`,
      [workerId]
    );
    if (!rows[0]) return null;
    const { rows: updated } = await client.query<SearchRow>(
      `UPDATE searches
       SET status = 'phase1_running',
           phase1_worker_id = $2,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [rows[0].id, workerId]
    );
    return updated[0] ?? null;
  });
}

export async function markSearchPhase1Done(searchId: number): Promise<void> {
  await query(
    `UPDATE searches SET status = 'phase1_done', updated_at = NOW() WHERE id = $1`,
    [searchId]
  );
}

export async function markSearchFailed(searchId: number, message: string): Promise<void> {
  await query(
    `UPDATE searches
     SET status = 'failed', error_message = $2, updated_at = NOW()
     WHERE id = $1`,
    [searchId, message]
  );
}

export async function requeueSearch(searchId: number, reason?: string): Promise<void> {
  await query(
    `UPDATE searches
     SET status = 'queued',
         phase1_worker_id = NULL,
         error_message = $2,
         updated_at = NOW()
     WHERE id = $1`,
    [searchId, reason ?? null]
  );
}

export async function maybeMarkSearchDone(searchId: number): Promise<void> {
  await query(
    `UPDATE searches s
     SET status = 'done', updated_at = NOW()
     WHERE s.id = $1
       AND s.status IN ('phase1_done', 'phase1_running')
       AND NOT EXISTS (
         SELECT 1 FROM jobs j
         WHERE j.search_id = s.id AND j.status IN ('pending', 'processing')
       )
       AND EXISTS (SELECT 1 FROM jobs j2 WHERE j2.search_id = s.id)`,
    [searchId]
  );
}

function formatDuration(totalSeconds: number | null): string | null {
  if (totalSeconds == null || !Number.isFinite(totalSeconds) || totalSeconds < 0) return null;
  const s = Math.floor(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m ${sec}s`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

export async function getSearchProgress(searchId: number) {
  const search = await getSearch(searchId);
  if (!search) return null;

  const { rows } = await query<{ status: string; c: string }>(
    `SELECT status, COUNT(*)::text AS c FROM jobs WHERE search_id = $1 GROUP BY status`,
    [searchId]
  );
  const counts: Record<string, number> = {};
  let total = 0;
  for (const r of rows) {
    const n = parseInt(r.c, 10);
    counts[r.status] = n;
    total += n;
  }

  const { rows: timeRows } = await query<{
    queued_at: Date;
    first_job_at: Date | null;
    last_job_done_at: Date | null;
    group_finished_at: Date | null;
    elapsed_seconds: string | null;
  }>(
    `SELECT
       s.created_at AS queued_at,
       CASE WHEN s.status IN ('done', 'failed') THEN s.updated_at ELSE NULL END AS group_finished_at,
       (SELECT MIN(j.created_at) FROM jobs j WHERE j.search_id = s.id) AS first_job_at,
       (SELECT MAX(j.done_at) FROM jobs j WHERE j.search_id = s.id AND j.done_at IS NOT NULL) AS last_job_done_at,
       EXTRACT(EPOCH FROM (
         COALESCE(
           (SELECT MAX(j.done_at) FROM jobs j WHERE j.search_id = s.id AND j.done_at IS NOT NULL),
           CASE WHEN s.status IN ('done', 'failed') THEN s.updated_at ELSE NOW() END
         )
         - (SELECT MIN(j.created_at) FROM jobs j WHERE j.search_id = s.id)
       ))::text AS elapsed_seconds
     FROM searches s WHERE s.id = $1`,
    [searchId]
  );

  const t = timeRows[0];
  const elapsedSec = t?.elapsed_seconds != null ? parseFloat(t.elapsed_seconds) : null;
  const isFinished = search.status === 'done' || search.status === 'failed';

  return {
    search,
    jobs: {
      total,
      pending: counts.pending ?? 0,
      processing: counts.processing ?? 0,
      done: counts.done ?? 0,
      failed: counts.failed ?? 0,
      skipped: counts.skipped ?? 0,
    },
    timing: {
      queued_at: t?.queued_at ?? search.created_at,
      started_at: t?.first_job_at ?? null,
      finished_at: isFinished ? t?.last_job_done_at ?? t?.group_finished_at ?? null : null,
      first_job_at: t?.first_job_at ?? null,
      last_job_done_at: t?.last_job_done_at ?? null,
      elapsed_seconds:
        elapsedSec != null && Number.isFinite(elapsedSec) ? Math.round(elapsedSec) : null,
      elapsed_human: formatDuration(
        elapsedSec != null && Number.isFinite(elapsedSec) ? elapsedSec : null
      ),
      is_finished: isFinished,
    },
  };
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

export async function upsertJobFromPhase1(input: {
  searchId: number;
  videoId: string;
  videoUrl: string;
  commentCount: number;
  jobType: JobType;
  videoPayload: VideoPayload;
  priority?: number;
}): Promise<'inserted' | 'exists'> {
  const priority =
    input.priority ??
    (input.jobType === 'copy' ? 10 : Math.min(1000, 100 + input.commentCount));

  const { rowCount } = await query(
    `INSERT INTO jobs (
       search_id, video_id, video_url, comment_count, job_type,
       status, priority, video_payload
     ) VALUES ($1,$2,$3,$4,$5,'pending',$6,$7::jsonb)
     ON CONFLICT (search_id, video_id) DO NOTHING`,
    [
      input.searchId,
      input.videoId,
      input.videoUrl,
      input.commentCount,
      input.jobType,
      priority,
      JSON.stringify(input.videoPayload),
    ]
  );
  return rowCount && rowCount > 0 ? 'inserted' : 'exists';
}

export async function claimNextJob(workerId: string): Promise<JobRow | null> {
  return withTransaction(async (client: PoolClient) => {
    const { rows } = await client.query<JobRow>(
      `SELECT * FROM jobs
       WHERE status = 'pending' AND retry_count < $1
       ORDER BY priority ASC, id ASC
       FOR UPDATE SKIP LOCKED
       LIMIT 1`,
      [env.maxJobRetry]
    );
    if (!rows[0]) return null;
    const { rows: updated } = await client.query<JobRow>(
      `UPDATE jobs
       SET status = 'processing', worker_id = $2, claimed_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [rows[0].id, workerId]
    );
    return updated[0] ?? null;
  });
}

export async function completeJob(jobId: number, resultPayload: unknown): Promise<JobRow | null> {
  const { rows } = await query<JobRow>(
    `UPDATE jobs
     SET status = 'done', result_payload = $2::jsonb, done_at = NOW(), last_error = NULL
     WHERE id = $1 RETURNING *`,
    [jobId, JSON.stringify(resultPayload)]
  );
  return rows[0] ?? null;
}

export async function failJob(jobId: number, error: string): Promise<void> {
  await query(
    `UPDATE jobs
     SET status = CASE WHEN retry_count + 1 >= $3 THEN 'failed' ELSE 'pending' END,
         retry_count = retry_count + 1,
         worker_id = NULL, claimed_at = NULL, last_error = $2
     WHERE id = $1`,
    [jobId, error.slice(0, 2000), env.maxJobRetry]
  );
}

export async function skipJob(jobId: number, reason: string): Promise<void> {
  await query(
    `UPDATE jobs
     SET status = 'skipped', last_error = $2, done_at = NOW(),
         worker_id = NULL, claimed_at = NULL
     WHERE id = $1`,
    [jobId, reason.slice(0, 2000)]
  );
}

export async function requeueStaleJobs(staleMinutes = env.jobStaleMinutes): Promise<number> {
  const { rowCount } = await query(
    `UPDATE jobs
     SET status = 'pending', worker_id = NULL, claimed_at = NULL,
         last_error = COALESCE(last_error, '') || ' | stale-requeue'
     WHERE status = 'processing'
       AND claimed_at < NOW() - ($1 || ' minutes')::interval`,
    [String(staleMinutes)]
  );
  return rowCount ?? 0;
}

export async function listJobs(filters: {
  searchId?: number;
  status?: string;
  limit?: number;
}): Promise<JobRow[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters.searchId !== undefined) {
    params.push(filters.searchId);
    clauses.push(`search_id = $${params.length}`);
  }
  if (filters.status) {
    params.push(filters.status);
    clauses.push(`status = $${params.length}`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  params.push(filters.limit ?? 100);
  const { rows } = await query<JobRow>(
    `SELECT * FROM jobs ${where} ORDER BY id DESC LIMIT $${params.length}`,
    params
  );
  return rows;
}

export async function listJobsForExport(searchId: number): Promise<JobRow[]> {
  const { rows } = await query<JobRow>(
    `SELECT * FROM jobs WHERE search_id = $1 ORDER BY id ASC`,
    [searchId]
  );
  return rows;
}

export type RetrySearchMode = 'phase1' | 'phase2' | 'both';

export async function retrySearch(
  searchId: number,
  mode: RetrySearchMode = 'both'
): Promise<{ search: SearchRow | null; jobsRequeued: number; mode: RetrySearchMode }> {
  const search = await getSearch(searchId);
  if (!search) return { search: null, jobsRequeued: 0, mode };

  let jobsRequeued = 0;
  if (mode === 'phase2' || mode === 'both') {
    const { rowCount } = await query(
      `UPDATE jobs
       SET status = 'pending', worker_id = NULL, claimed_at = NULL,
           last_error = NULL, done_at = NULL
       WHERE search_id = $1 AND status IN ('failed', 'skipped')`,
      [searchId]
    );
    jobsRequeued = rowCount ?? 0;
  }

  if (mode === 'phase1' || mode === 'both') {
    await query(
      `UPDATE searches
       SET status = 'queued', phase1_worker_id = NULL, error_message = NULL, updated_at = NOW()
       WHERE id = $1`,
      [searchId]
    );
  } else {
    await query(
      `UPDATE searches
       SET status = 'phase1_done', phase1_worker_id = NULL, error_message = NULL, updated_at = NOW()
       WHERE id = $1`,
      [searchId]
    );
  }

  return { search: await getSearch(searchId), jobsRequeued, mode };
}

// ---------------------------------------------------------------------------
// Search Schedules
// ---------------------------------------------------------------------------

export async function insertSearchSchedule(input: {
  batchId: number;
  query: string;
  intervalDays: number;
  timesOfDay: string[];
  excludeKeywords?: string[];
  whitelist?: string[];
}): Promise<SearchScheduleRow> {
  const now = new Date();
  const nextRunAt = computeNextRunAt(now, input.timesOfDay, input.intervalDays);

  const { rows } = await query<SearchScheduleRow>(
    `INSERT INTO search_schedules (batch_id, query, interval_days, times_of_day, exclude_keywords, whitelist, last_run_at, next_run_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8)
     RETURNING *`,
    [
      input.batchId,
      input.query.trim(),
      input.intervalDays,
      JSON.stringify(input.timesOfDay),
      JSON.stringify(input.excludeKeywords ?? []),
      JSON.stringify(input.whitelist ?? []),
      now.toISOString(),
      nextRunAt.toISOString(),
    ]
  );
  return rows[0];
}

export async function listSearchSchedules(): Promise<SearchScheduleRow[]> {
  const { rows } = await query<SearchScheduleRow>(
    `SELECT * FROM search_schedules ORDER BY id DESC`
  );
  return rows;
}

export async function getSearchSchedule(id: number): Promise<SearchScheduleRow | null> {
  const { rows } = await query<SearchScheduleRow>(
    `SELECT * FROM search_schedules WHERE id = $1`,
    [id]
  );
  return rows[0] ?? null;
}

export async function updateSearchSchedule(
  id: number,
  input: {
    query?: string;
    intervalDays?: number;
    timesOfDay?: string[];
    excludeKeywords?: string[];
    whitelist?: string[];
    batchId?: number;
    isActive?: boolean;
  }
): Promise<SearchScheduleRow | null> {
  const existing = await getSearchSchedule(id);
  if (!existing) return null;

  const queryValue = input.query?.trim() ?? existing.query;
  const intervalDays = input.intervalDays ?? existing.interval_days;
  const timesOfDay = input.timesOfDay ?? existing.times_of_day;
  const excludeKeywords = input.excludeKeywords ?? existing.exclude_keywords;
  const whitelist = input.whitelist ?? existing.whitelist;
  const batchId = input.batchId ?? existing.batch_id;
  const isActive = input.isActive ?? existing.is_active;

  // Ganti interval/jam → cadence lama nggak relevan lagi, hitung ulang
  // next_run_at dari sekarang (pola sama kayak catch-up abis downtime).
  const cadenceChanged = input.intervalDays !== undefined || input.timesOfDay !== undefined;
  const nextRunAt = cadenceChanged
    ? computeNextRunAt(new Date(), timesOfDay, intervalDays)
    : new Date(existing.next_run_at);

  const { rows } = await query<SearchScheduleRow>(
    `UPDATE search_schedules
     SET query = $2, interval_days = $3, times_of_day = $4::jsonb,
         exclude_keywords = $5::jsonb, is_active = $6, next_run_at = $7,
         whitelist = $8::jsonb, batch_id = $9, updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [
      id,
      queryValue,
      intervalDays,
      JSON.stringify(timesOfDay),
      JSON.stringify(excludeKeywords),
      isActive,
      nextRunAt.toISOString(),
      JSON.stringify(whitelist),
      batchId,
    ]
  );
  return rows[0] ?? null;
}

export async function deleteSearchSchedule(id: number): Promise<boolean> {
  const { rowCount } = await query(`DELETE FROM search_schedules WHERE id = $1`, [id]);
  return (rowCount ?? 0) > 0;
}

/**
 * Cek satu schedule yang due (next_run_at <= NOW(), is_active), insert
 * search baru + advance last_run_at/next_run_at, semuanya dalam satu
 * transaksi (FOR UPDATE SKIP LOCKED biar aman kalau ada beberapa proses
 * scheduler jalan bersamaan). Return false kalau nggak ada yang due.
 */
export async function processDueSchedule(): Promise<boolean> {
  return withTransaction(async (client: PoolClient) => {
    const { rows } = await client.query<SearchScheduleRow>(
      `SELECT * FROM search_schedules
       WHERE is_active = TRUE AND next_run_at <= NOW()
       ORDER BY next_run_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED`
    );
    const schedule = rows[0];
    if (!schedule) return false;

    const now = new Date();
    const newNextRunAt = computeNextRunAt(now, schedule.times_of_day, schedule.interval_days);

    const { rows: searchRows } = await client.query<SearchRow>(
      `INSERT INTO searches (batch_id, query, start_date, end_date, exclude_keywords, whitelist, status, schedule_id)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, 'queued', $7)
       RETURNING *`,
      [
        schedule.batch_id,
        schedule.query,
        schedule.last_run_at,
        now.toISOString(),
        JSON.stringify(schedule.exclude_keywords ?? []),
        JSON.stringify(schedule.whitelist ?? []),
        schedule.id,
      ]
    );

    await client.query(
      `UPDATE search_schedules
       SET last_run_at = $2, next_run_at = $3, updated_at = NOW()
       WHERE id = $1`,
      [schedule.id, now.toISOString(), newNextRunAt.toISOString()]
    );

    console.log(
      `[Schedule] triggered schedule=${schedule.id} query="${schedule.query}" ` +
        `search=${searchRows[0].id} range=${schedule.last_run_at}..${now.toISOString()} ` +
        `next=${newNextRunAt.toISOString()}`
    );

    return true;
  });
}

// ---------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------

export async function getWorkerByKey(workerKey: string): Promise<WorkerAccountRow | null> {
  const { rows } = await query<WorkerAccountRow>(
    `SELECT * FROM worker_accounts WHERE worker_key = $1`,
    [workerKey]
  );
  return rows[0] ?? null;
}

export async function ensureWorkerAccount(input: {
  workerKey: string;
  sessionPath: string;
  proxyUrl?: string | null;
  tiktokAccount?: string | null;
}): Promise<WorkerAccountRow> {
  const existing = await getWorkerByKey(input.workerKey);
  if (existing) {
    await query(`UPDATE worker_accounts SET last_seen_at = NOW() WHERE worker_key = $1`, [
      input.workerKey,
    ]);
    return (await getWorkerByKey(input.workerKey))!;
  }
  const { rows } = await query<WorkerAccountRow>(
    `INSERT INTO worker_accounts (
       worker_key, tiktok_account, proxy_url, session_path, status, session_ready,
       proxy_session_started_at
     ) VALUES ($1,$2,$3::text,$4,'active',FALSE, CASE WHEN $3::text IS NULL THEN NULL ELSE NOW() END)
     RETURNING *`,
    [
      input.workerKey,
      input.tiktokAccount ?? input.workerKey,
      input.proxyUrl ?? null,
      input.sessionPath,
    ]
  );
  return rows[0];
}

export async function upsertWorkerAccount(input: {
  workerKey: string;
  sessionPath: string;
  proxyUrl?: string | null;
  tiktokAccount?: string | null;
  status?: WorkerStatus;
  notes?: string | null;
}): Promise<WorkerAccountRow> {
  const { rows } = await query<WorkerAccountRow>(
    `INSERT INTO worker_accounts (
       worker_key, tiktok_account, proxy_url, session_path, status, session_ready, notes,
       proxy_session_started_at
     ) VALUES ($1,$2,$3::text,$4,$5,FALSE,$6, CASE WHEN $3::text IS NULL THEN NULL ELSE NOW() END)
     ON CONFLICT (worker_key) DO UPDATE SET
       tiktok_account = COALESCE(EXCLUDED.tiktok_account, worker_accounts.tiktok_account),
       proxy_session_started_at = CASE
         WHEN EXCLUDED.proxy_url IS DISTINCT FROM worker_accounts.proxy_url
           THEN EXCLUDED.proxy_session_started_at
         ELSE worker_accounts.proxy_session_started_at
       END,
       proxy_url = EXCLUDED.proxy_url,
       session_path = EXCLUDED.session_path,
       status = COALESCE(EXCLUDED.status, worker_accounts.status),
       notes = COALESCE(EXCLUDED.notes, worker_accounts.notes)
     RETURNING *`,
    [
      input.workerKey,
      input.tiktokAccount ?? input.workerKey,
      input.proxyUrl ?? null,
      input.sessionPath,
      input.status ?? 'active',
      input.notes ?? null,
    ]
  );
  return rows[0];
}

export async function setWorkerSessionReady(
  workerKey: string,
  ready: boolean
): Promise<WorkerAccountRow | null> {
  const { rows } = await query<WorkerAccountRow>(
    `UPDATE worker_accounts
     SET session_ready = $2,
         last_login_at = CASE WHEN $2 THEN NOW() ELSE last_login_at END,
         last_seen_at = NOW(),
         status = CASE
           WHEN $2 = FALSE AND status = 'active' THEN 'cooldown'
           WHEN $2 = TRUE AND status = 'cooldown' THEN 'active'
           ELSE status
         END
     WHERE worker_key = $1
     RETURNING *`,
    [workerKey, ready]
  );
  return rows[0] ?? null;
}

export async function updateWorkerStatus(
  workerKey: string,
  status: WorkerStatus,
  notes?: string
): Promise<WorkerAccountRow | null> {
  const { rows } = await query<WorkerAccountRow>(
    `UPDATE worker_accounts
     SET status = $2,
         notes = COALESCE($3, notes),
         session_ready = CASE WHEN $2 IN ('banned', 'disabled') THEN FALSE ELSE session_ready END,
         last_seen_at = NOW()
     WHERE worker_key = $1
     RETURNING *`,
    [workerKey, status, notes ?? null]
  );
  return rows[0] ?? null;
}

export async function setWorkerRole(
  workerKey: string,
  role: 'idle' | 'phase1' | 'phase2'
): Promise<void> {
  await query(
    `UPDATE worker_accounts SET worker_role = $2, last_seen_at = NOW() WHERE worker_key = $1`,
    [workerKey, role]
  );
}

/** Ganti proxy_url worker + reset jam mulai sticky session-nya (dipanggil saat rotasi IP). */
export async function setWorkerProxyUrl(workerKey: string, proxyUrl: string): Promise<void> {
  await query(
    `UPDATE worker_accounts
     SET proxy_url = $2, proxy_session_started_at = NOW(), last_seen_at = NOW()
     WHERE worker_key = $1`,
    [workerKey, proxyUrl]
  );
}

/** Worker dimatikan rapi — notifier nggak boleh nganggep ini "mati mendadak". */
export async function markWorkerStopped(workerKey: string): Promise<void> {
  await query(`UPDATE worker_accounts SET stopped_at = NOW() WHERE worker_key = $1`, [workerKey]);
}

export async function clearWorkerStopped(workerKey: string): Promise<void> {
  await query(`UPDATE worker_accounts SET stopped_at = NULL WHERE worker_key = $1`, [workerKey]);
}

export async function heartbeatWorker(workerKey: string): Promise<void> {
  await query(`UPDATE worker_accounts SET last_seen_at = NOW() WHERE worker_key = $1`, [
    workerKey,
  ]);
}

export async function listWorkers(): Promise<WorkerAccountRow[]> {
  const { rows } = await query<WorkerAccountRow>(
    `SELECT * FROM worker_accounts ORDER BY id`
  );
  return rows;
}
