# TikTok Scraper

Arsitektur mengikuti [facebook-scraper-search-arch](../facebook-scraper-search-arch):
Postgres job queue, API control plane, dual-role workers, dan 2 fase. Sumbernya
adalah **pencarian keyword** TikTok melalui endpoint JSON internal.

```
POST /workers          → mapping worker_key ↔ session_path ↔ proxy
npm run session         → login TikTok manual, set session_ready=true
POST /batches           → periode scraping (wajib sebelum POST /searches)
POST /searches          → antrian Phase 1 (batchId + query + range waktu)
worker process           → claim search (P1) / claim job (P2)
```

## Alur Phase 1 (per search)

1. Goto `https://www.tiktok.com/search?q=<query>` dan tetap di tab
   **"Teratas"/"Top"**.
2. Scroll berulang dan intercept respons JSON TikTok dari
   `/api/search/general|item/...`.
3. Untuk setiap response: skip hasil pengguna/LIVE, deduplikasi, filter
   keyword/exclude, dan cek exact date range berdasarkan `createTime`.
4. Kandidat yang lolos langsung di-insert sebagai job (`job_type=copy` kalau
   0 komentar, `drain` kalau ada).
5. Phase 2 (drain komentar per job) — goto permalink video, **klik tab
   "Komentar"** (panel kanan defaultnya nampilin "You may like"), scroll
   panel komentar (infinite scroll) + klik semua "Lihat N balasan", intercept
   `/api/comment/list/` & `/api/comment/list/reply/`.

**Catatan urutan hasil**: TikTok tidak punya toggle "Recent posts" seperti
FB, dan hasil search **tidak terurut kronologis** (kemungkinan
relevansi/engagement). Karena itu filter tanggal di Phase 1 murni
accept/reject per video — TIDAK ada heuristik "stop scroll lebih awal
begitu ketemu N video out-of-range berturut-turut" (beda dari proyek FB).
Batas utama adalah indikator "Tidak ada hasil lainnya". Stall detection tetap
dipakai untuk halaman macet, sedangkan `PHASE1_MAX_SCROLLS` menjadi hard cap.

**Login wajib untuk pencarian keyword**: tanpa session login,
`/api/search/general/full/` gagal total ("Something went wrong").

## ✅ Sudah diverifikasi langsung ke TikTok live (2026-09-17, browser tanpa login)

- Endpoint dan nama field JSON komentar (`/api/comment/list/`,
  `/api/comment/list/reply/`, `stats.diggCount/commentCount/
  shareCount/playCount/collectCount`, `createTime`, `challenges[].title`,
  comment `cid`/`create_time`/`digg_count`/`reply_comment_total`/`reply_id`/
  `user.uid`/`unique_id`/`nickname`) — **cocok persis** dengan respons live.
- 5 tab di halaman search: **Top**, Users, Videos, LIVE, Photo — semuanya
  `<button>` client-side (bukan link terpisah), dipilih lewat teks tab
  dipilih lewat teks tab, bukan atribut `data-e2e` (tidak ada).
- Comment `data-e2e="comment-level-1"` & `data-e2e="comment-reply-1"` ada di
  DOM; `data-e2e="comment-list"` yang tadinya diasumsikan **TIDAK ADA** —
  sudah diperbaiki di `commentExpand.ts` (anchor ke `comment-level-1`).
  Tombol reply dideteksi lewat teks "Lihat N balasan" beserta varian Inggrisnya.
- Panel kanan halaman video defaultnya nampilin tab **"You may like"**,
  bukan "Komentar" — Phase 2 sekarang klik tab "Komentar" dulu
  (`openCommentsTab()`) sebelum drain apa pun.

## ⚠️ Masih perlu diverifikasi begitu ada session login

- **Search keyword** sepenuhnya gagal tanpa login saat dicoba,
  jadi endpoint `/api/search/general/full/` & bentuk JSON-nya (termasuk
  perbedaan item di tab "Photo" — dugaan field `imagePost` menggantikan
  `video`) **belum bisa dikonfirmasi langsung**. `tiktokExtractor.ts` tidak
  menggantungkan parsing ke field `video` (cuma pakai `item.id` dkk), jadi
  seharusnya tetap ter-extract, tapi field spesifik foto belum ditangani.
- **`src/core/sessionGuard.ts`** — pola teks login wall (hanya dicoba lewat
  URL redirect `/login`, belum lihat halaman login-wall in-place beneran).
- **`src/core/captchaGuard.ts`** — selector/pola teks slider captcha TikTok
  (tidak pernah trigger selama verifikasi singkat ini). Worker akan set
  akun ke status `cooldown` begitu captcha kedetect — operator yang
  menentukan kapan aman untuk set balik ke `active` lewat `PATCH /workers/:key`.

Prinsip yang dipakai sama seperti proyek FB: JSON dari network response
adalah sumber data utama (lebih stabil dari struktur DOM), DOM cuma dipakai
buat interaksi UI (klik/scroll) dan sinyal visual yang gampang diverifikasi
mata (label iklan, teks tombol).

## Setup

```bash
cd D:\Documents\Konsultan\tiktok-scraper
npm install
copy .env.example .env
# edit DATABASE_URL
```

```bash
npm run db:init
```

## Jalankan

```bash
npm run api
```

```http
POST http://localhost:3002/workers
Content-Type: application/json

{
  "workerKey": "worker-1",
  "sessionPath": "./sessions/worker-1",
  "proxyUrl": null,
  "tiktokAccount": "akun-utama"
}
```

```bash
npm run session -- worker-1
npm run worker -- worker-1
```

Jalankan beberapa worker sekaligus (proses terpisah, masing-masing dengan
`workerKey`/session/proxy sendiri) buat scrape paralel — claim job pakai
`FOR UPDATE SKIP LOCKED` jadi aman dari race condition:

```bash
npm run worker -- worker-2
npm run worker -- worker-3
```

```http
POST http://localhost:3002/batches
Content-Type: application/json

{ "label": "batch-2026-12-08", "description": "opsional" }
```

```http
POST http://localhost:3002/searches
Content-Type: application/json

{
  "batchId": 1,
  "query": "lowongan kerja jakarta",
  "whitelist": [],
  "startDate": "2026-07-14",
  "endDate": "2026-08-15"
}
```

## API ringkas

| Method | Path | Fungsi |
|--------|------|--------|
| POST | `/workers` | Mapping worker ↔ session ↔ proxy |
| GET | `/workers` | List workers |
| POST | `/workers/:key/session` | `{ "ready": true/false }` |
| PATCH | `/workers/:key` | `{ "status": "active\|cooldown\|banned\|disabled" }` |
| POST | `/batches` | Buat batch — `{ label, description? }` |
| GET | `/batches` | List batch |
| GET | `/batches/insights` | Rekap semua batch (search/video/komentar/timing) |
| GET | `/batches/:id/insights` | Rekap 1 batch |
| GET | `/batches/:id/export` (`/csv`, `/json`) | Export 1 batch, video di-dedup per `video_id`, dipecah per query |
| GET | `/dashboard` | Dashboard monitoring (worker, batch, anomali) |
| POST | `/searches` | Queue pencarian — `{ batchId, query, startDate?, endDate?, excludeKeywords?, whitelist? }` |
| GET | `/searches` | List semua pencarian |
| GET | `/searches/:id/status` | Progress |
| GET | `/searches/:id/export` (`/csv`, `/json`) | Export 1 search |
| GET | `/searches/export-all` (`/csv`, `/json`) | Export semua search — `?status=&batchId=` |
| POST | `/searches/:id/retry` | Retry gagal — `{ "mode": "phase1"\|"phase2"\|"both" }` |
| GET | `/jobs` | `?search_id=&status=` |
| POST | `/admin/requeue-stale` | Job processing basi → pending |

## Batch, whitelist, export

- **Batch** = periode scraping. Semua search/schedule wajib punya `batchId`.
  Tabel `batches` bentuknya sama dengan di `fb_scraper_db` / `youtube_scraper`.
- **whitelist** = kata dari `query` yang boleh tidak ada di caption video. Mis.
  query `xiaomi redmi note` + whitelist `["note"]` → cukup ada `xiaomi` dan `redmi`.
- **Export** ditulis ke `export/`, `export-csv/`, `export-json/` dengan struktur
  `<batch>/<query>/`. Skill `serve-data` (`.claude/skills/serve-data`) menggabungkan
  hasil CSV per crop untuk deliverable klien.
- **Database**: tiap platform punya database sendiri di server Postgres yang sama
  (`fb_scraper_db`, `youtube_scraper`, `tiktok_scraper`).

## Perilaku penting

- `job_type=copy` (0 komentar) skip permalink, `job_type=drain` expand komentar
- Login wall → `session_ready=false`, stop claim, requeue search
- Captcha → akun di-set `cooldown` (BUKAN `session_ready=false` — akun tetap
  login), stop claim, requeue search; operator yang set balik `active`

## Scripts

```bash
npm run api          # control plane
npm run worker       # WORKER_ID dari .env
npm run session       # login interactive
npm run db:init       # schema + seed
npm run scheduler     # auto-scrape berkala (search_schedules)
```
