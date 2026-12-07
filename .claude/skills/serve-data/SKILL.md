---
name: serve-data
description: Run the final "Serve Data" step of the tiktok-scraper pipeline — merge a batch's per-search-keyword export files into client-facing deliverable CSVs, grouped by crop (and by Cap Panah Merah vs kompetitor within a crop when a batch mixes both). Use when the user says "serve data", asks to produce the final deliverable/output for a batch, or asks to merge exports per crop for the client.
---

# Serve Data (TikTok)

Last step of the pipeline. It never reads the database — it merges a batch's already-exported per-search-keyword CSV files into a smaller set of client-facing deliverable files. **It never writes to the database or modifies the source export files**; it only reads them and writes new files into a separate output folder.

This is the TikTok counterpart of the same skill in `facebook-group-feed-scraper` (same client, same crops, same Cap Panah Merah / kompetitor split). The differences are only in file naming and columns, noted below.

## 0. Make sure the source files exist

The source is produced by the API (`npm run api`, default port 3002):

```
GET /batches/:id/export/csv      → export-csv/<batch-slug>/<query-slug>/search-<id>-<query-slug>-videos.csv
                                                                     /search-<id>-<query-slug>-comments.csv
```

- The batch export already **dedups videos per `video_id`** across all searches in the batch, so the same video found by two keywords appears once (under the search that found it first / that finished draining it).
- If the folder is missing or stale, ask the user whether to re-run the export; don't re-run it silently.
- TikTok has no Phase 2.5 / 3.5 (no region tagging, no profile scrape). Off-topic videos are removed by the `data-cleaning` skill, which must have been run on these files **before** this step — if the user hasn't cleaned this batch yet, say so and offer to run it first. Never redo cleaning here, and never re-export over cleaned files (a re-export brings the removed videos back).

## 1. Confirm the grouping rule with the user (don't assume the split from a previous batch carries over)

Ask, unless already stated for this batch:
1. **Crop grouping**: which of the batch's `<query-slug>` folders belong to which crop? Cross-check against the canonical keyword CSV the user points you at (the same `keyword produk - ...Latest Keywords.csv` used for Facebook) rather than guessing from folder-name prefixes — a crop can span several keyword prefixes, and one crop can include both own-brand and competitor searches.
2. **Cap Panah Merah vs kompetitor split**: only relevant when a crop's searches mix both. When mixed, ask whether to:
   - split into two output pairs per crop (`<crop>_cap_panah_merah_videos/comments.csv` and `<crop>_kompetitor_videos/comments.csv`), or
   - merge them into one pair regardless of brand.
   A batch that is already all-one-brand only produces one pair per crop, suffixed to match (`_cap_panah_merah` / `_kompetitor`).
3. **Output location**: `export-csv-merged/<batch-folder-name>/`, never inside the batch's own raw export folder. Confirm this still applies.
4. **Columns**: carry every column exactly as it exists in the source files — don't invent, drop, or reorder. Read one source file's header first and confirm "ikuti kolom yang ada di file export". Current columns:
   - videos: `video_id, video_url, comments_count, digg_count, share_count, play_count, collect_count, desc, author_name, timestamp`
   - comments: `comment_id, video_id, parent_id, depth, digg_count, text, author_name, timestamp`

## 2. One CSV pair per output group — never multiple sheets

Each output group (a crop, or crop × brand-split) produces exactly two files: `<name>_videos.csv` and `<name>_comments.csv`. Never combine videos and comments into one file. (Facebook calls these `_posts.csv`; TikTok keeps `_videos.csv` because the rows are videos — mention this to the user if they expect `_posts`.)

## 3. Merge

For each output group, concatenate every assigned `<query-slug>` folder's `*-videos.csv` rows (and separately its `*-comments.csv` rows) in one pass, keeping the header from the first file read after confirming every source file has the identical header; if they differ, stop and tell the user — never silently union mismatched columns.

Because two searches in the *same crop* may have found the same video (the batch export only dedups inside one batch export run, and a crop can span folders), dedup the merged `videos` rows by `video_id` and the merged `comments` rows by `comment_id`, and report how many duplicates were dropped.

## 4. Verify before handing off

1. **Row totals**: per-group rows (after the dedup in step 3) should equal the sum of the source rows minus the reported duplicates. Flag any mismatch rather than proceeding.
2. **Fill rate**: `video_url` and `author_name` should be 100% filled in the videos files; report any empty cells explicitly. (TikTok has no `author_profile_url` column, so this replaces that Facebook check.)
3. Report a per-group table (folders merged, videos, comments, duplicates dropped).
4. Clean up any scratch merge script — keep the project tree the way you found it. Never touch the database.
