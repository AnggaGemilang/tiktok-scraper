-- TikTok Scraper — PostgreSQL schema

-- Batch = periode scraping (searches yang didaftarkan sekarang vs kemarin/bulan
-- lalu), biar bisa export per-periode tanpa hapus data lama. Bentuknya sengaja
-- sama dengan tabel batches di fb_scraper_db / youtube_scraper.
CREATE TABLE IF NOT EXISTS batches (
  id          SERIAL PRIMARY KEY,
  label       TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS searches (
  id              SERIAL PRIMARY KEY,
  query           TEXT NOT NULL
                  CONSTRAINT searches_query_nonempty CHECK (BTRIM(query) <> ''),
  start_date      TIMESTAMPTZ,
  end_date        TIMESTAMPTZ,
  status          TEXT NOT NULL DEFAULT 'queued'
                  CHECK (status IN (
                    'queued',
                    'phase1_running',
                    'phase1_done',
                    'done',
                    'failed'
                  )),
  phase1_worker_id TEXT,
  error_message   TEXT,
  exclude_keywords JSONB NOT NULL DEFAULT '[]'
                  CONSTRAINT searches_exclude_keywords_array
                  CHECK (jsonb_typeof(exclude_keywords) = 'array'),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT searches_date_range_valid
    CHECK (start_date IS NULL OR end_date IS NULL OR start_date <= end_date)
);

CREATE TABLE IF NOT EXISTS worker_accounts (
  id             SERIAL PRIMARY KEY,
  worker_key     TEXT NOT NULL UNIQUE,
  tiktok_account TEXT,
  proxy_url      TEXT,
  session_path   TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active', 'cooldown', 'banned', 'disabled')),
  worker_role    TEXT NOT NULL DEFAULT 'idle'
                 CHECK (worker_role IN ('idle', 'phase1', 'phase2')),
  session_ready  BOOLEAN NOT NULL DEFAULT FALSE,
  last_login_at  TIMESTAMPTZ,
  last_seen_at   TIMESTAMPTZ,
  notes          TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- video_id = TikTok "aweme id". video_payload = snapshot ringkas dari Phase 1
-- (search JSON), dipakai sebagai fallback kalau Phase 2 gagal drain
-- comment tapi metadata video-nya sendiri tetap mau diexport.
CREATE TABLE IF NOT EXISTS jobs (
  id              SERIAL PRIMARY KEY,
  search_id       INTEGER NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
  video_id        TEXT NOT NULL,
  video_url       TEXT NOT NULL,
  comment_count   INTEGER NOT NULL DEFAULT 0
                  CONSTRAINT jobs_comment_count_nonnegative CHECK (comment_count >= 0),
  job_type        TEXT NOT NULL DEFAULT 'drain'
                  CHECK (job_type IN ('copy', 'drain')),
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'processing', 'done', 'failed', 'skipped')),
  worker_id       TEXT CONSTRAINT jobs_worker_fk
                  REFERENCES worker_accounts(worker_key) ON DELETE SET NULL,
  claimed_at      TIMESTAMPTZ,
  retry_count     INTEGER NOT NULL DEFAULT 0
                  CONSTRAINT jobs_retry_count_nonnegative CHECK (retry_count >= 0),
  priority        INTEGER NOT NULL DEFAULT 100
                  CONSTRAINT jobs_priority_nonnegative CHECK (priority >= 0),
  video_payload   JSONB,
  result_payload  JSONB,
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  done_at         TIMESTAMPTZ,
  UNIQUE (search_id, video_id)
);

CREATE INDEX IF NOT EXISTS idx_jobs_claim
  ON jobs (status, priority, id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_jobs_search_status
  ON jobs (search_id, status);

CREATE INDEX IF NOT EXISTS idx_searches_queued
  ON searches (status, id)
  WHERE status = 'queued';

CREATE TABLE IF NOT EXISTS search_schedules (
  id               SERIAL PRIMARY KEY,
  query            TEXT NOT NULL
                   CONSTRAINT search_schedules_query_nonempty CHECK (BTRIM(query) <> ''),
  interval_days    INTEGER NOT NULL DEFAULT 1 CHECK (interval_days >= 1),
  times_of_day     JSONB NOT NULL
                   CONSTRAINT search_schedules_times_array
                   CHECK (jsonb_typeof(times_of_day) = 'array'),
  exclude_keywords JSONB NOT NULL DEFAULT '[]'
                   CONSTRAINT search_schedules_exclude_keywords_array
                   CHECK (jsonb_typeof(exclude_keywords) = 'array'),
  is_active        BOOLEAN NOT NULL DEFAULT TRUE,
  last_run_at      TIMESTAMPTZ NOT NULL,
  next_run_at      TIMESTAMPTZ NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT search_schedules_next_after_last CHECK (next_run_at > last_run_at)
);

CREATE INDEX IF NOT EXISTS idx_search_schedules_due
  ON search_schedules (next_run_at)
  WHERE is_active = TRUE;

ALTER TABLE searches ADD COLUMN IF NOT EXISTS schedule_id INTEGER
  REFERENCES search_schedules(id) ON DELETE SET NULL;

-- Kalau diisi, cuma worker dengan worker_key ini yang boleh claim Phase 1
-- search-nya (lihat claimQueuedSearch) — NULL = FIFO biasa, worker manapun
-- boleh ambil.
ALTER TABLE searches ADD COLUMN IF NOT EXISTS assigned_worker_id TEXT
  REFERENCES worker_accounts(worker_key) ON DELETE SET NULL;

-- Daftar frasa negatif — kalau caption/desc video mengandung salah satu
-- frasa ini (dicek dengan mekanisme sama seperti keyword filter: AND semua
-- kata dalam frasa, word-boundary, posisi bebas), video di-skip di Phase 1
-- meskipun lolos keyword filter utama. Lihat matchesAnyExcludePhrase() di
-- helpers.ts.
ALTER TABLE searches ADD COLUMN IF NOT EXISTS exclude_keywords JSONB NOT NULL DEFAULT '[]';
ALTER TABLE search_schedules ADD COLUMN IF NOT EXISTS exclude_keywords JSONB NOT NULL DEFAULT '[]';

-- Migrasi dari versi yang masih mendukung query_type keyword/hashtag.
-- Database proyek saat ini belum punya search/job, jadi kolom ini murni
-- metadata usang dan aman dihapus.
ALTER TABLE searches DROP COLUMN IF EXISTS query_type;
ALTER TABLE search_schedules DROP COLUMN IF EXISTS query_type;
ALTER TABLE jobs DROP COLUMN IF EXISTS is_ad;

-- Constraint tambahan untuk database yang tabelnya sudah dibuat oleh versi
-- lama. Setiap blok idempotent dan aman dijalankan ulang lewat db:init.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'searches_query_nonempty') THEN
    ALTER TABLE searches ADD CONSTRAINT searches_query_nonempty CHECK (BTRIM(query) <> '');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'searches_date_range_valid') THEN
    ALTER TABLE searches ADD CONSTRAINT searches_date_range_valid
      CHECK (start_date IS NULL OR end_date IS NULL OR start_date <= end_date);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'searches_exclude_keywords_array') THEN
    ALTER TABLE searches ADD CONSTRAINT searches_exclude_keywords_array
      CHECK (jsonb_typeof(exclude_keywords) = 'array');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'searches_phase1_worker_fk') THEN
    ALTER TABLE searches ADD CONSTRAINT searches_phase1_worker_fk
      FOREIGN KEY (phase1_worker_id) REFERENCES worker_accounts(worker_key) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'jobs_worker_fk') THEN
    ALTER TABLE jobs ADD CONSTRAINT jobs_worker_fk
      FOREIGN KEY (worker_id) REFERENCES worker_accounts(worker_key) ON DELETE SET NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'jobs_comment_count_nonnegative') THEN
    ALTER TABLE jobs ADD CONSTRAINT jobs_comment_count_nonnegative CHECK (comment_count >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'jobs_retry_count_nonnegative') THEN
    ALTER TABLE jobs ADD CONSTRAINT jobs_retry_count_nonnegative CHECK (retry_count >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'jobs_priority_nonnegative') THEN
    ALTER TABLE jobs ADD CONSTRAINT jobs_priority_nonnegative CHECK (priority >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'search_schedules_query_nonempty') THEN
    ALTER TABLE search_schedules ADD CONSTRAINT search_schedules_query_nonempty
      CHECK (BTRIM(query) <> '');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'search_schedules_times_array') THEN
    ALTER TABLE search_schedules ADD CONSTRAINT search_schedules_times_array
      CHECK (jsonb_typeof(times_of_day) = 'array');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'search_schedules_exclude_keywords_array') THEN
    ALTER TABLE search_schedules ADD CONSTRAINT search_schedules_exclude_keywords_array
      CHECK (jsonb_typeof(exclude_keywords) = 'array');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'search_schedules_next_after_last') THEN
    ALTER TABLE search_schedules ADD CONSTRAINT search_schedules_next_after_last
      CHECK (next_run_at > last_run_at);
  END IF;
END $$;

-- Kapan session ID proxy (sticky session, mis. Geonode) terakhir diganti —
-- dipakai worker.ts buat proaktif rotasi IP sebelum window sticky expire.
ALTER TABLE worker_accounts ADD COLUMN IF NOT EXISTS proxy_session_started_at TIMESTAMPTZ;

-- Terisi saat worker dimatikan rapi (SIGINT/SIGTERM), dikosongkan lagi begitu
-- worker nyala. Dipakai anomalyNotifier supaya worker yang sengaja dimatikan
-- nggak dianggap "mati mendadak".
ALTER TABLE worker_accounts ADD COLUMN IF NOT EXISTS stopped_at TIMESTAMPTZ;

-- Batch + whitelist (diadopsi dari facebook-scraper).
-- batch_id: wajib untuk search/schedule baru (dicek di API). Kolom baru
-- nullable dulu supaya aman di DB lama; NOT NULL dipasang kalau sudah nggak
-- ada baris tanpa batch.
ALTER TABLE searches ADD COLUMN IF NOT EXISTS batch_id INTEGER REFERENCES batches(id);
ALTER TABLE search_schedules ADD COLUMN IF NOT EXISTS batch_id INTEGER REFERENCES batches(id);

-- whitelist = kata dari query yang BOLEH nggak ada di desc video (lihat
-- matchesAllKeywordTokens di helpers.ts).
ALTER TABLE searches ADD COLUMN IF NOT EXISTS whitelist JSONB NOT NULL DEFAULT '[]';
ALTER TABLE search_schedules ADD COLUMN IF NOT EXISTS whitelist JSONB NOT NULL DEFAULT '[]';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'searches_whitelist_array') THEN
    ALTER TABLE searches ADD CONSTRAINT searches_whitelist_array
      CHECK (jsonb_typeof(whitelist) = 'array');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'search_schedules_whitelist_array') THEN
    ALTER TABLE search_schedules ADD CONSTRAINT search_schedules_whitelist_array
      CHECK (jsonb_typeof(whitelist) = 'array');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM searches WHERE batch_id IS NULL) THEN
    ALTER TABLE searches ALTER COLUMN batch_id SET NOT NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM search_schedules WHERE batch_id IS NULL) THEN
    ALTER TABLE search_schedules ALTER COLUMN batch_id SET NOT NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_searches_batch ON searches (batch_id);
